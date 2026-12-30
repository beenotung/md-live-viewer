import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createShareServer, parseShareArgs } from '../../src/share/server.ts'
import { openStore } from '../../src/share/store.ts'

type StatsResponse = {
  files: number
  directories: number
  versions: number
  storage_bytes: number
  api_keys: {
    total: number
    active: number
    revoked: number
    expired: number
  } | null
  recent: {
    kind: 'file' | 'directory'
    name: string
    meta: string
    updated_at: string
    url: string
  }[]
  viewed_recent: {
    kind: 'file' | 'directory'
    name: string
    meta: string
    view_count: number
    last_viewed_at: string
    url: string
  }[]
  opened_recent: {
    id: number
    kind: 'file' | 'directory' | 'member'
    name: string
    url: string
    opened_at: string
  }[] | null
  opened_recent_total: number | null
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

test('GET /api/admin/stats sums scoped content and reports recent items', async () => {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-stats-'))
  let args = parseShareArgs(['--data-dir', dataDir, '--brand', 'Stats Test'])
  let secrets = {
    adminKey: 'a_stats_test_key_1234567890',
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

  try {
    let denied = await fetch(`${base}/api/admin/stats`)
    assert.equal(denied.status, 401)
    assert.deepEqual(await denied.json(), { error: 'Unauthorized' })

    let master = await login(base, secrets.adminKey)

    let alice = store.createApiKey({
      name: 'alice',
      key: 'a_alice_active_key_1234567890',
      now: '2026-12-30T09:00:00.000Z',
    })
    store.createApiKey({
      name: 'bob',
      key: 'a_bob_revoked_key_1234567890',
      now: '2026-12-30T09:00:00.000Z',
    })
    let bob = store.findApiKeyByKey('a_bob_revoked_key_1234567890')!
    store.revokeApiKey(bob.id, '2026-12-30T09:05:00.000Z')
    store.createApiKey({
      name: 'carol',
      key: 'a_carol_expired_key_1234567890',
      expires_at: '2026-12-01T00:00:00.000Z',
      now: '2026-12-30T09:00:00.000Z',
    })
    let aliceCookie = await login(base, alice.key)

    let emptyStats = await fetch(`${base}/api/admin/stats`, {
      headers: { cookie: master },
    })
    assert.equal(emptyStats.status, 200)
    assert.deepEqual(await emptyStats.json(), {
      files: 0,
      directories: 0,
      versions: 0,
      storage_bytes: 0,
      api_keys: { total: 3, active: 1, revoked: 1, expired: 1 },
      recent: [],
      viewed_recent: [],
      opened_recent: null,
      opened_recent_total: null,
    })

    let masterDoc = store.createFileWithVersion(
      {
        slug: 'master-doc',
        view_key: 'v_master_doc',
        edit_key: 'e_master_doc',
        now: '2026-12-30T10:00:00.000Z',
      },
      {
        filename: 'master-doc.md',
        size: 100,
        title: 'Master Doc',
        mime_type: 'text/markdown',
        now: '2026-12-30T10:00:00.000Z',
      },
    )
    store.insertVersion({
      file_id: masterDoc.file.id,
      expectedVersion: 1,
      version: {
        filename: 'master-doc.md',
        size: 250,
        title: 'Master Doc',
        mime_type: 'text/markdown',
        now: '2026-12-30T10:05:00.000Z',
      },
    })
    store.deleteVersion(masterDoc.file.id, 1, '2026-12-30T10:06:00.000Z')

    let docs = store.createDirectory({
      slug: 'docs',
      title: 'Master Docs',
      view_key: 'v_docs',
      edit_key: 'e_docs',
      now: '2026-12-30T11:00:00.000Z',
    })
    store.createFileWithVersion(
      {
        slug: 'doc-one',
        directory_id: docs.id,
        view_key: null,
        edit_key: null,
        now: '2026-12-30T11:10:00.000Z',
      },
      {
        filename: 'doc-one.md',
        size: 40,
        title: 'Doc One',
        mime_type: 'text/markdown',
        now: '2026-12-30T11:10:00.000Z',
      },
    )
    store.createFileWithVersion(
      {
        slug: 'doc-two',
        directory_id: docs.id,
        view_key: null,
        edit_key: null,
        now: '2026-12-30T11:20:00.000Z',
      },
      {
        filename: 'doc-two.md',
        size: 60,
        title: 'Doc Two',
        mime_type: 'text/markdown',
        now: '2026-12-30T11:20:00.000Z',
      },
    )
    store.updateDirectoryTitle(docs.id, 'Master Docs', '2026-12-30T11:25:00.000Z')

    store.createFileWithVersion(
      {
        slug: 'alice-doc',
        view_key: 'v_alice_doc',
        edit_key: 'e_alice_doc',
        owner_id: alice.id,
        now: '2026-12-30T12:00:00.000Z',
      },
      {
        filename: 'alice-doc.md',
        size: 500,
        title: 'Alice Doc',
        mime_type: 'text/markdown',
        now: '2026-12-30T12:00:00.000Z',
      },
    )
    let aliceDir = store.createDirectory({
      slug: 'alice-dir',
      title: 'Alice Dir',
      view_key: 'v_alice_dir',
      edit_key: 'e_alice_dir',
      owner_id: alice.id,
      now: '2026-12-30T12:10:00.000Z',
    })
    store.createFileWithVersion(
      {
        slug: 'alice-note',
        directory_id: aliceDir.id,
        view_key: null,
        edit_key: null,
        owner_id: alice.id,
        now: '2026-12-30T12:11:00.000Z',
      },
      {
        filename: 'alice-note.md',
        size: 30,
        title: 'Alice Note',
        mime_type: 'text/markdown',
        now: '2026-12-30T12:11:00.000Z',
      },
    )

    let gone = store.createFileWithVersion(
      {
        slug: 'gone',
        view_key: 'v_gone',
        edit_key: 'e_gone',
        now: '2026-12-30T12:30:00.000Z',
      },
      {
        filename: 'gone.md',
        size: 999,
        title: 'Gone',
        mime_type: 'text/markdown',
        now: '2026-12-30T12:30:00.000Z',
      },
    )
    store.softDeleteFile(gone.file.id, '2026-12-30T12:31:00.000Z')

    let masterResponse = await fetch(`${base}/api/admin/stats`, {
      headers: { cookie: master },
    })
    assert.equal(masterResponse.status, 200)
    let masterStats = (await masterResponse.json()) as StatsResponse
    assert.equal(masterStats.files, 5)
    assert.equal(masterStats.directories, 2)
    assert.equal(masterStats.versions, 5)
    assert.equal(masterStats.storage_bytes, 880)
    assert.deepEqual(masterStats.api_keys, {
      total: 3,
      active: 1,
      revoked: 1,
      expired: 1,
    })
    assert.deepEqual(
      masterStats.recent.map(item => [item.kind, item.name, item.meta, item.url]),
      [
        [
          'file',
          'Alice Note',
          '30 B · v1',
          '/d/alice-dir/alice-note',
        ],
        ['directory', 'Alice Dir', '1 file', `/admin/directories/${aliceDir.id}`],
        ['file', 'Alice Doc', '500 B · v1', '/f/alice-doc'],
        ['directory', 'Master Docs', '2 files', `/admin/directories/${docs.id}`],
        ['file', 'Doc Two', '60 B · v1', '/d/docs/doc-two'],
      ],
    )
    assert.ok(
      masterStats.recent.every(
        (item, index) =>
          index === 0 || masterStats.recent[index - 1].updated_at >= item.updated_at,
      ),
    )

    let aliceResponse = await fetch(`${base}/api/admin/stats`, {
      headers: { cookie: aliceCookie },
    })
    assert.equal(aliceResponse.status, 200)
    let aliceStats = (await aliceResponse.json()) as StatsResponse
    assert.equal(aliceStats.files, 2)
    assert.equal(aliceStats.directories, 1)
    assert.equal(aliceStats.versions, 2)
    assert.equal(aliceStats.storage_bytes, 530)
    assert.equal(aliceStats.api_keys, null)
    assert.deepEqual(
      aliceStats.recent.map(item => [item.kind, item.name, item.url]),
      [
        ['file', 'Alice Note', '/d/alice-dir/alice-note'],
        ['directory', 'Alice Dir', `/admin/directories/${aliceDir.id}`],
        ['file', 'Alice Doc', '/f/alice-doc'],
      ],
    )
    assert.deepEqual(masterStats.viewed_recent, [])
    assert.deepEqual(aliceStats.viewed_recent, [])
  } finally {
    store.close()
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('GET /api/admin/stats lists recently viewed items by last view with scoping and limit', async () => {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-stats-views-'))
  let args = parseShareArgs(['--data-dir', dataDir, '--brand', 'Stats Views Test'])
  let secrets = {
    adminKey: 'a_stats_views_test_key_1234567890',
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

  function addFile(options: {
    slug: string
    title: string
    owner_id?: number
    directory_id?: number | null
  }) {
    return store.createFileWithVersion(
      {
        slug: options.slug,
        directory_id: options.directory_id,
        owner_id: options.owner_id,
        view_key: null,
        edit_key: null,
        now: '2026-12-30T09:00:00.000Z',
      },
      {
        filename: `${options.slug}.md`,
        size: 100,
        title: options.title,
        mime_type: 'text/markdown',
        now: '2026-12-30T09:00:00.000Z',
      },
    ).file
  }

  try {
    let master = await login(base, secrets.adminKey)
    let alice = store.createApiKey({
      name: 'alice',
      key: 'a_alice_views_key_1234567890',
      now: '2026-12-30T09:00:00.000Z',
    })
    let aliceCookie = await login(base, alice.key)

    let masterDocs = store.createDirectory({
      slug: 'master-docs',
      title: 'Master Docs',
      view_key: 'v_master_docs',
      edit_key: 'e_master_docs',
      now: '2026-12-30T09:00:00.000Z',
    })
    let masterFiles = [
      addFile({ slug: 'm1', title: 'Master One' }),
      addFile({ slug: 'm2', title: 'Master Two' }),
      addFile({ slug: 'm3', title: 'Master Three', directory_id: masterDocs.id }),
      addFile({ slug: 'm4', title: 'Master Four' }),
      addFile({ slug: 'm5', title: 'Master Five' }),
    ]
    let unviewed = addFile({ slug: 'never', title: 'Never Viewed' })
    let deleted = addFile({ slug: 'deleted', title: 'Deleted After View' })

    store.recordFileView(masterFiles[0].id, '2026-12-30T10:01:00.000Z')
    store.recordDirectoryView(masterDocs.id, '2026-12-30T10:02:00.000Z')
    store.recordFileView(masterFiles[1].id, '2026-12-30T10:03:00.000Z')
    store.recordFileView(masterFiles[2].id, '2026-12-30T10:04:00.000Z')
    store.recordFileView(masterFiles[3].id, '2026-12-30T10:05:00.000Z')
    store.recordFileView(masterFiles[4].id, '2026-12-30T10:06:00.000Z')
    store.recordFileView(deleted.id, '2026-12-30T10:07:00.000Z')
    store.softDeleteFile(deleted.id, '2026-12-30T10:08:00.000Z')
    assert.equal(store.recordFileView(masterFiles[4].id, '2026-12-30T10:07:01.000Z'), true)

    let aliceDir = store.createDirectory({
      slug: 'alice-folder',
      title: 'Alice Folder',
      view_key: 'v_alice_folder',
      edit_key: 'e_alice_folder',
      owner_id: alice.id,
      now: '2026-12-30T09:00:00.000Z',
    })
    let aliceLoose = addFile({
      slug: 'alice-loose',
      title: 'Alice Loose',
      owner_id: alice.id,
    })
    let aliceMember = addFile({
      slug: 'alice-member',
      title: 'Alice Member',
      directory_id: aliceDir.id,
    })
    store.recordFileView(aliceLoose.id, '2026-12-30T11:00:00.000Z')
    store.recordDirectoryView(aliceDir.id, '2026-12-30T11:05:00.000Z')
    store.recordFileView(aliceMember.id, '2026-12-30T11:03:00.000Z')

    let masterResponse = await fetch(`${base}/api/admin/stats`, {
      headers: { cookie: master },
    })
    assert.equal(masterResponse.status, 200)
    let masterStats = (await masterResponse.json()) as StatsResponse
    // Newest five by last_viewed_at: aliceDir, aliceMember, aliceLoose,
    // master five (count 2), master four. Unviewed, deleted and older items drop.
    assert.deepEqual(
      masterStats.viewed_recent.map(item => [
        item.kind,
        item.name,
        item.meta,
        item.view_count,
        item.last_viewed_at,
        item.url,
      ]),
      [
        [
          'directory',
          'Alice Folder',
          '1 file',
          1,
          '2026-12-30T11:05:00.000Z',
          `/admin/directories/${aliceDir.id}`,
        ],
        [
          'file',
          'Alice Member',
          '100 B · v1',
          1,
          '2026-12-30T11:03:00.000Z',
          '/d/alice-folder/alice-member',
        ],
        [
          'file',
          'Alice Loose',
          '100 B · v1',
          1,
          '2026-12-30T11:00:00.000Z',
          '/f/alice-loose',
        ],
        [
          'file',
          'Master Five',
          '100 B · v1',
          2,
          '2026-12-30T10:07:01.000Z',
          '/f/m5',
        ],
        [
          'file',
          'Master Four',
          '100 B · v1',
          1,
          '2026-12-30T10:05:00.000Z',
          '/f/m4',
        ],
      ],
    )
    assert.equal(
      masterStats.viewed_recent.some(
        item => item.name === 'Never Viewed' || item.name === 'Deleted After View',
      ),
      false,
    )

    let aliceResponse = await fetch(`${base}/api/admin/stats`, {
      headers: { cookie: aliceCookie },
    })
    assert.equal(aliceResponse.status, 200)
    let aliceStats = (await aliceResponse.json()) as StatsResponse
    assert.equal(aliceStats.api_keys, null)
    assert.deepEqual(
      aliceStats.viewed_recent.map(item => [
        item.kind,
        item.name,
        item.view_count,
        item.last_viewed_at,
        item.url,
      ]),
      [
        [
          'directory',
          'Alice Folder',
          1,
          '2026-12-30T11:05:00.000Z',
          `/admin/directories/${aliceDir.id}`,
        ],
        [
          'file',
          'Alice Member',
          1,
          '2026-12-30T11:03:00.000Z',
          '/d/alice-folder/alice-member',
        ],
        [
          'file',
          'Alice Loose',
          1,
          '2026-12-30T11:00:00.000Z',
          '/f/alice-loose',
        ],
      ],
    )

    // An API-key session with no views of its own sees an empty list.
    let bob = store.createApiKey({
      name: 'bob',
      key: 'a_bob_views_key_1234567890',
      now: '2026-12-30T09:00:00.000Z',
    })
    let bobCookie = await login(base, bob.key)
    let bobResponse = await fetch(`${base}/api/admin/stats`, {
      headers: { cookie: bobCookie },
    })
    assert.equal(bobResponse.status, 200)
    let bobStats = (await bobResponse.json()) as StatsResponse
    assert.deepEqual(bobStats.viewed_recent, [])
    assert.equal(unviewed.view_count, 0)
  } finally {
    store.close()
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
