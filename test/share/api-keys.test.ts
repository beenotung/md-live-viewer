import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { deflateRawSync } from 'node:zlib'
import { createShareServer, parseShareArgs } from '../../src/share/server.ts'
import { openStore } from '../../src/share/store.ts'
import { crc32 } from '../../src/share/zip.ts'

type ApiKeyRow = {
  id: number
  name: string
  key: string
  created_at: string
  expires_at: string | null
  revoked_at: string | null
  last_used_at: string | null
}

type AdminFileRow = {
  id: number
  slug: string
  directory_id: number | null
  directory_slug: string | null
  owner_id: number | null
  title: string
  filename: string
  version: number
  view_key: string | null
  edit_key: string | null
}

type AdminFilesPage = {
  files: AdminFileRow[]
  total: number
  limit: number
  offset: number
}

type AdminDirectoryRow = {
  id: number
  slug: string
  title: string
  owner_id: number | null
  view_key: string
  edit_key: string
}

type AdminDirectoriesPage = {
  directories: AdminDirectoryRow[]
  total: number
  limit: number
  offset: number
}

type ZipEntryInput = {
  name: string
  data?: Buffer
  method?: number
}

function buildZip(entries: ZipEntryInput[]) {
  let parts: Buffer[] = []
  let centralParts: Buffer[] = []
  let offset = 0
  for (let entry of entries) {
    let data = entry.data ?? Buffer.alloc(0)
    let method = entry.method ?? 0
    let payload = method === 8 ? deflateRawSync(data) : data
    let crc = crc32(data)
    let name = Buffer.from(entry.name, 'utf8')
    let local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    let localOffset = offset
    parts.push(local, name, payload)
    offset += local.length + name.length + payload.length

    let central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE((3 << 8) | 20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(payload.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt32LE(0o100644 * 0x10000, 38)
    central.writeUInt32LE(localOffset, 42)
    centralParts.push(central, name)
  }
  let centralOffset = offset
  let central = Buffer.concat(centralParts)
  let eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(central.length, 12)
  eocd.writeUInt32LE(centralOffset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...parts, central, eocd])
}

async function startHarness() {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-apikeys-'))
  let options = parseShareArgs(['--data-dir', dataDir, '--brand', 'Keys'])
  let secrets = {
    adminKey: 'a_apikeys_test_key_1234567890',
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
  let loginCookie = async (key: string): Promise<string> => {
    let response = await fetch(`${base}/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `key=${encodeURIComponent(key)}`,
      redirect: 'manual',
    })
    assert.equal(response.status, 302)
    return (response.headers.get('set-cookie') ?? '').split(';')[0]
  }
  let masterCookie = await loginCookie(secrets.adminKey)
  return {
    base,
    store,
    secrets,
    masterCookie,
    loginCookie,
    async close() {
      store.close()
      await new Promise<void>(resolve => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
      fs.rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

async function createKey(
  base: string,
  masterCookie: string,
  body: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  let response = await fetch(`${base}/api/admin/api-keys`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie: masterCookie },
    body: JSON.stringify(body),
  })
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  }
}

async function uploadFile(
  base: string,
  cookie: string,
  filename: string,
  content = '# hello\n',
  directory?: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  let headers: Record<string, string> = {
    cookie,
    'Content-Type': 'text/markdown',
    'X-Filename': encodeURIComponent(filename),
  }
  if (directory) headers['X-Directory'] = encodeURIComponent(directory)
  let response = await fetch(`${base}/api/admin/files`, {
    method: 'POST',
    headers,
    body: content,
  })
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  }
}

async function createDirectory(
  base: string,
  cookie: string,
  title: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  let response = await fetch(`${base}/api/admin/directories`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie },
    body: JSON.stringify({ title }),
  })
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  }
}

test('master manages API keys and API-key sessions get 403 on key endpoints', async () => {
  let harness = await startHarness()
  try {
    let empty = await fetch(`${harness.base}/api/admin/api-keys`, {
      headers: { cookie: harness.masterCookie },
    })
    assert.equal(empty.status, 200)
    assert.deepEqual(await empty.json(), { api_keys: [] })

    let tooLongName = await createKey(harness.base, harness.masterCookie, {
      name: 'x'.repeat(201),
    })
    assert.equal(tooLongName.status, 400)
    assert.deepEqual(tooLongName.body, {
      error: 'Name must be at most 200 characters',
    })
    let badExpiry = await createKey(harness.base, harness.masterCookie, {
      name: 'bad',
      expires_at: 'not-a-date',
    })
    assert.equal(badExpiry.status, 400)
    assert.deepEqual(badExpiry.body, { error: 'Invalid expires_at' })
    let nonStringExpiry = await createKey(
      harness.base,
      harness.masterCookie,
      { name: 'bad', expires_at: 123 },
    )
    assert.equal(nonStringExpiry.status, 400)

    let expiresAt = '2099-01-01T00:00:00.000Z'
    let created = await createKey(harness.base, harness.masterCookie, {
      name: 'alice',
      expires_at: expiresAt,
    })
    assert.equal(created.status, 201)
    let alice = created.body.api_key as ApiKeyRow
    assert.equal(alice.name, 'alice')
    assert.match(alice.key, /^a_[A-Za-z0-9_-]+$/)
    assert.equal(alice.expires_at, expiresAt)
    assert.equal(alice.revoked_at, null)
    assert.equal(alice.last_used_at, null)

    let bobCreated = await createKey(harness.base, harness.masterCookie, {
      name: 'bob',
    })
    assert.equal(bobCreated.status, 201)
    let bob = bobCreated.body.api_key as ApiKeyRow
    assert.equal(bob.expires_at, null)

    let listed = (await (
      await fetch(`${harness.base}/api/admin/api-keys`, {
        headers: { cookie: harness.masterCookie },
      })
    ).json()) as { api_keys: ApiKeyRow[] }
    assert.deepEqual(
      listed.api_keys.map(key => key.name).sort(),
      ['alice', 'bob'],
    )

    let aliceCookie = await harness.loginCookie(alice.key)
    for (let request of [
      { method: 'GET', url: '/api/admin/api-keys' },
      {
        method: 'POST',
        url: '/api/admin/api-keys',
        body: JSON.stringify({ name: 'eve' }),
      },
      { method: 'POST', url: `/api/admin/api-keys/${bob.id}/revoke` },
    ]) {
      let response = await fetch(`${harness.base}${request.url}`, {
        method: request.method,
        headers: {
          cookie: aliceCookie,
          ...(request.body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: request.body,
      })
      assert.equal(response.status, 403, `${request.method} ${request.url}`)
      assert.deepEqual(await response.json(), { error: 'Master key required' })
    }
    assert.equal(harness.store.getApiKey(bob.id)?.revoked_at, null)
    assert.equal(
      harness.store.listApiKeys().length,
      2,
      'eve was not created by an API key',
    )

    let revoked = await fetch(
      `${harness.base}/api/admin/api-keys/${alice.id}/revoke`,
      { method: 'POST', headers: { cookie: harness.masterCookie } },
    )
    assert.equal(revoked.status, 200)
    let revokedBody = (await revoked.json()) as { api_key: ApiKeyRow }
    assert.ok(revokedBody.api_key.revoked_at)
    let revokedAt = revokedBody.api_key.revoked_at
    let again = await fetch(
      `${harness.base}/api/admin/api-keys/${alice.id}/revoke`,
      { method: 'POST', headers: { cookie: harness.masterCookie } },
    )
    assert.equal(again.status, 200)
    assert.equal(
      ((await again.json()) as { api_key: ApiKeyRow }).api_key.revoked_at,
      revokedAt,
      'revoke is idempotent',
    )
    let unknown = await fetch(
      `${harness.base}/api/admin/api-keys/9999/revoke`,
      { method: 'POST', headers: { cookie: harness.masterCookie } },
    )
    assert.equal(unknown.status, 404)
    assert.deepEqual(await unknown.json(), { error: 'API key not found' })
  } finally {
    await harness.close()
  }
})

test('API key creation defaults a blank name to unnamed and trims given names', async () => {
  let harness = await startHarness()
  try {
    let omitted = await createKey(harness.base, harness.masterCookie, {})
    assert.equal(omitted.status, 201)
    assert.equal((omitted.body.api_key as ApiKeyRow).name, 'unnamed')

    let empty = await createKey(harness.base, harness.masterCookie, {
      name: '',
    })
    assert.equal(empty.status, 201)
    assert.equal((empty.body.api_key as ApiKeyRow).name, 'unnamed')

    let whitespace = await createKey(harness.base, harness.masterCookie, {
      name: '   ',
    })
    assert.equal(whitespace.status, 201)
    assert.equal((whitespace.body.api_key as ApiKeyRow).name, 'unnamed')

    let trimmed = await createKey(harness.base, harness.masterCookie, {
      name: '  alice  ',
    })
    assert.equal(trimmed.status, 201)
    assert.equal((trimmed.body.api_key as ApiKeyRow).name, 'alice')

    let tooLong = await createKey(harness.base, harness.masterCookie, {
      name: 'x'.repeat(201),
    })
    assert.equal(tooLong.status, 400)
    assert.deepEqual(tooLong.body, {
      error: 'Name must be at most 200 characters',
    })

    let maxLength = await createKey(harness.base, harness.masterCookie, {
      name: 'y'.repeat(200),
    })
    assert.equal(maxLength.status, 201)
    assert.equal((maxLength.body.api_key as ApiKeyRow).name, 'y'.repeat(200))
  } finally {
    await harness.close()
  }
})

test('master renames API keys and rename is master-only', async () => {
  let harness = await startHarness()
  try {
    let created = await createKey(harness.base, harness.masterCookie, {
      name: 'alice',
    })
    assert.equal(created.status, 201)
    let alice = created.body.api_key as ApiKeyRow
    let aliceCookie = await harness.loginCookie(alice.key)

    let renamed = await fetch(
      `${harness.base}/api/admin/api-keys/${alice.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          cookie: harness.masterCookie,
        },
        body: JSON.stringify({ name: '  alice-wong  ' }),
      },
    )
    assert.equal(renamed.status, 200)
    let renamedBody = (await renamed.json()) as { api_key: ApiKeyRow }
    assert.equal(renamedBody.api_key.id, alice.id)
    assert.equal(renamedBody.api_key.name, 'alice-wong')
    assert.equal(renamedBody.api_key.key, alice.key)
    assert.equal(renamedBody.api_key.created_at, alice.created_at)
    assert.deepEqual(
      Object.keys(renamedBody.api_key).sort(),
      [
        'created_at',
        'expires_at',
        'id',
        'key',
        'last_used_at',
        'name',
        'revoked_at',
      ],
    )

    let listed = (await (
      await fetch(`${harness.base}/api/admin/api-keys`, {
        headers: { cookie: harness.masterCookie },
      })
    ).json()) as { api_keys: ApiKeyRow[] }
    assert.equal(
      listed.api_keys.find(key => key.id === alice.id)?.name,
      'alice-wong',
    )

    for (let name of ['', '   ']) {
      let blank = await fetch(
        `${harness.base}/api/admin/api-keys/${alice.id}`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            cookie: harness.masterCookie,
          },
          body: JSON.stringify({ name }),
        },
      )
      assert.equal(blank.status, 400)
      assert.deepEqual(await blank.json(), { error: 'Name is required' })
    }

    let emptyBody = await fetch(
      `${harness.base}/api/admin/api-keys/${alice.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          cookie: harness.masterCookie,
        },
        body: JSON.stringify({}),
      },
    )
    assert.equal(emptyBody.status, 400)
    assert.deepEqual(await emptyBody.json(), { error: 'Nothing to update' })

    let tooLong = await fetch(
      `${harness.base}/api/admin/api-keys/${alice.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          cookie: harness.masterCookie,
        },
        body: JSON.stringify({ name: 'x'.repeat(201) }),
      },
    )
    assert.equal(tooLong.status, 400)
    assert.deepEqual(await tooLong.json(), {
      error: 'Name must be at most 200 characters',
    })
    assert.equal(harness.store.getApiKey(alice.id)?.name, 'alice-wong')

    let unknown = await fetch(
      `${harness.base}/api/admin/api-keys/9999`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          cookie: harness.masterCookie,
        },
        body: JSON.stringify({ name: 'nobody' }),
      },
    )
    assert.equal(unknown.status, 404)
    assert.deepEqual(await unknown.json(), { error: 'API key not found' })

    let unauthenticated = await fetch(
      `${harness.base}/api/admin/api-keys/${alice.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'hijack' }),
      },
    )
    assert.equal(unauthenticated.status, 401)
    assert.deepEqual(await unauthenticated.json(), { error: 'Unauthorized' })

    let forbidden = await fetch(
      `${harness.base}/api/admin/api-keys/${alice.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          cookie: aliceCookie,
        },
        body: JSON.stringify({ name: 'hijack' }),
      },
    )
    assert.equal(forbidden.status, 403)
    assert.deepEqual(await forbidden.json(), {
      error: 'Master key required',
    })
    assert.equal(harness.store.getApiKey(alice.id)?.name, 'alice-wong')

    let revoked = await fetch(
      `${harness.base}/api/admin/api-keys/${alice.id}/revoke`,
      { method: 'POST', headers: { cookie: harness.masterCookie } },
    )
    assert.equal(revoked.status, 200)
    let revokedAt = ((await revoked.json()) as { api_key: ApiKeyRow }).api_key
      .revoked_at
    assert.ok(revokedAt)
    let renamedRevoked = await fetch(
      `${harness.base}/api/admin/api-keys/${alice.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          cookie: harness.masterCookie,
        },
        body: JSON.stringify({ name: 'alice-archive' }),
      },
    )
    assert.equal(renamedRevoked.status, 200)
    let renamedRevokedKey = (
      (await renamedRevoked.json()) as { api_key: ApiKeyRow }
    ).api_key
    assert.equal(renamedRevokedKey.name, 'alice-archive')
    assert.equal(renamedRevokedKey.revoked_at, revokedAt)

    let expired = await createKey(harness.base, harness.masterCookie, {
      name: 'old',
      expires_at: '2020-01-01T00:00:00.000Z',
    })
    assert.equal(expired.status, 201)
    let expiredKey = expired.body.api_key as ApiKeyRow
    let renamedExpired = await fetch(
      `${harness.base}/api/admin/api-keys/${expiredKey.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          cookie: harness.masterCookie,
        },
        body: JSON.stringify({ name: 'older' }),
      },
    )
    assert.equal(renamedExpired.status, 200)
    assert.equal(
      ((await renamedExpired.json()) as { api_key: ApiKeyRow }).api_key.name,
      'older',
    )
  } finally {
    await harness.close()
  }
})

