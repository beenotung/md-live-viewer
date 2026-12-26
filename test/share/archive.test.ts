import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { blobPath } from '../../src/share/blob.ts'
import { createShareServer, parseShareArgs } from '../../src/share/server.ts'
import { openStore } from '../../src/share/store.ts'
import type { Store } from '../../src/share/store.ts'

type ZipEntry = { name: string; data: Buffer }

type DirectoryInfo = {
  id: number
  slug: string
  view_key: string
  edit_key: string
}

type ArchiveHarness = {
  base: string
  adminCookie: string
  store: Store
  uploadsDir: string
  createDirectory: (title: string) => Promise<DirectoryInfo>
  upload: (
    dirSlug: string,
    filename: string,
    mime: string,
    body: BodyInit,
  ) => Promise<{ id: number; slug: string; version: number }>
  archive: (slug: string, key: string, init?: RequestInit) => Promise<Response>
  blobPathFor: (fileId: number) => string
}

function parseStoredZip(archive: Buffer): ZipEntry[] {
  let eocdSignature = Buffer.from([0x50, 0x4b, 0x05, 0x06])
  let eocdOffset = archive.lastIndexOf(eocdSignature)
  assert.ok(eocdOffset >= 0, 'EOCD signature is present')
  let entryCount = archive.readUInt16LE(eocdOffset + 10)
  let cursor = archive.readUInt32LE(eocdOffset + 16)
  let entries: ZipEntry[] = []
  for (let index = 0; index < entryCount; index++) {
    assert.equal(archive.readUInt32LE(cursor), 0x02014b50)
    let compressedSize = archive.readUInt32LE(cursor + 20)
    let nameLength = archive.readUInt16LE(cursor + 28)
    let extraLength = archive.readUInt16LE(cursor + 30)
    let commentLength = archive.readUInt16LE(cursor + 32)
    let localOffset = archive.readUInt32LE(cursor + 42)
    let name = archive
      .subarray(cursor + 46, cursor + 46 + nameLength)
      .toString('utf8')
    cursor += 46 + nameLength + extraLength + commentLength
    assert.equal(archive.readUInt32LE(localOffset), 0x04034b50)
    let localNameLength = archive.readUInt16LE(localOffset + 26)
    let localExtraLength = archive.readUInt16LE(localOffset + 28)
    let dataStart = localOffset + 30 + localNameLength + localExtraLength
    entries.push({
      name,
      data: Buffer.from(archive.subarray(dataStart, dataStart + compressedSize)),
    })
  }
  return entries
}

