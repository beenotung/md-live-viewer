import { strict as assert } from 'node:assert'
import test from 'node:test'
import { compareNames } from '../../src/shared/compare-names.ts'

test('compareNames orders numbers by value, not by code point', () => {
  // Each pair would sort the other way with `<` on strings.
  let pairs: [string, string][] = [
    ['day2', 'day10'],
    ['v9', 'v10'],
    ['2026-9-1', '2026-10-1'],
    ['day1.md', 'day2.md'],
    ['day2.md', 'day10.md'],
  ]
  for (let [a, b] of pairs) {
    assert.ok(compareNames(a, b) < 0, `${a} should sort before ${b}`)
    assert.ok(compareNames(b, a) > 0, `${b} should sort after ${a}`)
  }
})

test('compareNames keeps a name with a numeric suffix after the plain name', () => {
  assert.ok(compareNames('notes', 'notes2') < 0)
  assert.ok(compareNames('notes2', 'notes') > 0)
})

test('compareNames stays case-sensitive with uppercase first', () => {
  // Matches the old `<` order for names that differ only in case.
  assert.ok(compareNames('A', 'a') < 0)
  assert.ok(compareNames('a', 'A') > 0)
  assert.ok(compareNames('README.md', 'readme.md') < 0)
  // Case is a tie-break, not the primary key: plain alphabetical order wins.
  assert.ok(compareNames('apple', 'Zebra') < 0)
})

test('compareNames returns 0 for identical names and numeric equivalents', () => {
  assert.equal(compareNames('x', 'x'), 0)
  assert.equal(compareNames('day2.md', 'day2.md'), 0)
  assert.equal(compareNames('day02.md', 'day2.md'), 0)
})

test('compareNames sorts a mixed listing the way a reader expects', () => {
  let names = ['v10.md', 'day10.md', 'v2.md', 'day2.md', 'day1.md']
  assert.deepEqual(names.sort(compareNames), [
    'day1.md',
    'day2.md',
    'day10.md',
    'v2.md',
    'v10.md',
  ])
})
