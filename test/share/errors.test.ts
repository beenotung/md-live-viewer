import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createShareServer, parseShareArgs } from '../../src/share/server.ts'
import { openStore } from '../../src/share/store.ts'

type Response = {
  status: number
  body: Buffer
}

function request(
  url: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return new Promise((resolve, reject) => {
    let req = http.request(url, { headers }, response => {
      let chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('end', () => {
        resolve({
          status: response.statusCode ?? 0,
          body: Buffer.concat(chunks),
        })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

test('a malformed request is a 400, and the share server keeps serving', async () => {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-errors-'))
  let options = parseShareArgs(['--data-dir', dataDir])
  let secrets = {
    adminKey: 'a_test_key_1234567890',
    cookieSecret: 'test-cookie-secret',
  }
  let store = await openStore({ dbFile: ':memory:' })
  let server = createShareServer(options, secrets, store)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  let address = server.address()
  if (!address || typeof address !== 'object') {
    throw new Error('server did not report a port')
  }
  let base = `http://127.0.0.1:${address.port}`

  try {
    let malformedEncoding = await request(`${base}/raw/%zz`)
    assert.equal(malformedEncoding.status, 400)
    assert.equal(malformedEncoding.body.toString(), 'Bad request')

    let malformedHost = await request(`${base}/api/config`, { host: '[::1' })
    assert.equal(malformedHost.status, 400)
    assert.equal(malformedHost.body.toString(), 'Bad request')

    // The point of the test: one bad request must not take the server down.
    let good = await request(`${base}/api/config`)
    assert.equal(good.status, 200)
    assert.equal(
      (JSON.parse(good.body.toString()) as { mode: string }).mode,
      'files',
    )
  } finally {
    store.close()
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
