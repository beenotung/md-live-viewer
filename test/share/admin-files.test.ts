import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createShareServer, parseShareArgs } from '../../src/share/server.ts'
import { openStore } from '../../src/share/store.ts'

type AdminFileRow = {
  id: number
  slug: string
  directory_id: number | null
  directory_slug: string | null
  title: string
  filename: string
  mime_type: string
  viewer: string
  size: number
  version: number
  total_size: number
  version_count: number
  updated_at: string
  last_viewed_at: string | null
  view_count: number
  share_expires_at: string | null
  owner_id: number | null
  view_key: string | null
  edit_key: string | null
}

type AdminFilesPage = {
  files: AdminFileRow[]
  total: number
  limit: number
  offset: number
}

test('GET /api/admin/files pages, searches and clamps', async () => {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-admin-files-'))
  let options = parseShareArgs(['--data-dir', dataDir, '--brand', 'Paging'])
  let secrets = {
    adminKey: 'a_paging_key_1234567890',
    cookieSecret: 'test-cookie-secret',
  }
  let store = await openStore({ dbFile: ':memory:' })
  let now = '2026-12-27T00:00:00.000Z'
  for (let index = 0; index < 230; index++) {
    let key = String(index).padStart(3, '0')
    let slug = `bulk-${key}`
    store.createFileWithVersion(
      {
        slug,
        view_key: `v_${slug}`,
        edit_key: `e_${slug}`,
        now,
      },
      {
        filename: `${slug}.md`,
        size: 1,
        title: `Bulk Doc ${key}`,
        mime_type: 'text/markdown',
        now,
      },
    )
  }
  let seedLoose = (slug: string, filename: string, title: string) => {
    store.createFileWithVersion(
      { slug, view_key: `v_${slug}`, edit_key: `e_${slug}`, now },
      { filename, size: 1, title, mime_type: 'text/markdown', now },
    )
  }
  seedLoose('slugtoken-one', 'alpha.md', 'First Doc')
  seedLoose('other-two', 'filetoken-two.md', 'Second Doc')
  seedLoose('other-three', 'gamma.md', 'Titletoken three')

  let directory = store.createDirectory({
    slug: 'docs',
    title: 'Docs',
    view_key: 'v_docs',
    edit_key: 'e_docs',
    now,
  })
  store.createFileWithVersion(
    {
      slug: 'member-doc',
      directory_id: directory.id,
      view_key: null,
      edit_key: null,
      now,
    },
    {
      filename: 'member.md',
      size: 1,
      title: 'Member Doc',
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
    let getPage = async (query = ''): Promise<AdminFilesPage> => {
      let response = await fetch(`${base}/api/admin/files${query}`, {
        headers: { cookie },
      })
      assert.equal(response.status, 200, query)
      return (await response.json()) as AdminFilesPage
    }

    // no query params: first 50 rows and the full count, row shape unchanged
    let first = await getPage()
    assert.equal(first.limit, 50)
    assert.equal(first.offset, 0)
    assert.equal(first.total, 234)
    assert.equal(first.files.length, 50)
    assert.deepEqual(Object.keys(first.files[0]).sort(), [
      'directory_id',
      'directory_slug',
      'edit_key',
      'filename',
      'id',
      'last_viewed_at',
      'mime_type',
      'owner_id',
      'share_expires_at',
      'size',
      'slug',
      'title',
      'total_size',
      'updated_at',
      'version',
      'version_count',
      'view_count',
      'view_key',
      'viewer',
    ])

    // a page past the end is empty, but still reports the matching total
    let pastEnd = await getPage('?offset=9999')
    assert.equal(pastEnd.limit, 50)
    assert.equal(pastEnd.offset, 9999)
    assert.equal(pastEnd.total, 234)
    assert.deepEqual(pastEnd.files, [])

    // total does not depend on the requested page
    let start = await getPage('?q=bulk&limit=10')
    assert.equal(start.total, 230)
    assert.equal(start.files.length, 10)
    let middle = await getPage('?q=bulk&limit=10&offset=100')
    assert.equal(middle.total, 230)
    assert.equal(middle.files.length, 10)
    let rest = await getPage('?q=bulk&limit=10&offset=220')
    assert.equal(rest.total, 230)
    assert.equal(rest.files.length, 10)
    let beyond = await getPage('?q=bulk&limit=10&offset=230')
    assert.equal(beyond.total, 230)
    assert.deepEqual(beyond.files, [])

    // limit is capped at 200
    let clamped = await getPage('?limit=500')
    assert.equal(clamped.limit, 200)
    assert.equal(clamped.total, 234)
    assert.equal(clamped.files.length, 200)
    let max = await getPage('?limit=200')
    assert.equal(max.limit, 200)
    assert.equal(max.files.length, 200)

    // q matches slug, title and filename case-insensitively
    let bySlug = await getPage('?q=SLUGTOKEN')
    assert.equal(bySlug.total, 1)
    assert.deepEqual(bySlug.files.map(item => item.slug), ['slugtoken-one'])
    let byFilename = await getPage('?q=FiLeToKeN')
    assert.equal(byFilename.total, 1)
    assert.deepEqual(
      byFilename.files.map(item => item.filename),
      ['filetoken-two.md'],
    )
    let byTitle = await getPage('?q=TITLETOKEN')
    assert.equal(byTitle.total, 1)
    assert.deepEqual(byTitle.files.map(item => item.title), [
      'Titletoken three',
    ])

    // loose=1 restricts the listing to loose files, including the total
    let loose = await getPage('?loose=1')
    assert.equal(loose.total, 233)
    assert.ok(loose.files.every(item => item.directory_id === null))
    let memberSearch = await getPage('?q=member')
    assert.equal(memberSearch.total, 1)
    assert.equal(memberSearch.files[0].directory_slug, 'docs')
    assert.equal((await getPage('?loose=1&q=member')).total, 0)

    // invalid limit/offset are rejected with 400
    let invalidLimit = await fetch(`${base}/api/admin/files?limit=-1`, {
      headers: { cookie },
    })
    assert.equal(invalidLimit.status, 400)
    assert.deepEqual(await invalidLimit.json(), { error: 'Invalid limit' })
    for (let value of ['abc', '0', '1.5']) {
      let response = await fetch(`${base}/api/admin/files?limit=${value}`, {
        headers: { cookie },
      })
      assert.equal(response.status, 400, `limit=${value}`)
    }
    let invalidOffset = await fetch(`${base}/api/admin/files?offset=-1`, {
      headers: { cookie },
    })
    assert.equal(invalidOffset.status, 400)
    assert.deepEqual(await invalidOffset.json(), { error: 'Invalid offset' })
    for (let value of ['abc', '1.5']) {
      let response = await fetch(`${base}/api/admin/files?offset=${value}`, {
        headers: { cookie },
      })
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

test('GET /api/admin/files scopes directory_id with limit, offset and q', async () => {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-admin-dir-files-'))
  let options = parseShareArgs(['--data-dir', dataDir, '--brand', 'DirPaging'])
  let secrets = {
    adminKey: 'a_dir_files_key_1234567890',
    cookieSecret: 'test-cookie-secret',
  }
  let store = await openStore({ dbFile: ':memory:' })
  let now = '2026-12-27T00:00:00.000Z'
  let docs = store.createDirectory({
    slug: 'docs',
    title: 'Docs',
    view_key: 'v_docs',
    edit_key: 'e_docs',
    now,
  })
  let otherDir = store.createDirectory({
    slug: 'other',
    title: 'Other',
    view_key: 'v_other',
    edit_key: 'e_other',
    now,
  })
  let seed = (
    slug: string,
    directory_id: number | null,
    filename: string,
    title: string,
  ) => {
    store.createFileWithVersion(
      {
        slug,
        directory_id,
        view_key: directory_id === null ? `v_${slug}` : null,
        edit_key: directory_id === null ? `e_${slug}` : null,
        now,
      },
      {
        filename,
        size: 1,
        title,
        mime_type: 'text/markdown',
        now,
      },
    )
  }
  for (let index = 0; index < 13; index++) {
    let key = String(index).padStart(2, '0')
    let matching = index < 3
    seed(
      `doc-${key}`,
      docs.id,
      `doc-${key}.md`,
      matching ? `Target Doc ${key}` : `Other Doc ${key}`,
    )
  }
  seed('dir-outside', otherDir.id, 'target-outside.md', 'Target Outside')
  seed('loose-target', null, 'loose-target.md', 'Target Loose')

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
    let getPage = async (query: string): Promise<AdminFilesPage> => {
      let response = await fetch(`${base}/api/admin/files${query}`, {
        headers: { cookie },
      })
      assert.equal(response.status, 200, query)
      return (await response.json()) as AdminFilesPage
    }

    // total is scoped to the directory both with and without a filter
    let all = await getPage(`?directory_id=${docs.id}`)
    assert.equal(all.total, 13)
    assert.equal(all.files.length, 13)
    assert.ok(all.files.every(item => item.directory_id === docs.id))
    let allFiltered = await getPage(`?directory_id=${docs.id}&q=target`)
    assert.equal(allFiltered.total, 3)
    assert.equal(allFiltered.files.length, 3)
    assert.ok(allFiltered.files.every(item => item.directory_id === docs.id))
    assert.deepEqual(
      allFiltered.files.map(item => item.slug).sort(),
      ['doc-00', 'doc-01', 'doc-02'],
    )

    // limit, offset and q combine with directory_id
    let firstPage = await getPage(
      `?directory_id=${docs.id}&q=DOC&limit=5&offset=0`,
    )
    assert.equal(firstPage.limit, 5)
    assert.equal(firstPage.offset, 0)
    assert.equal(firstPage.total, 13)
    assert.equal(firstPage.files.length, 5)
    let secondPage = await getPage(
      `?directory_id=${docs.id}&q=DOC&limit=5&offset=5`,
    )
    assert.equal(secondPage.total, 13)
    assert.equal(secondPage.files.length, 5)
    assert.equal(secondPage.offset, 5)
    let thirdPage = await getPage(
      `?directory_id=${docs.id}&q=DOC&limit=5&offset=10`,
    )
    assert.equal(thirdPage.total, 13)
    assert.equal(thirdPage.files.length, 3)
    let seen = new Set(
      [...firstPage.files, ...secondPage.files, ...thirdPage.files].map(
        item => item.slug,
      ),
    )
    assert.equal(seen.size, 13)

    // paging a filtered directory keeps the filtered total
    let filteredSecond = await getPage(
      `?directory_id=${docs.id}&q=target&limit=2&offset=2`,
    )
    assert.equal(filteredSecond.total, 3)
    assert.equal(filteredSecond.files.length, 1)
    assert.equal(filteredSecond.files[0].slug, 'doc-02')
    let noMatch = await getPage(
      `?directory_id=${docs.id}&q=target&limit=2&offset=3`,
    )
    assert.equal(noMatch.total, 3)
    assert.deepEqual(noMatch.files, [])
    assert.equal(
      (await getPage(`?directory_id=${docs.id}&q=nomatch`)).total,
      0,
    )

    // the same filter without directory_id includes loose and other dirs
    let global = await getPage('?q=target&limit=50&offset=0')
    assert.equal(global.total, 5)
  } finally {
    store.close()
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
