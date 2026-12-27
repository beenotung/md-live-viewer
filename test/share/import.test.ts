import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { deflateRawSync } from 'node:zlib'
import { MAX_IMPORT_TOTAL_BYTES, createShareServer, parseShareArgs } from '../../src/share/server.ts'
import { openStore } from '../../src/share/store.ts'
import { crc32 } from '../../src/share/zip.ts'

type ZipInput = {
  name: string
  data?: Buffer
  method?: number
  crc?: number
  declaredSize?: number
}

function buildZip(entries: ZipInput[]) {
  let parts: Buffer[] = []
  let centralParts: Buffer[] = []
  let offset = 0
  for (let entry of entries) {
    let data = entry.data ?? Buffer.alloc(0)
    let method = entry.method ?? 0
    let payload = method === 8 ? deflateRawSync(data) : data
    let size = entry.declaredSize ?? data.length
    let crc = entry.crc ?? crc32(data)
    let name = Buffer.from(entry.name, 'utf8')
    let local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(size, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    let localOffset = offset
    parts.push(local, name, payload)
    offset += local.length + name.length + payload.length

    let central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE((3 << 8) | 20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(payload.length, 20)
    central.writeUInt32LE(size, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt32LE(0o100644 * 0x10000, 38)
    central.writeUInt32LE(localOffset, 42)
    centralParts.push(central, name)
  }
  let centralOffset = offset
  let central = Buffer.concat(centralParts)
  let eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(central.length, 12)
  eocd.writeUInt32LE(centralOffset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...parts, central, eocd])
}

const secrets = {
  adminKey: 'a_import_key_1234567890',
  cookieSecret: 'test-cookie-secret',
}

async function startServer(argv: string[] = []) {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-import-'))
  let options = parseShareArgs([...argv, '--data-dir', dataDir])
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
  let login = await fetch(`http://127.0.0.1:${address.port}/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `key=${encodeURIComponent(secrets.adminKey)}`,
    redirect: 'manual',
  })
  let cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]
  return {
    base: `http://127.0.0.1:${address.port}`,
    cookie,
    dataDir,
    uploadsTmp: path.join(dataDir, 'uploads', '.tmp'),
    async close() {
      store.close()
      await new Promise<void>(resolve => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
      fs.rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

test('zip import creates a directory with nested member paths and resolves raw paths', async () => {
  let server = await startServer()
  try {
    let markdown = Buffer.from('# Notes\n\n![pic](./assets/pic.png)\n')
    let image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    let apng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    let zip = buildZip([
      { name: 'notes/' },
      { name: 'notes/index.md', data: markdown },
      { name: 'notes/assets/pic.png', data: image },
      { name: 'notes/assets/anim.apng', data: apng },
      { name: '__MACOSX/._index.md', data: Buffer.from('junk') },
      { name: 'notes/.DS_Store', data: Buffer.from('junk') },
    ])
    let response = await fetch(
      `${server.base}/api/admin/directories/import`,
      {
        method: 'POST',
        headers: {
          cookie: server.cookie,
          'Content-Type': 'application/zip',
          'X-Name': encodeURIComponent('Notes'),
        },
        body: zip,
      },
    )
    assert.equal(response.status, 201)
    let result = (await response.json()) as {
      directory: {
        id: number
        slug: string
        title: string
        url: string
        share_url: string
        view_key: string
        edit_key: string
      }
      files: { slug: string; filename: string; size: number; viewer: string }[]
      skipped: string[]
    }
    assert.equal(result.directory.slug, 'notes')
    assert.equal(result.directory.title, 'Notes')
    assert.equal(result.directory.url, '/d/notes')
    assert.match(result.directory.view_key, /^v_/)
    assert.match(result.directory.edit_key, /^e_/)
    assert.equal(
      result.directory.share_url,
      `/d/notes?key=${encodeURIComponent(result.directory.view_key)}`,
    )
    assert.deepEqual(
      result.files.map(file => [file.filename, file.slug, file.viewer]),
      [
        ['notes/index.md', 'notes-index', 'markdown'],
        ['notes/assets/pic.png', 'notes-assets-pic', 'image'],
        ['notes/assets/anim.apng', 'notes-assets-anim', 'image'],
      ],
    )
    assert.equal(result.files[0].size, markdown.length)
    assert.deepEqual(result.skipped.sort(), [
      '__MACOSX/._index.md',
      'notes/.DS_Store',
    ])

    // The listing preserves the filenames and flat slugs.
    let listing = (await (
      await fetch(
        `${server.base}/api/admin/files?directory_id=${result.directory.id}`,
        { headers: { cookie: server.cookie } },
      )
    ).json()) as { files: { slug: string; filename: string }[] }
    assert.deepEqual(
      listing.files
        .map(file => [file.filename, file.slug])
        .sort(),
      [
        ['notes/assets/anim.apng', 'notes-assets-anim'],
        ['notes/assets/pic.png', 'notes-assets-pic'],
        ['notes/index.md', 'notes-index'],
      ],
    )

    // Raw bytes resolve by nested filename, including percent-encoded slashes.
    for (let rawPath of [
      'notes/assets/pic.png',
      'notes%2Fassets%2Fpic.png',
    ]) {
      let raw = await fetch(
        `${server.base}/d/notes/raw/${rawPath}`,
        { headers: { cookie: server.cookie } },
      )
      assert.equal(raw.status, 200, rawPath)
      assert.equal(raw.headers.get('content-type'), 'image/png')
      assert.deepEqual(
        new Uint8Array(await raw.arrayBuffer()),
        new Uint8Array(image),
      )
    }

    let rawApng = await fetch(
      `${server.base}/d/notes/raw/notes%2Fassets%2Fanim.apng`,
      { headers: { cookie: server.cookie } },
    )
    assert.equal(rawApng.status, 200)
    assert.equal(rawApng.headers.get('content-type'), 'image/apng')
    assert.deepEqual(
      new Uint8Array(await rawApng.arrayBuffer()),
      new Uint8Array(apng),
    )

    let member = await fetch(
      `${server.base}/api/directories/notes/files/notes-index`,
      { headers: { cookie: server.cookie } },
    )
    assert.equal(member.status, 200)
    let memberJson = (await member.json()) as {
      filename: string
      content: string
    }
    assert.equal(memberJson.filename, 'notes/index.md')
    assert.match(memberJson.content, /\.\/assets\/pic\.png/)
    assert.deepEqual(fs.readdirSync(server.uploadsTmp), [])
  } finally {
    await server.close()
  }
})

test('zip import into an existing directory honours edit key and keeps flat slugs unique', async () => {
  let server = await startServer()
  try {
    let create = await fetch(`${server.base}/api/admin/directories`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: server.cookie },
      body: JSON.stringify({ title: 'Team Docs' }),
    })
    assert.equal(create.status, 201)
    let directory = (await create.json()) as {
      id: number
      slug: string
      view_key: string
      edit_key: string
    }
    let existingUpload = await fetch(`${server.base}/api/admin/files`, {
      method: 'POST',
      headers: {
        cookie: server.cookie,
        'Content-Type': 'text/markdown',
        'X-Filename': encodeURIComponent('guide.md'),
        'X-Directory': directory.slug,
      },
      body: '# Existing guide\n',
    })
    assert.equal(existingUpload.status, 201)

    let zip = buildZip([
      { name: 'guide.md', data: Buffer.from('# Imported guide\n') },
      { name: 'nested/guide.md', data: Buffer.from('# Nested guide\n') },
    ])
    let response = await fetch(
      `${server.base}/api/admin/directories/import`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${directory.edit_key}`,
          'Content-Type': 'application/zip',
          'X-Directory': directory.slug,
        },
        body: zip,
      },
    )
    assert.equal(response.status, 201)
    let result = (await response.json()) as {
      directory: { id: number; slug: string; view_key: string; edit_key: string }
      files: { slug: string; filename: string }[]
      skipped: string[]
    }
    assert.equal(result.directory.id, directory.id)
    assert.equal(result.directory.slug, directory.slug)
    assert.equal(result.directory.view_key, directory.view_key)
    assert.deepEqual(
      result.files.map(file => [file.filename, file.slug]),
      [
        ['guide.md', 'guide-2'],
        ['nested/guide.md', 'nested-guide'],
      ],
    )
    assert.deepEqual(result.skipped, [])

    // A view key may not import into the directory.
    let withViewKey = await fetch(
      `${server.base}/api/admin/directories/import`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${directory.view_key}`,
          'Content-Type': 'application/zip',
          'X-Directory': directory.slug,
        },
        body: buildZip([{ name: 'x.txt', data: Buffer.from('x') }]),
      },
    )
    assert.equal(withViewKey.status, 401)

    // Only an admin may create a directory with X-Name.
    let editKeyNewDir = await fetch(
      `${server.base}/api/admin/directories/import`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${directory.edit_key}`,
          'Content-Type': 'application/zip',
          'X-Name': 'Another',
        },
        body: buildZip([{ name: 'x.txt', data: Buffer.from('x') }]),
      },
    )
    assert.equal(editKeyNewDir.status, 401)
  } finally {
    await server.close()
  }
})

test('folder-style nested X-Filename uploads keep nested paths and resolve raw URLs', async () => {
  let server = await startServer()
  try {
    let create = await fetch(`${server.base}/api/admin/directories`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: server.cookie },
      body: JSON.stringify({ title: 'Day One', slug: 'day-one' }),
    })
    assert.equal(create.status, 201)
    let uploads: [string, string, Buffer<ArrayBuffer>][] = [
      [
        'notes/index.md',
        'text/markdown',
        Buffer.from('# Index\n\n![pic](./assets/pic.png)\n'),
      ],
      [
        'notes/assets/pic.png',
        'image/png',
        Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      ],
    ]
    let returned: { slug: string; filename?: string }[] = []
    for (let [filename, mime, body] of uploads) {
      let response = await fetch(`${server.base}/api/admin/files`, {
        method: 'POST',
        headers: {
          cookie: server.cookie,
          'Content-Type': mime,
          'X-Filename': encodeURIComponent(filename),
          'X-Directory': 'day-one',
        },
        body,
      })
      assert.equal(response.status, 201, filename)
      returned.push(
        (await response.json()) as { slug: string; filename?: string },
      )
    }
    assert.deepEqual(
      returned.map(item => item.slug),
      ['notes-index', 'notes-assets-pic'],
    )
    let listing = (await (
      await fetch(`${server.base}/api/admin/files?directory_id=1`, {
        headers: { cookie: server.cookie },
      })
    ).json()) as { files: { filename: string; slug: string }[] }
    assert.deepEqual(
      listing.files.map(item => [item.filename, item.slug]).sort(),
      [
        ['notes/assets/pic.png', 'notes-assets-pic'],
        ['notes/index.md', 'notes-index'],
      ],
    )
    let raw = await fetch(
      `${server.base}/d/day-one/raw/notes%2Fassets%2Fpic.png`,
      { headers: { cookie: server.cookie } },
    )
    assert.equal(raw.status, 200)
    assert.equal(raw.headers.get('content-type'), 'image/png')
  } finally {
    await server.close()
  }
})

test('import rejects unauthorized, non-zip, empty and slug-taken requests', async () => {
  let server = await startServer()
  try {
    let create = await fetch(`${server.base}/api/admin/directories`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: server.cookie },
      body: JSON.stringify({ title: 'notes' }),
    })
    assert.equal(create.status, 201)

    // 401 with no credential for an existing directory
    let unauthorized = await fetch(
      `${server.base}/api/admin/directories/import`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/zip',
          'X-Directory': 'notes',
        },
        body: buildZip([{ name: 'a.txt', data: Buffer.from('a') }]),
      },
    )
    assert.equal(unauthorized.status, 401)

    // 401 for X-Name without the admin cookie
    let unauthorizedName = await fetch(
      `${server.base}/api/admin/directories/import`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip', 'X-Name': 'Other' },
        body: buildZip([{ name: 'a.txt', data: Buffer.from('a') }]),
      },
    )
    assert.equal(unauthorizedName.status, 401)

    let notZip = await fetch(
      `${server.base}/api/admin/directories/import`,
      {
        method: 'POST',
        headers: {
          cookie: server.cookie,
          'Content-Type': 'application/zip',
          'X-Name': 'Bad Zip',
        },
        body: 'plain text, not a zip',
      },
    )
    assert.equal(notZip.status, 400)
    assert.match(((await notZip.json()) as { error: string }).error, /zip/i)

    let emptyZip = await fetch(
      `${server.base}/api/admin/directories/import`,
      {
        method: 'POST',
        headers: {
          cookie: server.cookie,
          'Content-Type': 'application/zip',
          'X-Name': 'Empty',
        },
        body: buildZip([]),
      },
    )
    assert.equal(emptyZip.status, 400)
    assert.match(
      ((await emptyZip.json()) as { error: string }).error,
      /no usable/i,
    )

    let slugTaken = await fetch(
      `${server.base}/api/admin/directories/import`,
      {
        method: 'POST',
        headers: {
          cookie: server.cookie,
          'Content-Type': 'application/zip',
          'X-Name': 'notes',
        },
        body: buildZip([{ name: 'a.txt', data: Buffer.from('a') }]),
      },
    )
    assert.equal(slugTaken.status, 409)
    assert.deepEqual(await slugTaken.json(), {
      error: 'Slug already in use',
    })

    // No stray directory or file was created by the rejected requests.
    let dirs = (await (
      await fetch(`${server.base}/api/admin/directories`, {
        headers: { cookie: server.cookie },
      })
    ).json()) as { directories: { slug: string; file_count: number }[] }
    assert.deepEqual(
      dirs.directories.map(item => [item.slug, item.file_count]),
      [['notes', 0]],
    )
    assert.deepEqual(fs.readdirSync(server.uploadsTmp), [])
  } finally {
    await server.close()
  }
})

test('import enforces per-entry and total size limits with 413', async () => {
  let server = await startServer(['--max-upload', '2kb'])
  try {
    let perEntry = buildZip([
      {
        name: 'big.bin',
        data: Buffer.from('x'),
        method: 8,
        declaredSize: 5000,
      },
    ])
    let response = await fetch(
      `${server.base}/api/admin/directories/import`,
      {
        method: 'POST',
        headers: {
          cookie: server.cookie,
          'Content-Type': 'application/zip',
          'X-Name': 'Too Big',
        },
        body: perEntry,
      },
    )
    assert.equal(response.status, 413)
    assert.match(((await response.json()) as { error: string }).error, /large|limit/i)
  } finally {
    await server.close()
  }

  let server2 = await startServer()
  try {
    let declaredEach = 45 * 1024 * 1024
    assert.ok(declaredEach * 5 > MAX_IMPORT_TOTAL_BYTES)
    let overTotal = buildZip(
      Array.from({ length: 5 }, (_, index) => ({
        name: `part-${index}.bin`,
        data: Buffer.from('x'),
        method: 8,
        declaredSize: declaredEach,
      })),
    )
    let response = await fetch(
      `${server2.base}/api/admin/directories/import`,
      {
        method: 'POST',
        headers: {
          cookie: server2.cookie,
          'Content-Type': 'application/zip',
          'X-Name': 'Too Much',
        },
        body: overTotal,
      },
    )
    assert.equal(response.status, 413)
    assert.match(((await response.json()) as { error: string }).error, /expands|limit/i)
    let dirs = (await (
      await fetch(`${server2.base}/api/admin/directories`, {
        headers: { cookie: server2.cookie },
      })
    ).json()) as { total: number }
    assert.equal(dirs.total, 0)
  } finally {
    await server2.close()
  }
})

test('a failed import leaves no directory, rows, blobs or temp files', async () => {
  let server = await startServer()
  try {
    let create = await fetch(`${server.base}/api/admin/directories`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: server.cookie },
      body: JSON.stringify({ title: 'Existing', slug: 'existing' }),
    })
    assert.equal(create.status, 201)
    let directory = (await create.json()) as { id: number }
    let uploaded = await fetch(`${server.base}/api/admin/files`, {
      method: 'POST',
      headers: {
        cookie: server.cookie,
        'Content-Type': 'text/plain',
        'X-Filename': 'keep.txt',
        'X-Directory': 'existing',
      },
      body: 'keep',
    })
    assert.equal(uploaded.status, 201)

    let corrupt = buildZip([
      { name: 'first.txt', data: Buffer.from('ok') },
      {
        name: 'second.txt',
        data: Buffer.from('bad'),
        method: 8,
        crc: 0x12345678,
      },
    ])

    let toNew = await fetch(
      `${server.base}/api/admin/directories/import`,
      {
        method: 'POST',
        headers: {
          cookie: server.cookie,
          'Content-Type': 'application/zip',
          'X-Name': 'Should Not Exist',
        },
        body: corrupt,
      },
    )
    assert.equal(toNew.status, 400)
    assert.match(((await toNew.json()) as { error: string }).error, /CRC/i)

    let toExisting = await fetch(
      `${server.base}/api/admin/directories/import`,
      {
        method: 'POST',
        headers: {
          cookie: server.cookie,
          'Content-Type': 'application/zip',
          'X-Directory': 'existing',
        },
        body: corrupt,
      },
    )
    assert.equal(toExisting.status, 400)

    let dirs = (await (
      await fetch(`${server.base}/api/admin/directories`, {
        headers: { cookie: server.cookie },
      })
    ).json()) as { directories: { slug: string; file_count: number }[]; total: number }
    assert.equal(dirs.total, 1)
    assert.deepEqual(
      dirs.directories.map(item => [item.slug, item.file_count]),
      [['existing', 1]],
    )
    let files = (await (
      await fetch(
        `${server.base}/api/admin/files?directory_id=${directory.id}`,
        { headers: { cookie: server.cookie } },
      )
    ).json()) as { files: { filename: string }[] }
    assert.deepEqual(
      files.files.map(item => item.filename),
      ['keep.txt'],
    )
    assert.deepEqual(fs.readdirSync(server.uploadsTmp), [])
  } finally {
    await server.close()
  }
})

test('admin page wires the zip chooser and folder import controls', async () => {
  let server = await startServer()
  try {
    let page = await fetch(`${server.base}/admin`, {
      headers: { cookie: server.cookie },
    })
    assert.equal(page.status, 200)
    let html = await page.text()
    assert.match(html, /<a class="brand" href="\/admin" title="Admin home">/)
    assert.doesNotMatch(html, /Back to admin/)
    assert.match(html, /id="headerDirectory"/)
    assert.match(html, /function renderHeaderDirectory/)
    assert.match(html, /id="dropHint"/)
    assert.match(html, /Drop files, a folder or a \.zip/)
    assert.match(html, /id="dropTarget"/)
    assert.match(html, /Adds to /)
    assert.match(html, /id="zipChooser"/)
    assert.match(html, /id="zipChooserName"/)
    assert.match(html, /id="zipChooserDestination"/)
    assert.match(html, /Share as a zip/)
    assert.match(html, /Unpack into a new folder/)
    assert.match(html, /Adds to /)
    assert.match(html, /Created /)
    assert.match(html, /Added /)
    assert.match(html, /webkitdirectory/)
    assert.match(html, /webkitGetAsEntry/)
    assert.match(html, /readEntries/)
    assert.match(html, /X-Directory/)
    assert.match(html, /X-Name/)
    assert.match(html, /function walkDirectoryEntry/)
    assert.match(html, /function uploadFolder/)
  } finally {
    await server.close()
  }
})
