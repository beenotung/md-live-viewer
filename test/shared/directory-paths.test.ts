import { strict as assert } from 'node:assert'
import test from 'node:test'
import {
  directoryPageUrl,
  directoryRawUrl,
  memberSlugFromPath,
  resolveDirectoryPath,
} from '../../src/shared/directory-paths.ts'

test('relative references resolve within the directory', () => {
  let markdown = resolveDirectoryPath('./other.md')
  assert.deepEqual(markdown, { ok: true, path: 'other.md', suffix: '' })
  assert.equal(directoryPageUrl('docs', markdown.path, markdown.suffix), '/d/docs/other')

  let image = resolveDirectoryPath('./img.png')
  assert.deepEqual(image, { ok: true, path: 'img.png', suffix: '' })
  assert.equal(directoryRawUrl('docs', image.path, image.suffix), '/d/docs/raw/img.png')

  // a nested asset keeps its path in the raw URL
  let nested = resolveDirectoryPath('./assets/logo.svg')
  assert.deepEqual(nested, { ok: true, path: 'assets/logo.svg', suffix: '' })
  assert.equal(
    directoryRawUrl('docs', nested.path, nested.suffix),
    '/d/docs/raw/assets/logo.svg',
  )

  // query and hash suffixes survive, and a dot segment stays inside
  let anchored = resolveDirectoryPath('./sub/../img.png?v=1#top')
  assert.deepEqual(anchored, {
    ok: true,
    path: 'img.png',
    suffix: '?v=1#top',
  })
})

test('anything that escapes the directory is rejected', () => {
  for (let value of [
    '../secret.md',
    './a/../../secret.md',
    '/etc/passwd',
    '//example.com/x.png',
    'https://example.com/x.png',
    'data:image/png;base64,AAAA',
    '%2e%2e/secret.md',
    '%2Fetc/passwd',
    '..\\secret.md',
    'sub/..%5csecret.md',
    './',
    '',
  ]) {
    let result = resolveDirectoryPath(value)
    assert.equal(result.ok, false, `${value} should be rejected`)
  }
})

test('member slug matches the server filename slug rule', () => {
  assert.equal(memberSlugFromPath('other.md'), 'other')
  assert.equal(memberSlugFromPath('Other File.MD'), 'other-file')
  assert.equal(memberSlugFromPath('img.png'), 'img')
  assert.equal(memberSlugFromPath('assets/other.md'), 'assets-other')
  assert.equal(memberSlugFromPath('.env'), 'file')
  assert.equal(memberSlugFromPath('---'), 'file')
})
