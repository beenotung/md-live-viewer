import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createShareServer, parseShareArgs } from '../../src/share/server.ts'
import { openStore } from '../../src/share/store.ts'

test('directories share one key pair, list, serve members and revoke on rotation', async () => {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-dir-'))
  let options = parseShareArgs(['--data-dir', dataDir, '--brand', 'Directories'])
  let secrets = {
    adminKey: 'a_dir_test_key_1234567890',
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

    let adminPage = await fetch(`${base}/admin`, {
      headers: { cookie: adminCookie },
    })
    assert.equal(adminPage.status, 200)
    let adminHtml = await adminPage.text()
    assert.match(adminHtml, /id="dirTitle"/)
    assert.match(adminHtml, /id="dirSlug"/)
    assert.doesNotMatch(adminHtml, /<select id="uploadTarget"/)
    assert.doesNotMatch(adminHtml, /Upload into/)
    assert.match(adminHtml, /id="uploadTarget"/)
    assert.match(adminHtml, /X-Directory/)
    assert.match(adminHtml, /function renderDirectoryView/)
    let adminPageAnon = await fetch(`${base}/admin/directories/1`, {
      redirect: 'manual',
    })
    assert.equal(adminPageAnon.status, 302)

    // create a directory; the slug comes from the title when not supplied
    let create = await fetch(`${base}/api/admin/directories`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ title: 'Team Handbook' }),
    })
    assert.equal(create.status, 201)
    let directory = (await create.json()) as {
      id: number
      slug: string
      title: string
      url: string
      share_url: string
      view_key: string
      edit_key: string
    }
    assert.equal(directory.slug, 'team-handbook')
    assert.equal(directory.title, 'Team Handbook')
    assert.equal(directory.url, '/d/team-handbook')
    assert.match(directory.view_key, /^v_/)
    assert.match(directory.edit_key, /^e_/)
    assert.equal(
      directory.share_url,
      `/d/team-handbook?key=${encodeURIComponent(directory.view_key)}`,
    )
    let adminDirectoryPage = await fetch(
      `${base}/admin/directories/${directory.id}`,
      { headers: { cookie: adminCookie } },
    )
    assert.equal(adminDirectoryPage.status, 200)
    assert.match(await adminDirectoryPage.text(), /id="directoryFiles"/)

    let dirs = (await (
      await fetch(`${base}/api/admin/directories`, {
        headers: { cookie: adminCookie },
      })
    ).json()) as {
      directories: { id: number; slug: string; file_count: number }[]
      total: number
      limit: number
      offset: number
    }
    assert.equal(dirs.total, 1)
    assert.equal(dirs.limit, 50)
    assert.equal(dirs.offset, 0)
    assert.deepEqual(
      dirs.directories.map(item => [item.id, item.slug, item.file_count]),
      [[directory.id, 'team-handbook', 0]],
    )

    // upload member files through the existing admin files endpoint
    let upload = async (
      filename: string,
      mime: string,
      body: BodyInit,
      extraHeaders: Record<string, string> = {},
    ) => {
      let response = await fetch(`${base}/api/admin/files`, {
        method: 'POST',
        headers: {
          cookie: adminCookie,
          'Content-Type': mime,
          'X-Filename': encodeURIComponent(filename),
          'X-Directory': 'team-handbook',
          ...extraHeaders,
        },
        body,
      })
      assert.equal(response.status, 201)
      return (await response.json()) as {
        id: number
        slug: string
        url: string
        share_url: string
        view_key: string
        edit_key: string
        directory_id: number
        directory_slug: string
        viewer: string
      }
    }

    let guide = await upload(
      'guide.md',
      'text/markdown',
      '# Guide\n\nSee [other](./other.md) and ![pic](./img.png).\n',
    )
    assert.equal(guide.slug, 'guide')
    assert.equal(guide.url, '/d/team-handbook/guide')
    assert.equal(guide.directory_id, directory.id)
    assert.equal(guide.directory_slug, 'team-handbook')
    assert.equal(guide.view_key, directory.view_key)
    assert.equal(guide.edit_key, directory.edit_key)

    let other = await upload('other.md', 'text/markdown', '# Other\n')
    assert.equal(other.slug, 'other')
    let img = await upload(
      'img.png',
      'image/png',
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]),
    )
    assert.equal(img.slug, 'img')
    assert.equal(img.viewer, 'image')

    // the same slug inside the directory collides loudly
    let duplicate = await fetch(`${base}/api/admin/files`, {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'Content-Type': 'text/markdown',
        'X-Filename': encodeURIComponent('other.md'),
        'X-Directory': 'team-handbook',
        'X-Slug': 'other',
      },
      body: '# Duplicate\n',
    })
    assert.equal(duplicate.status, 409)

    // an untouched duplicate name gets a free suffix inside the directory
    let secondOther = await upload('other.md', 'text/markdown', '# Other 2\n')
    assert.equal(secondOther.slug, 'other-2')

    // a directory member cannot be given per-file keys
    let suppliedKeys = await fetch(`${base}/api/admin/files`, {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'Content-Type': 'text/markdown',
        'X-Filename': encodeURIComponent('nope.md'),
        'X-Directory': 'team-handbook',
        'X-View-Key': 'v_per_member_not_allowed',
      },
      body: '# Nope\n',
    })
    assert.equal(suppliedKeys.status, 400)

    let missingDir = await fetch(`${base}/api/admin/files`, {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'Content-Type': 'text/markdown',
        'X-Filename': encodeURIComponent('nope.md'),
        'X-Directory': 'no-such-dir',
      },
      body: '# Nope\n',
    })
    assert.equal(missingDir.status, 404)

    // admin listing can filter to one directory and reports membership
    let membersResponse = (await (
      await fetch(`${base}/api/admin/files?directory_id=${directory.id}`, {
        headers: { cookie: adminCookie },
      })
    ).json()) as {
      files: {
        id: number
        slug: string
        directory_id: number
        directory_slug: string
        view_key: string | null
        edit_key: string | null
      }[]
      total: number
    }
    let members = membersResponse.files
    assert.equal(membersResponse.total, 4)
    assert.equal(members.length, 4)
    assert.ok(members.every(item => item.directory_id === directory.id))
    assert.ok(members.every(item => item.directory_slug === 'team-handbook'))
    assert.ok(members.every(item => item.view_key === null))
    assert.ok(members.every(item => item.edit_key === null))

    // a loose file with the same slug stays independent
    let looseUpload = await fetch(`${base}/api/admin/files`, {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'Content-Type': 'text/markdown',
        'X-Filename': encodeURIComponent('guide.md'),
        'X-Slug': 'guide',
      },
      body: '# Loose guide\n',
    })
    assert.equal(looseUpload.status, 201)
    let loose = (await looseUpload.json()) as {
      id: number
      slug: string
      view_key: string
      edit_key: string
    }
    assert.match(loose.view_key, /^v_/)
    assert.match(loose.edit_key, /^e_/)

    // /d/<dir>?key= redeems the directory key into a v_<directoryId> cookie
    let redeem = await fetch(
      `${base}/d/team-handbook?key=${encodeURIComponent(directory.view_key)}`,
      { redirect: 'manual' },
    )
    assert.equal(redeem.status, 200)
    let redeemHtml = await redeem.text()
    assert.match(redeemHtml, /property="og:title"/)
    assert.match(redeemHtml, /name="share-directory" content="team-handbook"/)
    let setCookie = redeem.headers.get('set-cookie') ?? ''
    assert.match(setCookie, new RegExp(`(^|; )v_${directory.id}=`))
    let dirCookie = setCookie.split(';')[0]
    let payloadPart = dirCookie.slice(dirCookie.indexOf('=') + 1).split('.')[0]
    let payload = JSON.parse(
      Buffer.from(payloadPart, 'base64url').toString('utf8'),
    ) as {
      role: string
      directory_id: number
      key: string
      exp: number
    }
    assert.equal(payload.role, 'view')
    assert.equal(payload.directory_id, directory.id)
    assert.equal(payload.key, directory.view_key)
    assert.equal(typeof payload.exp, 'number')

    // bare page is only the shell; it carries no title or listing
    let bare = await fetch(`${base}/d/team-handbook`)
    assert.equal(bare.status, 200)
    let bareHtml = await bare.text()
    assert.doesNotMatch(bareHtml, /og:title/)
    assert.match(bareHtml, /data-mode="files"/)

    // listing, member page and raw bytes work with the cookie and 401 without
    let listing = await fetch(`${base}/api/directories/team-handbook`, {
      headers: { cookie: dirCookie },
    })
    assert.equal(listing.status, 200)
    let listingJson = (await listing.json()) as {
      id: number
      slug: string
      title: string
      files: { slug: string; url: string; viewer: string }[]
    }
    assert.equal(listingJson.id, directory.id)
    assert.equal(listingJson.title, 'Team Handbook')
    assert.deepEqual(
      listingJson.files.map(file => file.slug).sort(),
      ['guide', 'img', 'other', 'other-2'],
    )
    assert.equal(
      listingJson.files.find(file => file.slug === 'guide')?.url,
      '/d/team-handbook/guide',
    )
    assert.equal(
      (await fetch(`${base}/api/directories/team-handbook`)).status,
      401,
    )

    let memberPage = await fetch(
      `${base}/api/directories/team-handbook/files/guide`,
      { headers: { cookie: dirCookie } },
    )
    assert.equal(memberPage.status, 200)
    let memberJson = (await memberPage.json()) as {
      slug: string
      title: string
      viewer: string
      content: string
      directory_id: number
      directory_slug: string
      raw_url: string
      editable: boolean
      key_kind: string
    }
    assert.equal(memberJson.slug, 'guide')
    assert.equal(memberJson.title, 'Guide')
    assert.equal(memberJson.viewer, 'markdown')
    assert.match(memberJson.content, /See \[other\]\(\.\/other\.md\)/)
    assert.equal(memberJson.directory_id, directory.id)
    assert.equal(memberJson.directory_slug, 'team-handbook')
    assert.equal(memberJson.editable, false)
    assert.equal(memberJson.key_kind, 'view')
    assert.equal(
      (await fetch(`${base}/api/directories/team-handbook/files/guide`)).status,
      401,
    )

    let raw = await fetch(`${base}/d/team-handbook/raw/img.png`, {
      headers: { cookie: dirCookie },
    })
    assert.equal(raw.status, 200)
    assert.equal(raw.headers.get('content-type'), 'image/png')
    assert.deepEqual(
      [...new Uint8Array(await raw.arrayBuffer())],
      [0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02],
    )
    // the slug without the extension also resolves
    let rawBySlug = await fetch(`${base}/d/team-handbook/raw/img`, {
      headers: { cookie: dirCookie },
    })
    assert.equal(rawBySlug.status, 200)
    let ranged = await fetch(`${base}/d/team-handbook/raw/img.png`, {
      headers: { cookie: dirCookie, range: 'bytes=0-1' },
    })
    assert.equal(ranged.status, 206)
    assert.equal(ranged.headers.get('content-range'), 'bytes 0-1/7')
    assert.equal(
      (
        await fetch(`${base}/d/team-handbook/raw/img.png`)
      ).status,
      401,
    )
    assert.equal(
      (
        await fetch(`${base}/d/team-handbook/raw/missing.png`, {
          headers: { cookie: dirCookie },
        })
      ).status,
      404,
    )
    assert.equal(
      (
        await fetch(`${base}/d/team-handbook/raw/..%2Fescape`, {
          headers: { cookie: dirCookie },
        })
      ).status,
      404,
    )

    // a member page shell served with ?key= sets the cookie and has OG tags
    let memberRedeem = await fetch(
      `${base}/d/team-handbook/guide?key=${encodeURIComponent(directory.edit_key)}`,
    )
    assert.equal(memberRedeem.status, 200)
    let memberHtml = await memberRedeem.text()
    assert.match(memberHtml, /property="og:title"/)
    assert.match(memberHtml, /name="share-directory" content="team-handbook"/)
    assert.match(memberHtml, /name="share-slug" content="guide"/)
    let editCookie = (memberRedeem.headers.get('set-cookie') ?? '').split(';')[0]

    // the directory edit key sees editable content and can upload a new version
    let editView = (await (
      await fetch(`${base}/api/directories/team-handbook/files/guide`, {
        headers: { cookie: editCookie },
      })
    ).json()) as { editable: boolean; key_kind: string }
    assert.equal(editView.editable, true)
    assert.equal(editView.key_kind, 'edit')

    let newVersion = await fetch(
      `${base}/api/admin/files/${guide.id}/versions`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${directory.edit_key}`,
          'Content-Type': 'text/markdown',
          'X-Filename': encodeURIComponent('guide.md'),
          'X-Expected-Version': '1',
        },
        body: '# Guide v2\n',
      },
    )
    assert.equal(newVersion.status, 200)
    assert.equal(
      ((await newVersion.json()) as { version: number }).version,
      2,
    )

    // a view cookie cannot upload a version
    let viewWrite = await fetch(
      `${base}/api/admin/files/${guide.id}/versions`,
      {
        method: 'POST',
        headers: {
          cookie: dirCookie,
          'Content-Type': 'text/markdown',
          'X-Filename': encodeURIComponent('guide.md'),
          'X-Expected-Version': '2',
        },
        body: '# Nope\n',
      },
    )
    assert.equal(viewWrite.status, 401)

    // member keys endpoint answers with the directory's keys
    let memberKeys = await fetch(
      `${base}/api/admin/files/${guide.id}/keys`,
      { headers: { authorization: `Bearer ${directory.edit_key}` } },
    )
    assert.equal(memberKeys.status, 200)
    let keysJson = (await memberKeys.json()) as {
      view_key: string
      edit_key: string
      share_url: string
      directory_id: number
      directory_slug: string
    }
    assert.equal(keysJson.view_key, directory.view_key)
    assert.equal(keysJson.edit_key, directory.edit_key)
    assert.equal(keysJson.directory_id, directory.id)
    assert.equal(keysJson.directory_slug, 'team-handbook')
    assert.equal(
      keysJson.share_url,
      `/d/team-handbook?key=${encodeURIComponent(directory.view_key)}`,
    )
    assert.equal(
      (
        await fetch(`${base}/api/admin/files/${guide.id}/keys`, {
          headers: { authorization: `Bearer ${directory.view_key}` },
        })
      ).status,
      401,
    )

    // a member cannot rotate a per-file key
    let memberRotate = await fetch(
      `${base}/api/admin/files/${guide.id}/rotate-view`,
      { method: 'POST', headers: { cookie: adminCookie } },
    )
    assert.equal(memberRotate.status, 400)
    assert.match(
      ((await memberRotate.json()) as { error: string }).error,
      /directory key/i,
    )

    // the key prompt endpoint accepts a directory key too
    let promptLogin = await fetch(`${base}/api/view-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `key=${encodeURIComponent(directory.view_key)}`,
    })
    assert.equal(promptLogin.status, 200)
    assert.deepEqual(
      {
        ...((await promptLogin.json()) as Record<string, unknown>),
        url: '/d/team-handbook',
      },
      {
        ok: true,
        directory: 'team-handbook',
        directory_id: directory.id,
        url: '/d/team-handbook',
      },
    )
    let promptCookie = (promptLogin.headers.get('set-cookie') ?? '').split(';')[0]
    assert.equal(
      (
        await fetch(`${base}/api/directories/team-handbook`, {
          headers: { cookie: promptCookie },
        })
      ).status,
      200,
    )

    // bearer directory keys work on the public routes too
    let bearerListing = await fetch(`${base}/api/directories/team-handbook`, {
      headers: { authorization: `Bearer ${directory.view_key}` },
    })
    assert.equal(bearerListing.status, 200)
    let bearerMember = await fetch(
      `${base}/api/directories/team-handbook/files/guide`,
      { headers: { authorization: `Bearer ${directory.edit_key}` } },
    )
    assert.equal(bearerMember.status, 200)
    assert.equal(
      ((await bearerMember.json()) as { editable: boolean }).editable,
      true,
    )
    let bearerRaw = await fetch(`${base}/d/team-handbook/raw/img.png`, {
      headers: { authorization: `Bearer ${directory.view_key}` },
    })
    assert.equal(bearerRaw.status, 200)

    // rotating the directory view key revokes the old cookie and old key
    let rotate = await fetch(
      `${base}/api/admin/directories/${directory.id}/rotate-view`,
      { method: 'POST', headers: { cookie: adminCookie } },
    )
    assert.equal(rotate.status, 200)
    let rotated = (await rotate.json()) as {
      view_key: string
      share_url: string
    }
    assert.notEqual(rotated.view_key, directory.view_key)
    assert.equal(
      rotated.share_url,
      `/d/team-handbook?key=${encodeURIComponent(rotated.view_key)}`,
    )
    assert.equal(
      (
        await fetch(`${base}/api/directories/team-handbook`, {
          headers: { cookie: dirCookie },
        })
      ).status,
      401,
      'the old cookie must stop working once the directory view key rotates',
    )
    assert.equal(
      (
        await fetch(`${base}/d/team-handbook/raw/img.png`, {
          headers: { cookie: dirCookie },
        })
      ).status,
      401,
    )
    assert.equal(
      (
        await fetch(
          `${base}/d/team-handbook?key=${encodeURIComponent(directory.view_key)}`,
        )
      ).status,
      404,
      'the old key must stop redeeming',
    )

    let newRedeem = await fetch(
      `${base}/d/team-handbook?key=${encodeURIComponent(rotated.view_key)}`,
    )
    assert.equal(newRedeem.status, 200)
    let newCookie = (newRedeem.headers.get('set-cookie') ?? '').split(';')[0]
    let newListing = await fetch(`${base}/api/directories/team-handbook`, {
      headers: { cookie: newCookie },
    })
    assert.equal(newListing.status, 200)

    // rotating the edit key also takes effect
    let rotateEdit = await fetch(
      `${base}/api/admin/directories/${directory.id}/rotate-edit`,
      { method: 'POST', headers: { authorization: `Bearer ${directory.edit_key}` } },
    )
    assert.equal(rotateEdit.status, 200)
    let newEditKey = ((await rotateEdit.json()) as { edit_key: string }).edit_key
    assert.match(newEditKey, /^e_/)
    assert.equal(
      (
        await fetch(
          `${base}/api/admin/directories/${directory.id}/keys`,
          { headers: { authorization: `Bearer ${directory.edit_key}` } },
        )
      ).status,
      401,
    )
    let newKeys = await fetch(
      `${base}/api/admin/directories/${directory.id}/keys`,
      { headers: { authorization: `Bearer ${newEditKey}` } },
    )
    assert.equal(newKeys.status, 200)
    let newKeysJson = (await newKeys.json()) as { view_key: string; edit_key: string }
    assert.equal(newKeysJson.view_key, rotated.view_key)
    assert.equal(newKeysJson.edit_key, newEditKey)

    // a loose file still resolves at /f and /raw with its own key, untouched by
    // the directory rotation
    let looseRedeem = await fetch(
      `${base}/f/${loose.slug}?key=${encodeURIComponent(loose.view_key)}`,
    )
    assert.equal(looseRedeem.status, 200)
    let looseCookie = (looseRedeem.headers.get('set-cookie') ?? '').split(';')[0]
    assert.match(looseCookie, new RegExp(`(^|; )v_${loose.id}=`))
    let loosePage = await fetch(`${base}/api/files/${loose.slug}`, {
      headers: { cookie: looseCookie },
    })
    assert.equal(loosePage.status, 200)
    let looseJson = (await loosePage.json()) as { content: string; directory_id?: unknown }
    assert.equal(looseJson.content, '# Loose guide\n')
    assert.equal(
      (await fetch(`${base}/raw/${loose.slug}`, { headers: { cookie: looseCookie } }))
        .status,
      200,
    )
    assert.equal(
      (
        await fetch(
          `${base}/f/${loose.slug}?key=${encodeURIComponent(directory.edit_key)}`,
        )
      ).status,
      404,
      'a directory key must not redeem a loose file',
    )
    assert.equal(
      (
        await fetch(
          `${base}/d/team-handbook?key=${encodeURIComponent(loose.view_key)}`,
        )
      ).status,
      404,
      'a loose file key must not redeem a directory',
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

test('a v2 database upgrades and a loose file still resolves at /f/<slug>', async () => {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-upgrade-'))
  let options = parseShareArgs(['--data-dir', dataDir, '--brand', 'Upgrade'])
  let secrets = {
    adminKey: 'a_upgrade_key_1234567890',
    cookieSecret: 'test-cookie-secret',
  }
  let file = path.join(dataDir, 'db.sqlite3')
  let { DatabaseSync } = await import('node:sqlite')
  {
    let db = new DatabaseSync(file)
    db.exec('PRAGMA foreign_keys = OFF')
    db.exec(/* sql */ `
      CREATE TABLE file (
        id              INTEGER PRIMARY KEY,
        slug            TEXT NOT NULL UNIQUE,
        view_expires_at TEXT,
        view_key        TEXT NOT NULL UNIQUE,
        edit_key        TEXT NOT NULL UNIQUE,
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL,
        deleted_at      TEXT,
        current_version INTEGER
      );
      CREATE TABLE file_version (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        file_id     INTEGER NOT NULL REFERENCES file(id) ON DELETE CASCADE,
        version     INTEGER NOT NULL,
        filename    TEXT NOT NULL,
        size        INTEGER NOT NULL,
        title       TEXT NOT NULL,
        mime_type   TEXT NOT NULL,
        created_at  TEXT NOT NULL,
        updated_at  TEXT NOT NULL,
        deleted_at  TEXT,
        UNIQUE (file_id, version)
      );
      CREATE INDEX file_version_current ON file_version(file_id, version DESC);
      CREATE INDEX file_active ON file(deleted_at);
    `)
    let now = '2026-12-01T00:00:00.000Z'
    db.prepare(
      `INSERT INTO file (id, slug, view_key, edit_key, created_at, updated_at, current_version)
       VALUES (1, 'legacy', 'v_legacy_view_key', 'e_legacy_edit_key', ?, ?, 1)`,
    ).run(now, now)
    // The upload blob path is derived from the version id; write it directly.
    let uploads = path.join(dataDir, 'uploads')
    fs.mkdirSync(uploads, { recursive: true })
    let version = db
      .prepare(
        `INSERT INTO file_version (file_id, version, filename, size, title, mime_type, created_at, updated_at)
         VALUES (1, 1, 'legacy.md', ?, 'Legacy', 'text/markdown', ?, ?)`,
      )
      .run(Buffer.byteLength('# Legacy\n\n'), now, now)
    let versionId = Number(version.lastInsertRowid)
    let { blobPath } = await import('../../src/share/blob.ts')
    let blobFile = blobPath(uploads, versionId, 'legacy.md')
    fs.mkdirSync(path.dirname(blobFile), { recursive: true })
    fs.writeFileSync(blobFile, '# Legacy\n\n')
    db.exec('PRAGMA user_version = 2')
    db.close()
  }

  let store = await openStore({ dbFile: file })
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
    let redeem = await fetch(
      `${base}/f/legacy?key=${encodeURIComponent('v_legacy_view_key')}`,
    )
    assert.equal(redeem.status, 200)
    let cookie = (redeem.headers.get('set-cookie') ?? '').split(';')[0]
    let json = (await (
      await fetch(`${base}/api/files/legacy`, { headers: { cookie } })
    ).json()) as { content: string; title: string }
    assert.equal(json.title, 'Legacy')
    assert.equal(json.content, '# Legacy\n\n')
    let raw = await fetch(`${base}/raw/legacy`, { headers: { cookie } })
    assert.equal(raw.status, 200)
    assert.equal(await raw.text(), '# Legacy\n\n')
  } finally {
    store.close()
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
