import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { negotiateEncoding } from '../../src/viewer/server.ts'

// test/ lives one level below the package root that the server serves `public/` from.
let projectRoot = path.dirname(
  path.dirname(path.dirname(fileURLToPath(import.meta.url))),
)

test('negotiateEncoding prefers brotli when offered', () => {
  assert.equal(negotiateEncoding('gzip, deflate, br'), 'br')
  assert.equal(negotiateEncoding('gzip, deflate, br, zstd'), 'br')
  assert.equal(negotiateEncoding('BR'), 'br')
})

test('negotiateEncoding falls back to gzip for clients without brotli', () => {
  // Safari only advertises `br` over HTTPS, so plain-HTTP viewers land here.
  assert.equal(negotiateEncoding('gzip, deflate'), 'gzip')
  assert.equal(negotiateEncoding('gzip'), 'gzip')
})

test('negotiateEncoding honours refusals and wildcards', () => {
  assert.equal(negotiateEncoding('br;q=0, gzip'), 'gzip')
  assert.equal(negotiateEncoding('gzip;q=0, deflate'), null)
  assert.equal(negotiateEncoding('*'), 'br')
  assert.equal(negotiateEncoding('*;q=0'), null)
  assert.equal(negotiateEncoding('br;q=0.4, gzip;q=0.5'), 'br')
})

test('negotiateEncoding tolerates spacing, lists and missing headers', () => {
  assert.equal(negotiateEncoding(' br ; q=1.0 , gzip;q=0.8 '), 'br')
  assert.equal(negotiateEncoding(['gzip', 'br']), 'br')
  assert.equal(negotiateEncoding(undefined), null)
  assert.equal(negotiateEncoding(''), null)
  assert.equal(negotiateEncoding('identity'), null)
})

type RunningServer = {
  url: string
  close: () => Promise<void>
}

/**
 * Run the real CLI on an ephemeral port. `-e` is used so the test exercises
 * `src/` directly and does not depend on `dist/` having been built.
 */
async function startServer(root: string): Promise<RunningServer> {
  let child = spawn(
    process.execPath,
    [
      '-e',
      "import('./src/viewer/server.ts').then(module => module.start(process.argv.slice(1)))",
      root,
      '--port',
      '0',
      '--no-open',
    ],
    { cwd: projectRoot, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let output = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    output += chunk
  })

  let url = await new Promise<string>((resolve, reject) => {
    let timer = setTimeout(() => {
      reject(new Error(`server did not start within 15s: ${output}`))
    }, 15000)
    child.stdout.on('data', (chunk: string) => {
      output += chunk
      let match = /url:\s+(http:\/\/\S+)/.exec(output)
      if (!match) return
      clearTimeout(timer)
      resolve(match[1])
    })
    child.once('exit', code => {
      clearTimeout(timer)
      reject(new Error(`server exited with ${code}: ${output}`))
    })
  })

  return {
    url,
    close: async () => {
      if (child.exitCode !== null) return
      child.kill('SIGTERM')
      await new Promise<void>(resolve => child.once('exit', () => resolve()))
    },
  }
}

type Response = {
  status: number
  headers: http.IncomingHttpHeaders
  body: Buffer
}

