import { strict as assert } from 'node:assert'
import test from 'node:test'
import { blobPath } from '../../src/share/blob.ts'

test('blob path groups the version id by two digits', () => {
  let dir = '/uploads'
  assert.equal(blobPath(dir, 42, 'notes.md'), '/uploads/42.md')
  assert.equal(blobPath(dir, 1002, 'notes.md'), '/uploads/10/02.md')
  assert.equal(blobPath(dir, 10022, 'notes.md'), '/uploads/10/02/2.md')
  assert.equal(blobPath(dir, 1234567, 'a.pdf'), '/uploads/12/34/56/7.pdf')
})

test('blob path keeps a plain extension and drops the rest', () => {
  let dir = '/uploads'
  assert.equal(blobPath(dir, 7, 'no-extension'), '/uploads/7')
  assert.equal(blobPath(dir, 7, 'scan.PDF'), '/uploads/7.PDF')
  assert.equal(blobPath(dir, 7, 'weird.na me'), '/uploads/7')
  assert.equal(blobPath(dir, 7, 'a.tar.gz'), '/uploads/7.gz')
})
