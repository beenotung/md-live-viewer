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

async function startServer(options?: {
  dataDir?: string
  dbFile?: string
}): Promise<Harness> {
  let dataDir =
    options?.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-auth-'))
  let args = parseShareArgs(['--data-dir', dataDir, '--brand', 'Auth Test'])
  let secrets = {
    adminKey: 'a_auth_test_key_1234567890',
    cookieSecret: 'test-cookie-secret',
  }
  let store = await openStore({
    dbFile: options?.dbFile ?? path.join(dataDir, 'db.sqlite3'),
  })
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
      if (!options?.dataDir) {
        fs.rmSync(dataDir, { recursive: true, force: true })
      }
    },
  }
}

function cookiePayload(setCookie: string | null): Record<string, unknown> {
  assert.ok(setCookie, 'expected a Set-Cookie header')
  let first = setCookie.split(';')[0]
  let value = first.slice('ms_admin='.length)
  let body = value.slice(0, value.lastIndexOf('.'))
  return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Record<
    string,
    unknown
  >
}

async function login(
  base: string,
  key: string,
): Promise<{ status: number; setCookie: string | null; body: string }> {
  let response = await fetch(`${base}/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `key=${encodeURIComponent(key)}`,
    redirect: 'manual',
  })
  return {
    status: response.status,
    setCookie: response.headers.get('set-cookie'),
    body: await response.text(),
  }
}

test('admin login accepts master and API keys with distinct cookie identities', async () => {
  let harness = await startServer()
  try {
    let master = await login(harness.base, 'a_auth_test_key_1234567890')
    assert.equal(master.status, 302)
    let masterPayload = cookiePayload(master.setCookie)
    assert.equal(masterPayload.role, 'admin')
    assert.equal(masterPayload.key_id, undefined)

    let alice = harness.store.createApiKey({
      name: 'alice',
      key: 'a_alice_login_key_1234567890',
      expires_at: '2099-01-01T00:00:00.000Z',
      now: '2026-12-30T00:00:00.000Z',
    })
    let apiLogin = await login(harness.base, alice.key)
    assert.equal(apiLogin.status, 302)
    assert.equal(apiLogin.setCookie ? true : false, true)
    let apiPayload = cookiePayload(apiLogin.setCookie)
    assert.equal(apiPayload.role, 'admin')
    assert.equal(apiPayload.key_id, alice.id)
    assert.ok(harness.store.getApiKey(alice.id)?.last_used_at)

    let masterCookie = master.setCookie!.split(';')[0]
    let apiCookie = apiLogin.setCookie!.split(';')[0]

    let masterKey = await fetch(`${harness.base}/api/admin/key`, {
      headers: { cookie: masterCookie },
    })
    assert.equal(masterKey.status, 200)
    assert.deepEqual(await masterKey.json(), {
      key: 'a_auth_test_key_1234567890',
    })

    let apiKey = await fetch(`${harness.base}/api/admin/key`, {
      headers: { cookie: apiCookie },
    })
    assert.equal(apiKey.status, 403)
    assert.deepEqual(await apiKey.json(), { error: 'Master key required' })

    let app = await fetch(`${harness.base}/admin`, {
      headers: { cookie: apiCookie },
    })
    assert.equal(app.status, 200)

    let files = await fetch(`${harness.base}/api/admin/files`, {
      headers: { cookie: apiCookie },
    })
    assert.equal(files.status, 200)

    // /api/view-key accepts an API key as an admin login too.
    let viewKey = await fetch(`${harness.base}/api/view-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `key=${encodeURIComponent(alice.key)}`,
    })
    assert.equal(viewKey.status, 200)
    assert.deepEqual(await viewKey.json(), { ok: true, admin: true })
    let viewPayload = cookiePayload(viewKey.headers.get('set-cookie'))
    assert.equal(viewPayload.key_id, alice.id)
  } finally {
    await harness.close()
  }
})

