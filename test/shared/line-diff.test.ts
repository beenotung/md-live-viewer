import { strict as assert } from 'node:assert'
import test from 'node:test'
import {
  countLineDiff,
  diffLines,
  MAX_LCS_CELLS,
} from '../../src/shared/line-diff.ts'

test('a pure addition is one new line at the end', () => {
  let diff = diffLines('a\nb\n', 'a\nb\nc\n')
  assert.equal(diff.added, 1)
  assert.equal(diff.removed, 0)
  assert.deepEqual(diff.rows, [
    { kind: 'context', text: 'a', oldLine: 1, newLine: 1 },
    { kind: 'context', text: 'b', oldLine: 2, newLine: 2 },
    { kind: 'add', text: 'c', oldLine: null, newLine: 3 },
  ])
})

test('a pure deletion has no line on the new side', () => {
  let diff = diffLines('a\nb\nc\n', 'a\nb\n')
  assert.equal(diff.added, 0)
  assert.equal(diff.removed, 1)
  assert.deepEqual(diff.rows, [
    { kind: 'context', text: 'a', oldLine: 1, newLine: 1 },
    { kind: 'context', text: 'b', oldLine: 2, newLine: 2 },
    { kind: 'remove', text: 'c', oldLine: 3, newLine: null },
  ])
})

test('a replacement reads as the old line, then the new line', () => {
  let diff = diffLines('a\nb\nc\n', 'a\nB\nc\n')
  assert.equal(diff.added, 1)
  assert.equal(diff.removed, 1)
  assert.deepEqual(diff.rows, [
    { kind: 'context', text: 'a', oldLine: 1, newLine: 1 },
    { kind: 'remove', text: 'b', oldLine: 2, newLine: null },
    { kind: 'add', text: 'B', oldLine: null, newLine: 2 },
    { kind: 'context', text: 'c', oldLine: 3, newLine: 3 },
  ])
})

test('changes far apart become two hunks with a gap between them', () => {
  let oldText =
    Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join('\n') + '\n'
  let newText = oldText
    .replace('line 2\n', 'line two\n')
    .replace('line 18\n', 'line eighteen\n')
  let diff = diffLines(oldText, newText)
  assert.equal(diff.added, 2)
  assert.equal(diff.removed, 2)
  assert.deepEqual(diff.rows, [
    { kind: 'context', text: 'line 1', oldLine: 1, newLine: 1 },
    { kind: 'remove', text: 'line 2', oldLine: 2, newLine: null },
    { kind: 'add', text: 'line two', oldLine: null, newLine: 2 },
    { kind: 'context', text: 'line 3', oldLine: 3, newLine: 3 },
    { kind: 'context', text: 'line 4', oldLine: 4, newLine: 4 },
    { kind: 'context', text: 'line 5', oldLine: 5, newLine: 5 },
    { kind: 'gap', skipped: 9 },
    { kind: 'context', text: 'line 15', oldLine: 15, newLine: 15 },
    { kind: 'context', text: 'line 16', oldLine: 16, newLine: 16 },
    { kind: 'context', text: 'line 17', oldLine: 17, newLine: 17 },
    { kind: 'remove', text: 'line 18', oldLine: 18, newLine: null },
    { kind: 'add', text: 'line eighteen', oldLine: null, newLine: 18 },
    { kind: 'context', text: 'line 19', oldLine: 19, newLine: 19 },
    { kind: 'context', text: 'line 20', oldLine: 20, newLine: 20 },
  ])
})

test('identical input has no rows and no counts', () => {
  assert.deepEqual(diffLines('a\nb\n', 'a\nb\n'), {
    rows: [],
    added: 0,
    removed: 0,
  })
  assert.deepEqual(diffLines('', ''), { rows: [], added: 0, removed: 0 })
  assert.deepEqual(diffLines('one line', 'one line\n'), {
    rows: [],
    added: 0,
    removed: 0,
  })
})

test('an empty side is all additions or all deletions', () => {
  let added = diffLines('', 'a\nb\n')
  assert.equal(added.added, 2)
  assert.equal(added.removed, 0)
  assert.deepEqual(added.rows, [
    { kind: 'add', text: 'a', oldLine: null, newLine: 1 },
    { kind: 'add', text: 'b', oldLine: null, newLine: 2 },
  ])

  let removed = diffLines('a\nb\n', '')
  assert.equal(removed.added, 0)
  assert.equal(removed.removed, 2)
  assert.deepEqual(removed.rows, [
    { kind: 'remove', text: 'a', oldLine: 1, newLine: null },
    { kind: 'remove', text: 'b', oldLine: 2, newLine: null },
  ])
})

