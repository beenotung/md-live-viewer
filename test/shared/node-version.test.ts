import { strict as assert } from 'node:assert'
import test from 'node:test'
import {
  isSupportedNode,
  unsupportedNodeMessage,
} from '../../src/shared/node-version.ts'

test('isSupportedNode accepts Node lines where node:sqlite needs no flag', () => {
  for (let version of ['22.13.0', '22.23.5', '23.4.0', '24.0.0', '26.3.1']) {
    assert.equal(isSupportedNode(version), true, version)
  }
})

test('isSupportedNode refuses Node lines where node:sqlite needs a flag', () => {
  // 22.0–22.4 have no module at all; 22.5–22.12 and 23.0–23.3 still need it.
  for (let version of [
    '18.20.0',
    '20.19.0',
    '21.7.0',
    '22.0.0',
    '22.5.1',
    '22.12.0',
    '23.0.0',
    '23.3.9',
  ]) {
    assert.equal(isSupportedNode(version), false, version)
  }
})

test('isSupportedNode refuses an unreadable version instead of throwing', () => {
  for (let version of ['', 'banana', '22', 'v22.13.0', '22.x.0']) {
    assert.doesNotThrow(() => isSupportedNode(version), version)
    assert.equal(isSupportedNode(version), false, version)
  }
})

test('unsupportedNodeMessage names the requirement and the version found', () => {
  assert.equal(
    unsupportedNodeMessage('18.0.0'),
    'md-share needs Node.js 22.13+ or 23.4+ (node:sqlite without a flag); this is Node.js 18.0.0',
  )
})
