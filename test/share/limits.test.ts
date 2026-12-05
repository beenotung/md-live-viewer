import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  createShareServer,
  isTrustedProxy,
  parseShareArgs,
} from '../../src/share/server.ts'
import { openStore } from '../../src/share/store.ts'

/**
 * The limiter keeps its counters in module state, so this file runs in its own
 * process: every test starts with empty buckets and can spend one deliberately.
 */
const secrets = {
  adminKey: 'a_test_key_1234567890',
  cookieSecret: 'test-cookie-secret',
}

async function startServer(argv: string[]) {
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-limit-'))
  let options = parseShareArgs([...argv, '--data-dir', dataDir])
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
  return {
    base: `http://127.0.0.1:${address.port}`,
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

/** `POST /api/view-key` with a wrong key, plus whatever address headers. */
function guess(base: string, headers: Record<string, string> = {}) {
  return fetch(`${base}/api/view-key`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...headers,
    },
    body: 'key=nope-nope-nope',
  })
}

async function login(base: string): Promise<string> {
  let response = await fetch(`${base}/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `key=${encodeURIComponent(secrets.adminKey)}`,
    redirect: 'manual',
  })
  assert.equal(response.status, 302)
  return (response.headers.get('set-cookie') ?? '').split(';')[0]
}

async function upload(base: string, cookie: string, slug: string) {
  let response = await fetch(`${base}/api/admin/files`, {
    method: 'POST',
    headers: {
      cookie,
      'Content-Type': 'text/markdown',
      'X-Filename': encodeURIComponent(`${slug}.md`),
      'X-Slug': slug,
    },
    body: `# ${slug}\n`,
  })
  assert.equal(response.status, 201)
  return (await response.json()) as { view_key: string; edit_key: string }
}

test('a wrong bearer key is throttled, and a key for another file is not counted', async () => {
  let server = await startServer([])
  try {
    let cookie = await login(server.base)
    let note = await upload(server.base, cookie, 'note')
    let other = await upload(server.base, cookie, 'other')

    let api = (key: string) =>
      fetch(`${server.base}/api/files/note`, {
        headers: { authorization: `Bearer ${key}` },
      })

    // a good key is free: repeating it never moves the counter
    for (let index = 0; index < 3; index++) {
      assert.equal((await api(note.view_key)).status, 200)
    }

    // nine misses, then a key for another file: not a guess, no count
    for (let index = 0; index < 9; index++) {
      assert.equal((await api('nope-nope-nope')).status, 401)
    }
    assert.equal((await api(other.view_key)).status, 401)
    // the tenth miss is still answered normally
    assert.equal((await api('nope-nope-nope')).status, 401)

    let blocked = await api('nope-nope-nope')
    assert.equal(blocked.status, 429)
    let retryAfter = Number(blocked.headers.get('retry-after'))
    assert.ok(retryAfter > 0 && retryAfter <= 180, `retry-after ${retryAfter}`)
    assert.match(await blocked.text(), /Too many wrong keys/)

    // the guard runs before the lookup, so even the right key is held back
    assert.equal((await api(note.view_key)).status, 429)

    // `/raw` shares the same bucket, and answers in plain text
    let raw = await fetch(`${server.base}/raw/note`, {
      headers: { authorization: 'Bearer nope-nope-nope' },
    })
    assert.equal(raw.status, 429)
    assert.equal(raw.headers.get('content-type'), 'text/plain; charset=utf-8')
  } finally {
    await server.close()
  }
})