test('expired and revoked API keys are rejected at login and on existing sessions', async () => {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-auth-exp-'))
  let dbFile = path.join(dataDir, 'db.sqlite3')
  let harness = await startServer({ dataDir, dbFile })
  try {
    let { DatabaseSync } = await import('node:sqlite')
    let db = new DatabaseSync(dbFile)
    try {
      db.exec('PRAGMA busy_timeout = 5000')

      let alice = harness.store.createApiKey({
        name: 'alice',
        key: 'a_alice_expiry_key_1234567890',
        expires_at: '2099-01-01T00:00:00.000Z',
        now: '2026-12-30T00:00:00.000Z',
      })
      let loginResult = await login(harness.base, alice.key)
      assert.equal(loginResult.status, 302)
      let cookie = loginResult.setCookie!.split(';')[0]

      // Live session works, then expiry ends it on the next request.
      let ok = await fetch(`${harness.base}/api/admin/key`, {
        headers: { cookie },
      })
      assert.equal(ok.status, 403)
      db.prepare('UPDATE api_key SET expires_at = ? WHERE id = ?').run(
        '2020-01-01T00:00:00.000Z',
        alice.id,
      )
      let expiredSession = await fetch(`${harness.base}/api/admin/key`, {
        headers: { cookie },
      })
      assert.equal(expiredSession.status, 401)
      assert.deepEqual(await expiredSession.json(), {
        error: 'This API key has expired',
      })

      let expiredLogin = await login(harness.base, alice.key)
      assert.equal(expiredLogin.status, 401)
      assert.equal(expiredLogin.setCookie, null)
      assert.match(expiredLogin.body, /This API key has expired/)

      let expiredViewKey = await fetch(`${harness.base}/api/view-key`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `key=${encodeURIComponent(alice.key)}`,
      })
      assert.equal(expiredViewKey.status, 401)
      assert.equal(expiredViewKey.headers.get('set-cookie'), null)
      assert.deepEqual(await expiredViewKey.json(), {
        error: 'This API key has expired',
      })

      // Revocation also ends an already-issued session.
      db.prepare('UPDATE api_key SET expires_at = NULL WHERE id = ?').run(
        alice.id,
      )
      assert.ok(
        harness.store.revokeApiKey(alice.id, '2026-12-30T01:00:00.000Z'),
      )
      let revokedSession = await fetch(`${harness.base}/api/admin/key`, {
        headers: { cookie },
      })
      assert.equal(revokedSession.status, 401)
      assert.deepEqual(await revokedSession.json(), {
        error: 'This API key was revoked',
      })

      let revokedLogin = await login(harness.base, alice.key)
      assert.equal(revokedLogin.status, 401)
      assert.equal(revokedLogin.setCookie, null)
      assert.match(revokedLogin.body, /This API key was revoked/)

      let revokedViewKey = await fetch(`${harness.base}/api/view-key`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `key=${encodeURIComponent(alice.key)}`,
      })
      assert.equal(revokedViewKey.status, 401)
      assert.deepEqual(await revokedViewKey.json(), {
        error: 'This API key was revoked',
      })
    } finally {
      db.close()
    }
  } finally {
    await harness.close()
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('admin page shows key management to the master and the key name to an API-key user', async () => {
  let vm = await import('node:vm')
  let harness = await startServer()
  try {
    let alice = harness.store.createApiKey({
      name: 'alice',
      key: 'a_alice_ui_key_1234567890',
      now: '2026-12-30T00:00:00.000Z',
    })
    let master = await login(harness.base, 'a_auth_test_key_1234567890')
    let masterCookie = master.setCookie!.split(';')[0]
    let apiLogin = await login(harness.base, alice.key)
    let apiCookie = apiLogin.setCookie!.split(';')[0]

    let masterPage = await fetch(`${harness.base}/admin`, {
      headers: { cookie: masterCookie },
    })
    assert.equal(masterPage.status, 200)
    let masterHtml = await masterPage.text()
    assert.match(masterHtml, /id="apiKeysSection"/)
    assert.match(masterHtml, /<summary>Master key<\/summary>/)
    assert.match(
      masterHtml,
      /id="headerIdentity"[^>]*data-role="master"[^>]*>Master key</,
    )
    assert.match(masterHtml, /Create API key/)
    let masterTabs = [
      ...masterHtml.matchAll(/data-tab="([^"]+)"/g),
    ].map(match => match[1])
    assert.deepEqual(masterTabs, ['overview', 'dirs', 'files', 'api'])
    assert.match(
      masterHtml,
      /id="overviewTab" class="tab-panel" data-tab-panel="overview"/,
    )
    assert.doesNotMatch(masterHtml, /id="overviewTab"[^>]*hidden/)
    assert.match(
      masterHtml,
      /class="tab active"[^>]*data-tab="overview"[^>]*aria-selected="true"/,
    )
    assert.match(masterHtml, /id="apiKeysSection"/)
    assert.match(masterHtml, /id="statsCards"/)
    assert.match(masterHtml, /id="recentList"/)
    assert.match(masterHtml, /id="viewedRecentList"/)
    assert.match(masterHtml, /Recently viewed by others/)
    assert.doesNotMatch(masterHtml, /id="recentOpenedList"/)
    assert.doesNotMatch(masterHtml, /Recently opened by you/)
    assert.doesNotMatch(masterHtml, /data-tab="recent"/)
    assert.doesNotMatch(masterHtml, /id="recentTab"/)
    assert.doesNotMatch(masterHtml, /id="recentOpenedShowAll"/)
    assert.ok(
      masterHtml.indexOf('id="adminTabs"') < masterHtml.indexOf('id="overviewTab"'),
    )
    assert.ok(
      masterHtml.indexOf('id="overviewTab"') < masterHtml.indexOf('id="apiTab"'),
    )
    assert.ok(masterHtml.indexOf('id="apiTab"') < masterHtml.indexOf('id="dirsTab"'))
    assert.ok(
      masterHtml.indexOf('id="dirsTab"') < masterHtml.indexOf('id="filesTab"'),
    )
    let apiTabHtml = masterHtml.slice(
      masterHtml.indexOf('id="apiTab"'),
      masterHtml.indexOf('id="dirsTab"'),
    )
    assert.match(apiTabHtml, /id="keyBox"/)
    assert.match(apiTabHtml, /id="apiKeysSection"/)
    assert.doesNotMatch(apiTabHtml, /id="drop"/)
    assert.ok(masterHtml.indexOf('id="drop"') < masterHtml.indexOf('id="adminTabs"'))
    let filesTabHtml = masterHtml.slice(
      masterHtml.indexOf('id="filesTab"'),
      masterHtml.indexOf('id="directoryView"'),
    )
    assert.doesNotMatch(filesTabHtml, /id="drop"/)
    assert.match(filesTabHtml, /id="files"/)
    let dirsTabHtml = masterHtml.slice(
      masterHtml.indexOf('id="dirsTab"'),
      masterHtml.indexOf('id="filesTab"'),
    )
    assert.match(dirsTabHtml, /id="dirTitle"/)
    assert.doesNotMatch(dirsTabHtml, /<h2>Create directory<\/h2>/)
    assert.match(
      masterHtml,
      /id="filesTab" class="tab-panel" data-tab-panel="files" hidden/,
    )
    assert.doesNotMatch(
      masterHtml.slice(
        masterHtml.indexOf('id="apiTab"'),
        masterHtml.indexOf('id="dirsTab"'),
      ),
      /data-tab-panel="api" [^>]*hidden[^>]*>\s*$/,
    )
    assert.match(
      masterHtml,
      /id="apiTab" class="tab-panel" data-tab-panel="api" hidden/,
    )
    assert.match(
      masterHtml,
      /id="dirsTab" class="tab-panel" data-tab-panel="dirs" hidden/,
    )
    let masterScript = [
      ...masterHtml.matchAll(/<script>([\s\S]*?)<\/script>/g),
    ].find(match => match[1].includes('function renderApiKeys'))
    assert.ok(masterScript)
    assert.doesNotThrow(() => new vm.Script(masterScript[1]))

    let apiPage = await fetch(`${harness.base}/admin`, {
      headers: { cookie: apiCookie },
    })
    assert.equal(apiPage.status, 200)
    let apiHtml = await apiPage.text()
    assert.doesNotMatch(apiHtml, /apiKeysSection/)
    assert.doesNotMatch(apiHtml, /API keys/)
    assert.doesNotMatch(apiHtml, /id="keyBox"/)
    assert.doesNotMatch(apiHtml, /Master key/)
    assert.match(
      apiHtml,
      /id="headerIdentity"[^>]*data-role="api_key"[^>]*>alice</,
    )
    let apiTabs = [...apiHtml.matchAll(/data-tab="([^"]+)"/g)].map(
      match => match[1],
    )
    assert.deepEqual(apiTabs, ['overview', 'dirs', 'files', 'recent'])
    assert.doesNotMatch(apiHtml, /id="apiTab"/)
    assert.match(apiHtml, /id="overviewTab"/)
    assert.match(apiHtml, /id="recentList"/)
    assert.match(apiHtml, /id="viewedRecentList"/)
    assert.match(apiHtml, /id="recentOpenedList"/)
    assert.match(apiHtml, /id="recentOpenedShowAll"/)
    assert.match(apiHtml, /Recently opened by you/)
    assert.match(
      apiHtml,
      /id="recentTab" class="tab-panel" data-tab-panel="recent" hidden/,
    )
    assert.match(apiHtml, /id="recentOpenedTable"/)
    assert.match(apiHtml, /id="clearRecentOpenedTab"/)
    assert.match(apiHtml, /data-tab="recent"[^>]*>Recent</)
    assert.ok(
      apiHtml.indexOf('id="filesTab"') < apiHtml.indexOf('id="recentTab"'),
    )
    assert.match(apiHtml, /<th>Viewed<\/th>/)
    assert.match(apiHtml, /<main>\s*<div id="drop"/)
    assert.ok(apiHtml.indexOf('id="drop"') < apiHtml.indexOf('id="adminTabs"'))
    assert.match(apiHtml, /id="filesTab"[^>]*hidden[^>]*>\s*<div class="filter-row"/)

    assert.ok(harness.store.updateApiKey(alice.id, { name: 'alice-wong' }))
    let renamedPage = await fetch(`${harness.base}/admin`, {
      headers: { cookie: apiCookie },
    })
    assert.equal(renamedPage.status, 200)
    let renamedHtml = await renamedPage.text()
    assert.match(
      renamedHtml,
      /id="headerIdentity"[^>]*data-role="api_key"[^>]*>alice-wong</,
    )
    let apiScript = [
      ...apiHtml.matchAll(/<script>([\s\S]*?)<\/script>/g),
    ].find(match => match[1].includes('function uploadBatch'))
    assert.ok(apiScript)
    assert.doesNotThrow(() => new vm.Script(apiScript[1]))

    // The directory page keeps an always-visible drop zone and no tab bar.
    let dir = harness.store.createDirectory({
      slug: 'page-dir',
      title: 'Page Dir',
      view_key: 'v_page_dir',
      edit_key: 'e_page_dir',
      now: '2026-12-30T00:00:00.000Z',
    })
    let directoryPage = await fetch(
      `${harness.base}/admin/directories/${dir.id}`,
      { headers: { cookie: masterCookie } },
    )
    assert.equal(directoryPage.status, 200)
    let directoryHtml = await directoryPage.text()
    assert.doesNotMatch(directoryHtml, /id="adminTabs"/)
    assert.match(directoryHtml, /<main>\s*<div id="drop"/)
    assert.match(directoryHtml, /id="adminHome" hidden/)
  } finally {
    await harness.close()
  }
})

test('an expired API key counts as a failed admin login attempt', async () => {
  let harness = await startServer()
  try {
    let expired = harness.store.createApiKey({
      name: 'stale',
      key: 'a_stale_login_key_1234567890',
      expires_at: '2020-01-01T00:00:00.000Z',
      now: '2026-12-30T00:00:00.000Z',
    })
    let attempt = () =>
      fetch(`${harness.base}/admin/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Forwarded-For': '198.51.100.77',
        },
        body: `key=${encodeURIComponent(expired.key)}`,
        redirect: 'manual',
      })
    for (let index = 0; index < 10; index++) {
      assert.equal((await attempt()).status, 401)
    }
    let blocked = await attempt()
    assert.equal(blocked.status, 429)
    assert.ok(Number(blocked.headers.get('retry-after')) > 0)
  } finally {
    await harness.close()
  }
})
