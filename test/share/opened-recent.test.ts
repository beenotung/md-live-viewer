import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { blobPath } from '../../src/share/blob.ts'
import { createShareServer, parseShareArgs } from '../../src/share/server.ts'
import { openStore } from '../../src/share/store.ts'
import type { Store } from '../../src/share/store.ts'

type Harness = {
  base: string
  store: Store
  uploadsDir: string
  close: () => Promise<void>
}

async function startServer(): Promise<Harness> {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-opened-'))
  let args = parseShareArgs(['--data-dir', dataDir, '--brand', 'Opened Test'])
  let secrets = {
    adminKey: 'a_opened_test_key_1234567890',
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
  return {
    base: `http://127.0.0.1:${address.port}`,
    store,
    uploadsDir: path.join(dataDir, 'uploads'),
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

function writeBlob(
  uploadsDir: string,
  versionId: number,
  filename: string,
  content = '# doc\n',
) {
  let target = blobPath(uploadsDir, versionId, filename)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content)
}

function addLooseFile(
  harness: Harness,
  input: { slug: string; title: string; owner_id?: number },
) {
  let created = harness.store.createFileWithVersion(
    {
      slug: input.slug,
      view_key: `v_${input.slug}`,
      edit_key: `e_${input.slug}`,
      owner_id: input.owner_id,
      now: '2026-12-30T09:00:00.000Z',
    },
    {
      filename: `${input.slug}.md`,
      size: 20,
      title: input.title,
      mime_type: 'text/markdown',
      now: '2026-12-30T09:00:00.000Z',
    },
  )
  assert.ok(created.version)
  writeBlob(harness.uploadsDir, created.version.id, created.version.filename)
  return created
}

test('API-key sessions record opened share links with upsert and dedupe, keeping every distinct target; master and view-key opens record nothing', async () => {
  let harness = await startServer()
  try {
    let alice = harness.store.createApiKey({
      name: 'alice',
      key: 'a_alice_opened_key_1234567890',
      now: '2026-12-30T09:00:00.000Z',
    })
    let bob = harness.store.createApiKey({
      name: 'bob',
      key: 'a_bob_opened_key_1234567890',
      now: '2026-12-30T09:00:00.000Z',
    })
    let masterCookie = await login(harness.base, 'a_opened_test_key_1234567890')
    let aliceCookie = await login(harness.base, alice.key)
    let bobCookie = await login(harness.base, bob.key)

    let loose = addLooseFile(harness, {
      slug: 'loose',
      title: 'Loose Doc',
      owner_id: alice.id,
    })
    let directory = harness.store.createDirectory({
      slug: 'alice-dir',
      title: 'Alice Dir',
      view_key: 'v_alice_dir',
      edit_key: 'e_alice_dir',
      owner_id: alice.id,
      now: '2026-12-30T09:00:00.000Z',
    })
    let member = harness.store.createFileWithVersion(
      {
        slug: 'guide',
        directory_id: directory.id,
        view_key: null,
        edit_key: null,
        owner_id: alice.id,
        now: '2026-12-30T09:00:00.000Z',
      },
      {
        filename: 'guide.md',
        size: 20,
        title: 'Guide',
        mime_type: 'text/markdown',
        now: '2026-12-30T09:00:00.000Z',
      },
    )
    assert.ok(member.version)
    writeBlob(
      harness.uploadsDir,
      member.version.id,
      member.version.filename,
    )

    // A fresh API-key session has no opened history yet.
    let emptyStats = await fetch(`${harness.base}/api/admin/stats`, {
      headers: { cookie: aliceCookie },
    })
    assert.equal(emptyStats.status, 200)
    let emptyStatsBody = (await emptyStats.json()) as {
      opened_recent: unknown
      opened_recent_total: unknown
    }
    assert.deepEqual(emptyStatsBody.opened_recent, [])
    assert.equal(emptyStatsBody.opened_recent_total, 0)

    // Opening the share-page data with A's admin cookie records loose file,
    // directory and member targets.
    for (let url of [
      `/api/files/${loose.file.slug}`,
      `/api/directories/${directory.slug}`,
      `/api/directories/${directory.slug}/files/${member.file.slug}`,
    ]) {
      let response = await fetch(`${harness.base}${url}`, {
        headers: { cookie: aliceCookie },
      })
      assert.equal(response.status, 200, url)
    }
    assert.deepEqual(
      harness.store
        .openedRecent({ api_key_id: alice.id, limit: 10 })
        .map(row => [row.kind, row.slug, row.directory, row.name, row.url]),
      [
        ['member', 'guide', 'alice-dir', 'Guide', '/d/alice-dir/guide'],
        ['directory', 'alice-dir', '', 'Alice Dir', '/d/alice-dir'],
        ['file', 'loose', '', 'Loose Doc', '/f/loose'],
      ],
    )
    // Bob's history is separate.
    assert.deepEqual(
      harness.store.openedRecent({ api_key_id: bob.id, limit: 10 }),
      [],
    )

    // The admin directory page records a directory open for the API-key
    // session, and replaces the earlier /d URL for the same target.
    let adminDirPage = await fetch(
      `${harness.base}/admin/directories/${directory.id}`,
      { headers: { cookie: aliceCookie } },
    )
    assert.equal(adminDirPage.status, 200)
    let afterAdminOpen = harness.store.openedRecent({
      api_key_id: alice.id,
      limit: 10,
    })
    assert.equal(afterAdminOpen.length, 3)
    assert.deepEqual(
      afterAdminOpen.map(row => [row.kind, row.slug, row.name, row.url]),
      [
        [
          'directory',
          'alice-dir',
          'Alice Dir',
          `/admin/directories/${directory.id}`,
        ],
        ['member', 'guide', 'Guide', '/d/alice-dir/guide'],
        ['file', 'loose', 'Loose Doc', '/f/loose'],
      ],
    )

    // Reopening a target dedupes and bumps it back to the top.
    let previousTime = afterAdminOpen.find(row => row.slug === 'loose')!.opened_at
    let reopened = await fetch(`${harness.base}/api/files/${loose.file.slug}`, {
      headers: { cookie: aliceCookie },
    })
    assert.equal(reopened.status, 200)
    let afterReopen = harness.store.openedRecent({
      api_key_id: alice.id,
      limit: 10,
    })
    assert.equal(afterReopen.length, 3)
    assert.equal(afterReopen[0].slug, 'loose')
    assert.ok(afterReopen[0].opened_at >= previousTime)

    // Master sessions record nothing, even on the admin directory page and
    // share API routes.
    let snapshot = JSON.stringify(
      harness.store.openedRecent({ api_key_id: alice.id, limit: 10 }),
    )
    for (let url of [
      `/api/files/${loose.file.slug}`,
      `/api/directories/${directory.slug}`,
      `/api/directories/${directory.slug}/files/${member.file.slug}`,
      `/admin/directories/${directory.id}`,
    ]) {
      let response = await fetch(`${harness.base}${url}`, {
        headers: { cookie: masterCookie },
      })
      assert.equal(response.status, 200, url)
    }
    assert.equal(
      JSON.stringify(harness.store.openedRecent({ api_key_id: alice.id, limit: 10 })),
      snapshot,
    )
    assert.deepEqual(
      harness.store.openedRecent({ api_key_id: bob.id, limit: 10 }),
      [],
    )

    // Anonymous view-key requests through Bearer keys record nothing either.
    let viewFile = await fetch(`${harness.base}/api/files/${loose.file.slug}`, {
      headers: { authorization: `Bearer ${loose.file.view_key}` },
    })
    assert.equal(viewFile.status, 200)
    let viewDir = await fetch(`${harness.base}/api/directories/${directory.slug}`, {
      headers: { authorization: `Bearer ${directory.view_key}` },
    })
    assert.equal(viewDir.status, 200)
    assert.equal(
      JSON.stringify(harness.store.openedRecent({ api_key_id: alice.id, limit: 10 })),
      snapshot,
    )
    assert.deepEqual(
      harness.store.openedRecent({ api_key_id: bob.id, limit: 10 }),
      [],
    )

    // Every opened target is kept — there is no per-key cap.
    for (let index = 0; index < 25; index++) {
      let slug = `cap-${String(index).padStart(2, '0')}`
      addLooseFile(harness, {
        slug,
        title: `Cap ${index}`,
        owner_id: alice.id,
      })
      let response = await fetch(`${harness.base}/api/files/${slug}`, {
        headers: { cookie: aliceCookie },
      })
      assert.equal(response.status, 200, slug)
    }
    let kept = harness.store.openedRecent({
      api_key_id: alice.id,
      limit: 100,
    })
    assert.equal(kept.length, 28)
    assert.deepEqual(
      kept.slice(0, 25).map(row => row.slug),
      Array.from({ length: 25 }, (_, index) => `cap-${String(24 - index).padStart(2, '0')}`),
    )
    assert.deepEqual(
      kept
        .slice(25)
        .map(row => row.slug)
        .sort(),
      ['alice-dir', 'guide', 'loose'],
    )
    assert.deepEqual(
      harness.store.openedRecent({ api_key_id: bob.id, limit: 10 }),
      [],
    )

    // Soft-deleted files and directories leave their opened rows in place.
    let deletedFile = addLooseFile(harness, {
      slug: 'deleted-doc',
      title: 'Deleted Doc',
      owner_id: alice.id,
    })
    let deletedDir = harness.store.createDirectory({
      slug: 'deleted-dir',
      title: 'Deleted Dir',
      view_key: 'v_deleted_dir',
      edit_key: 'e_deleted_dir',
      owner_id: alice.id,
      now: '2026-12-30T09:00:00.000Z',
    })
    for (let url of [
      `/api/files/${deletedFile.file.slug}`,
      `/api/directories/${deletedDir.slug}`,
    ]) {
      let response = await fetch(`${harness.base}${url}`, {
        headers: { cookie: aliceCookie },
      })
      assert.equal(response.status, 200, url)
    }
    harness.store.softDeleteFile(deletedFile.file.id, '2026-12-30T12:00:00.000Z')
    harness.store.softDeleteDirectory(
      deletedDir.id,
      '2026-12-30T12:00:00.000Z',
    )
    let stats = await fetch(`${harness.base}/api/admin/stats`, {
      headers: { cookie: aliceCookie },
    })
    assert.equal(stats.status, 200)
    let statsBody = (await stats.json()) as {
      opened_recent: { kind: string; name: string; url: string }[]
    }
    assert.deepEqual(
      statsBody.opened_recent.slice(0, 2).map(item => [item.kind, item.name, item.url]),
      [
        ['directory', 'Deleted Dir', '/d/deleted-dir'],
        ['file', 'Deleted Doc', '/f/deleted-doc'],
      ],
    )
    assert.deepEqual(
      harness.store
        .openedRecent({ api_key_id: bob.id, limit: 10 })
        .map(row => row.slug),
      [],
    )
  } finally {
    await harness.close()
  }
})

test('GET /api/admin/stats reports opened_recent per API key (limit 5), newest first, and null for the master', async () => {
  let harness = await startServer()
  try {
    let alice = harness.store.createApiKey({
      name: 'alice',
      key: 'a_alice_stats_opened_key',
      now: '2026-12-30T09:00:00.000Z',
    })
    let bob = harness.store.createApiKey({
      name: 'bob',
      key: 'a_bob_stats_opened_key',
      now: '2026-12-30T09:00:00.000Z',
    })
    let masterCookie = await login(harness.base, 'a_opened_test_key_1234567890')
    let aliceCookie = await login(harness.base, alice.key)
    let bobCookie = await login(harness.base, bob.key)

    for (let index = 0; index < 7; index++) {
      harness.store.recordOpened({
        api_key_id: alice.id,
        kind: index === 3 ? 'member' : 'file',
        slug: `a-${index}`,
        directory: index === 3 ? 'docs' : undefined,
        name: `Alice ${index}`,
        url: index === 3 ? `/d/docs/a-${index}` : `/f/a-${index}`,
        now: `2026-12-30T10:0${index}:00.000Z`,
      })
    }
    harness.store.recordOpened({
      api_key_id: bob.id,
      kind: 'file',
      slug: 'b-0',
      name: 'Bob 0',
      url: '/f/b-0',
      now: '2026-12-30T11:00:00.000Z',
    })
    harness.store.recordOpened({
      api_key_id: bob.id,
      kind: 'directory',
      slug: 'b-dir',
      name: 'Bob Dir',
      url: '/d/b-dir',
      now: '2026-12-30T11:01:00.000Z',
    })

    let masterResponse = await fetch(`${harness.base}/api/admin/stats`, {
      headers: { cookie: masterCookie },
    })
    assert.equal(masterResponse.status, 200)
    let masterBody = (await masterResponse.json()) as {
      opened_recent: unknown
      opened_recent_total: unknown
    }
    assert.equal(masterBody.opened_recent, null)
    assert.equal(masterBody.opened_recent_total, null)

    let aliceResponse = await fetch(`${harness.base}/api/admin/stats`, {
      headers: { cookie: aliceCookie },
    })
    assert.equal(aliceResponse.status, 200)
    let aliceStored = harness.store.openedRecent({
      api_key_id: alice.id,
      limit: 5,
    })
    let aliceBody = (await aliceResponse.json()) as {
      opened_recent: {
        id: number
        kind: string
        name: string
        url: string
        opened_at: string
      }[]
      opened_recent_total: number
    }
    assert.equal(aliceBody.opened_recent_total, 7)
    assert.deepEqual(
      aliceBody.opened_recent.map(item => ({
        id: typeof item.id === 'number' && item.id > 0,
        kind: item.kind,
        name: item.name,
        url: item.url,
        opened_at: item.opened_at,
      })),
      [
        {
          id: true,
          kind: 'file',
          name: 'Alice 6',
          url: '/f/a-6',
          opened_at: '2026-12-30T10:06:00.000Z',
        },
        {
          id: true,
          kind: 'file',
          name: 'Alice 5',
          url: '/f/a-5',
          opened_at: '2026-12-30T10:05:00.000Z',
        },
        {
          id: true,
          kind: 'file',
          name: 'Alice 4',
          url: '/f/a-4',
          opened_at: '2026-12-30T10:04:00.000Z',
        },
        {
          id: true,
          kind: 'member',
          name: 'Alice 3',
          url: '/d/docs/a-3',
          opened_at: '2026-12-30T10:03:00.000Z',
        },
        {
          id: true,
          kind: 'file',
          name: 'Alice 2',
          url: '/f/a-2',
          opened_at: '2026-12-30T10:02:00.000Z',
        },
      ],
    )
    assert.deepEqual(
      aliceBody.opened_recent.map(item => item.id),
      aliceStored.map(row => row.id),
    )
    assert.equal(
      new Set(aliceBody.opened_recent.map(item => item.id)).size,
      5,
    )

    let bobResponse = await fetch(`${harness.base}/api/admin/stats`, {
      headers: { cookie: bobCookie },
    })
    assert.equal(bobResponse.status, 200)
    let bobStored = harness.store.openedRecent({
      api_key_id: bob.id,
      limit: 5,
    })
    let bobBody = (await bobResponse.json()) as {
      opened_recent: {
        id: number
        kind: string
        name: string
        url: string
        opened_at: string
      }[]
      opened_recent_total: number
    }
    assert.equal(bobBody.opened_recent_total, 2)
    assert.deepEqual(
      bobBody.opened_recent.map(item => ({
        id: typeof item.id === 'number' && item.id > 0,
        kind: item.kind,
        name: item.name,
        url: item.url,
        opened_at: item.opened_at,
      })),
      [
        {
          id: true,
          kind: 'directory',
          name: 'Bob Dir',
          url: '/d/b-dir',
          opened_at: '2026-12-30T11:01:00.000Z',
        },
        {
          id: true,
          kind: 'file',
          name: 'Bob 0',
          url: '/f/b-0',
          opened_at: '2026-12-30T11:00:00.000Z',
        },
      ],
    )
    assert.deepEqual(
      bobBody.opened_recent.map(item => item.id),
      bobStored.map(row => row.id),
    )
  } finally {
    await harness.close()
  }
})

test('DELETE /api/admin/opened-recent removes own rows or clears the key and rejects other callers', async () => {
  let harness = await startServer()
  try {
    let alice = harness.store.createApiKey({
      name: 'alice',
      key: 'a_alice_delete_opened_key',
      now: '2026-12-30T09:00:00.000Z',
    })
    let bob = harness.store.createApiKey({
      name: 'bob',
      key: 'a_bob_delete_opened_key',
      now: '2026-12-30T09:00:00.000Z',
    })
    let masterCookie = await login(harness.base, 'a_opened_test_key_1234567890')
    let aliceCookie = await login(harness.base, alice.key)
    let bobCookie = await login(harness.base, bob.key)

    for (let [api_key_id, slug] of [
      [alice.id, 'alice-a'],
      [alice.id, 'alice-b'],
      [alice.id, 'alice-c'],
      [bob.id, 'bob-a'],
      [bob.id, 'bob-b'],
    ] as const) {
      harness.store.recordOpened({
        api_key_id,
        kind: 'file',
        slug,
        name: slug,
        url: `/f/${slug}`,
        now: '2026-12-30T10:00:00.000Z',
      })
    }
    let aliceRows = harness.store.openedRecent({
      api_key_id: alice.id,
      limit: 10,
    })
    let bobRows = harness.store.openedRecent({ api_key_id: bob.id, limit: 10 })
    assert.equal(aliceRows.length, 3)
    assert.equal(bobRows.length, 2)

    // Unauthenticated calls answer 401 on both routes.
    let unauthDelete = await fetch(
      `${harness.base}/api/admin/opened-recent/${aliceRows[0].id}`,
      { method: 'DELETE' },
    )
    assert.equal(unauthDelete.status, 401)
    let unauthClear = await fetch(`${harness.base}/api/admin/opened-recent`, {
      method: 'DELETE',
    })
    assert.equal(unauthClear.status, 401)

    // The master has no opened list, so both routes answer 403.
    let masterDelete = await fetch(
      `${harness.base}/api/admin/opened-recent/${aliceRows[0].id}`,
      { method: 'DELETE', headers: { cookie: masterCookie } },
    )
    assert.equal(masterDelete.status, 403)
    let masterClear = await fetch(`${harness.base}/api/admin/opened-recent`, {
      method: 'DELETE',
      headers: { cookie: masterCookie },
    })
    assert.equal(masterClear.status, 403)

    // Another key cannot delete or clear Alice's rows.
    let foreignDelete = await fetch(
      `${harness.base}/api/admin/opened-recent/${aliceRows[0].id}`,
      { method: 'DELETE', headers: { cookie: bobCookie } },
    )
    assert.equal(foreignDelete.status, 404)
    assert.deepEqual(await foreignDelete.json(), {
      error: 'Opened link not found',
    })
    let bobClear = await fetch(`${harness.base}/api/admin/opened-recent`, {
      method: 'DELETE',
      headers: { cookie: bobCookie },
    })
    assert.equal(bobClear.status, 204)
    assert.equal(await bobClear.text(), '')
    assert.deepEqual(harness.store.openedRecent({ api_key_id: bob.id, limit: 10 }), [])
    assert.equal(
      harness.store.openedRecent({ api_key_id: alice.id, limit: 10 }).length,
      3,
    )

    // Unknown ids and wrong methods are rejected without touching rows.
    let unknownId = await fetch(`${harness.base}/api/admin/opened-recent/999999`, {
      method: 'DELETE',
      headers: { cookie: aliceCookie },
    })
    assert.equal(unknownId.status, 404)
    let wrongMethod = await fetch(
      `${harness.base}/api/admin/opened-recent/${aliceRows[0].id}`,
      { method: 'GET', headers: { cookie: aliceCookie } },
    )
    assert.equal(wrongMethod.status, 405)

    // Owner deletes one row; the other rows stay.
    let aliceDelete = await fetch(
      `${harness.base}/api/admin/opened-recent/${aliceRows[0].id}`,
      { method: 'DELETE', headers: { cookie: aliceCookie } },
    )
    assert.equal(aliceDelete.status, 204)
    assert.equal(await aliceDelete.text(), '')
    assert.deepEqual(
      harness.store
        .openedRecent({ api_key_id: alice.id, limit: 10 })
        .map(row => row.slug),
      ['alice-b', 'alice-a'],
    )
    assert.equal(
      harness.store.openedRecent({ api_key_id: bob.id, limit: 10 }).length,
      0,
    )

    // Deleting the same row again answers 404.
    let repeatDelete = await fetch(
      `${harness.base}/api/admin/opened-recent/${aliceRows[0].id}`,
      { method: 'DELETE', headers: { cookie: aliceCookie } },
    )
    assert.equal(repeatDelete.status, 404)

    // Clear all removes Alice's remaining rows only.
    harness.store.recordOpened({
      api_key_id: bob.id,
      kind: 'directory',
      slug: 'bob-dir',
      name: 'Bob Dir',
      url: '/d/bob-dir',
      now: '2026-12-30T10:05:00.000Z',
    })
    let aliceClear = await fetch(`${harness.base}/api/admin/opened-recent`, {
      method: 'DELETE',
      headers: { cookie: aliceCookie },
    })
    assert.equal(aliceClear.status, 204)
    assert.equal(await aliceClear.text(), '')
    assert.deepEqual(
      harness.store.openedRecent({ api_key_id: alice.id, limit: 10 }),
      [],
    )
    assert.deepEqual(
      harness.store
        .openedRecent({ api_key_id: bob.id, limit: 10 })
        .map(row => row.slug),
      ['bob-dir'],
    )
  } finally {
    await harness.close()
  }
})

test('GET /api/admin/opened-recent pages and filters only the caller key history', async () => {
  let harness = await startServer()
  try {
    let alice = harness.store.createApiKey({
      name: 'alice',
      key: 'a_alice_list_opened_key',
      now: '2026-12-30T09:00:00.000Z',
    })
    let bob = harness.store.createApiKey({
      name: 'bob',
      key: 'a_bob_list_opened_key',
      now: '2026-12-30T09:00:00.000Z',
    })
    let masterCookie = await login(harness.base, 'a_opened_test_key_1234567890')
    let aliceCookie = await login(harness.base, alice.key)
    let bobCookie = await login(harness.base, bob.key)

    for (let index = 0; index < 25; index++) {
      let minute = String(index).padStart(2, '0')
      harness.store.recordOpened({
        api_key_id: alice.id,
        kind: index === 3 ? 'member' : index === 7 ? 'directory' : 'file',
        slug: `row-${minute}`,
        directory: index === 3 ? 'docs' : undefined,
        name:
          index === 4 || index === 17 ? `Report ${index}` : `Alice ${index}`,
        url:
          index === 7
            ? '/d/docs'
            : index === 3
              ? '/d/docs/row-03'
              : `/f/row-${minute}`,
        now: `2026-12-30T10:${minute}:00.000Z`,
      })
    }
    harness.store.recordOpened({
      api_key_id: bob.id,
      kind: 'file',
      slug: 'bob-0',
      name: 'Bob 0',
      url: '/f/bob-0',
      now: '2026-12-30T11:00:00.000Z',
    })
    harness.store.recordOpened({
      api_key_id: bob.id,
      kind: 'file',
      slug: 'bob-1',
      name: 'Bob 1',
      url: '/f/bob-1',
      now: '2026-12-30T11:01:00.000Z',
    })

    type OpenedListPage = {
      entries: {
        id: number
        kind: string
        name: string
        url: string
        opened_at: string
      }[]
      total: number
      limit: number
      offset: number
    }
    async function getPage(
      query: string,
      cookie: string = aliceCookie,
    ): Promise<OpenedListPage> {
      let response = await fetch(
        `${harness.base}/api/admin/opened-recent${query}`,
        { headers: { cookie } },
      )
      assert.equal(response.status, 200, query)
      return (await response.json()) as OpenedListPage
    }
    let expectedNames = Array.from({ length: 25 }, (_, position) => {
      let index = 24 - position
      return index === 4 || index === 17 ? `Report ${index}` : `Alice ${index}`
    })

    assert.equal(
      (await fetch(`${harness.base}/api/admin/opened-recent`)).status,
      401,
    )
    let master = await fetch(`${harness.base}/api/admin/opened-recent`, {
      headers: { cookie: masterCookie },
    })
    assert.equal(master.status, 403)
    assert.deepEqual(await master.json(), {
      error: 'API key session required',
    })

    // Default page size is 50; all 25 rows are returned (no cap) newest first.
    let all = await getPage('')
    assert.equal(all.limit, 50)
    assert.equal(all.offset, 0)
    assert.equal(all.total, 25)
    assert.equal(all.entries.length, 25)
    assert.deepEqual(
      Object.keys(all.entries[0]).sort(),
      ['id', 'kind', 'name', 'opened_at', 'url'],
    )
    assert.deepEqual(
      all.entries.map(entry => entry.name),
      expectedNames,
    )
    assert.equal(new Set(all.entries.map(entry => entry.id)).size, 25)
    let member = all.entries.find(entry => entry.name === 'Alice 3')!
    assert.equal(member.kind, 'member')
    assert.equal(member.url, '/d/docs/row-03')
    let directory = all.entries.find(entry => entry.name === 'Alice 7')!
    assert.equal(directory.kind, 'directory')
    assert.equal(directory.url, '/d/docs')

    // Paging walks the whole list: 10 + 10 + 5 rows.
    let firstPage = await getPage('?limit=10&offset=0')
    assert.equal(firstPage.total, 25)
    assert.equal(firstPage.limit, 10)
    assert.equal(firstPage.offset, 0)
    assert.deepEqual(
      firstPage.entries.map(entry => entry.name),
      expectedNames.slice(0, 10),
    )
    let secondPage = await getPage('?limit=10&offset=10')
    assert.equal(secondPage.total, 25)
    assert.deepEqual(
      secondPage.entries.map(entry => entry.name),
      expectedNames.slice(10, 20),
    )
    let thirdPage = await getPage('?limit=10&offset=20')
    assert.equal(thirdPage.total, 25)
    assert.deepEqual(
      thirdPage.entries.map(entry => entry.name),
      expectedNames.slice(20, 25),
    )
    assert.deepEqual(
      [...firstPage.entries, ...secondPage.entries, ...thirdPage.entries].map(
        entry => entry.name,
      ),
      expectedNames,
    )
    let pastEnd = await getPage('?offset=30')
    assert.equal(pastEnd.total, 25)
    assert.deepEqual(pastEnd.entries, [])

    // limit clamps to 200.
    let clamped = await getPage('?limit=500')
    assert.equal(clamped.limit, 200)
    assert.equal(clamped.total, 25)
    assert.equal(clamped.entries.length, 25)

    // q matches name or url case-insensitively and total follows the filter.
    let byName = await getPage('?q=REPORT')
    assert.equal(byName.total, 2)
    assert.deepEqual(
      byName.entries.map(entry => entry.name),
      ['Report 17', 'Report 4'],
    )
    let byUrl = await getPage('?q=%2Fd%2Fdocs')
    assert.equal(byUrl.total, 2)
    assert.deepEqual(
      byUrl.entries.map(entry => entry.name),
      ['Alice 7', 'Alice 3'],
    )
    let pageFiltered = await getPage('?q=Alice&limit=10&offset=10')
    assert.equal(pageFiltered.total, 23)
    assert.equal(pageFiltered.entries.length, 10)
    let noMatch = await getPage('?q=does-not-exist')
    assert.equal(noMatch.total, 0)
    assert.deepEqual(noMatch.entries, [])

    // Only the caller's own rows are visible.
    let bobPage = await getPage('', bobCookie)
    assert.equal(bobPage.total, 2)
    assert.deepEqual(
      bobPage.entries.map(entry => entry.name),
      ['Bob 1', 'Bob 0'],
    )
    let aliceLookingForBob = await getPage('?q=Bob')
    assert.equal(aliceLookingForBob.total, 0)

    // Invalid limit/offset are rejected with 400.
    for (let value of ['-1', 'abc', '0', '1.5']) {
      let response = await fetch(
        `${harness.base}/api/admin/opened-recent?limit=${value}`,
        { headers: { cookie: aliceCookie } },
      )
      assert.equal(response.status, 400, `limit=${value}`)
      assert.deepEqual(await response.json(), { error: 'Invalid limit' })
    }
    for (let value of ['-1', 'abc', '1.5']) {
      let response = await fetch(
        `${harness.base}/api/admin/opened-recent?offset=${value}`,
        { headers: { cookie: aliceCookie } },
      )
      assert.equal(response.status, 400, `offset=${value}`)
      assert.deepEqual(await response.json(), { error: 'Invalid offset' })
    }
  } finally {
    await harness.close()
  }
})
