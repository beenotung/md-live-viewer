import { strict as assert } from 'node:assert'
import test from 'node:test'
import { planByteRange } from '../../src/shared/byte-range.ts'

test('a missing or blank Range header means the whole body', () => {
  assert.deepEqual(planByteRange(undefined, 10), { status: 200 })
  assert.deepEqual(planByteRange('', 10), { status: 200 })
})

test('a single bytes range maps to an inclusive slice', () => {
  assert.deepEqual(planByteRange('bytes=2-5', 10), {
    status: 206,
    start: 2,
    end: 5,
    length: 4,
    contentRange: 'bytes 2-5/10',
  })
  assert.deepEqual(planByteRange('bytes=0-0', 10), {
    status: 206,
    start: 0,
    end: 0,
    length: 1,
    contentRange: 'bytes 0-0/10',
  })
})

test('an open-ended range runs to the last byte', () => {
  assert.deepEqual(planByteRange('bytes=7-', 10), {
    status: 206,
    start: 7,
    end: 9,
    length: 3,
    contentRange: 'bytes 7-9/10',
  })
  assert.deepEqual(planByteRange('bytes=9-', 10), {
    status: 206,
    start: 9,
    end: 9,
    length: 1,
    contentRange: 'bytes 9-9/10',
  })
})

test('a suffix range keeps the last N bytes', () => {
  assert.deepEqual(planByteRange('bytes=-4', 10), {
    status: 206,
    start: 6,
    end: 9,
    length: 4,
    contentRange: 'bytes 6-9/10',
  })
  // A suffix longer than the file means the whole file, not an error.
  assert.deepEqual(planByteRange('bytes=-40', 10), {
    status: 206,
    start: 0,
    end: 9,
    length: 10,
    contentRange: 'bytes 0-9/10',
  })
})

test('an end past the file is clamped to the last byte', () => {
  assert.deepEqual(planByteRange('bytes=8-100', 10), {
    status: 206,
    start: 8,
    end: 9,
    length: 2,
    contentRange: 'bytes 8-9/10',
  })
  // BigInt keeps huge positions exact instead of rounding them onto the file.
  assert.equal(planByteRange('bytes=8-999999999999999999999', 10).status, 206)
})

test('a start at or past the size is unsatisfiable', () => {
  assert.deepEqual(planByteRange('bytes=10-', 10), {
    status: 416,
    contentRange: 'bytes */10',
  })
  assert.deepEqual(planByteRange('bytes=10-20', 10), {
    status: 416,
    contentRange: 'bytes */10',
  })
  assert.deepEqual(planByteRange('bytes=999999999999999999999-', 10), {
    status: 416,
    contentRange: 'bytes */10',
  })
})

test('any range on an empty file is unsatisfiable', () => {
  assert.deepEqual(planByteRange('bytes=0-', 0), {
    status: 416,
    contentRange: 'bytes */0',
  })
  assert.deepEqual(planByteRange('bytes=-1', 0), {
    status: 416,
    contentRange: 'bytes */0',
  })
})

test('a suffix of zero is unsatisfiable, not the whole file', () => {
  assert.deepEqual(planByteRange('bytes=-0', 10), {
    status: 416,
    contentRange: 'bytes */10',
  })
})

test('malformed and unrecognised headers are ignored', () => {
  for (let header of [
    'bytes=',
    'bytes=abc',
    'bytes=1-2-3',
    'bytes=--1',
    'bytes=5-2',
    'items=0-1',
    'seconds=0-1',
    '0-1',
  ]) {
    assert.deepEqual(planByteRange(header, 10), { status: 200 }, header)
  }
})

test('multiple ranges are ignored rather than partly honoured', () => {
  assert.deepEqual(planByteRange('bytes=0-1,5-6', 10), { status: 200 })
  assert.deepEqual(planByteRange('bytes=0-1,', 10), { status: 200 })
})

test('the unit is matched case-insensitively and tolerates spacing', () => {
  assert.equal(planByteRange('BYTES=0-1', 10).status, 206)
  assert.equal(planByteRange(' bytes = 0-1 ', 10).status, 206)
  // Repeated header lines arrive as an array; joining them yields a list.
  assert.deepEqual(planByteRange(['bytes=0-1', 'bytes=5-6'], 10), {
    status: 200,
  })
  assert.equal(planByteRange(['bytes=0-1'], 10).status, 206)
})