test('master changes and clears API key expiry and validates update fields', async () => {
  let harness = await startHarness()
  try {
    let created = await createKey(harness.base, harness.masterCookie, {
      name: 'alice',
    })
    assert.equal(created.status, 201)
    let alice = created.body.api_key as ApiKeyRow
    let aliceCookie = await harness.loginCookie(alice.key)
    let patch = (body: unknown) =>
      fetch(`${harness.base}/api/admin/api-keys/${alice.id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          cookie: harness.masterCookie,
        },
        body: JSON.stringify(body),
      })

    let extended = await patch({ expires_at: '2099-01-01T00:00:00.000Z' })
    assert.equal(extended.status, 200)
    assert.equal(
      ((await extended.json()) as { api_key: ApiKeyRow }).api_key.expires_at,
      '2099-01-01T00:00:00.000Z',
    )

    let shortened = await patch({ expires_at: '2027-06-01T00:00:00.000Z' })
    assert.equal(shortened.status, 200)
    assert.equal(
      ((await shortened.json()) as { api_key: ApiKeyRow }).api_key.expires_at,
      '2027-06-01T00:00:00.000Z',
    )

    let past = await patch({ expires_at: '2020-01-01T00:00:00.000Z' })
    assert.equal(past.status, 200)
    assert.equal(
      ((await past.json()) as { api_key: ApiKeyRow }).api_key.expires_at,
      '2020-01-01T00:00:00.000Z',
    )
    let expiredLogin = await fetch(`${harness.base}/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `key=${encodeURIComponent(alice.key)}`,
      redirect: 'manual',
    })
    assert.equal(expiredLogin.status, 401)
    assert.match(await expiredLogin.text(), /This API key has expired/)

    let cleared = await patch({ expires_at: null })
    assert.equal(cleared.status, 200)
    assert.equal(
      ((await cleared.json()) as { api_key: ApiKeyRow }).api_key.expires_at,
      null,
    )

    let before = Date.now()
    let relative = await patch({ expires_in_days: 7 })
    assert.equal(relative.status, 200)
    let relativeKey = (await relative.json()) as { api_key: ApiKeyRow }
    let actual = Date.parse(relativeKey.api_key.expires_at ?? '')
    assert.ok(
      Math.abs(actual - (before + 7 * 24 * 60 * 60 * 1000)) < 5000,
      'expires_in_days resolves to now + 7 days',
    )
    assert.equal(actual % 1000, 0, 'expiry is rounded to whole seconds')

    let both = await patch({
      expires_at: '2030-01-01T00:00:00.000Z',
      expires_in_days: 7,
    })
    assert.equal(both.status, 400)
    assert.deepEqual(await both.json(), {
      error: 'Send either expires_at or expires_in_days, not both',
    })

    for (let value of ['not-a-date', 123, true]) {
      let invalid = await patch({ expires_at: value })
      assert.equal(invalid.status, 400, `expires_at=${String(value)}`)
      assert.deepEqual(await invalid.json(), { error: 'Invalid expires_at' })
    }

    for (let value of [0, -1, 3651, '7', true]) {
      let invalid = await patch({ expires_in_days: value })
      assert.equal(invalid.status, 400, `expires_in_days=${String(value)}`)
      assert.equal(
        ((await invalid.json()) as { error: string }).error,
        typeof value === 'number' && value > 3650
          ? 'expires_in_days must be at most 3650 (10 years)'
          : 'expires_in_days must be a positive number',
      )
    }

    let combined = await patch({
      name: '  alice-wong  ',
      expires_at: '2030-01-01T00:00:00.000Z',
    })
    assert.equal(combined.status, 200)
    let combinedKey = ((await combined.json()) as { api_key: ApiKeyRow })
      .api_key
    assert.equal(combinedKey.name, 'alice-wong')
    assert.equal(combinedKey.expires_at, '2030-01-01T00:00:00.000Z')

    let rejectedCombined = await patch({
      name: '',
      expires_at: '2031-01-01T00:00:00.000Z',
    })
    assert.equal(rejectedCombined.status, 400)
    assert.deepEqual(await rejectedCombined.json(), {
      error: 'Name is required',
    })
    let unchanged = harness.store.getApiKey(alice.id)
    assert.equal(unchanged?.name, 'alice-wong')
    assert.equal(unchanged?.expires_at, '2030-01-01T00:00:00.000Z')

    let apiUserPatch = await fetch(
      `${harness.base}/api/admin/api-keys/${alice.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          cookie: aliceCookie,
        },
        body: JSON.stringify({ expires_at: null }),
      },
    )
    assert.equal(apiUserPatch.status, 403)
    assert.deepEqual(await apiUserPatch.json(), {
      error: 'Master key required',
    })

    let unknown = await fetch(
      `${harness.base}/api/admin/api-keys/9999`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          cookie: harness.masterCookie,
        },
        body: JSON.stringify({ expires_at: null }),
      },
    )
    assert.equal(unknown.status, 404)
    assert.deepEqual(await unknown.json(), { error: 'API key not found' })
  } finally {
    await harness.close()
  }
})

test('master restores a revoked API key and restore is master-only', async () => {
  let harness = await startHarness()
  try {
    let created = await createKey(harness.base, harness.masterCookie, {
      name: 'alice',
      expires_at: '2099-01-01T00:00:00.000Z',
    })
    assert.equal(created.status, 201)
    let alice = created.body.api_key as ApiKeyRow
    let aliceCookie = await harness.loginCookie(alice.key)

    let revoked = await fetch(
      `${harness.base}/api/admin/api-keys/${alice.id}/revoke`,
      { method: 'POST', headers: { cookie: harness.masterCookie } },
    )
    assert.equal(revoked.status, 200)
    let beforeRestore = harness.store.getApiKey(alice.id)
    assert.ok(beforeRestore?.revoked_at)

    let revokedLogin = await fetch(`${harness.base}/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `key=${encodeURIComponent(alice.key)}`,
      redirect: 'manual',
    })
    assert.equal(revokedLogin.status, 401)
    assert.match(await revokedLogin.text(), /This API key was revoked/)

    let restored = await fetch(
      `${harness.base}/api/admin/api-keys/${alice.id}/restore`,
      { method: 'POST', headers: { cookie: harness.masterCookie } },
    )
    assert.equal(restored.status, 200)
    let restoredKey = ((await restored.json()) as { api_key: ApiKeyRow })
      .api_key
    assert.equal(restoredKey.revoked_at, null)
    assert.equal(restoredKey.key, alice.key)
    assert.equal(restoredKey.created_at, alice.created_at)
    assert.equal(restoredKey.expires_at, '2099-01-01T00:00:00.000Z')
    assert.equal(restoredKey.last_used_at, beforeRestore.last_used_at)

    let loginAgain = await fetch(`${harness.base}/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `key=${encodeURIComponent(alice.key)}`,
      redirect: 'manual',
    })
    assert.equal(loginAgain.status, 302)

    let restoreActive = await fetch(
      `${harness.base}/api/admin/api-keys/${alice.id}/restore`,
      { method: 'POST', headers: { cookie: harness.masterCookie } },
    )
    assert.equal(restoreActive.status, 200)
    assert.equal(
      ((await restoreActive.json()) as { api_key: ApiKeyRow }).api_key
        .revoked_at,
      null,
    )

    let unknown = await fetch(
      `${harness.base}/api/admin/api-keys/9999/restore`,
      { method: 'POST', headers: { cookie: harness.masterCookie } },
    )
    assert.equal(unknown.status, 404)
    assert.deepEqual(await unknown.json(), { error: 'API key not found' })

    let unauthenticated = await fetch(
      `${harness.base}/api/admin/api-keys/${alice.id}/restore`,
      { method: 'POST' },
    )
    assert.equal(unauthenticated.status, 401)
    assert.deepEqual(await unauthenticated.json(), { error: 'Unauthorized' })

    let forbidden = await fetch(
      `${harness.base}/api/admin/api-keys/${alice.id}/restore`,
      { method: 'POST', headers: { cookie: aliceCookie } },
    )
    assert.equal(forbidden.status, 403)
    assert.deepEqual(await forbidden.json(), {
      error: 'Master key required',
    })

    let expired = await createKey(harness.base, harness.masterCookie, {
      name: 'stale',
      expires_at: '2020-01-01T00:00:00.000Z',
    })
    assert.equal(expired.status, 201)
    let stale = expired.body.api_key as ApiKeyRow
    await fetch(`${harness.base}/api/admin/api-keys/${stale.id}/revoke`, {
      method: 'POST',
      headers: { cookie: harness.masterCookie },
    })
    let restoredExpired = await fetch(
      `${harness.base}/api/admin/api-keys/${stale.id}/restore`,
      { method: 'POST', headers: { cookie: harness.masterCookie } },
    )
    assert.equal(restoredExpired.status, 200)
    let restoredStale = ((await restoredExpired.json()) as {
      api_key: ApiKeyRow
    }).api_key
    assert.equal(restoredStale.revoked_at, null)
    assert.equal(restoredStale.expires_at, '2020-01-01T00:00:00.000Z')
    let staleLogin = await fetch(`${harness.base}/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `key=${encodeURIComponent(stale.key)}`,
      redirect: 'manual',
    })
    assert.equal(staleLogin.status, 401)
    assert.match(await staleLogin.text(), /This API key has expired/)
    let cleared = await fetch(
      `${harness.base}/api/admin/api-keys/${stale.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          cookie: harness.masterCookie,
        },
        body: JSON.stringify({ expires_at: null }),
      },
    )
    assert.equal(cleared.status, 200)
    let staleLoginAfterClear = await fetch(`${harness.base}/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `key=${encodeURIComponent(stale.key)}`,
      redirect: 'manual',
    })
    assert.equal(staleLoginAfterClear.status, 302)
  } finally {
    await harness.close()
  }
})