test('directory archive zips the live members and gates on directory credentials', async () => {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-archive-'))
  let options = parseShareArgs(['--data-dir', dataDir, '--brand', 'Archive'])
  let secrets = {
    adminKey: 'a_archive_test_key_1234567890',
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

    let createDirectory = async (title: string) => {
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
    let directory = await createDirectory('Archive Test')
    assert.equal(directory.slug, 'archive-test')
    let emptyDirectory = await createDirectory('Empty Dir')
    assert.equal(emptyDirectory.slug, 'empty-dir')

    let upload = async (
      dirSlug: string,
      filename: string,
      mime: string,
      body: BodyInit,
    ) => {
      let response = await fetch(`${base}/api/admin/files`, {
        method: 'POST',
        headers: {
          cookie: adminCookie,
          'Content-Type': mime,
          'X-Filename': encodeURIComponent(filename),
          'X-Directory': dirSlug,
        },
        body,
      })
      assert.equal(response.status, 201)
      return (await response.json()) as { id: number; slug: string }
    }

    await upload('archive-test', 'guide.md', 'text/markdown', '# Guide\n')
    await upload('archive-test', 'notes.txt', 'text/plain', 'hello\n')
    let picture = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x0a, 0x0d])
    await upload('archive-test', 'pic.png', 'image/png', picture)

    let versioned = await upload(
      'archive-test',
      'versioned.md',
      'text/markdown',
      'live-version\n',
    )
    let newVersion = await fetch(
      `${base}/api/admin/files/${versioned.id}/versions`,
      {
        method: 'POST',
        headers: {
          cookie: adminCookie,
          'Content-Type': 'text/markdown',
          'X-Filename': encodeURIComponent('versioned.md'),
          'X-Expected-Version': '1',
        },
        body: 'deleted-version\n',
      },
    )
    assert.equal(newVersion.status, 200)
    let deleteVersion = await fetch(
      `${base}/api/admin/files/${versioned.id}/versions/2`,
      { method: 'DELETE', headers: { cookie: adminCookie } },
    )
    assert.equal(deleteVersion.status, 204)

    let gone = await upload('archive-test', 'gone.md', 'text/markdown', '# Gone\n')
    let deleteFile = await fetch(`${base}/api/admin/files/${gone.id}`, {
      method: 'DELETE',
      headers: { cookie: adminCookie },
    })
    assert.equal(deleteFile.status, 204)

    let redeem = async (slug: string, key: string) => {
      let response = await fetch(
        `${base}/d/${slug}?key=${encodeURIComponent(key)}`,
        { redirect: 'manual' },
      )
      assert.equal(response.status, 200)
      return (response.headers.get('set-cookie') ?? '').split(';')[0]
    }
    let directoryCookie = await redeem(directory.slug, directory.view_key)
    let directoryShell = await fetch(
      `${base}/d/archive-test?key=${encodeURIComponent(directory.view_key)}`,
    )
    assert.match(await directoryShell.text(), /id="archiveLink"/)
    let adminDirectoryPage = await fetch(
      `${base}/admin/directories/${directory.id}`,
      { headers: { cookie: adminCookie } },
    )
    assert.match(await adminDirectoryPage.text(), /\/archive/)

    let archive = await fetch(`${base}/d/archive-test/archive`, {
      headers: { cookie: directoryCookie },
    })
    assert.equal(archive.status, 200)
    assert.equal(archive.headers.get('content-type'), 'application/zip')
    assert.equal(
      archive.headers.get('content-disposition'),
      'attachment; filename="archive-test.zip"',
    )
    assert.equal(archive.headers.get('cache-control'), 'no-store')
    assert.equal(archive.headers.get('accept-ranges'), null)

    let entries = parseStoredZip(Buffer.from(await archive.arrayBuffer()))
    let byName = new Map(entries.map(entry => [entry.name, entry.data]))
    assert.deepEqual(
      entries.map(entry => entry.name).sort(),
      ['guide.md', 'notes.txt', 'pic.png', 'versioned.md'],
    )
    assert.equal(byName.get('guide.md')?.toString('utf8'), '# Guide\n')
    assert.equal(byName.get('notes.txt')?.toString('utf8'), 'hello\n')
    assert.deepEqual(byName.get('pic.png'), picture)
    assert.equal(byName.get('versioned.md')?.toString('utf8'), 'live-version\n')
    assert.ok(
      entries.every(entry => !entry.data.includes(Buffer.from('deleted-version'))),
      'deleted version bytes must not be archived',
    )

    // Auth: no key 401, wrong key 404, each directory credential kind works.
    let archiveStatus = async (
      url: string,
      headers: Record<string, string> = {},
    ) => {
      let response = await fetch(url, { headers })
      await response.arrayBuffer()
      return response.status
    }
    assert.equal(await archiveStatus(`${base}/d/archive-test/archive`), 401)
    assert.equal(
      await archiveStatus(
        `${base}/d/archive-test/archive?key=${encodeURIComponent('v_not_a_real_key_123')}`,
      ),
      404,
    )
    assert.equal(
      await archiveStatus(
        `${base}/d/archive-test/archive?key=${encodeURIComponent(directory.view_key)}`,
      ),
      200,
    )
    assert.equal(
      await archiveStatus(
        `${base}/d/archive-test/archive?key=${encodeURIComponent(directory.edit_key)}`,
      ),
      200,
    )
    assert.equal(
      await archiveStatus(
        `${base}/d/archive-test/archive?key=${encodeURIComponent(emptyDirectory.view_key)}`,
      ),
      404,
    )
    assert.equal(
      await archiveStatus(`${base}/d/archive-test/archive`, {
        authorization: `Bearer ${directory.view_key}`,
      }),
      200,
    )
    assert.equal(
      await archiveStatus(`${base}/d/archive-test/archive`, {
        authorization: `Bearer ${directory.edit_key}`,
      }),
      200,
    )
    assert.equal(
      await archiveStatus(`${base}/d/archive-test/archive`, {
        authorization: 'Bearer v_another_wrong_key_123',
      }),
      401,
    )
    assert.equal(
      await archiveStatus(`${base}/d/archive-test/archive`, {
        cookie: adminCookie,
      }),
      200,
    )

    // An empty directory returns a valid 22-byte empty zip.
    let emptyCookie = await redeem(emptyDirectory.slug, emptyDirectory.view_key)
    let emptyArchive = await fetch(`${base}/d/empty-dir/archive`, {
      headers: { cookie: emptyCookie },
    })
    assert.equal(emptyArchive.status, 200)
    assert.equal(emptyArchive.headers.get('content-type'), 'application/zip')
    assert.equal(
      emptyArchive.headers.get('content-disposition'),
      'attachment; filename="empty-dir.zip"',
    )
    let emptyBytes = Buffer.from(await emptyArchive.arrayBuffer())
    assert.equal(emptyBytes.length, 22)
    assert.equal(emptyBytes.readUInt32LE(0), 0x06054b50)
    assert.deepEqual(parseStoredZip(emptyBytes), [])
  } finally {
    store.close()
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

async function withArchiveServer(
  run: (harness: ArchiveHarness) => Promise<void>,
): Promise<void> {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-archive-'))
  let options = parseShareArgs(['--data-dir', dataDir, '--brand', 'Archive'])
  let secrets = {
    adminKey: 'a_archive_test_key_1234567890',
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
  let uploadsDir = path.join(dataDir, 'uploads')
  try {
    let login = await fetch(`${base}/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `key=${encodeURIComponent(secrets.adminKey)}`,
      redirect: 'manual',
    })
    let adminCookie = (login.headers.get('set-cookie') ?? '').split(';')[0]
    let createDirectory = async (title: string) => {
      let response = await fetch(`${base}/api/admin/directories`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', cookie: adminCookie },
        body: JSON.stringify({ title }),
      })
      assert.equal(response.status, 201)
      return (await response.json()) as DirectoryInfo
    }
    let upload = async (
      dirSlug: string,
      filename: string,
      mime: string,
      body: BodyInit,
    ) => {
      let response = await fetch(`${base}/api/admin/files`, {
        method: 'POST',
        headers: {
          cookie: adminCookie,
          'Content-Type': mime,
          'X-Filename': encodeURIComponent(filename),
          'X-Directory': dirSlug,
        },
        body,
      })
      assert.equal(response.status, 201)
      return (await response.json()) as {
        id: number
        slug: string
        version: number
      }
    }
    let archive = (slug: string, key: string, init: RequestInit = {}) =>
      fetch(
        `${base}/d/${slug}/archive?key=${encodeURIComponent(key)}`,
        init,
      )
    let blobPathFor = (fileId: number) => {
      let version = store.getCurrentVersion(fileId)
      if (!version) throw new Error(`file ${fileId} has no current version`)
      return blobPath(uploadsDir, version.id, version.filename)
    }
    await run({
      base,
      adminCookie,
      store,
      uploadsDir,
      createDirectory,
      upload,
      archive,
      blobPathFor,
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

test('archive entry names cannot escape the extraction folder', async () => {
  await withArchiveServer(async ({ createDirectory, upload, archive }) => {
    let directory = await createDirectory('Traversal Names')
    let names = [
      '../../evil.md',
      'sub/dir/file.md',
      'a\\b.md',
      '/etc/passwd.md',
      'nul\0ctrl\x07.md',
    ]
    for (let name of names) {
      await upload(directory.slug, name, 'text/plain', `body of ${name}`)
    }
    let response = await archive(directory.slug, directory.view_key)
    assert.equal(response.status, 200)
    let entries = parseStoredZip(Buffer.from(await response.arrayBuffer()))
    assert.deepEqual(
      entries.map(entry => entry.name).sort(),
      ['b.md', 'evil.md', 'file.md', 'nulctrl.md', 'passwd.md'],
    )
    for (let entry of entries) {
      assert.doesNotMatch(entry.name, /[\\/\u0000-\u001f\u007f]/)
      assert.notEqual(entry.name, '.')
      assert.notEqual(entry.name, '..')
    }
  })
})

test('archive falls back to the member slug when no safe filename remains', async () => {
  await withArchiveServer(
    async ({ createDirectory, upload, archive }) => {
      let directory = await createDirectory('Fallback Names')
      let created = await upload(directory.slug, '..', 'text/plain', 'body')
      let response = await archive(directory.slug, directory.view_key)
      assert.equal(response.status, 200)
      let entries = parseStoredZip(Buffer.from(await response.arrayBuffer()))
      assert.equal(entries.length, 1)
      assert.equal(entries[0].name, created.slug)
      assert.equal(entries[0].data.toString(), 'body')
    },
  )
})

test('archive rejects when a member blob is missing', async () => {
  await withArchiveServer(
    async ({ createDirectory, upload, archive, blobPathFor }) => {
      let directory = await createDirectory('Missing Blob')
      let created = await upload(
        directory.slug,
        'gone.txt',
        'text/plain',
        'hello\n',
      )
      fs.unlinkSync(blobPathFor(created.id))
      let response = await archive(directory.slug, directory.view_key)
      assert.equal(response.status, 500)
      assert.match(await response.text(), /missing/i)
    },
  )
})

test('two members with the same filename get distinct entries', async () => {
  await withArchiveServer(
    async ({ createDirectory, upload, archive }) => {
      let directory = await createDirectory('Duplicate Names')
      await upload(directory.slug, 'index.md', 'text/markdown', 'first\n')
      await upload(directory.slug, 'index.md', 'text/markdown', 'second\n')
      let response = await archive(directory.slug, directory.view_key)
      assert.equal(response.status, 200)
      let entries = parseStoredZip(Buffer.from(await response.arrayBuffer()))
      assert.deepEqual(
        entries.map(entry => entry.name).sort(),
        ['index (2).md', 'index.md'],
      )
      assert.deepEqual(
        entries.map(entry => entry.data.toString()).sort(),
        ['first\n', 'second\n'],
      )
    },
  )
})
