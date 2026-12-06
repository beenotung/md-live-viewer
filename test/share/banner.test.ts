import { strict as assert } from 'node:assert'
import test from 'node:test'
import { formatBanner } from '../../src/share/server.ts'
import type { BannerOptions } from '../../src/share/server.ts'

let baseOptions: BannerOptions = {
  host: null,
  port: 8138,
  dataDir: '/srv/data',
  version: '1.9.0',
}

function banner(overrides: Partial<BannerOptions> = {}): string[] {
  return formatBanner({ ...baseOptions, ...overrides })
}

test('banner prints the url and data directory, with no db, uploads, lan, admin or stage line', () => {
  assert.deepEqual(banner(), [
    'md-share v1.9.0',
    '  url:     http://localhost:8138/',
    '  data:    /srv/data',
    'server ready.',
  ])
})

test('a --host bind prints the bound host on the url line', () => {
  assert.equal(
    banner({ host: '127.0.0.1' })[1],
    '  url:     http://127.0.0.1:8138/',
  )
  assert.equal(
    banner({ host: '::1' })[1],
    '  url:     http://[::1]:8138/',
  )
})

test('a wildcard bind prints localhost rather than an interface address', () => {
  assert.equal(banner({ host: '0.0.0.0' })[1], '  url:     http://localhost:8138/')
  assert.equal(banner({ host: '::' })[1], '  url:     http://localhost:8138/')
})