test('API key creation accepts expires_in_days and rejects conflicting or invalid expiry', async () => {
  let harness = await startHarness()
  try {
    let before = Date.now()
    let relative = await createKey(harness.base, harness.masterCookie, {
      name: 'week',
      expires_in_days: 7,
    })
    assert.equal(relative.status, 201)
    let week = relative.body.api_key as ApiKeyRow
    let expected = before + 7 * 24 * 60 * 60 * 1000
    let actual = Date.parse(week.expires_at ?? '')
    assert.ok(Number.isFinite(actual))
    assert.ok(
      Math.abs(actual - expected) < 5000,
      `expected ~now+7d (${expected}), got ${actual}`,
    )
    assert.equal(actual % 1000, 0, 'expiry is rounded to whole seconds')

    let both = await createKey(harness.base, harness.masterCookie, {
      name: 'both',
      expires_at: '2030-01-01T00:00:00.000Z',
      expires_in_days: 7,
    })
    assert.equal(both.status, 400)
    assert.deepEqual(both.body, {
      error: 'Send either expires_at or expires_in_days, not both',
    })

    for (let value of [0, -1, 3651, '7', true]) {
      let invalid = await createKey(harness.base, harness.masterCookie, {
        name: 'invalid',
        expires_in_days: value,
      })
      assert.equal(invalid.status, 400, `expires_in_days=${String(value)}`)
      assert.equal(
        invalid.body.error,
        typeof value === 'number' && value > 3650
          ? 'expires_in_days must be at most 3650 (10 years)'
          : 'expires_in_days must be a positive number',
      )
    }

    let exact = await createKey(harness.base, harness.masterCookie, {
      name: 'exact',
      expires_at: '2030-01-01T00:00:00.000Z',
    })
    assert.equal(exact.status, 201)
    assert.equal(
      (exact.body.api_key as ApiKeyRow).expires_at,
      '2030-01-01T00:00:00.000Z',
    )

    let never = await createKey(harness.base, harness.masterCookie, {
      name: 'never',
      expires_at: null,
    })
    assert.equal(never.status, 201)
    assert.equal((never.body.api_key as ApiKeyRow).expires_at, null)

    let past = await createKey(harness.base, harness.masterCookie, {
      name: 'past',
      expires_at: '2020-01-01T00:00:00.000Z',
    })
    assert.equal(past.status, 201)
    let pastKey = past.body.api_key as ApiKeyRow
    let login = await fetch(`${harness.base}/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `key=${encodeURIComponent(pastKey.key)}`,
      redirect: 'manual',
    })
    assert.equal(login.status, 401)
    assert.equal(login.headers.get('set-cookie'), null)
    assert.match(await login.text(), /This API key has expired/)
  } finally {
    await harness.close()
  }
})

test('API-key users only see and manage their own files, directories and imports', async () => {
  let harness = await startHarness()
  try {
    let alice = (
      await createKey(harness.base, harness.masterCookie, { name: 'alice' })
    ).body.api_key as ApiKeyRow
    let bob = (
      await createKey(harness.base, harness.masterCookie, { name: 'bob' })
    ).body.api_key as ApiKeyRow
    let aliceCookie = await harness.loginCookie(alice.key)
    let bobCookie = await harness.loginCookie(bob.key)

    let masterFile = await uploadFile(
      harness.base,
      harness.masterCookie,
      'master-doc.md',
    )
    assert.equal(masterFile.status, 201)
    let masterDir = await createDirectory(
      harness.base,
      harness.masterCookie,
      'Master Folder',
    )
    assert.equal(masterDir.status, 201)
    assert.equal(masterDir.body.owner_id, null)

    let aliceDir = await createDirectory(
      harness.base,
      aliceCookie,
      'Alice Folder',
    )
    assert.equal(aliceDir.status, 201)
    assert.equal(aliceDir.body.owner_id, alice.id)
    let aliceDirSlug = String(aliceDir.body.slug)
    let aliceDirId = Number(aliceDir.body.id)

    let bobDir = await createDirectory(harness.base, bobCookie, 'Bob Folder')
    assert.equal(bobDir.status, 201)
    assert.equal(bobDir.body.owner_id, bob.id)
    let bobDirSlug = String(bobDir.body.slug)
    let bobDirId = Number(bobDir.body.id)

    let aliceFile = await uploadFile(
      harness.base,
      aliceCookie,
      'alice-doc.md',
    )
    assert.equal(aliceFile.status, 201)
    let aliceFileId = Number(aliceFile.body.id)
    let aliceSlug = String(aliceFile.body.slug)

    let aliceMember = await uploadFile(
      harness.base,
      aliceCookie,
      'alice-member.md',
      '# member\n',
      aliceDirSlug,
    )
    assert.equal(aliceMember.status, 201)
    let aliceMemberId = Number(aliceMember.body.id)

    let bobFile = await uploadFile(harness.base, bobCookie, 'bob-doc.md')
    assert.equal(bobFile.status, 201)
    let bobFileId = Number(bobFile.body.id)

    // Uploading into someone else's directory looks like a missing directory.
    let wrongDir = await uploadFile(
      harness.base,
      aliceCookie,
      'x.md',
      '# x\n',
      String(masterDir.body.slug),
    )
    assert.equal(wrongDir.status, 404)
    assert.deepEqual(wrongDir.body, { error: 'Directory not found' })

    // Alice's lists show only Alice's rows; master sees everything (incl. NULL).
    let aliceFiles = (await (
      await fetch(`${harness.base}/api/admin/files`, {
        headers: { cookie: aliceCookie },
      })
    ).json()) as AdminFilesPage
    assert.equal(aliceFiles.total, 2)
    assert.deepEqual(
      aliceFiles.files.map(file => file.slug).sort(),
      [aliceSlug, String(aliceMember.body.slug)].sort(),
    )
    assert.ok(aliceFiles.files.every(file => file.owner_id === alice.id))

    let aliceFiltered = (await (
      await fetch(`${harness.base}/api/admin/files?q=alice-doc`, {
        headers: { cookie: aliceCookie },
      })
    ).json()) as AdminFilesPage
    assert.equal(aliceFiltered.total, 1)
    assert.equal(aliceFiltered.files[0].id, aliceFileId)

    let alicePaged = (await (
      await fetch(`${harness.base}/api/admin/files?limit=1&offset=1`, {
        headers: { cookie: aliceCookie },
      })
    ).json()) as AdminFilesPage
    assert.equal(alicePaged.total, 2)
    assert.equal(alicePaged.limit, 1)
    assert.equal(alicePaged.files.length, 1)

    let aliceByDir = (await (
      await fetch(
        `${harness.base}/api/admin/files?directory_id=${aliceDirId}`,
        { headers: { cookie: aliceCookie } },
      )
    ).json()) as AdminFilesPage
    assert.equal(aliceByDir.total, 1)
    assert.equal(aliceByDir.files[0].id, aliceMemberId)

    let aliceInBobDir = (await (
      await fetch(
        `${harness.base}/api/admin/files?directory_id=${bobDirId}`,
        { headers: { cookie: aliceCookie } },
      )
    ).json()) as AdminFilesPage
    assert.equal(aliceInBobDir.total, 0)

    let aliceDirs = (await (
      await fetch(`${harness.base}/api/admin/directories`, {
        headers: { cookie: aliceCookie },
      })
    ).json()) as AdminDirectoriesPage
    assert.equal(aliceDirs.total, 1)
    assert.equal(aliceDirs.directories[0].id, aliceDirId)
    assert.equal(aliceDirs.directories[0].owner_id, alice.id)

    let aliceDirFiltered = (await (
      await fetch(`${harness.base}/api/admin/directories?q=bob`, {
        headers: { cookie: aliceCookie },
      })
    ).json()) as AdminDirectoriesPage
    assert.equal(aliceDirFiltered.total, 0)

    let masterFiles = (await (
      await fetch(`${harness.base}/api/admin/files`, {
        headers: { cookie: harness.masterCookie },
      })
    ).json()) as AdminFilesPage
    assert.equal(masterFiles.total, 4)
    assert.equal(
      masterFiles.files.find(file => file.id === Number(masterFile.body.id))
        ?.owner_id,
      null,
    )
    assert.equal(
      masterFiles.files.find(file => file.id === aliceFileId)?.owner_id,
      alice.id,
    )
    assert.equal(
      masterFiles.files.find(file => file.id === bobFileId)?.owner_id,
      bob.id,
    )

    let masterDirs = (await (
      await fetch(`${harness.base}/api/admin/directories`, {
        headers: { cookie: harness.masterCookie },
      })
    ).json()) as AdminDirectoriesPage
    assert.equal(masterDirs.total, 3)

    // The per-directory member listing is equally scoped.
    let ownMembers = await fetch(
      `${harness.base}/api/admin/directories/${aliceDirId}/files`,
      { headers: { cookie: aliceCookie } },
    )
    assert.equal(ownMembers.status, 200)
    assert.equal(((await ownMembers.json()) as AdminFilesPage).total, 1)
    for (let [cookie, id] of [
      [aliceCookie, bobDirId],
      [aliceCookie, Number(masterDir.body.id)],
    ] as const) {
      let denied = await fetch(
        `${harness.base}/api/admin/directories/${id}/files`,
        { headers: { cookie } },
      )
      assert.equal(denied.status, 404)
      assert.deepEqual(await denied.json(), { error: 'Directory not found' })
    }
    let masterMembers = await fetch(
      `${harness.base}/api/admin/directories/${aliceDirId}/files`,
      { headers: { cookie: harness.masterCookie } },
    )
    assert.equal(masterMembers.status, 200)
    assert.equal(((await masterMembers.json()) as AdminFilesPage).total, 1)

    // Alice cannot read, mutate or leak the existence of Bob's or master's files.
    let foreignFileIds = [bobFileId, Number(masterFile.body.id)]
    for (let id of foreignFileIds) {
      let checks: { method: string; path: string; body?: string; headers?: Record<string, string> }[] = [
        { method: 'GET', path: `/api/admin/files/${id}/versions` },
        { method: 'GET', path: `/api/admin/files/${id}/keys` },
        { method: 'DELETE', path: `/api/admin/files/${id}` },
        { method: 'PATCH', path: `/api/admin/files/${id}`, body: '{"title":"x"}' },
        { method: 'POST', path: `/api/admin/files/${id}/rotate-view` },
        { method: 'POST', path: `/api/admin/files/${id}/rotate-edit` },
        { method: 'POST', path: `/api/admin/files/${id}/purge` },
        {
          method: 'POST',
          path: `/api/admin/files/${id}/versions`,
          body: '# v2\n',
          headers: { 'X-Expected-Version': '1', 'Content-Type': 'text/markdown' },
        },
      ]
      for (let check of checks) {
        let response = await fetch(`${harness.base}${check.path}`, {
          method: check.method,
          headers: { cookie: aliceCookie, ...check.headers },
          body: check.body,
        })
        assert.equal(
          response.status,
          404,
          `${check.method} ${check.path} should hide foreign file ${id}`,
        )
      }
    }
    // No foreign file changed shape or state.
    assert.equal(harness.store.getFile(bobFileId)?.slug, 'bob-doc')
    assert.equal(harness.store.listVersions(bobFileId).length, 1)

    // Alice cannot manage Bob's or master's directories.
    for (let id of [bobDirId, Number(masterDir.body.id)]) {
      for (let check of [
        { method: 'PATCH', body: '{"title":"Hijack"}' },
        { method: 'DELETE' },
        { method: 'GET', path: 'keys' },
        { method: 'POST', path: 'rotate-view' },
        { method: 'POST', path: 'rotate-edit' },
      ]) {
        let suffix = check.path ? `/${check.path}` : ''
        let response = await fetch(
          `${harness.base}/api/admin/directories/${id}${suffix}`,
          {
            method: check.method,
            headers: { cookie: aliceCookie },
            body: check.body,
          },
        )
        assert.equal(
          response.status,
          404,
          `${check.method} directory ${id}${suffix} should be hidden`,
        )
      }
    }
    assert.equal(harness.store.getDirectory(bobDirId)?.title, 'Bob Folder')

    // Directory import: new directory and files are owned by the caller;
    // importing into someone else's directory is hidden as missing.
    let imported = await fetch(
      `${harness.base}/api/admin/directories/import`,
      {
        method: 'POST',
        headers: {
          cookie: aliceCookie,
          'Content-Type': 'application/zip',
          'X-Name': 'Alice Import',
        },
        body: buildZip([
          { name: 'notes/a.md', data: Buffer.from('# A\n') },
          { name: 'b.md', data: Buffer.from('# B\n'), method: 8 },
        ]),
      },
    )
    assert.equal(imported.status, 201)
    let importedBody = (await imported.json()) as {
      directory: AdminDirectoryRow
      files: { slug: string }[]
    }
    assert.equal(importedBody.directory.owner_id, alice.id)
    let importedDirId = importedBody.directory.id
    let importedMembers = (await (
      await fetch(
        `${harness.base}/api/admin/files?directory_id=${importedDirId}`,
        { headers: { cookie: aliceCookie } },
      )
    ).json()) as AdminFilesPage
    assert.equal(importedMembers.total, 2)
    assert.ok(
      importedMembers.files.every(file => file.owner_id === alice.id),
      'imported files belong to the caller',
    )

    let importedIntoOwn = await fetch(
      `${harness.base}/api/admin/directories/import`,
      {
        method: 'POST',
        headers: {
          cookie: aliceCookie,
          'Content-Type': 'application/zip',
          'X-Directory': aliceDirSlug,
        },
        body: buildZip([{ name: 'extra.md', data: Buffer.from('# Extra\n') }]),
      },
    )
    assert.equal(importedIntoOwn.status, 201)
    let importedIntoOwnBody = (await importedIntoOwn.json()) as {
      files: { slug: string }[]
    }
    let ownMemberPage = (await (
      await fetch(
        `${harness.base}/api/admin/files?directory_id=${aliceDirId}`,
        { headers: { cookie: aliceCookie } },
      )
    ).json()) as AdminFilesPage
    assert.equal(ownMemberPage.total, 2)
    let extraMember = ownMemberPage.files.find(
      file => file.slug === importedIntoOwnBody.files[0].slug,
    )
    assert.equal(extraMember?.owner_id, alice.id)

    for (let slug of [String(masterDir.body.slug), bobDirSlug]) {
      let deniedImport = await fetch(
        `${harness.base}/api/admin/directories/import`,
        {
          method: 'POST',
          headers: {
            cookie: aliceCookie,
            'Content-Type': 'application/zip',
            'X-Directory': slug,
          },
          body: buildZip([{ name: 'x.md', data: Buffer.from('# X\n') }]),
        },
      )
      assert.equal(deniedImport.status, 404)
      assert.deepEqual(await deniedImport.json(), {
        error: 'Directory not found',
      })
    }

    // Ownership survives version uploads and the new version still lists for
    // Alice only.
    let versionUpload = await fetch(
      `${harness.base}/api/admin/files/${aliceFileId}/versions`,
      {
        method: 'POST',
        headers: {
          cookie: aliceCookie,
          'Content-Type': 'text/markdown',
          'X-Filename': encodeURIComponent('alice-doc.md'),
          'X-Expected-Version': '1',
        },
        body: '# hello v2\n',
      },
    )
    assert.equal(versionUpload.status, 200)
    let afterVersion = (await (
      await fetch(`${harness.base}/api/admin/files?q=alice-doc`, {
        headers: { cookie: aliceCookie },
      })
    ).json()) as AdminFilesPage
    assert.equal(afterVersion.total, 1)
    assert.equal(afterVersion.files[0].owner_id, alice.id)
    assert.equal(afterVersion.files[0].version, 2)

    // Sharing links are unaffected by admin scoping.
    let share = await fetch(
      `${harness.base}/f/${aliceSlug}?key=${encodeURIComponent(String(aliceFile.body.view_key))}`,
      { redirect: 'manual' },
    )
    assert.equal(share.status, 200)
    let publicDir = await fetch(
      `${harness.base}/d/${aliceDirSlug}?key=${encodeURIComponent(String(aliceDir.body.view_key))}`,
      { redirect: 'manual' },
    )
    assert.equal(publicDir.status, 200)
    let publicMember = await fetch(
      `${harness.base}/api/directories/${aliceDirSlug}/files/${String(aliceMember.body.slug)}`,
      {
        headers: {
          authorization: `Bearer ${String(aliceDir.body.view_key)}`,
        },
      },
    )
    assert.equal(publicMember.status, 200)

    // Admin directory pages are scoped for API-key sessions.
    let foreignPage = await fetch(
      `${harness.base}/admin/directories/${bobDirId}`,
      { headers: { cookie: aliceCookie } },
    )
    assert.equal(foreignPage.status, 404)
    let ownPage = await fetch(
      `${harness.base}/admin/directories/${aliceDirId}`,
      { headers: { cookie: aliceCookie } },
    )
    assert.equal(ownPage.status, 200)
    let masterPage = await fetch(
      `${harness.base}/admin/directories/${bobDirId}`,
      { headers: { cookie: harness.masterCookie } },
    )
    assert.equal(masterPage.status, 200)
  } finally {
    await harness.close()
  }
})
