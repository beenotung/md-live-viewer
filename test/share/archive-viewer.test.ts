import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createShareServer, parseShareArgs } from '../../src/share/server.ts'
import { openStore } from '../../src/share/store.ts'
import type { Store } from '../../src/share/store.ts'
import { crc32 } from '../../src/share/zip.ts'

type ZipFixtureEntry = { path: string; data: Buffer }

function makeStoredZip(entries: ZipFixtureEntry[]): Buffer {
  let parts: Buffer[] = []
  let central: Buffer[] = []
  let offset = 0
  for (let entry of entries) {
    let name = Buffer.from(entry.path, 'utf8')
    let crc = crc32(entry.data)
    let local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(entry.data.length, 18)
    local.writeUInt32LE(entry.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    parts.push(local, name, entry.data)
    let header = Buffer.alloc(46)
    header.writeUInt32LE(0x02014b50, 0)
    header.writeUInt16LE((3 << 8) | 20, 4)
    header.writeUInt16LE(20, 6)
    header.writeUInt16LE(0x0800, 8)
    header.writeUInt16LE(0, 10)
    header.writeUInt16LE(0, 12)
    header.writeUInt16LE(0, 14)
    header.writeUInt32LE(crc, 16)
    header.writeUInt32LE(entry.data.length, 20)
    header.writeUInt32LE(entry.data.length, 24)
    header.writeUInt16LE(name.length, 28)
    header.writeUInt16LE(0, 30)
    header.writeUInt16LE(0, 32)
    header.writeUInt16LE(0, 34)
    header.writeUInt16LE(0, 36)
    header.writeUInt32LE(0o100644 * 0x10000, 38)
    header.writeUInt32LE(offset, 42)
    central.push(header, name)
    offset += local.length + name.length + entry.data.length
  }
  let centralBuffer = Buffer.concat(central)
  let eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuffer.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, centralBuffer, eocd])
}

type ViewerHarness = {
  base: string
  adminCookie: string
  store: Store
  upload: (input: {
    filename: string
    mime: string
    body: string | Buffer
    directory?: string
  }) => Promise<{ id: number; slug: string; version: number; view_key?: string | null }>
  uploadVersion: (input: {
    id: number
    filename: string
    mime: string
    body: string | Buffer
    expected: number
  }) => Promise<{ version: number; viewer: string }>
  createDirectory: (title: string) => Promise<{
    id: number
    slug: string
    view_key: string
    edit_key: string
  }>
}

