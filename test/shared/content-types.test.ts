import { strict as assert } from 'node:assert'
import test from 'node:test'
import { contentTypeForPath } from '../../src/shared/content-types.ts'

test('media extensions get their browser type', () => {
  assert.equal(contentTypeForPath('clip.mkv'), 'video/x-matroska')
  assert.equal(contentTypeForPath('still.apng'), 'image/apng')
  assert.equal(contentTypeForPath('voice.weba'), 'audio/webm')
  assert.equal(contentTypeForPath('CLIP.MKV'), 'video/x-matroska')
})

test('unknown extensions fall back to octet-stream', () => {
  assert.equal(contentTypeForPath('blob.unknown'), 'application/octet-stream')
})
