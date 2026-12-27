import { strict as assert } from 'node:assert'
import test from 'node:test'
import { contentTypeForPath } from '../../src/shared/content-types.ts'

test('media extensions get their browser type', () => {
  assert.equal(contentTypeForPath('clip.mkv'), 'video/x-matroska')
  assert.equal(contentTypeForPath('still.apng'), 'image/apng')
  assert.equal(contentTypeForPath('voice.weba'), 'audio/webm')
  assert.equal(contentTypeForPath('CLIP.MKV'), 'video/x-matroska')
})

test('CSV and TSV extensions get their text types', () => {
  assert.equal(contentTypeForPath('people.csv'), 'text/csv; charset=utf-8')
  assert.equal(
    contentTypeForPath('people.tsv'),
    'text/tab-separated-values; charset=utf-8',
  )
})

test('unknown extensions fall back to octet-stream', () => {
  assert.equal(contentTypeForPath('blob.unknown'), 'application/octet-stream')
})