async function withViewerServer(
  run: (harness: ViewerHarness) => Promise<void>,
): Promise<void> {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-zip-viewer-'))
  let options = parseShareArgs(['--data-dir', dataDir, '--brand', 'Zip'])
  let secrets = {
    adminKey: 'a_zip_viewer_test_key_1234567890',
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
    let login = await fetch(`${base}/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `key=${encodeURIComponent(secrets.adminKey)}`,
      redirect: 'manual',
    })
    let adminCookie = (login.headers.get('set-cookie') ?? '').split(';')[0]
    let upload: ViewerHarness['upload'] = async input => {
      let headers: Record<string, string> = {
        cookie: adminCookie,
        'Content-Type': input.mime,
        'X-Filename': encodeURIComponent(input.filename),
      }
      if (input.directory) headers['X-Directory'] = input.directory
      let response = await fetch(`${base}/api/admin/files`, {
        method: 'POST',
        headers,
        body: input.body as BodyInit,
      })
      assert.equal(response.status, 201)
      return (await response.json()) as {
        id: number
        slug: string
        version: number
        view_key?: string | null
      }
    }
    let uploadVersion: ViewerHarness['uploadVersion'] = async input => {
      let response = await fetch(
        `${base}/api/admin/files/${input.id}/versions`,
        {
          method: 'POST',
          headers: {
            cookie: adminCookie,
            'Content-Type': input.mime,
            'X-Filename': encodeURIComponent(input.filename),
            'X-Expected-Version': String(input.expected),
          },
          body: input.body as BodyInit,
        },
      )
      assert.equal(response.status, 200)
      return (await response.json()) as { version: number; viewer: string }
    }
    let createDirectory: ViewerHarness['createDirectory'] = async title => {
      let response = await fetch(`${base}/api/admin/directories`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({ title }),
      })
      assert.equal(response.status, 201)
      return (await response.json()) as {
        id: number
        slug: string
        view_key: string
        edit_key: string
      }
    }
    await run({
      base,
      adminCookie,
      store,
      upload,
      uploadVersion,
      createDirectory,
    })
  } finally {
    store.close()
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
}

test('a loose zip reports viewer archive and serves entries on demand', async () => {
  await withViewerServer(async harness => {
    let notes = Buffer.from('# Notes\n')
    let picture = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    let zip = makeStoredZip([
      { path: 'notes/index.md', data: notes },
      { path: 'notes/assets/pic.png', data: picture },
    ])
    let created = await harness.upload({
      filename: 'bundle.zip',
      mime: 'application/octet-stream',
      body: zip,
    })
    let response = await fetch(`${harness.base}/api/files/${created.slug}`, {
      headers: { cookie: harness.adminCookie },
    })
    assert.equal(response.status, 200)
    let file = (await response.json()) as {
      viewer: string
      entries?: unknown
      archive_error?: unknown
    }
    assert.equal(file.viewer, 'archive')
    assert.equal('entries' in file, false)
    assert.equal('archive_error' in file, false)

    let entriesUrl = `${harness.base}/api/files/${created.slug}/entries`
    let entriesResponse = await fetch(entriesUrl, {
      headers: { cookie: harness.adminCookie },
    })
    assert.equal(entriesResponse.status, 200)
    let payload = (await entriesResponse.json()) as {
      entries: { path: string; size: number; compressedSize: number }[]
    }
    assert.deepEqual(payload.entries, [
      { path: 'notes/index.md', size: notes.length, compressedSize: notes.length },
      { path: 'notes/assets/pic.png', size: picture.length, compressedSize: picture.length },
    ])

    assert.ok(created.view_key)
    let bearer = await fetch(entriesUrl, {
      headers: { authorization: `Bearer ${created.view_key}` },
    })
    assert.equal(bearer.status, 200)
    await bearer.arrayBuffer()

    let anonymous = await fetch(entriesUrl)
    assert.equal(anonymous.status, 401)
    await anonymous.arrayBuffer()
  })
})

test('a zip detected by mime type is archive and a directory member serves entries', async () => {
  await withViewerServer(async harness => {
    let zip = makeStoredZip([
      { path: 'readme.txt', data: Buffer.from('hello\n') },
    ])
    let directory = await harness.createDirectory('Zip Dir')
    let member = await harness.upload({
      filename: 'bundle.bin',
      mime: 'application/zip',
      body: zip,
      directory: directory.slug,
    })
    let memberResponse = await fetch(
      `${harness.base}/api/directories/${directory.slug}/files/${member.slug}`,
      { headers: { cookie: harness.adminCookie } },
    )
    assert.equal(memberResponse.status, 200)
    let memberJson = (await memberResponse.json()) as {
      viewer: string
      entries?: unknown
      archive_error?: unknown
    }
    assert.equal(memberJson.viewer, 'archive')
    assert.equal('entries' in memberJson, false)
    assert.equal('archive_error' in memberJson, false)

    let memberEntriesUrl = `${harness.base}/api/directories/${directory.slug}/files/${member.slug}/entries`
    let memberEntries = await fetch(memberEntriesUrl, {
      headers: { authorization: `Bearer ${directory.view_key}` },
    })
    assert.equal(memberEntries.status, 200)
    let memberPayload = (await memberEntries.json()) as {
      entries: { path: string; size: number }[]
    }
    assert.deepEqual(
      memberPayload.entries.map(entry => [entry.path, entry.size]),
      [['readme.txt', 6]],
    )

    let anonymous = await fetch(memberEntriesUrl)
    assert.equal(anonymous.status, 401)
    await anonymous.arrayBuffer()

    let xZip = await harness.upload({
      filename: 'x-zip-compressed.dat',
      mime: 'application/x-zip-compressed',
      body: zip,
    })
    let xZipFile = (await (
      await fetch(`${harness.base}/api/files/${xZip.slug}`, {
        headers: { cookie: harness.adminCookie },
      })
    ).json()) as { viewer: string; entries?: unknown }
    assert.equal(xZipFile.viewer, 'archive')
    assert.equal(xZipFile.entries, undefined)
    let xZipEntries = await fetch(
      `${harness.base}/api/files/${xZip.slug}/entries`,
      { headers: { cookie: harness.adminCookie } },
    )
    assert.equal(xZipEntries.status, 200)
    await xZipEntries.arrayBuffer()
  })
})

test('non-zip is download with no entries route and corrupt zip keeps viewer archive', async () => {
  await withViewerServer(async harness => {
    let binary = await harness.upload({
      filename: 'data.bin',
      mime: 'application/octet-stream',
      body: Buffer.from([0x00, 0x01, 0x02, 0x03]),
    })
    let binaryFile = (await (
      await fetch(`${harness.base}/api/files/${binary.slug}`, {
        headers: { cookie: harness.adminCookie },
      })
    ).json()) as { viewer: string; entries?: unknown }
    assert.equal(binaryFile.viewer, 'download')
    assert.equal(binaryFile.entries, undefined)
    let binaryEntries = await fetch(
      `${harness.base}/api/files/${binary.slug}/entries`,
      { headers: { cookie: harness.adminCookie } },
    )
    assert.equal(binaryEntries.status, 404)
    assert.match(
      ((await binaryEntries.json()) as { error: string }).error,
      /not a zip archive/i,
    )

    let corrupt = await harness.upload({
      filename: 'broken.zip',
      mime: 'application/zip',
      body: Buffer.from('not a zip'),
    })
    let corruptFile = (await (
      await fetch(`${harness.base}/api/files/${corrupt.slug}`, {
        headers: { cookie: harness.adminCookie },
      })
    ).json()) as {
      viewer: string
      entries?: unknown
      archive_error?: unknown
    }
    assert.equal(corruptFile.viewer, 'archive')
    assert.equal(corruptFile.entries, undefined)
    assert.equal('archive_error' in corruptFile, false)
    let corruptEntries = await fetch(
      `${harness.base}/api/files/${corrupt.slug}/entries`,
      { headers: { cookie: harness.adminCookie } },
    )
    assert.equal(corruptEntries.status, 422)
    let corruptError = (await corruptEntries.json()) as { error: string }
    assert.match(corruptError.error, /Could not read this zip:/)
    assert.match(corruptError.error, /not a zip archive/i)
  })
})

test('archive entries and downloads respect ?version for loose and member zips', async () => {
  await withViewerServer(async harness => {
    let oldBytes = Buffer.from('v1 old bytes\n')
    let newBytes = Buffer.from('v2 replacement bytes\n')
    let extraBytes = Buffer.from('v2 extra bytes\n')
    let zipV1 = makeStoredZip([{ path: 'dir/old.txt', data: oldBytes }])
    let zipV2 = makeStoredZip([
      { path: 'dir/old.txt', data: newBytes },
      { path: 'dir/new.txt', data: extraBytes },
    ])

    let loose = await harness.upload({
      filename: 'versioned.zip',
      mime: 'application/zip',
      body: zipV1,
    })
    let looseV2 = await harness.uploadVersion({
      id: loose.id,
      filename: 'versioned.zip',
      mime: 'application/zip',
      body: zipV2,
      expected: 1,
    })
    assert.equal(looseV2.version, 2)
    assert.equal(looseV2.viewer, 'archive')
    let looseEntries = async (query: string) =>
      fetch(`${harness.base}/api/files/${loose.slug}/entries${query}`, {
        headers: { cookie: harness.adminCookie },
      })
    let looseCurrent = await looseEntries('')
    assert.equal(looseCurrent.status, 200)
    assert.deepEqual(
      (
        (await looseCurrent.json()) as {
          entries: { path: string }[]
        }
      ).entries.map(entry => entry.path),
      ['dir/old.txt', 'dir/new.txt'],
    )
    let looseOld = await looseEntries('?version=1')
    assert.equal(looseOld.status, 200)
    assert.deepEqual(
      (
        (await looseOld.json()) as {
          entries: { path: string }[]
        }
      ).entries.map(entry => entry.path),
      ['dir/old.txt'],
    )
    let looseMissing = await looseEntries('?version=9')
    assert.equal(looseMissing.status, 404)
    assert.deepEqual(await looseMissing.json(), { error: 'Version not found' })
    let looseRaw = async (version: string) =>
      fetch(
        `${harness.base}/raw/${loose.slug}?version=${version}&entry=${encodeURIComponent('dir/old.txt')}`,
        { headers: { cookie: harness.adminCookie } },
      )
    let looseOldRaw = await looseRaw('1')
    assert.equal(looseOldRaw.status, 200)
    assert.deepEqual(Buffer.from(await looseOldRaw.arrayBuffer()), oldBytes)
    let looseCurrentRaw = await looseRaw('2')
    assert.equal(looseCurrentRaw.status, 200)
    assert.deepEqual(Buffer.from(await looseCurrentRaw.arrayBuffer()), newBytes)

    let directory = await harness.createDirectory('Versioned Members')
    let member = await harness.upload({
      filename: 'member.zip',
      mime: 'application/zip',
      body: zipV1,
      directory: directory.slug,
    })
    let memberV2 = await harness.uploadVersion({
      id: member.id,
      filename: 'member.zip',
      mime: 'application/zip',
      body: zipV2,
      expected: 1,
    })
    assert.equal(memberV2.version, 2)
    let memberAuth = {
      authorization: `Bearer ${directory.view_key}`,
    }
    let memberEntries = async (query: string) =>
      fetch(
        `${harness.base}/api/directories/${directory.slug}/files/${member.slug}/entries${query}`,
        { headers: memberAuth },
      )
    let memberCurrent = await memberEntries('')
    assert.equal(memberCurrent.status, 200)
    assert.deepEqual(
      (
        (await memberCurrent.json()) as {
          entries: { path: string }[]
        }
      ).entries.map(entry => entry.path),
      ['dir/old.txt', 'dir/new.txt'],
    )
    let memberOld = await memberEntries('?version=1')
    assert.equal(memberOld.status, 200)
    assert.deepEqual(
      (
        (await memberOld.json()) as {
          entries: { path: string }[]
        }
      ).entries.map(entry => entry.path),
      ['dir/old.txt'],
    )
    let memberMissing = await memberEntries('?version=9')
    assert.equal(memberMissing.status, 404)
    assert.deepEqual(await memberMissing.json(), { error: 'Version not found' })
    let memberRaw = async (version: string) =>
      fetch(
        `${harness.base}/d/${directory.slug}/raw/${member.slug}?version=${version}&entry=${encodeURIComponent('dir/old.txt')}`,
        { headers: memberAuth },
      )
    let memberOldRaw = await memberRaw('1')
    assert.equal(memberOldRaw.status, 200)
    assert.deepEqual(Buffer.from(await memberOldRaw.arrayBuffer()), oldBytes)
    let memberCurrentRaw = await memberRaw('2')
    assert.equal(memberCurrentRaw.status, 200)
    assert.deepEqual(Buffer.from(await memberCurrentRaw.arrayBuffer()), newBytes)
  })
})

test('a loose zip entry streams decompressed bytes and gates credentials and paths', async () => {
  await withViewerServer(async harness => {
    let notes = Buffer.from('# Notes\n\nSome notes.\n')
    let picture = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x10,
    ])
    let zip = makeStoredZip([
      { path: 'notes/index.md', data: notes },
      { path: 'notes/assets/pic.png', data: picture },
    ])
    let created = await harness.upload({
      filename: 'bundle.zip',
      mime: 'application/zip',
      body: zip,
    })
    assert.ok(created.view_key)
    let auth = { authorization: `Bearer ${created.view_key}` }

    let md = await fetch(
      `${harness.base}/raw/${created.slug}?entry=${encodeURIComponent('notes/index.md')}`,
      { headers: auth },
    )
    assert.equal(md.status, 200)
    assert.equal(md.headers.get('content-type'), 'text/markdown; charset=utf-8')
    assert.equal(md.headers.get('content-length'), String(notes.length))
    assert.equal(md.headers.get('accept-ranges'), null)
    assert.deepEqual(Buffer.from(await md.arrayBuffer()), notes)

    let png = await fetch(
      `${harness.base}/raw/${created.slug}?entry=${encodeURIComponent('notes/assets/pic.png')}`,
      { headers: auth },
    )
    assert.equal(png.status, 200)
    assert.equal(png.headers.get('content-type'), 'image/png')
    assert.equal(png.headers.get('content-length'), String(picture.length))
    assert.match(png.headers.get('content-disposition') ?? '', /^inline; filename\*=UTF-8''pic\.png$/)
    assert.deepEqual(Buffer.from(await png.arrayBuffer()), picture)

    let range = await fetch(
      `${harness.base}/raw/${created.slug}?entry=${encodeURIComponent('notes/index.md')}`,
      { headers: { ...auth, range: 'bytes=0-3' } },
    )
    assert.equal(range.status, 200)
    assert.equal(range.headers.get('content-range'), null)
    assert.deepEqual(Buffer.from(await range.arrayBuffer()), notes)

    for (let badEntry of [
      '../x',
      '/etc/passwd',
      'notes/../index.md',
      'notes/missing.md',
      '',
    ]) {
      let missing = await fetch(
        `${harness.base}/raw/${created.slug}?entry=${encodeURIComponent(badEntry)}`,
        { headers: auth },
      )
      assert.equal(missing.status, 404, badEntry)
      await missing.arrayBuffer()
    }

    let anonymous = await fetch(
      `${harness.base}/raw/${created.slug}?entry=${encodeURIComponent('notes/index.md')}`,
    )
    assert.equal(anonymous.status, 401)
    await anonymous.arrayBuffer()
  })
})

test('a directory member zip entry downloads through the directory raw route', async () => {
  await withViewerServer(async harness => {
    let notes = Buffer.from('directory member note\n')
    let picture = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03])
    let zip = makeStoredZip([
      { path: 'notes/index.md', data: notes },
      { path: 'notes/assets/pic.png', data: picture },
    ])
    let directory = await harness.createDirectory('Zip Members')
    let member = await harness.upload({
      filename: 'bundle.zip',
      mime: 'application/zip',
      body: zip,
      directory: directory.slug,
    })
    let auth = { authorization: `Bearer ${directory.view_key}` }
    let prefix = `${harness.base}/d/${directory.slug}/raw/${member.slug}`

    let md = await fetch(
      `${prefix}?entry=${encodeURIComponent('notes/index.md')}`,
      { headers: auth },
    )
    assert.equal(md.status, 200)
    assert.equal(md.headers.get('content-type'), 'text/markdown; charset=utf-8')
    assert.equal(md.headers.get('content-length'), String(notes.length))
    assert.deepEqual(Buffer.from(await md.arrayBuffer()), notes)

    let png = await fetch(
      `${prefix}?entry=${encodeURIComponent('notes/assets/pic.png')}`,
      { headers: auth },
    )
    assert.equal(png.status, 200)
    assert.equal(png.headers.get('content-type'), 'image/png')
    assert.equal(png.headers.get('content-length'), String(picture.length))
    assert.deepEqual(Buffer.from(await png.arrayBuffer()), picture)

    let missing = await fetch(
      `${prefix}?entry=${encodeURIComponent('notes/../secret')}`,
      { headers: auth },
    )
    assert.equal(missing.status, 404)
    await missing.arrayBuffer()

    let anonymous = await fetch(
      `${prefix}?entry=${encodeURIComponent('notes/index.md')}`,
    )
    assert.equal(anonymous.status, 401)
    await anonymous.arrayBuffer()

    let admin = await fetch(
      `${prefix}?entry=${encodeURIComponent('notes/index.md')}`,
      { headers: { cookie: harness.adminCookie } },
    )
    assert.equal(admin.status, 200)
    assert.deepEqual(Buffer.from(await admin.arrayBuffer()), notes)
  })
})
