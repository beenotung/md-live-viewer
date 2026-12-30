import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createShareServer, parseShareArgs } from '../../src/share/server.ts'
import { openStore } from '../../src/share/store.ts'

type AdminDirectoryRow = {
  id: number
  slug: string
  title: string
  url: string
  share_url: string
  view_key: string
  edit_key: string
  owner_id: number | null
  updated_at: string
  last_viewed_at: string | null
  view_count: number
  file_count: number
}

type AdminDirectoriesPage = {
  directories: AdminDirectoryRow[]
  total: number
  limit: number
  offset: number
}

test('GET /api/admin/directories pages, searches and clamps', async () => {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-admin-dirs-'))
  let options = parseShareArgs(['--data-dir', dataDir, '--brand', 'DirPaging'])
  let secrets = {
    adminKey: 'a_dir_paging_key_1234567890',
    cookieSecret: 'test-cookie-secret',
  }
  let store = await openStore({ dbFile: ':memory:' })
  let now = '2026-12-27T00:00:00.000Z'
  for (let index = 0; index < 230; index++) {
    let key = String(index).padStart(3, '0')
    let slug = `bulk-${key}`
    store.createDirectory({
      slug,
      title: `Bulk Dir ${key}`,
      view_key: `v_${slug}`,
      edit_key: `e_${slug}`,
      now,
    })
  }
  let slugMatch = store.createDirectory({
    slug: 'slugtoken-one',
    title: 'First Folder',
    view_key: 'v_slugtoken-one',
    edit_key: 'e_slugtoken-one',
    now,
  })
  store.createDirectory({
    slug: 'other-two',
    title: 'Titletoken Two',
    view_key: 'v_other-two',
    edit_key: 'e_other-two',
    now,
  })
  store.createDirectory({
    slug: 'other-three',
    title: 'Third Folder',
    view_key: 'v_other-three',
    edit_key: 'e_other-three',
    now,
  })
  store.createFileWithVersion(
    {
      slug: 'member',
      directory_id: slugMatch.id,
      view_key: null,
      edit_key: null,
      now,
    },
    {
      filename: 'member.md',
      size: 1,
      title: 'Member',
      mime_type: 'text/markdown',
      now,
    },
  )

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
    let cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]
    let getPage = async (
      query = '',
    ): Promise<AdminDirectoriesPage> => {
      let response = await fetch(`${base}/api/admin/directories${query}`, {
        headers: { cookie },
      })
      assert.equal(response.status, 200, query)
      return (await response.json()) as AdminDirectoriesPage
    }

    // no query params: first 50 rows, full count, row shape unchanged
    let first = await getPage()
    assert.equal(first.limit, 50)
    assert.equal(first.offset, 0)
    assert.equal(first.total, 233)
    assert.equal(first.directories.length, 50)
    assert.deepEqual(
      Object.keys(first.directories[0]).sort(),
      [
        'edit_key',
        'file_count',
        'id',
        'last_viewed_at',
        'owner_id',
        'share_url',
        'slug',
        'title',
        'updated_at',
        'url',
        'view_count',
        'view_key',
      ],
    )

    // a page past the end is empty, but still reports the matching total
    let pastEnd = await getPage('?offset=9999')
    assert.equal(pastEnd.limit, 50)
    assert.equal(pastEnd.offset, 9999)
    assert.equal(pastEnd.total, 233)
    assert.deepEqual(pastEnd.directories, [])

    // total does not depend on the requested page
    let start = await getPage('?q=bulk&limit=10')
    assert.equal(start.total, 230)
    assert.equal(start.directories.length, 10)
    let middle = await getPage('?q=bulk&limit=10&offset=100')
    assert.equal(middle.total, 230)
    assert.equal(middle.directories.length, 10)
    let rest = await getPage('?q=bulk&limit=10&offset=220')
    assert.equal(rest.total, 230)
    assert.equal(rest.directories.length, 10)
    let beyond = await getPage('?q=bulk&limit=10&offset=230')
    assert.equal(beyond.total, 230)
    assert.deepEqual(beyond.directories, [])

    // limit is capped at 200
    let clamped = await getPage('?limit=500')
    assert.equal(clamped.limit, 200)
    assert.equal(clamped.total, 233)
    assert.equal(clamped.directories.length, 200)
    let max = await getPage('?limit=200')
    assert.equal(max.limit, 200)
    assert.equal(max.directories.length, 200)

    // q matches title and slug case-insensitively, and file_count stays intact
    let bySlug = await getPage('?q=SLUGTOKEN')
    assert.equal(bySlug.total, 1)
    assert.equal(bySlug.directories[0].slug, 'slugtoken-one')
    assert.equal(bySlug.directories[0].file_count, 1)
    assert.equal(
      bySlug.directories[0].share_url,
      `/d/slugtoken-one?key=${encodeURIComponent('v_slugtoken-one')}`,
    )
    let byTitle = await getPage('?q=TITLETOKEN')
    assert.equal(byTitle.total, 1)
    assert.equal(byTitle.directories[0].title, 'Titletoken Two')
    let byFolder = await getPage('?q=FOLDER')
    assert.equal(byFolder.total, 2)
    assert.deepEqual(
      byFolder.directories.map(item => item.title).sort(),
      ['First Folder', 'Third Folder'],
    )

    // invalid limit/offset are rejected with the files endpoint's messages
    let invalidLimit = await fetch(
      `${base}/api/admin/directories?limit=-1`,
      { headers: { cookie } },
    )
    assert.equal(invalidLimit.status, 400)
    assert.deepEqual(await invalidLimit.json(), { error: 'Invalid limit' })
    for (let value of ['abc', '0', '1.5']) {
      let response = await fetch(
        `${base}/api/admin/directories?limit=${value}`,
        { headers: { cookie } },
      )
      assert.equal(response.status, 400, `limit=${value}`)
    }
    let invalidOffset = await fetch(
      `${base}/api/admin/directories?offset=-1`,
      { headers: { cookie } },
    )
    assert.equal(invalidOffset.status, 400)
    assert.deepEqual(await invalidOffset.json(), { error: 'Invalid offset' })
    for (let value of ['abc', '1.5']) {
      let response = await fetch(
        `${base}/api/admin/directories?offset=${value}`,
        { headers: { cookie } },
      )
      assert.equal(response.status, 400, `offset=${value}`)
    }
  } finally {
    store.close()
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