/** Raw HTTP, so the compressed bytes are visible (fetch would decode them). */
function request(
  url: string,
  headers: Record<string, string> = {},
  method = 'GET',
): Promise<Response> {
  return new Promise((resolve, reject) => {
    let req = http.request(url, { method, headers }, response => {
      let chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('end', () => {
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks),
        })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

let bigText = '# big\n' + 'lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(2000)
let bigBuffer = Buffer.from(bigText)

/** Start a server over a temp folder with the given files, then clean up. */
async function withServer(
  files: Record<string, string | Buffer>,
  body: (context: { url: string; root: string }) => Promise<void>,
): Promise<void> {
  let root = fs.mkdtempSync(path.join(os.tmpdir(), 'mdv-serve-'))
  for (let [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(root, name), content)
  }
  let server = await startServer(root)
  try {
    await body({ url: server.url, root })
  } finally {
    await server.close()
  }
}

test('serving compresses with brotli when the client offers it', async () => {
  await withServer({ 'big.txt': bigText }, async ({ url }) => {
    let response = await request(`${url}raw/big.txt`, {
      'accept-encoding': 'gzip, deflate, br',
    })
    assert.equal(response.status, 200)
    assert.equal(response.headers['content-encoding'], 'br')
    assert.equal(response.headers['vary'], 'Accept-Encoding')
    assert.equal(Number(response.headers['content-length']), response.body.length)
    assert.ok(
      response.body.length < bigBuffer.length / 2,
      `expected under half the size, got ${response.body.length} of ${bigBuffer.length}`,
    )
    assert.equal(brotliDecompressSync(response.body).toString(), bigText)
  })
})

test('serving falls back to gzip when brotli is not offered', async () => {
  await withServer({ 'big.txt': bigText }, async ({ url }) => {
    let response = await request(`${url}raw/big.txt`, {
      'accept-encoding': 'gzip, deflate',
    })
    assert.equal(response.headers['content-encoding'], 'gzip')
    assert.equal(gunzipSync(response.body).toString(), bigText)
  })
})

test('serving sends identity when no encoding is accepted', async () => {
  await withServer({ 'big.txt': bigText }, async ({ url }) => {
    let response = await request(`${url}raw/big.txt`)
    assert.equal(response.headers['content-encoding'], undefined)
    assert.equal(Number(response.headers['content-length']), bigBuffer.length)
    assert.equal(response.body.length, bigBuffer.length)
    assert.equal(response.body.toString(), bigText)
  })
})

test('serving answers a matching If-None-Match with 304 and no body', async () => {
  await withServer({ 'big.txt': bigText }, async ({ url }) => {
    let first = await request(`${url}raw/big.txt`, { 'accept-encoding': 'br' })
    let etag = first.headers['etag']
    assert.ok(etag, 'expected an ETag on the first response')

    let second = await request(`${url}raw/big.txt`, {
      'accept-encoding': 'br',
      'if-none-match': etag,
    })
    assert.equal(second.status, 304)
    assert.equal(second.body.length, 0)
    assert.equal(second.headers['content-length'], undefined)
  })
})

test('serving keeps a separate validator per encoding', async () => {
  await withServer({ 'big.txt': bigText }, async ({ url }) => {
    let brotli = await request(`${url}raw/big.txt`, { 'accept-encoding': 'br' })
    let etag = brotli.headers['etag'] as string

    // A gzip-only client must not be told "not modified" by the br validator.
    let gzip = await request(`${url}raw/big.txt`, {
      'accept-encoding': 'gzip',
      'if-none-match': etag,
    })
    assert.equal(gzip.status, 200)
    assert.equal(gzip.headers['content-encoding'], 'gzip')
    assert.notEqual(gzip.headers['etag'], etag)
  })
})

test('serving skips small and already-compressed files', async () => {
  let png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])
  await withServer({ 'tiny.txt': 'hi', 'pixel.png': png }, async ({ url }) => {
    let tiny = await request(`${url}raw/tiny.txt`, { 'accept-encoding': 'br' })
    assert.equal(tiny.headers['content-encoding'], undefined)
    assert.equal(tiny.body.toString(), 'hi')

    let image = await request(`${url}raw/pixel.png`, { 'accept-encoding': 'br' })
    assert.equal(image.headers['content-encoding'], undefined)
    assert.equal(image.headers['content-type'], 'image/png')
    assert.ok(image.body.equals(png))
  })
})

test('serving recompresses after the file changes', async () => {
  await withServer({ 'big.txt': bigText }, async ({ url, root }) => {
    let first = await request(`${url}raw/big.txt`, { 'accept-encoding': 'br' })

    let changed = bigText.replace('lorem', 'LOREM')
    let filePath = path.join(root, 'big.txt')
    fs.writeFileSync(filePath, changed)
    // Guarantee a new mtime even on a coarse-grained clock.
    let future = new Date(Date.now() + 2000)
    fs.utimesSync(filePath, future, future)

    let second = await request(`${url}raw/big.txt`, { 'accept-encoding': 'br' })
    assert.notEqual(second.headers['etag'], first.headers['etag'])
    assert.equal(brotliDecompressSync(second.body).toString(), changed)
  })
})

test('serving compresses the bundled static assets too', async () => {
  await withServer({}, async ({ url }) => {
    let response = await request(url, { 'accept-encoding': 'br' })
    assert.equal(response.status, 200)
    assert.equal(response.headers['content-encoding'], 'br')
    let expected = fs.readFileSync(path.join(projectRoot, 'public/index.html'))
    assert.ok(
      brotliDecompressSync(response.body).equals(expected),
      'served body should decode to public/index.html',
    )
  })
})

test('a plain file request advertises byte ranges', async () => {
  await withServer({ 'ten.txt': 'abcdefghij' }, async ({ url }) => {
    let response = await request(`${url}raw/ten.txt`)
    assert.equal(response.status, 200)
    assert.equal(response.headers['accept-ranges'], 'bytes')
    assert.equal(response.body.toString(), 'abcdefghij')
  })
})

test('serving a closed range returns 206 and the exact slice', async () => {
  await withServer({ 'ten.txt': 'abcdefghij' }, async ({ url }) => {
    let response = await request(`${url}raw/ten.txt`, { range: 'bytes=2-5' })
    assert.equal(response.status, 206)
    assert.equal(response.headers['content-range'], 'bytes 2-5/10')
    assert.equal(response.headers['content-length'], '4')
    assert.equal(response.headers['accept-ranges'], 'bytes')
    assert.equal(response.body.toString(), 'cdef')
  })
})

test('open-ended and suffix ranges reach the end of the file', async () => {
  await withServer({ 'ten.txt': 'abcdefghij' }, async ({ url }) => {
    let open = await request(`${url}raw/ten.txt`, { range: 'bytes=7-' })
    assert.equal(open.status, 206)
    assert.equal(open.headers['content-range'], 'bytes 7-9/10')
    assert.equal(open.body.toString(), 'hij')

    let suffix = await request(`${url}raw/ten.txt`, { range: 'bytes=-4' })
    assert.equal(suffix.status, 206)
    assert.equal(suffix.headers['content-range'], 'bytes 6-9/10')
    assert.equal(suffix.body.toString(), 'ghij')
  })
})

test('a range end past the file is clamped to the last byte', async () => {
  await withServer({ 'ten.txt': 'abcdefghij' }, async ({ url }) => {
    let response = await request(`${url}raw/ten.txt`, { range: 'bytes=8-500' })
    assert.equal(response.status, 206)
    assert.equal(response.headers['content-range'], 'bytes 8-9/10')
    assert.equal(response.headers['content-length'], '2')
    assert.equal(response.body.toString(), 'ij')
  })
})

test('a range that starts past the file is 416 with the size', async () => {
  await withServer({ 'ten.txt': 'abcdefghij' }, async ({ url }) => {
    let response = await request(`${url}raw/ten.txt`, { range: 'bytes=10-' })
    assert.equal(response.status, 416)
    assert.equal(response.headers['content-range'], 'bytes */10')
    assert.equal(response.body.length, 0)
  })
})

test('any range on an empty file is 416', async () => {
  await withServer({ 'empty.txt': '' }, async ({ url }) => {
    let response = await request(`${url}raw/empty.txt`, { range: 'bytes=0-' })
    assert.equal(response.status, 416)
    assert.equal(response.headers['content-range'], 'bytes */0')
  })
})

test('malformed and multi-range headers fall back to the whole body', async () => {
  await withServer({ 'ten.txt': 'abcdefghij' }, async ({ url }) => {
    let malformed = await request(`${url}raw/ten.txt`, { range: 'bytes=abc' })
    assert.equal(malformed.status, 200)
    assert.equal(malformed.headers['content-range'], undefined)
    assert.equal(malformed.body.toString(), 'abcdefghij')

    let multiple = await request(`${url}raw/ten.txt`, {
      range: 'bytes=0-1,5-6',
    })
    assert.equal(multiple.status, 200)
    assert.equal(multiple.headers['content-range'], undefined)
    assert.equal(multiple.body.toString(), 'abcdefghij')
  })
})

test('a range is served as identity even when compression is accepted', async () => {
  await withServer({ 'big.txt': bigText }, async ({ url }) => {
    let response = await request(`${url}raw/big.txt`, {
      range: 'bytes=0-3',
      'accept-encoding': 'gzip, deflate, br',
    })
    assert.equal(response.status, 206)
    assert.equal(response.headers['content-encoding'], undefined)
    assert.equal(response.headers['content-range'], `bytes 0-3/${bigBuffer.length}`)
    assert.equal(response.body.length, 4)
    assert.equal(response.body.toString(), '# bi')
  })
})

test('HEAD mirrors GET, including range headers, with no body', async () => {
  await withServer({ 'ten.txt': 'abcdefghij' }, async ({ url }) => {
    let full = await request(`${url}raw/ten.txt`, {}, 'HEAD')
    assert.equal(full.status, 200)
    assert.equal(full.headers['content-length'], '10')
    assert.equal(full.headers['accept-ranges'], 'bytes')
    assert.equal(full.body.length, 0)

    let partial = await request(
      `${url}raw/ten.txt`,
      { range: 'bytes=2-5' },
      'HEAD',
    )
    assert.equal(partial.status, 206)
    assert.equal(partial.headers['content-range'], 'bytes 2-5/10')
    assert.equal(partial.headers['content-length'], '4')
    assert.equal(partial.body.length, 0)

    let failed = await request(
      `${url}raw/ten.txt`,
      { range: 'bytes=10-' },
      'HEAD',
    )
    assert.equal(failed.status, 416)
    assert.equal(failed.headers['content-range'], 'bytes */10')
    assert.equal(failed.body.length, 0)
  })
})

test('an If-Range matching the ETag keeps the range', async () => {
  await withServer({ 'ten.txt': 'abcdefghij' }, async ({ url }) => {
    let full = await request(`${url}raw/ten.txt`)
    let etag = full.headers['etag']
    assert.ok(etag, 'expected an ETag')

    let response = await request(`${url}raw/ten.txt`, {
      range: 'bytes=2-5',
      'if-range': etag,
    })
    assert.equal(response.status, 206)
    assert.equal(response.headers['content-range'], 'bytes 2-5/10')
    assert.equal(response.headers['content-length'], '4')
    assert.equal(response.body.toString(), 'cdef')
  })
})

test('a stale If-Range ignores the range and sends the whole changed file', async () => {
  await withServer({ 'ten.txt': 'abcdefghij' }, async ({ url, root }) => {
    let first = await request(`${url}raw/ten.txt`)
    let stale = first.headers['etag']
    assert.ok(stale, 'expected an ETag')

    // A newer, longer version, as an editor or an upload would produce.
    let changed = 'ABCDEFGHIJKLMNOP'
    let filePath = path.join(root, 'ten.txt')
    fs.writeFileSync(filePath, changed)
    let future = new Date(Date.now() + 2000)
    fs.utimesSync(filePath, future, future)

    let spliced = await request(`${url}raw/ten.txt`, {
      range: 'bytes=2-',
      'if-range': stale,
    })
    assert.equal(spliced.status, 200)
    assert.equal(spliced.headers['content-range'], undefined)
    assert.equal(spliced.headers['content-length'], String(changed.length))
    assert.equal(spliced.body.toString(), changed)

    // The stale validator must beat the range check: no 416 either.
    let unsatisfiable = await request(`${url}raw/ten.txt`, {
      range: 'bytes=999-',
      'if-range': stale,
    })
    assert.equal(unsatisfiable.status, 200)
    assert.equal(unsatisfiable.headers['content-range'], undefined)
    assert.equal(unsatisfiable.body.toString(), changed)

    // Without a Range, If-Range is meaningless and changes nothing.
    let plain = await request(`${url}raw/ten.txt`, { 'if-range': stale })
    assert.equal(plain.status, 200)
    assert.equal(plain.body.toString(), changed)

    // The new ETag still works for a resume.
    let fresh = await request(`${url}raw/ten.txt`, {
      range: 'bytes=0-3',
      'if-range': spliced.headers['etag'] as string,
    })
    assert.equal(fresh.status, 206)
    assert.equal(fresh.body.toString(), 'ABCD')
  })
})

test('a file the viewer cannot open is a 500, and the viewer keeps serving', async () => {
  await withServer(
    { 'locked.txt': 'secret', 'ten.txt': 'abcdefghij' },
    async ({ url, root }) => {
      // `stat` still succeeds; only the open fails, the same shape as a file
      // removed between the index read and the request.
      fs.chmodSync(path.join(root, 'locked.txt'), 0o000)
      let denied = await request(`${url}raw/locked.txt`)
      assert.equal(denied.status, 500)
      assert.equal(denied.headers['content-type'], 'text/plain; charset=utf-8')
      assert.equal(denied.body.toString(), 'Internal server error')

      // The point of the test: one unreadable file must not take the viewer down.
      let good = await request(`${url}raw/ten.txt`)
      assert.equal(good.status, 200)
      assert.equal(good.body.toString(), 'abcdefghij')
    },
  )
})

test('a malformed percent-encoding is a 400, and the viewer keeps serving', async () => {
  await withServer({ 'ten.txt': 'abcdefghij' }, async ({ url }) => {
    let bad = await request(`${url}raw/%zz`)
    assert.equal(bad.status, 400)
    assert.equal(bad.headers['content-type'], 'text/plain; charset=utf-8')
    assert.equal(bad.body.toString(), 'Bad request')

    // The point of the test: one bad URL must not take the viewer down.
    let good = await request(`${url}raw/ten.txt`)
    assert.equal(good.status, 200)
    assert.equal(good.body.toString(), 'abcdefghij')
  })
})

test('the server lists numeric names in numeric order', async () => {
  // The index and the palette search both read the same sorted listing, so a
  // plain code-point sort shows up as `day10.md` before `day2.md` on both.
  await withServer(
    {
      'day1.md': '# day 1',
      'day2.md': '# day 2',
      'day10.md': '# day 10',
      'v2.md': '# v2',
      'v10.md': '# v10',
    },
    async ({ url }) => {
      let expected = ['day1.md', 'day2.md', 'day10.md', 'v2.md', 'v10.md']

      let search = await request(`${url}api/search?q=`)
      assert.equal(search.status, 200)
      let results = JSON.parse(search.body.toString()) as { files: string[] }
      assert.deepEqual(results.files, expected)

      let index = await request(`${url}api/files`)
      assert.equal(index.status, 200)
      let listing = JSON.parse(index.body.toString()) as { files: string[] }
      assert.deepEqual(listing.files, expected)
    },
  )
})

test('a malformed Host is a 400, and the viewer keeps serving', async () => {
  await withServer({ 'ten.txt': 'abcdefghij' }, async ({ url }) => {
    let bad = await request(url, { host: '[::1' })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.toString(), 'Bad request')

    let good = await request(`${url}raw/ten.txt`)
    assert.equal(good.status, 200)
    assert.equal(good.body.toString(), 'abcdefghij')
  })
})
