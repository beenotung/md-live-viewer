import { strict as assert } from 'node:assert'
import test from 'node:test'
import {
  HTML_PREVIEW_MAX_BYTES,
  injectBaseHref,
  isHtmlPath,
} from '../../src/shared/html-preview.ts'

test('recognises .html and .htm paths case-insensitively', () => {
  assert.equal(isHtmlPath('index.html'), true)
  assert.equal(isHtmlPath('pages/report.HTM'), true)
  assert.equal(isHtmlPath('dir.v2/page.Html'), true)
  assert.equal(isHtmlPath('notes.md'), false)
  assert.equal(isHtmlPath('html'), false)
  assert.equal(isHtmlPath('page.html.txt'), false)
})

test('injects base href right after the opening head tag', () => {
  let html = '<!doctype html><html><head><title>Hi</title></head><body></body></html>'
  assert.equal(
    injectBaseHref(html, '/raw/'),
    '<!doctype html><html><head><base href="/raw/"><title>Hi</title></head><body></body></html>',
  )
})

test('matches head tags with attributes and any case', () => {
  let html = '<HTML><HEAD lang="en"><meta charset="utf-8"></HEAD></HTML>'
  assert.equal(
    injectBaseHref(html, '/d/docs/raw/'),
    '<HTML><HEAD lang="en"><base href="/d/docs/raw/"><meta charset="utf-8"></HEAD></HTML>',
  )
  let spaced = '<html><head   ><body></body></html>'
  assert.equal(
    injectBaseHref(spaced, '/raw/'),
    '<html><head   ><base href="/raw/"><body></body></html>',
  )
})

test('prepends base href when the document has no head', () => {
  let html = '<h1>Fragment</h1>'
  assert.equal(
    injectBaseHref(html, '/raw/'),
    '<base href="/raw/"><h1>Fragment</h1>',
  )
})

test('escapes the href attribute and leaves the rest untouched', () => {
  let html = '<head><script>let x = 1 < 2</script></head>'
  assert.equal(
    injectBaseHref(html, '/d/a"b&c/raw/'),
    '<head><base href="/d/a&quot;b&amp;c/raw/"><script>let x = 1 < 2</script></head>',
  )
})

test('preview size cap is 2 MB', () => {
  assert.equal(HTML_PREVIEW_MAX_BYTES, 2 * 1024 * 1024)
})