test('a loopback peer is trusted, so address headers pick the bucket', async () => {
  let server = await startServer([])
  try {
    // distinct X-Forwarded-For values are distinct buckets: 21 misses, no 429
    for (let index = 1; index <= 21; index++) {
      let response = await guess(server.base, {
        'X-Forwarded-For': `203.0.113.${index}`,
      })
      assert.equal(response.status, 404)
    }

    // one address, ten misses: the eleventh meets the limit for `view-key`
    for (let index = 0; index < 10; index++) {
      let response = await guess(server.base, { 'X-Real-IP': '198.51.100.7' })
      assert.equal(response.status, 404)
    }
    let blocked = await guess(server.base, { 'X-Real-IP': '198.51.100.7' })
    assert.equal(blocked.status, 429)
    let retryAfter = Number(blocked.headers.get('retry-after'))
    assert.ok(retryAfter > 0 && retryAfter <= 180, `retry-after ${retryAfter}`)

    // `Forwarded` is preferred over `X-Real-IP` and names the same bucket
    assert.equal(
      (await guess(server.base, { Forwarded: 'for=198.51.100.7' })).status,
      429,
    )

    // and an untouched address is still free
    assert.equal(
      (await guess(server.base, { 'X-Forwarded-For': '203.0.113.30' })).status,
      404,
    )
  } finally {
    await server.close()
  }
})

test('IPv6 addresses in one /64 share a bucket', async () => {
  let server = await startServer([])
  try {
    for (let index = 1; index <= 10; index++) {
      let response = await guess(server.base, {
        'X-Forwarded-For': `2001:db8:aa:bb::${index}`,
      })
      assert.equal(response.status, 404)
    }
    // same /64, different host bits: the bucket is already spent
    assert.equal(
      (await guess(server.base, { 'X-Forwarded-For': '2001:db8:aa:bb::99' }))
        .status,
      429,
    )
    // a different /64 is a different bucket
    assert.equal(
      (await guess(server.base, { 'X-Forwarded-For': '2001:db8:aa:cc::1' }))
        .status,
      404,
    )
    // bracketed `Forwarded` with a port lands in the same /64
    assert.equal(
      (
        await guess(server.base, {
          Forwarded: 'for="[2001:db8:aa:bb::7]:443"',
        })
      ).status,
      429,
    )
  } finally {
    await server.close()
  }
})

test('isTrustedProxy believes loopback and private peers only', () => {
  let cases: [string, boolean][] = [
    ['127.0.0.1', true],
    ['127.9.9.9', true],
    ['10.1.2.3', true],
    ['172.16.0.1', true],
    ['172.31.255.254', true],
    ['192.168.1.9', true],
    ['169.254.10.20', true],
    ['::1', true],
    ['fe80::1', true],
    ['fd7a:115c:a1e0::1', true],
    ['172.15.0.1', false],
    ['172.32.0.1', false],
    ['8.8.8.8', false],
    ['203.0.113.7', false],
    ['2001:db8::1', false],
    ['2a00:1450::1', false],
  ]
  for (let [address, trusted] of cases) {
    assert.equal(isTrustedProxy(address), trusted, address)
  }
})

test('a chain in X-Forwarded-For is bucketed by its rightmost hop', async () => {
  let server = await startServer([])
  try {
    // the proxy appends its own hop, so the client-supplied left value is noise
    for (let index = 0; index < 10; index++) {
      let response = await guess(server.base, {
        'X-Forwarded-For': '1.2.3.4, 198.51.100.60',
      })
      assert.equal(response.status, 404)
    }
    // the single-address form names the same bucket
    assert.equal(
      (await guess(server.base, { 'X-Forwarded-For': '198.51.100.60' })).status,
      429,
    )
    // the left-hand value was never the key, so it is untouched
    assert.equal(
      (await guess(server.base, { 'X-Forwarded-For': '1.2.3.4' })).status,
      404,
    )
  } finally {
    await server.close()
  }
})

test('a correct key clears the misses that came before it', async () => {
  let server = await startServer([])
  try {
    let miss = () =>
      fetch(`${server.base}/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'key=wrong-wrong',
        redirect: 'manual',
      })

    for (let index = 0; index < 9; index++) {
      assert.equal((await miss()).status, 401)
    }
    // the right key proves this client is not guessing
    await login(server.base)

    // nine more misses are still below the limit, which they would not be if
    // the earlier nine were still on the counter
    for (let index = 0; index < 9; index++) {
      assert.equal((await miss()).status, 401)
    }
    // the tenth miss in this run is answered; the next one is blocked
    assert.equal((await miss()).status, 401)
    assert.equal((await miss()).status, 429)
  } finally {
    await server.close()
  }
})
