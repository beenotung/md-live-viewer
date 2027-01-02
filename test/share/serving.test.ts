import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { blobPath } from '../../src/share/blob.ts'
import { createShareServer, parseShareArgs } from '../../src/share/server.ts'
import { openStore } from '../../src/share/store.ts'

test('share server serves the admin shell and file page', async () => {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-test-'))
  let options = parseShareArgs(['--data-dir', dataDir, '--brand', 'Test Docs'])
  let secrets = {
    adminKey: 'a_test_key_1234567890',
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
    let config = (await (await fetch(`${base}/api/config`)).json()) as {
      mode: string
      brand: string
    }
    assert.equal(config.mode, 'files')
    assert.equal(config.brand, 'Test Docs')

    // no store wired yet: the API 404s, but the page shell is still served
    let missing = await fetch(`${base}/api/files/nope`)
    assert.equal(missing.status, 404)

    let page = await fetch(`${base}/f/nope`)
    assert.equal(page.status, 200)
    let html = await page.text()
    assert.match(html, /data-mode="files"/)
    assert.match(html, /<a class="brand" href="\/admin"[^>]*>Test Docs<\/a>/)

    // unauthenticated: /admin redirects to /, where the key form lives
    let admin = await fetch(`${base}/admin`, { redirect: 'manual' })
    assert.equal(admin.status, 302)
    assert.equal(admin.headers.get('location'), '/')

    let root = await fetch(`${base}/`)
    assert.equal(root.status, 200)
    assert.match(await root.text(), /name="key"/)

    let denied = await fetch(`${base}/api/admin/files`)
    assert.equal(denied.status, 401)

    let wrong = await fetch(`${base}/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'key=nope',
      redirect: 'manual',
    })
    assert.equal(wrong.status, 401)

    // correct key → signed HttpOnly cookie
    let login = await fetch(`${base}/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `key=${encodeURIComponent(secrets.adminKey)}`,
      redirect: 'manual',
    })
    assert.equal(login.status, 302)
    assert.equal(login.headers.get('location'), '/admin')
    let setCookie = login.headers.get('set-cookie') ?? ''
    assert.match(setCookie, /ms_admin=/)
    assert.match(setCookie, /HttpOnly/)
    let cookie = setCookie.split(';')[0]

    let app = await fetch(`${base}/admin`, { headers: { cookie } })
    assert.equal(app.status, 200)
    let appHtml = await app.text()
    // The drop area takes several files, and the batch path uploads them one
    // at a time through the same request helper as the single-file panel.
    assert.match(appHtml, /id="file"[^>]*\bmultiple\b/)
    assert.match(appHtml, /function chooseFiles/)
    assert.match(appHtml, /function uploadBatch/)
    assert.match(appHtml, /function sendUpload/)
    assert.match(appHtml, /Drop files, a folder or a \.zip/)
    assert.match(appHtml, /id="uploadPanel"/)
    assert.match(appHtml, /function chooseFile/)
    assert.match(appHtml, /function uploadPending/)
    // The files table pages and filters through the API, not the DOM.
    assert.match(appHtml, /<th>Viewed<\/th>/)
    assert.match(appHtml, /function formatViewed/)
    assert.match(appHtml, /id="filePager"/)
    assert.match(appHtml, /id="prevPage"/)
    assert.match(appHtml, /id="nextPage"/)
    assert.match(appHtml, /function renderFileSummary/)
    assert.match(appHtml, /clearTimeout\(filterTimer\)/)
    // The app script is a template string, so tsc never parses it: a syntax
    // slip in the batch code would leave the page dead with the suite green.
    let appScript = [...appHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].find(
      (match) => match[1].includes('function uploadBatch'),
    )
    assert.ok(appScript, 'the admin page should carry the upload script')
    let scriptSource: string = appScript[1]
    assert.doesNotThrow(() => new vm.Script(scriptSource))

    let files = await fetch(`${base}/api/admin/files`, { headers: { cookie } })
    assert.equal(files.status, 200)
    assert.deepEqual(await files.json(), {
      files: [],
      total: 0,
      limit: 50,
      offset: 0,
    })

    // upload a markdown file through the admin API
    let upload = await fetch(`${base}/api/admin/files`, {
      method: 'POST',
      headers: {
        cookie,
        'Content-Type': 'text/markdown',
        'X-Filename': encodeURIComponent('note.md'),
      },
      body: '# hello',
    })
    assert.equal(upload.status, 201)
    let created = (await upload.json()) as {
      id: number
      slug: string
      view_key: string
      edit_key: string
      viewer: string
    }
    assert.match(created.slug, /^[A-Za-z0-9_-]+$/)
    assert.match(created.view_key, /^v_/)
    assert.match(created.edit_key, /^e_/)
    assert.equal(created.viewer, 'markdown')

    let list = (await (
      await fetch(`${base}/api/admin/files`, { headers: { cookie } })
    ).json()) as {
      files: { id: number; title: string; filename: string; viewer: string }[]
      total: number
      limit: number
      offset: number
    }
    assert.equal(list.total, 1)
    assert.equal(list.limit, 50)
    assert.equal(list.offset, 0)
    assert.equal(list.files.length, 1)
    assert.equal(list.files[0].id, created.id)
    // the Markdown H1 names the document, so it beats the filename stem
    assert.equal(list.files[0].title, 'hello')
    assert.equal(list.files[0].filename, 'note.md')
    assert.equal(list.files[0].viewer, 'markdown')

    // admin can read it; anonymous cannot
    let content = (await (
      await fetch(`${base}/api/files/${created.slug}`, { headers: { cookie } })
    ).json()) as { viewer: string; content: string }
    assert.equal(content.viewer, 'markdown')
    assert.equal(content.content, '# hello')

    let anonymous = await fetch(`${base}/api/files/${created.slug}`)
    assert.equal(anonymous.status, 401)

    // the admin key is readable only from an authenticated admin session
    let keyAnonymous = await fetch(`${base}/api/admin/key`)
    assert.equal(keyAnonymous.status, 401)
    let keyAuthed = await fetch(`${base}/api/admin/key`, {
      headers: { cookie },
    })
    assert.equal(keyAuthed.status, 200)
    assert.equal(keyAuthed.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await keyAuthed.json(), { key: secrets.adminKey })

    // /f/<slug>?key= sets a per-file view cookie and serves the share shell
    let redeem = await fetch(
      `${base}/f/${created.slug}?key=${encodeURIComponent(created.view_key)}`,
      { redirect: 'manual' },
    )
    assert.equal(redeem.status, 200)
    let redeemHtml = await redeem.text()
    assert.match(redeemHtml, /<meta name="share-slug" content="[^"]+">/)
    assert.match(redeemHtml, /property="og:title"/)
    assert.match(redeemHtml, /property="og:url"/)
    let viewCookie = (redeem.headers.get('set-cookie') ?? '').split(';')[0]
    assert.match(viewCookie, /(^|; )v_|^v_\d+=/)

    let viaView = await fetch(`${base}/api/files/${created.slug}`, {
      headers: { cookie: viewCookie },
    })
    assert.equal(viaView.status, 200)

    // a bare /f/<slug> carries no title, so the slug alone leaks nothing
    let bare = await fetch(`${base}/f/${created.slug}`)
    assert.equal(bare.status, 200)
    let bareHtml = await bare.text()
    assert.doesNotMatch(bareHtml, /og:title/)

    // ?key= on the page redeems the same way
    let direct = await fetch(
      `${base}/f/${created.slug}?key=${encodeURIComponent(created.view_key)}`,
      { redirect: 'manual' },
    )
    assert.equal(direct.status, 200)
    assert.match(await direct.text(), /og:title/)
    assert.match(direct.headers.get('set-cookie') ?? '', /(^|; )v_|^v_\d+=/)

    // POST /api/view-key also sets the cookie (used by the in-page prompt)
    let keyLogin = await fetch(`${base}/api/view-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `key=${encodeURIComponent(created.view_key)}`,
    })
    assert.equal(keyLogin.status, 200)
    let keyData = (await keyLogin.json()) as { slug: string }
    assert.equal(keyData.slug, created.slug)
    let keyCookie = (keyLogin.headers.get('set-cookie') ?? '').split(';')[0]
    let viaKey = await fetch(`${base}/api/files/${created.slug}`, {
      headers: { cookie: keyCookie },
    })
    assert.equal(viaKey.status, 200)

    let wrongKey = await fetch(`${base}/api/view-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'key=nope',
    })
    assert.equal(wrongKey.status, 404)

    // rotating the view key revokes the cookie minted from the old key
    let oldShare = await fetch(
      `${base}/f/${created.slug}?key=${encodeURIComponent(created.view_key)}`,
      { redirect: 'manual' },
    )
    let oldShareCookie = (oldShare.headers.get('set-cookie') ?? '').split(';')[0]
    assert.equal(
      (await fetch(`${base}/raw/${created.slug}`, {
        headers: { cookie: oldShareCookie },
      })).status,
      200,
    )
    let rotate = await fetch(
      `${base}/api/admin/files/${created.id}/rotate-view`,
      { method: 'POST', headers: { cookie } },
    )
    assert.equal(rotate.status, 200)
    let rotated = (await rotate.json()) as { view_key: string }
    assert.notEqual(rotated.view_key, created.view_key)

    assert.equal(
      (await fetch(`${base}/raw/${created.slug}`, {
        headers: { cookie: oldShareCookie },
      })).status,
      401,
      'the old cookie must stop working once the key is rotated',
    )
    assert.equal(
      (
        await fetch(
          `${base}/f/${created.slug}?key=${encodeURIComponent(created.view_key)}`,
        )
      ).status,
      404,
      'the old key must stop redeeming',
    )
    let newShare = await fetch(
      `${base}/f/${created.slug}?key=${encodeURIComponent(rotated.view_key)}`,
      { redirect: 'manual' },
    )
    assert.equal(newShare.status, 200)
    let newShareCookie = (newShare.headers.get('set-cookie') ?? '').split(';')[0]
    assert.equal(
      (await fetch(`${base}/raw/${created.slug}`, {
        headers: { cookie: newShareCookie },
      })).status,
      200,
    )

    // the edit key can add a version and retitle — but a view key cannot write
    let versionUpload = await fetch(
      `${base}/api/admin/files/${created.id}/versions`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${created.edit_key}`,
          'Content-Type': 'text/markdown',
          'X-Filename': encodeURIComponent('note.md'),
          'X-Expected-Version': '1',
        },
        body: '# second version\n',
      },
    )
    assert.equal(versionUpload.status, 200)
    let versioned = (await versionUpload.json()) as {
      version: number
      title: string
    }
    assert.equal(versioned.version, 2)
    assert.equal(versioned.title, 'second version')

    let stale = await fetch(
      `${base}/api/admin/files/${created.id}/versions`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${created.edit_key}`,
          'Content-Type': 'text/markdown',
          'X-Filename': encodeURIComponent('note.md'),
          'X-Expected-Version': '1',
        },
        body: '# stale\n',
      },
    )
    assert.equal(stale.status, 409)
    assert.equal(
      ((await stale.json()) as { current_version: number }).current_version,
      2,
    )

    let retitle = await fetch(`${base}/api/admin/files/${created.id}`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${created.edit_key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title: 'Renamed' }),
    })
    assert.equal(retitle.status, 200)
    let renamed = (await (
      await fetch(`${base}/api/admin/files`, { headers: { cookie } })
    ).json()) as { files: { id: number; title: string }[] }
    assert.equal(renamed.files.find(item => item.id === created.id)?.title, 'Renamed')

    let viewCannotWrite = await fetch(`${base}/api/admin/files/${created.id}`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${rotated.view_key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title: 'nope' }),
    })
    assert.equal(viewCannotWrite.status, 401)

    let rotateEdit = await fetch(
      `${base}/api/admin/files/${created.id}/rotate-edit`,
      { method: 'POST', headers: { authorization: `Bearer ${created.edit_key}` } },
    )
    assert.equal(rotateEdit.status, 200)
    let newEditKey = ((await rotateEdit.json()) as { edit_key: string }).edit_key
    assert.match(newEditKey, /^e_/)

    let oldEditKey = await fetch(`${base}/api/admin/files/${created.id}`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${created.edit_key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title: 'still nope' }),
    })
    assert.equal(oldEditKey.status, 401)

    let removed = await fetch(`${base}/api/admin/files/${created.id}`, {
      method: 'DELETE',
      headers: { cookie },
    })
    assert.equal(removed.status, 204)

    // text-ish payloads preview as plain code; binaries get a card
    let jsonUpload = await fetch(`${base}/api/admin/files`, {
      method: 'POST',
      headers: {
        cookie,
        'Content-Type': 'application/json',
        'X-Filename': encodeURIComponent('notes.json'),
        'X-Slug': 'notes-json',
      },
      body: '{"a":1}',
    })
    assert.equal(jsonUpload.status, 201)
    let jsonCreated = (await jsonUpload.json()) as { id: number; slug: string }
    let jsonFile = (await (
      await fetch(`${base}/api/files/${jsonCreated.slug}`, {
        headers: { cookie },
      })
    ).json()) as { viewer: string; content?: string; filename: string }
    assert.equal(jsonFile.viewer, 'text')
    assert.equal(jsonFile.content, '{"a":1}')
    assert.equal(jsonFile.filename, 'notes.json')

    let zipUpload = await fetch(`${base}/api/admin/files`, {
      method: 'POST',
      headers: {
        cookie,
        'Content-Type': 'application/zip',
        'X-Filename': encodeURIComponent('bundle.zip'),
        'X-Slug': 'bundle-zip',
      },
      body: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff]),
    })
    assert.equal(zipUpload.status, 201)
    let zipCreated = (await zipUpload.json()) as { id: number; slug: string }
    let zipFile = (await (
      await fetch(`${base}/api/files/${zipCreated.slug}`, {
        headers: { cookie },
      })
    ).json()) as { viewer: string; content?: string; size: number }
    assert.equal(zipFile.viewer, 'archive')
    assert.equal(zipFile.content, undefined)
    assert.equal(zipFile.size, 6)

    // an untouched slug is inferred from the filename and disambiguated
    let firstDuplicate = await fetch(`${base}/api/admin/files`, {
      method: 'POST',
      headers: {
        cookie,
        'Content-Type': 'text/markdown',
        'X-Filename': encodeURIComponent('report.md'),
      },
      body: '# report one\n',
    })
    assert.equal(firstDuplicate.status, 201)
    assert.equal(
      ((await firstDuplicate.json()) as { slug: string }).slug,
      'report',
    )
    let secondDuplicate = await fetch(`${base}/api/admin/files`, {
      method: 'POST',
      headers: {
        cookie,
        'Content-Type': 'text/markdown',
        'X-Filename': encodeURIComponent('report.md'),
      },
      body: '# report two\n',
    })
    assert.equal(secondDuplicate.status, 201)
    let secondSlug = ((await secondDuplicate.json()) as { slug: string }).slug
    assert.equal(secondSlug, 'report-2')

    // an explicitly typed slug still collides loudly
    let explicitCollision = await fetch(`${base}/api/admin/files`, {
      method: 'POST',
      headers: {
        cookie,
        'Content-Type': 'text/markdown',
        'X-Filename': encodeURIComponent('other.md'),
        'X-Slug': 'report',
      },
      body: '# other\n',
    })
    assert.equal(explicitCollision.status, 409)

    for (let slug of ['report', 'report-2']) {
      let listNow = (await (
        await fetch(`${base}/api/admin/files`, { headers: { cookie } })
      ).json()) as { files: { id: number; slug: string }[] }
      let id = listNow.files.find(item => item.slug === slug)?.id
      if (id) {
        await fetch(`${base}/api/admin/files/${id}`, {
          method: 'DELETE',
          headers: { cookie },
        })
      }
    }

    // a dotfile keeps its name instead of losing it to the extension strip
    let dotfileUpload = await fetch(`${base}/api/admin/files`, {
      method: 'POST',
      headers: {
        cookie,
        'Content-Type': 'text/plain',
        'X-Filename': encodeURIComponent('.env.example'),
        'X-Slug': 'dotfile',
      },
      body: 'A=1',
    })
    assert.equal(dotfileUpload.status, 201)
    let dotfile = (await dotfileUpload.json()) as { id: number; slug: string }
    let dotfileList = (await (
      await fetch(`${base}/api/admin/files`, { headers: { cookie } })
    ).json()) as { files: { slug: string; title: string }[] }
    assert.equal(
      dotfileList.files.find(item => item.slug === 'dotfile')?.title,
      '.env',
    )

    for (let id of [jsonCreated.id, zipCreated.id, dotfile.id]) {
      await fetch(`${base}/api/admin/files/${id}`, {
        method: 'DELETE',
        headers: { cookie },
      })
    }

    let emptyList = await (
      await fetch(`${base}/api/admin/files`, { headers: { cookie } })
    ).json()
    assert.deepEqual(emptyList, {
      files: [],
      total: 0,
      limit: 50,
      offset: 0,
    })

    let rootAuthed = await fetch(`${base}/`, {
      headers: { cookie },
      redirect: 'manual',
    })
    assert.equal(rootAuthed.status, 302)
    assert.equal(rootAuthed.headers.get('location'), '/admin')

    let appJs = await fetch(`${base}/app.js`)
    assert.equal(appJs.status, 200)
    assert.match(appJs.headers.get('content-type') ?? '', /javascript/)
  } finally {
    store.close()
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('--max-upload caps the body and leaves no temp file behind', async () => {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-test-'))
  let options = parseShareArgs(['--data-dir', dataDir, '--max-upload', '1kb'])
  let secrets = {
    adminKey: 'a_test_key_1234567890',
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
    let cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]

    // known size: rejected from Content-Length before a temp file is created
    let sized = await fetch(`${base}/api/admin/files`, {
      method: 'POST',
      headers: {
        cookie,
        'Content-Type': 'text/plain',
        'X-Filename': encodeURIComponent('big.txt'),
      },
      body: 'x'.repeat(2048),
    })
    assert.equal(sized.status, 413)

    // chunked body carries no Content-Length: the streaming counter must catch it
    let stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(1536))
        controller.close()
      },
    })
    let chunked = await fetch(
      `${base}/api/admin/files`,
      {
        method: 'POST',
        headers: {
          cookie,
          'Content-Type': 'text/plain',
          'X-Filename': encodeURIComponent('big.txt'),
        },
        body: stream,
        duplex: 'half',
      } as RequestInit & { duplex: 'half' },
    )
    assert.equal(chunked.status, 413)

    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'uploads', '.tmp')), [])
    let list = await (
      await fetch(`${base}/api/admin/files`, { headers: { cookie } })
    ).json()
    assert.deepEqual(list, { files: [], total: 0, limit: 50, offset: 0 })
  } finally {
    store.close()
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('share /raw serves byte ranges without bypassing the key', async () => {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-test-'))
  let options = parseShareArgs(['--data-dir', dataDir, '--brand', 'Ranges'])
  let secrets = {
    adminKey: 'a_range_key_1234567890',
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
    let cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]

    let upload = await fetch(`${base}/api/admin/files`, {
      method: 'POST',
      headers: {
        cookie,
        'Content-Type': 'text/plain',
        'X-Filename': encodeURIComponent('ten.txt'),
        'X-Slug': 'ten',
      },
      body: 'abcdefghij',
    })
    assert.equal(upload.status, 201)
    let created = (await upload.json()) as { id: number; view_key: string }
    let raw = `${base}/raw/ten`

    let full = await fetch(raw, { headers: { cookie } })
    assert.equal(full.status, 200)
    assert.equal(full.headers.get('accept-ranges'), 'bytes')
    assert.equal(full.headers.get('content-length'), '10')
    assert.match(full.headers.get('content-disposition') ?? '', /^inline;/)
    assert.equal(await full.text(), 'abcdefghij')

    let partial = await fetch(raw, {
      headers: { cookie, range: 'bytes=2-5' },
    })
    assert.equal(partial.status, 206)
    assert.equal(partial.headers.get('content-range'), 'bytes 2-5/10')
    assert.equal(partial.headers.get('content-length'), '4')
    assert.equal(await partial.text(), 'cdef')

    let open = await fetch(raw, { headers: { cookie, range: 'bytes=7-' } })
    assert.equal(open.status, 206)
    assert.equal(open.headers.get('content-range'), 'bytes 7-9/10')
    assert.equal(await open.text(), 'hij')

    let suffix = await fetch(raw, { headers: { cookie, range: 'bytes=-4' } })
    assert.equal(suffix.status, 206)
    assert.equal(suffix.headers.get('content-range'), 'bytes 6-9/10')
    assert.equal(await suffix.text(), 'ghij')

    let clamped = await fetch(raw, {
      headers: { cookie, range: 'bytes=8-500' },
    })
    assert.equal(clamped.status, 206)
    assert.equal(clamped.headers.get('content-range'), 'bytes 8-9/10')
    assert.equal(await clamped.text(), 'ij')

    let beyond = await fetch(raw, { headers: { cookie, range: 'bytes=10-' } })
    assert.equal(beyond.status, 416)
    assert.equal(beyond.headers.get('content-range'), 'bytes */10')
    assert.equal((await beyond.text()).length, 0)

    let malformed = await fetch(raw, {
      headers: { cookie, range: 'bytes=abc' },
    })
    assert.equal(malformed.status, 200)
    assert.equal(malformed.headers.get('content-range'), null)
    assert.equal(await malformed.text(), 'abcdefghij')

    let multiple = await fetch(raw, {
      headers: { cookie, range: 'bytes=0-1,5-6' },
    })
    assert.equal(multiple.status, 200)
    assert.equal(multiple.headers.get('content-range'), null)
    assert.equal(await multiple.text(), 'abcdefghij')

    // HEAD carries the same headers as GET and no body.
    let headFull = await fetch(raw, { method: 'HEAD', headers: { cookie } })
    assert.equal(headFull.status, 200)
    assert.equal(headFull.headers.get('accept-ranges'), 'bytes')
    assert.equal(headFull.headers.get('content-length'), '10')
    assert.equal((await headFull.text()).length, 0)

    let headPartial = await fetch(raw, {
      method: 'HEAD',
      headers: { cookie, range: 'bytes=2-5' },
    })
    assert.equal(headPartial.status, 206)
    assert.equal(headPartial.headers.get('content-range'), 'bytes 2-5/10')
    assert.equal(headPartial.headers.get('content-length'), '4')
    assert.equal((await headPartial.text()).length, 0)

    let headBeyond = await fetch(raw, {
      method: 'HEAD',
      headers: { cookie, range: 'bytes=10-' },
    })
    assert.equal(headBeyond.status, 416)
    assert.equal(headBeyond.headers.get('content-range'), 'bytes */10')
    assert.equal((await headBeyond.text()).length, 0)

    // The view key works for a range; no key is still refused.
    let bearer = await fetch(raw, {
      headers: {
        authorization: `Bearer ${created.view_key}`,
        range: 'bytes=0-3',
      },
    })
    assert.equal(bearer.status, 206)
    assert.equal(await bearer.text(), 'abcd')

    let anonymous = await fetch(raw, { headers: { range: 'bytes=0-3' } })
    assert.equal(anonymous.status, 401)
  } finally {
    store.close()
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('share /raw sends a strong ETag per version, and answers 304', async () => {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-test-'))
  let options = parseShareArgs(['--data-dir', dataDir, '--brand', 'Validators'])
  let secrets = {
    adminKey: 'a_etag_key_1234567890',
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
    let cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]

    let upload = await fetch(`${base}/api/admin/files`, {
      method: 'POST',
      headers: {
        cookie,
        'Content-Type': 'text/plain',
        'X-Filename': encodeURIComponent('validators.txt'),
        'X-Slug': 'validators',
      },
      body: 'first version',
    })
    assert.equal(upload.status, 201)
    let created = (await upload.json()) as { id: number }

    let first = await fetch(`${base}/raw/validators`, { headers: { cookie } })
    assert.equal(first.status, 200)
    let etag = first.headers.get('etag')
    // A strong validator: quoted, not `W/`, and tied to the version row.
    assert.match(etag ?? '', /^"v\d+"$/)
    assert.equal(await first.text(), 'first version')

    let notModified = await fetch(`${base}/raw/validators`, {
      headers: { cookie, 'if-none-match': etag! },
    })
    assert.equal(notModified.status, 304)
    assert.equal(notModified.headers.get('etag'), etag)
    assert.equal((await notModified.text()).length, 0)

    // The property that makes resume safe: a new version changes the ETag.
    let versionUpload = await fetch(
      `${base}/api/admin/files/${created.id}/versions`,
      {
        method: 'POST',
        headers: {
          cookie,
          'Content-Type': 'text/plain',
          'X-Filename': encodeURIComponent('validators.txt'),
          'X-Expected-Version': '1',
        },
        body: 'second version, longer',
      },
    )
    assert.equal(versionUpload.status, 200)

    let second = await fetch(`${base}/raw/validators`, { headers: { cookie } })
    assert.equal(second.status, 200)
    assert.notEqual(second.headers.get('etag'), etag)
    assert.equal(await second.text(), 'second version, longer')

    // An old validator must not be answered with 304 for the new content.
    let stale = await fetch(`${base}/raw/validators`, {
      headers: { cookie, 'if-none-match': etag! },
    })
    assert.equal(stale.status, 200)
    assert.equal(await stale.text(), 'second version, longer')
  } finally {
    store.close()
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('share version list names each version viewer', async () => {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-test-'))
  let options = parseShareArgs(['--data-dir', dataDir, '--brand', 'Viewers'])
  let secrets = {
    adminKey: 'a_viewer_key_1234567890',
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
    let cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]

    let upload = await fetch(`${base}/api/admin/files`, {
      method: 'POST',
      headers: {
        cookie,
        'Content-Type': 'text/plain',
        'X-Filename': encodeURIComponent('notes.txt'),
        'X-Slug': 'notes',
      },
      body: 'first version',
    })
    assert.equal(upload.status, 201)
    let created = (await upload.json()) as { id: number }

    // A later version can be binary; the row must say so, or the panel would
    // offer a diff of bytes that are not text.
    let binary = await fetch(`${base}/api/admin/files/${created.id}/versions`, {
      method: 'POST',
      headers: {
        cookie,
        'Content-Type': 'image/png',
        'X-Filename': encodeURIComponent('chart.png'),
        'X-Expected-Version': '1',
      },
      body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
    })
    assert.equal(binary.status, 200)

    let list = await fetch(`${base}/api/admin/files/${created.id}/versions`, {
      headers: { cookie },
    })
    assert.equal(list.status, 200)
    let rows = (await list.json()) as {
      version: number
      viewer: string
      current: boolean
    }[]
    assert.deepEqual(
      rows.map(row => [row.version, row.viewer, row.current]),
      [
        [2, 'image', true],
        [1, 'text', false],
      ],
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

test('share version uploads store their line counts against the predecessor', async () => {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-test-'))
  let options = parseShareArgs(['--data-dir', dataDir, '--brand', 'Counts'])
  let secrets = {
    adminKey: 'a_counts_key_1234567890',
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
    let cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]

    let upload = await fetch(`${base}/api/admin/files`, {
      method: 'POST',
      headers: {
        cookie,
        'Content-Type': 'text/markdown',
        'X-Filename': encodeURIComponent('notes.md'),
        'X-Slug': 'counts',
      },
      body: 'a\nb\nc\n',
    })
    assert.equal(upload.status, 201)
    let created = (await upload.json()) as { id: number }

    async function addVersion(body: string, expected: number) {
      let response = await fetch(
        `${base}/api/admin/files/${created.id}/versions`,
        {
          method: 'POST',
          headers: {
            cookie,
            'Content-Type': 'text/markdown',
            'X-Filename': encodeURIComponent('notes.md'),
            'X-Expected-Version': String(expected),
          },
          body,
        },
      )
      assert.equal(response.status, 200)
    }

    async function counts() {
      let response = await fetch(
        `${base}/api/admin/files/${created.id}/versions`,
        { headers: { cookie } },
      )
      assert.equal(response.status, 200)
      let rows = (await response.json()) as {
        version: number
        lines_added: number | null
        lines_removed: number | null
      }[]
      return rows.map(row => [row.version, row.lines_added, row.lines_removed])
    }

    // The first version has nothing to compare against.
    assert.deepEqual(await counts(), [[1, null, null]])

    // v2 removes `b` and adds `B` + `d`; v3 adds `e`.
    await addVersion('a\nB\nc\nd\n', 1)
    await addVersion('a\nB\nc\nd\ne\n', 2)

    // A deleted version keeps its blob, so the step into v4 is still v3 → v4.
    let deleted = await fetch(
      `${base}/api/admin/files/${created.id}/versions/3`,
      { method: 'DELETE', headers: { cookie } },
    )
    assert.equal(deleted.status, 204)

    // A deleted version's link still 404s, but the compare picker opts in to
    // its bytes: the blob is kept, and that step may be what the reader wants.
    let hidden = await fetch(`${base}/api/files/counts?version=3`, {
      headers: { cookie },
    })
    assert.equal(hidden.status, 404)
    let peek = await fetch(
      `${base}/api/files/counts?version=3&allow_deleted=1`,
      { headers: { cookie } },
    )
    assert.equal(peek.status, 200)
    let peeked = (await peek.json()) as { version: number; content?: string }
    assert.equal(peeked.version, 3)
    assert.equal(peeked.content, 'a\nB\nc\nd\ne\n')

    await addVersion('a\nB\nc\nd\nE\n', 2)

    assert.deepEqual(await counts(), [
      [4, 1, 1],
      [3, 1, 0],
      [2, 2, 1],
      [1, null, null],
    ])
  } finally {
    store.close()
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('share version uploads store no line counts when either side is binary', async () => {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-test-'))
  let options = parseShareArgs(['--data-dir', dataDir, '--brand', 'Binary counts'])
  let secrets = {
    adminKey: 'a_binary_counts_key_1234567890',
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
    let cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]

    let upload = await fetch(`${base}/api/admin/files`, {
      method: 'POST',
      headers: {
        cookie,
        'Content-Type': 'text/markdown',
        'X-Filename': encodeURIComponent('notes.md'),
        'X-Slug': 'binary-counts',
      },
      body: 'a\nb\n',
    })
    assert.equal(upload.status, 201)
    let created = (await upload.json()) as { id: number }

    async function addVersion(input: {
      expected: number
      filename: string
      mime: string
      body: string | ArrayBuffer
    }) {
      let response = await fetch(
        `${base}/api/admin/files/${created.id}/versions`,
        {
          method: 'POST',
          headers: {
            cookie,
            'Content-Type': input.mime,
            'X-Filename': encodeURIComponent(input.filename),
            'X-Expected-Version': String(input.expected),
          },
          body: input.body,
        },
      )
      assert.equal(response.status, 200)
    }

    // Text → binary stores nothing, and binary → text stores nothing either.
    await addVersion({
      expected: 1,
      filename: 'shot.png',
      mime: 'image/png',
      body: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]).buffer,
    })
    await addVersion({
      expected: 2,
      filename: 'notes.md',
      mime: 'text/markdown',
      body: 'a\nb\nc\n',
    })

    let response = await fetch(
      `${base}/api/admin/files/${created.id}/versions`,
      { headers: { cookie } },
    )
    let rows = (await response.json()) as {
      version: number
      lines_added: number | null
      lines_removed: number | null
    }[]
    assert.deepEqual(
      rows.map(row => [row.version, row.lines_added, row.lines_removed]),
      [
        [3, null, null],
        [2, null, null],
        [1, null, null],
      ],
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

test('share /raw answers a stale If-Range with the whole new version', async () => {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-test-'))
  let options = parseShareArgs(['--data-dir', dataDir, '--brand', 'If-Range'])
  let secrets = {
    adminKey: 'a_ifrange_key_1234567890',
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
    let cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]

    let upload = await fetch(`${base}/api/admin/files`, {
      method: 'POST',
      headers: {
        cookie,
        'Content-Type': 'text/plain',
        'X-Filename': encodeURIComponent('resume.txt'),
        'X-Slug': 'resume',
      },
      body: 'first version',
    })
    assert.equal(upload.status, 201)
    let created = (await upload.json()) as { id: number }
    let old = (await fetch(`${base}/raw/resume`, { headers: { cookie } }))
      .headers.get('etag')!
    assert.match(old, /^"v\d+"$/)

    // A new upload of the same slug: the bytes behind the URL changed.
    let versionUpload = await fetch(
      `${base}/api/admin/files/${created.id}/versions`,
      {
        method: 'POST',
        headers: {
          cookie,
          'Content-Type': 'text/plain',
          'X-Filename': encodeURIComponent('resume.txt'),
          'X-Expected-Version': '1',
        },
        body: 'second version, longer',
      },
    )
    assert.equal(versionUpload.status, 200)
    let current = 'second version, longer'
    let fresh = (await fetch(`${base}/raw/resume`, { headers: { cookie } }))
      .headers.get('etag')!
    assert.notEqual(fresh, old)

    // The current validator honours the range.
    let matched = await fetch(`${base}/raw/resume`, {
      headers: { cookie, range: 'bytes=0-5', 'if-range': fresh },
    })
    assert.equal(matched.status, 206)
    assert.equal(matched.headers.get('content-range'), `bytes 0-5/${current.length}`)
    assert.equal(matched.headers.get('content-length'), '6')
    assert.equal(await matched.text(), 'second')

    // The validator from before the upload must not splice: whole body, 200.
    let stale = await fetch(`${base}/raw/resume`, {
      headers: { cookie, range: 'bytes=0-5', 'if-range': old },
    })
    assert.equal(stale.status, 200)
    assert.equal(stale.headers.get('content-range'), null)
    assert.equal(stale.headers.get('content-length'), String(current.length))
    assert.equal(await stale.text(), current)

    // A stale validator wins over an unsatisfiable range too: 200, not 416.
    let unsatisfiable = await fetch(`${base}/raw/resume`, {
      headers: { cookie, range: 'bytes=999999-', 'if-range': old },
    })
    assert.equal(unsatisfiable.status, 200)
    assert.equal(unsatisfiable.headers.get('content-range'), null)
    assert.equal(await unsatisfiable.text(), current)

    // Without a Range, If-Range is meaningless and changes nothing.
    let plain = await fetch(`${base}/raw/resume`, {
      headers: { cookie, 'if-range': old },
    })
    assert.equal(plain.status, 200)
    assert.equal(await plain.text(), current)
  } finally {
    store.close()
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('share /raw answers 404 when the row exists but its blob is gone', async () => {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-test-'))
  let options = parseShareArgs(['--data-dir', dataDir, '--brand', 'Lost blob'])
  let secrets = {
    adminKey: 'a_lost_key_1234567890',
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
    let cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]

    let upload = async (slug: string, filename: string, body: string) => {
      let response = await fetch(`${base}/api/admin/files`, {
        method: 'POST',
        headers: {
          cookie,
          'Content-Type': 'text/plain',
          'X-Filename': encodeURIComponent(filename),
          'X-Slug': slug,
        },
        body,
      })
      assert.equal(response.status, 201)
      return (await response.json()) as { id: number; slug: string }
    }
    let lost = await upload('lost', 'lost.txt', 'gone soon')
    let kept = await upload('kept', 'kept.txt', 'kept!')

    // Delete the payload but not the row: the same window as a row inserted
    // before its atomic rename lands, or a purge that raced the request.
    let version = store.getCurrentVersion(lost.id)
    assert.ok(version, 'the upload must have a current version')
    let blob = blobPath(path.join(dataDir, 'uploads'), version.id, version.filename)
    assert.ok(fs.existsSync(blob), 'the upload must have written a blob')
    fs.rmSync(blob)

    let missing = await fetch(`${base}/raw/${lost.slug}`, { headers: { cookie } })
    assert.equal(missing.status, 404)
    assert.equal(await missing.text(), 'Not found')
    assert.equal(store.getFileBySlug('lost')?.deleted_at, null)

    // The same instance still serves the untouched blob, whole and ranged.
    let healthy = await fetch(`${base}/raw/${kept.slug}`, { headers: { cookie } })
    assert.equal(healthy.status, 200)
    assert.equal(healthy.headers.get('content-length'), '5')
    assert.equal(await healthy.text(), 'kept!')

    let partial = await fetch(`${base}/raw/${kept.slug}`, {
      headers: { cookie, range: 'bytes=1-3' },
    })
    assert.equal(partial.status, 206)
    assert.equal(partial.headers.get('content-range'), 'bytes 1-3/5')
    assert.equal(partial.headers.get('content-length'), '3')
    assert.equal(await partial.text(), 'ept')
  } finally {
    store.close()
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('share recognises media by extension when the upload declares no usable type', async () => {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-test-'))
  let options = parseShareArgs(['--data-dir', dataDir, '--brand', 'Media'])
  let secrets = {
    adminKey: 'a_media_key_1234567890',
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
    let cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]

    // A Buffer body makes fetch send no Content-Type at all, like `curl -T`.
    let upload = async (
      filename: string,
      mime: string | null,
      slug: string,
      body: BodyInit,
    ) => {
      let headers: Record<string, string> = {
        cookie,
        'X-Filename': encodeURIComponent(filename),
        'X-Slug': slug,
      }
      if (mime !== null) headers['Content-Type'] = mime
      let response = await fetch(`${base}/api/admin/files`, {
        method: 'POST',
        headers,
        body,
      })
      assert.equal(response.status, 201)
      return (await response.json()) as {
        id: number
        slug: string
        viewer: string
      }
    }

    let octets = 'application/octet-stream'

    // the regression: curl -T song.m4a sends application/octet-stream
    let m4a = await upload(
      'mime-check.m4a',
      octets,
      'mime-m4a',
      Buffer.from([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70]),
    )
    assert.equal(m4a.viewer, 'audio')

    // absent type is as unhelpful as application/octet-stream
    let mp3 = await upload('track.mp3', null, 'mime-mp3', Buffer.alloc(32, 0x55))
    assert.equal(mp3.viewer, 'audio')

    let mp4 = await upload('clip.mp4', octets, 'mime-mp4', Buffer.alloc(32, 0x55))
    assert.equal(mp4.viewer, 'video')

    let webm = await upload('clip.webm', octets, 'mime-webm', Buffer.alloc(32, 0x55))
    assert.equal(webm.viewer, 'video')

    let weba = await upload('voice.weba', octets, 'mime-weba', Buffer.alloc(32, 0x55))
    assert.equal(weba.viewer, 'audio')

    let mkv = await upload('film.mkv', octets, 'mime-mkv', Buffer.alloc(32, 0x55))
    assert.equal(mkv.viewer, 'video')

    let apng = await upload(
      'still.apng',
      octets,
      'mime-apng',
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    )
    assert.equal(apng.viewer, 'image')
    let rawApng = await fetch(`${base}/raw/mime-apng`, { headers: { cookie } })
    assert.equal(rawApng.status, 200)
    assert.equal(rawApng.headers.get('content-type'), 'image/apng')
    assert.match(rawApng.headers.get('content-disposition') ?? '', /^inline;/)

    // raw bytes need a playable type, not octet-stream: the browser checks it
    let rawM4a = await fetch(`${base}/raw/mime-m4a`, { headers: { cookie } })
    assert.equal(rawM4a.status, 200)
    assert.equal(rawM4a.headers.get('content-type'), 'audio/mp4')
    assert.match(rawM4a.headers.get('content-disposition') ?? '', /^inline;/)

    // active content must keep the byte probe and the containment headers
    let html = await upload(
      'page.html',
      octets,
      'mime-html',
      Buffer.from('<!doctype html>\u0000<script>alert(1)</script>'),
    )
    assert.equal(html.viewer, 'download')
    let rawHtml = await fetch(`${base}/raw/mime-html`, { headers: { cookie } })
    assert.equal(rawHtml.status, 200)
    assert.equal(rawHtml.headers.get('content-type'), 'text/plain; charset=utf-8')
    assert.match(rawHtml.headers.get('content-disposition') ?? '', /^attachment;/)

    // readable HTML still opens as text for Source/Preview, while its raw
    // bytes stay a text/plain attachment
    let htmlText = await upload(
      'report.html',
      'text/html',
      'mime-html-text',
      Buffer.from('<!doctype html><html><body><h1>Report</h1></body></html>'),
    )
    assert.equal(htmlText.viewer, 'text')
    let htmlTextFile = (await (
      await fetch(`${base}/api/files/mime-html-text`, { headers: { cookie } })
    ).json()) as { viewer: string; content?: string }
    assert.equal(htmlTextFile.viewer, 'text')
    assert.equal(
      htmlTextFile.content,
      '<!doctype html><html><body><h1>Report</h1></body></html>',
    )
    let rawHtmlText = await fetch(`${base}/raw/mime-html-text`, {
      headers: { cookie },
    })
    assert.equal(rawHtmlText.status, 200)
    assert.equal(rawHtmlText.headers.get('content-type'), 'text/plain; charset=utf-8')
    assert.match(rawHtmlText.headers.get('content-disposition') ?? '', /^attachment;/)

    let svg = await upload(
      'icon.svg',
      octets,
      'mime-svg',
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg">\u0000</svg>'),
    )
    assert.notEqual(svg.viewer, 'image')
    assert.equal(svg.viewer, 'download')
    let rawSvg = await fetch(`${base}/raw/mime-svg`, { headers: { cookie } })
    assert.equal(rawSvg.status, 200)
    assert.equal(rawSvg.headers.get('content-type'), 'text/plain; charset=utf-8')
    assert.match(rawSvg.headers.get('content-disposition') ?? '', /^attachment;/)

    // a real declared type still wins over the extension
    let declared = await upload(
      'clip-declared.mp4',
      'text/plain',
      'mime-declared',
      Buffer.from('plain words'),
    )
    assert.equal(declared.viewer, 'text')
    let declaredFile = (await (
      await fetch(`${base}/api/files/mime-declared`, { headers: { cookie } })
    ).json()) as { viewer: string; content?: string }
    assert.equal(declaredFile.viewer, 'text')
    assert.equal(declaredFile.content, 'plain words')
  } finally {
    store.close()
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('a multi-chunk upload keeps one error listener on the write stream', async () => {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-test-'))
  let options = parseShareArgs(['--data-dir', dataDir, '--brand', 'Bulk'])
  let secrets = {
    adminKey: 'a_bulk_key_1234567890',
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

  let leaks: Error[] = []
  let collect = (warning: Error) => {
    if (warning.name === 'MaxListenersExceededWarning') leaks.push(warning)
  }
  process.on('warning', collect)
  try {
    let login = await fetch(`${base}/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `key=${encodeURIComponent(secrets.adminKey)}`,
      redirect: 'manual',
    })
    let cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]

    // 4 MB arrives as ~64 KB socket reads; measured locally at 56 drain waits,
    // five times past the 11th listener, where a per-wait leak goes public.
    let response = await fetch(`${base}/api/admin/files`, {
      method: 'POST',
      headers: {
        cookie,
        'Content-Type': 'application/octet-stream',
        'X-Filename': encodeURIComponent('bulk.bin'),
      },
      body: Buffer.alloc(4 * 1024 * 1024, 0x61),
    })
    assert.equal(response.status, 201)

    // a warning is emitted on the tick after the listener that tripped it
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(
      leaks.map(warning => warning.message),
      [],
      'the write stream leaked an error listener per backpressure wait',
    )
  } finally {
    process.off('warning', collect)
    store.close()
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('rotate-edit answers 409 when another file owns the key', async () => {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-test-'))
  let options = parseShareArgs(['--data-dir', dataDir, '--brand', 'Keys'])
  let secrets = {
    adminKey: 'a_keys_key_1234567890',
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
    let cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]

    let createFile = async (filename: string) => {
      let upload = await fetch(`${base}/api/admin/files`, {
        method: 'POST',
        headers: {
          cookie,
          'Content-Type': 'text/markdown',
          'X-Filename': encodeURIComponent(filename),
        },
        body: '# ' + filename,
      })
      assert.equal(upload.status, 201)
      return (await upload.json()) as {
        id: number
        edit_key: string
      }
    }
    let first = await createFile('first.md')
    let second = await createFile('second.md')

    // The second file owns this key, so the constraint must reject the first
    let taken = await fetch(
      `${base}/api/admin/files/${first.id}/rotate-edit`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${first.edit_key}`,
          'X-Edit-Key': second.edit_key,
        },
      },
    )
    assert.equal(taken.status, 409)
    assert.deepEqual(await taken.json(), {
      error: 'Edit key already in use',
    })

    // The failed rotation must leave the first file on its original key
    let keys = await fetch(`${base}/api/admin/files/${first.id}/keys`, {
      headers: { authorization: `Bearer ${first.edit_key}` },
    })
    assert.equal(keys.status, 200)
    assert.equal(
      ((await keys.json()) as { edit_key: string }).edit_key,
      first.edit_key,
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

test('rotate-edit accepts a free key and drops the old one', async () => {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-test-'))
  let options = parseShareArgs(['--data-dir', dataDir, '--brand', 'Keys'])
  let secrets = {
    adminKey: 'a_keys_key_1234567890',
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
    let cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]

    let upload = await fetch(`${base}/api/admin/files`, {
      method: 'POST',
      headers: {
        cookie,
        'Content-Type': 'text/markdown',
        'X-Filename': encodeURIComponent('note.md'),
      },
      body: '# hello',
    })
    assert.equal(upload.status, 201)
    let created = (await upload.json()) as { id: number; edit_key: string }

    let chosen = 'e_free_key_for_this_test'
    let rotate = await fetch(
      `${base}/api/admin/files/${created.id}/rotate-edit`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${created.edit_key}`,
          'X-Edit-Key': chosen,
        },
      },
    )
    assert.equal(rotate.status, 200)
    assert.deepEqual(await rotate.json(), { edit_key: chosen })

    let keys = await fetch(`${base}/api/admin/files/${created.id}/keys`, {
      headers: { authorization: `Bearer ${chosen}` },
    })
    assert.equal(keys.status, 200)
    assert.equal(
      ((await keys.json()) as { edit_key: string }).edit_key,
      chosen,
    )

    // The replaced key must stop opening the file
    let oldKey = await fetch(`${base}/api/admin/files/${created.id}/keys`, {
      headers: { authorization: `Bearer ${created.edit_key}` },
    })
    assert.equal(oldKey.status, 401)
  } finally {
    store.close()
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
