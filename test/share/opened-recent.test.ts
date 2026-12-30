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
    assert.deepEqual((await emptyStats.json() as { opened_recent: unknown }).opened_recent, [])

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
    assert.equal(
      (await masterResponse.json() as { opened_recent: unknown }).opened_recent,
      null,
    )

    let aliceResponse = await fetch(`${harness.base}/api/admin/stats`, {
      headers: { cookie: aliceCookie },
    })
    assert.equal(aliceResponse.status, 200)
    let aliceBody = (await aliceResponse.json()) as {
      opened_recent: {
        kind: string
        name: string
        url: string
        opened_at: string
      }[]
    }
    assert.deepEqual(aliceBody.opened_recent, [
      {
        kind: 'file',
        name: 'Alice 6',
        url: '/f/a-6',
        opened_at: '2026-12-30T10:06:00.000Z',
      },
      {
        kind: 'file',
        name: 'Alice 5',
        url: '/f/a-5',
        opened_at: '2026-12-30T10:05:00.000Z',
      },
      {
        kind: 'file',
        name: 'Alice 4',
        url: '/f/a-4',
        opened_at: '2026-12-30T10:04:00.000Z',
      },
      {
        kind: 'member',
        name: 'Alice 3',
        url: '/d/docs/a-3',
        opened_at: '2026-12-30T10:03:00.000Z',
      },
      {
        kind: 'file',
        name: 'Alice 2',
        url: '/f/a-2',
        opened_at: '2026-12-30T10:02:00.000Z',
      },
    ])

    let bobResponse = await fetch(`${harness.base}/api/admin/stats`, {
      headers: { cookie: bobCookie },
    })
    assert.equal(bobResponse.status, 200)
    let bobBody = (await bobResponse.json()) as {
      opened_recent: {
        kind: string
        name: string
        url: string
        opened_at: string
      }[]
    }
    assert.deepEqual(bobBody.opened_recent, [
      {
        kind: 'directory',
        name: 'Bob Dir',
        url: '/d/b-dir',
        opened_at: '2026-12-30T11:01:00.000Z',
      },
      {
        kind: 'file',
        name: 'Bob 0',
        url: '/f/b-0',
        opened_at: '2026-12-30T11:00:00.000Z',
      },
    ])
  } finally {
    await harness.close()
  }
})
