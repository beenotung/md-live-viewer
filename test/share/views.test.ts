import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createShareServer, parseShareArgs } from '../../src/share/server.ts'
import { openStore } from '../../src/share/store.ts'
import type { Store } from '../../src/share/store.ts'

type Harness = {
  base: string
  store: Store
  close: () => Promise<void>
}

async function startServer(): Promise<Harness> {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-views-'))
  let args = parseShareArgs(['--data-dir', dataDir, '--brand', 'Views Test'])
  let secrets = {
    adminKey: 'a_views_test_key_1234567890',
    cookieSecret: 'test-cookie-secret',
  }
  let store = await openStore({ dbFile: path.join(dataDir, 'db.sqlite3') })
  let server = createShareServer(args, secrets, store)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  let address = server.address()
  if (!address || typeof address !== 'object') {
    throw new Error('server did not report a port')
  }
  let base = `http://127.0.0.1:${address.port}`
  return {
    base,
    store,
    close: async () => {
      store.close()
      await new Promise<void>(resolve => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
      fs.rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

async function login(base: string, key: string): Promise<string> {
  let response = await fetch(`${base}/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `key=${encodeURIComponent(key)}`,
    redirect: 'manual',
  })
  assert.equal(response.status, 302)
  return response.headers.get('set-cookie')!.split(';')[0]
}

async function viewCookie(base: string, key: string): Promise<string> {
  let response = await fetch(`${base}/api/view-key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `key=${encodeURIComponent(key)}`,
  })
  assert.equal(response.status, 200)
  return response.headers.get('set-cookie')!.split(';')[0]
}

type UploadedFile = {
  id: number
  slug: string
  view_key: string
  edit_key: string
}

async function uploadFile(
  base: string,
  cookie: string,
  input: { name: string; content: string; directory?: string },
): Promise<UploadedFile> {
  let headers: Record<string, string> = {
    cookie,
    'Content-Type': 'text/markdown',
    'X-Filename': input.name,
  }
  if (input.directory) headers['X-Directory'] = input.directory
  let response = await fetch(`${base}/api/admin/files`, {
    method: 'POST',
    headers,
    body: input.content,
  })
  assert.equal(response.status, 201)
  return (await response.json()) as UploadedFile
}

async function createDirectory(
  base: string,
  cookie: string,
  title: string,
): Promise<{ id: number; slug: string; view_key: string; edit_key: string }> {
  let response = await fetch(`${base}/api/admin/directories`, {
    method: 'POST',
    headers: { cookie, 'Content-Type': 'application/json' },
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

test('view tracking throttles repeated views to one per 60 seconds', async () => {
  let store = await openStore({ dbFile: ':memory:' })
  try {
    let created = store.createFileWithVersion(
      { slug: 'notes', view_key: 'v_notes', edit_key: 'e_notes', now: '2026-12-30T12:00:00.000Z' },
      {
        filename: 'notes.md',
        size: 5,
        title: 'Notes',
        mime_type: 'text/markdown',
        now: '2026-12-30T12:00:00.000Z',
      },
    )
    let directory = store.createDirectory({
      slug: 'docs',
      title: 'Docs',
      view_key: 'v_docs',
      edit_key: 'e_docs',
      now: '2026-12-30T12:00:00.000Z',
    })
    assert.equal(store.getFile(created.file.id)?.last_viewed_at, null)
    assert.equal(store.getFile(created.file.id)?.view_count, 0)
    assert.equal(store.getDirectory(directory.id)?.last_viewed_at, null)
    assert.equal(store.getDirectory(directory.id)?.view_count, 0)

    assert.equal(store.recordFileView(created.file.id, '2026-12-30T12:00:00.000Z'), true)
    assert.equal(store.getFile(created.file.id)?.view_count, 1)
    assert.equal(
      store.getFile(created.file.id)?.last_viewed_at,
      '2026-12-30T12:00:00.000Z',
    )
    assert.equal(store.recordFileView(created.file.id, '2026-12-30T12:00:59.000Z'), false)
    assert.equal(store.getFile(created.file.id)?.view_count, 1)
    assert.equal(
      store.getFile(created.file.id)?.last_viewed_at,
      '2026-12-30T12:00:00.000Z',
    )
    assert.equal(store.recordFileView(created.file.id, '2026-12-30T12:01:00.000Z'), true)
    assert.equal(store.getFile(created.file.id)?.view_count, 2)
    assert.equal(
      store.getFile(created.file.id)?.last_viewed_at,
      '2026-12-30T12:01:00.000Z',
    )

    assert.equal(
      store.recordDirectoryView(directory.id, '2026-12-30T12:00:00.000Z'),
      true,
    )
    assert.equal(store.getDirectory(directory.id)?.view_count, 1)
    assert.equal(
      store.recordDirectoryView(directory.id, '2026-12-30T12:00:30.000Z'),
      false,
    )
    assert.equal(store.getDirectory(directory.id)?.view_count, 1)
    assert.equal(
      store.recordDirectoryView(directory.id, '2026-12-30T12:01:01.000Z'),
      true,
    )
    assert.equal(store.getDirectory(directory.id)?.view_count, 2)
  } finally {
    store.close()
  }
})

test('a loose file counts only views that carry its view key', async () => {
  let harness = await startServer()
  try {
    let admin = await login(harness.base, 'a_views_test_key_1234567890')

    let viewed = await uploadFile(harness.base, admin, {
      name: 'viewed.md',
      content: '# Viewed\n',
    })
    let viewedCookie = await viewCookie(harness.base, viewed.view_key)
    let first = await fetch(`${harness.base}/api/files/viewed`, {
      headers: { cookie: viewedCookie },
    })
    assert.equal(first.status, 200)
    assert.equal(harness.store.getFile(viewed.id)?.view_count, 1)
    assert.ok(harness.store.getFile(viewed.id)?.last_viewed_at)

    // A reload inside the throttle window is not a second view.
    let reload = await fetch(`${harness.base}/api/files/viewed`, {
      headers: { cookie: viewedCookie },
    })
    assert.equal(reload.status, 200)
    assert.equal(harness.store.getFile(viewed.id)?.view_count, 1)

    let adminFile = await uploadFile(harness.base, admin, {
      name: 'admin.md',
      content: '# Admin\n',
    })
    let adminRead = await fetch(`${harness.base}/api/files/admin`, {
      headers: { cookie: admin },
    })
    assert.equal(adminRead.status, 200)
    assert.equal(harness.store.getFile(adminFile.id)?.view_count, 0)

    let editFile = await uploadFile(harness.base, admin, {
      name: 'edit.md',
      content: '# Edit\n',
    })
    let editCookie = await viewCookie(harness.base, editFile.edit_key)
    let editRead = await fetch(`${harness.base}/api/files/edit`, {
      headers: { cookie: editCookie },
    })
    assert.equal(editRead.status, 200)
    let editBearer = await fetch(`${harness.base}/api/files/edit`, {
      headers: { authorization: `Bearer ${editFile.edit_key}` },
    })
    assert.equal(editBearer.status, 200)
    assert.equal(harness.store.getFile(editFile.id)?.view_count, 0)

    let bearerFile = await uploadFile(harness.base, admin, {
      name: 'bearer.md',
      content: '# Bearer\n',
    })
    let bearerRead = await fetch(`${harness.base}/api/files/bearer`, {
      headers: { authorization: `Bearer ${bearerFile.view_key}` },
    })
    assert.equal(bearerRead.status, 200)
    assert.equal(harness.store.getFile(bearerFile.id)?.view_count, 1)

    let rawFile = await uploadFile(harness.base, admin, {
      name: 'raw.md',
      content: '# Raw\n',
    })
    let rawCookie = await viewCookie(harness.base, rawFile.view_key)
    let rawRead = await fetch(`${harness.base}/raw/raw`, {
      headers: { cookie: rawCookie },
    })
    assert.equal(rawRead.status, 200)
    let entriesRead = await fetch(`${harness.base}/api/files/raw/entries`, {
      headers: { cookie: rawCookie },
    })
    assert.equal(entriesRead.status, 404)
    assert.equal(harness.store.getFile(rawFile.id)?.view_count, 0)
    let jsonRead = await fetch(`${harness.base}/api/files/raw`, {
      headers: { cookie: rawCookie },
    })
    assert.equal(jsonRead.status, 200)
    assert.equal(harness.store.getFile(rawFile.id)?.view_count, 1)

    let rows = await fetch(`${harness.base}/api/admin/files`, {
      headers: { cookie: admin },
    })
    let page = (await rows.json()) as {
      files: {
        slug: string
        last_viewed_at: string | null
        view_count: number
      }[]
    }
    let viewedRow = page.files.find(row => row.slug === 'viewed')
    let adminRow = page.files.find(row => row.slug === 'admin')
    assert.equal(viewedRow?.view_count, 1)
    assert.ok(viewedRow?.last_viewed_at)
    assert.equal(adminRow?.view_count, 0)
    assert.equal(adminRow?.last_viewed_at, null)
  } finally {
    await harness.close()
  }
})

test('a directory counts only views that carry its view key, not member views', async () => {
  let harness = await startServer()
  try {
    let admin = await login(harness.base, 'a_views_test_key_1234567890')
    let docs = await createDirectory(harness.base, admin, 'Docs')
    let member = await uploadFile(harness.base, admin, {
      name: 'guide.md',
      content: '# Guide\n',
      directory: docs.slug,
    })
    let view = await viewCookie(harness.base, docs.view_key)
    let edit = await viewCookie(harness.base, docs.edit_key)

    let memberRead = await fetch(
      `${harness.base}/api/directories/docs/files/${member.slug}`,
      { headers: { cookie: view } },
    )
    assert.equal(memberRead.status, 200)
    assert.equal(harness.store.getDirectory(docs.id)?.view_count, 0)

    let adminRead = await fetch(`${harness.base}/api/directories/docs`, {
      headers: { cookie: admin },
    })
    assert.equal(adminRead.status, 200)
    let editRead = await fetch(`${harness.base}/api/directories/docs`, {
      headers: { cookie: edit },
    })
    assert.equal(editRead.status, 200)
    let editBearer = await fetch(`${harness.base}/api/directories/docs`, {
      headers: { authorization: `Bearer ${docs.edit_key}` },
    })
    assert.equal(editBearer.status, 200)
    assert.equal(harness.store.getDirectory(docs.id)?.view_count, 0)

    let viewRead = await fetch(`${harness.base}/api/directories/docs`, {
      headers: { cookie: view },
    })
    assert.equal(viewRead.status, 200)
    assert.equal(harness.store.getDirectory(docs.id)?.view_count, 1)
    assert.ok(harness.store.getDirectory(docs.id)?.last_viewed_at)
    let reload = await fetch(`${harness.base}/api/directories/docs`, {
      headers: { cookie: view },
    })
    assert.equal(reload.status, 200)
    assert.equal(harness.store.getDirectory(docs.id)?.view_count, 1)

    let other = await createDirectory(harness.base, admin, 'Other')
    let otherBearer = await fetch(`${harness.base}/api/directories/other`, {
      headers: { authorization: `Bearer ${other.view_key}` },
    })
    assert.equal(otherBearer.status, 200)
    assert.equal(harness.store.getDirectory(other.id)?.view_count, 1)

    let never = await createDirectory(harness.base, admin, 'Never')
    let list = await fetch(`${harness.base}/api/admin/directories`, {
      headers: { cookie: admin },
    })
    let page = (await list.json()) as {
      directories: {
        id: number
        last_viewed_at: string | null
        view_count: number
      }[]
    }
    let docsRow = page.directories.find(item => item.id === docs.id)
    let neverRow = page.directories.find(item => item.id === never.id)
    assert.equal(docsRow?.view_count, 1)
    assert.ok(docsRow?.last_viewed_at)
    assert.equal(neverRow?.view_count, 0)
    assert.equal(neverRow?.last_viewed_at, null)
  } finally {
    await harness.close()
  }
})
