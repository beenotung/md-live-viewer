import { strict as assert } from 'node:assert'
import test from 'node:test'
import { ifRangeMatches, matchesETag } from '../../src/shared/etag.ts'

test('If-None-Match ignores the weakness prefix, per RFC 9110 13.1.2', () => {
  assert.equal(matchesETag('"v7"', '"v7"'), true)
  assert.equal(matchesETag('W/"v7"', '"v7"'), true)
  assert.equal(matchesETag('"v6", W/"v7"', '"v7"'), true)
  assert.equal(matchesETag('"v6"', '"v7"'), false)
  assert.equal(matchesETag(undefined, '"v7"'), false)
})

test('If-Range matches only the exact ETag we sent', () => {
  assert.equal(ifRangeMatches(undefined, '"v7"'), true)
  assert.equal(ifRangeMatches('"v7"', '"v7"'), true)
  // Deliberate deviation: the prefix is part of the validator, so a weak echo
  // of a strong ETag (or the reverse) is a mismatch that serves the whole body.
  assert.equal(ifRangeMatches('W/"v7"', '"v7"'), false)
  assert.equal(ifRangeMatches('"v7"', 'W/"v7"'), false)
  // A stale version, a list, and the HTTP-date form never match.
  assert.equal(ifRangeMatches('"v6"', '"v7"'), false)
  assert.equal(ifRangeMatches('"v6", "v7"', '"v7"'), false)
  assert.equal(ifRangeMatches('Sun, 06 Dec 2026 10:00:00 GMT', '"v7"'), false)
})
