import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createShareServer, parseShareArgs } from '../../src/share/server.ts'
import { openStore } from '../../src/share/store.ts'

test('raw routes render html with ?preview=1 under a sandbox CSP', async () => {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-preview-html-'))
  let options = parseShareArgs(['--data-dir', dataDir, '--brand', 'Preview HTML'])
  let secrets = {
    adminKey: 'a_preview_html_key_1234567890',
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

    let upload = async (input: {
      name: string
      mime: string
      slug?: string
      directory?: string
      body: string
    }) => {
      let headers: Record<string, string> = {
        cookie: adminCookie,
        'Content-Type': input.mime,
        'X-Filename': input.name,
      }
      if (input.slug) headers['X-Slug'] = input.slug
      if (input.directory) headers['X-Directory'] = input.directory
      let response = await fetch(`${base}/api/admin/files`, {
        method: 'POST',
        headers,
        body: input.body,
      })
      assert.equal(response.status, 201)
      return (await response.json()) as {
        slug: string
        view_key: string
        edit_key: string
        directory_slug?: string
      }
    }

    let pageBody =
      '<!doctype html><html><head><title>Page</title></head><body><h1>Preview</h1></body></html>'
    let html = await upload({
      name: 'page.html',
      mime: 'text/html',
      slug: 'page',
      body: pageBody,
    })

    // plain /raw keeps the download containment for html
    let plain = await fetch(`${base}/raw/${html.slug}`, {
      headers: { authorization: `Bearer ${html.view_key}` },
    })
    assert.equal(plain.status, 200)
    assert.equal(plain.headers.get('content-type'), 'text/plain; charset=utf-8')
    assert.match(plain.headers.get('content-disposition') ?? '', /^attachment;/)
    assert.equal(plain.headers.get('content-security-policy'), null)

    let redeemed = await fetch(`${base}/api/view-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `key=${encodeURIComponent(html.view_key)}`,
    })
    assert.equal(redeemed.status, 200)
    let viewCookie = (redeemed.headers.get('set-cookie') ?? '').split(';')[0]

    let previewAuthHeaders: Record<string, string>[] = [
      { authorization: `Bearer ${html.view_key}` },
      { cookie: viewCookie },
    ]
    for (let headers of previewAuthHeaders) {
      let preview = await fetch(`${base}/raw/${html.slug}?preview=1`, {
        headers,
      })
      assert.equal(preview.status, 200)
      assert.equal(preview.headers.get('content-type'), 'text/html; charset=utf-8')
      assert.equal(preview.headers.get('content-disposition'), 'inline')
      assert.equal(preview.headers.get('x-content-type-options'), 'nosniff')
      assert.equal(preview.headers.get('cache-control'), 'private, no-cache')
      assert.equal(preview.headers.get('content-security-policy'), 'sandbox')
      assert.equal(preview.headers.get('set-cookie'), null)
      assert.equal(await preview.text(), pageBody)
    }

    let noAuth = await fetch(`${base}/raw/${html.slug}?preview=1`)
    assert.equal(noAuth.status, 401)
    let wrongAuth = await fetch(`${base}/raw/${html.slug}?preview=1`, {
      headers: { cookie: 'v_1=invalid' },
    })
    assert.equal(wrongAuth.status, 401)
    let unknown = await fetch(`${base}/raw/unknown?preview=1`, {
      headers: { authorization: `Bearer ${html.view_key}` },
    })
    assert.equal(unknown.status, 404)

    // non-html ignores ?preview=1 and answers the normal raw response
    let notesBody = 'plain notes\n'
    let notes = await upload({
      name: 'notes.txt',
      mime: 'text/plain',
      slug: 'notes',
      body: notesBody,
    })
    let notesPreview = await fetch(`${base}/raw/${notes.slug}?preview=1`, {
      headers: { authorization: `Bearer ${notes.view_key}` },
    })
    assert.equal(notesPreview.status, 200)
    assert.match(notesPreview.headers.get('content-type') ?? '', /^text\/plain/)
    assert.match(notesPreview.headers.get('content-disposition') ?? '', /^inline;/)
    assert.equal(notesPreview.headers.get('content-security-policy'), null)
    assert.equal(await notesPreview.text(), notesBody)

    // directory members use the same preview flag on the directory raw route
    let createdDirectory = await fetch(`${base}/api/admin/directories`, {
      method: 'POST',
      headers: { cookie: adminCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Docs' }),
    })
    assert.equal(createdDirectory.status, 201)
    let directory = (await createdDirectory.json()) as {
      slug: string
      view_key: string
    }
    let memberBody =
      '<!doctype html><html><body><h1>Member</h1><img src="pic.png"></body></html>'
    let member = await upload({
      name: 'page.html',
      mime: 'text/html',
      slug: 'page',
      directory: directory.slug,
      body: memberBody,
    })
    assert.equal(member.directory_slug, directory.slug)
    let memberPreview = await fetch(
      `${base}/d/${directory.slug}/raw/page.html?preview=1`,
      { headers: { authorization: `Bearer ${directory.view_key}` } },
    )
    assert.equal(memberPreview.status, 200)
    assert.equal(memberPreview.headers.get('content-type'), 'text/html; charset=utf-8')
    assert.equal(memberPreview.headers.get('content-disposition'), 'inline')
    assert.equal(memberPreview.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(memberPreview.headers.get('cache-control'), 'private, no-cache')
    assert.equal(memberPreview.headers.get('content-security-policy'), 'sandbox')
    assert.equal(memberPreview.headers.get('set-cookie'), null)
    assert.equal(await memberPreview.text(), memberBody)

    let memberPlain = await fetch(`${base}/d/${directory.slug}/raw/page.html`, {
      headers: { authorization: `Bearer ${directory.view_key}` },
    })
    assert.equal(memberPlain.status, 200)
    assert.equal(memberPlain.headers.get('content-type'), 'text/plain; charset=utf-8')
    assert.match(memberPlain.headers.get('content-disposition') ?? '', /^attachment;/)

    let memberNoAuth = await fetch(
      `${base}/d/${directory.slug}/raw/page.html?preview=1`,
    )
    assert.equal(memberNoAuth.status, 401)

    let memberNotes = await upload({
      name: 'notes.txt',
      mime: 'text/plain',
      slug: 'notes',
      directory: directory.slug,
      body: notesBody,
    })
    let memberNotesPreview = await fetch(
      `${base}/d/${directory.slug}/raw/${memberNotes.slug}?preview=1`,
      { headers: { authorization: `Bearer ${directory.view_key}` } },
    )
    assert.equal(memberNotesPreview.status, 200)
    assert.match(
      memberNotesPreview.headers.get('content-type') ?? '',
      /^text\/plain/,
    )
    assert.equal(memberNotesPreview.headers.get('content-security-policy'), null)
    assert.equal(await memberNotesPreview.text(), notesBody)
  } finally {
    store.close()
    await new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