test('CRLF and LF are the same document', () => {
  let diff = diffLines('a\r\nb\r\nc\r\n', 'a\nb\nc\n')
  assert.deepEqual(diff, { rows: [], added: 0, removed: 0 })
})

test('a missing trailing newline is not a line of its own', () => {
  assert.deepEqual(diffLines('a\nb', 'a\nb\n'), {
    rows: [],
    added: 0,
    removed: 0,
  })
  let changed = diffLines('a\nb', 'a\nc')
  assert.equal(changed.added, 1)
  assert.equal(changed.removed, 1)
  assert.deepEqual(changed.rows, [
    { kind: 'context', text: 'a', oldLine: 1, newLine: 1 },
    { kind: 'remove', text: 'b', oldLine: 2, newLine: null },
    { kind: 'add', text: 'c', oldLine: null, newLine: 2 },
  ])
})

test('context collapses to three lines each side, with gaps at both edges', () => {
  let oldText =
    Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join('\n') +
    '\n'
  let newText = oldText.replace('line 5\n', 'line five\n')
  let diff = diffLines(oldText, newText)
  assert.equal(diff.added, 1)
  assert.equal(diff.removed, 1)
  assert.deepEqual(diff.rows, [
    { kind: 'gap', skipped: 1 },
    { kind: 'context', text: 'line 2', oldLine: 2, newLine: 2 },
    { kind: 'context', text: 'line 3', oldLine: 3, newLine: 3 },
    { kind: 'context', text: 'line 4', oldLine: 4, newLine: 4 },
    { kind: 'remove', text: 'line 5', oldLine: 5, newLine: null },
    { kind: 'add', text: 'line five', oldLine: null, newLine: 5 },
    { kind: 'context', text: 'line 6', oldLine: 6, newLine: 6 },
    { kind: 'context', text: 'line 7', oldLine: 7, newLine: 7 },
    { kind: 'context', text: 'line 8', oldLine: 8, newLine: 8 },
    { kind: 'gap', skipped: 2 },
  ])
})

test('context is configurable down to zero', () => {
  let oldText = 'a\nb\nc\nd\ne\n'
  let newText = 'a\nb\nC\nd\ne\n'
  assert.deepEqual(diffLines(oldText, newText, { context: 0 }).rows, [
    { kind: 'gap', skipped: 2 },
    { kind: 'remove', text: 'c', oldLine: 3, newLine: null },
    { kind: 'add', text: 'C', oldLine: null, newLine: 3 },
    { kind: 'gap', skipped: 2 },
  ])
  assert.throws(() => diffLines('a\n', 'b\n', { context: -1 }))
})

test('an oversized middle falls back to one replaced region', () => {
  // Just over the cell cap, so the LCS matrix is never allocated.
  let count = Math.ceil(Math.sqrt(MAX_LCS_CELLS)) + 1
  let oldText =
    Array.from({ length: count }, (_, index) => `old ${index}`).join('\n') +
    '\n'
  let newText =
    Array.from({ length: count }, (_, index) => `new ${index}`).join('\n') +
    '\n'
  let diff = diffLines(oldText, newText)
  assert.equal(diff.removed, count)
  assert.equal(diff.added, count)
  assert.equal(diff.rows.length, count * 2)
  assert.equal(diff.rows[0].kind, 'remove')
  assert.equal(diff.rows[count].kind, 'add')
})

test('counting is the same diff reduced to the two numbers', () => {
  assert.deepEqual(countLineDiff('a\nb\n', 'a\nb\nc\n'), {
    added: 1,
    removed: 0,
  })
  assert.deepEqual(countLineDiff('a\nb\nc\n', 'a\nb\n'), {
    added: 0,
    removed: 1,
  })
  assert.deepEqual(countLineDiff('a\nb\nc\n', 'a\nB\nc\n'), {
    added: 1,
    removed: 1,
  })
  assert.deepEqual(countLineDiff('a\nb\n', 'a\nb\n'), {
    added: 0,
    removed: 0,
  })
  assert.deepEqual(countLineDiff('', 'a\nb\n'), { added: 2, removed: 0 })
  assert.deepEqual(countLineDiff('a\nb\n', ''), { added: 0, removed: 2 })
  assert.deepEqual(countLineDiff('a\r\nb\r\n', 'a\nb\n'), {
    added: 0,
    removed: 0,
  })
  assert.deepEqual(countLineDiff('a\nb', 'a\nc'), { added: 1, removed: 1 })
})
