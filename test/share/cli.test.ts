import { strict as assert } from 'node:assert'
import test from 'node:test'
import { parseShareArgs } from '../../src/share/server.ts'

test('parseShareArgs applies the documented defaults', () => {
  let options = parseShareArgs([], '/srv')
  assert.equal(options.port, 8138)
  assert.equal(options.portExplicit, false)
  assert.equal(options.host, 'localhost')
  assert.equal(options.dataDir, '/srv/data')
  assert.equal(options.brand, 'md-share')
})

test('parseShareArgs accepts options', () => {
  let options = parseShareArgs(
    [
      '--port',
      '9000',
      '--host',
      '0.0.0.0',
      '--data-dir',
      './store',
      '--brand',
      'Feelings Docs',
    ],
    '/srv',
  )
  assert.equal(options.port, 9000)
  assert.equal(options.portExplicit, true)
  assert.equal(options.host, '0.0.0.0')
  assert.equal(options.dataDir, '/srv/store')
  assert.equal(options.brand, 'Feelings Docs')
})

test('parseShareArgs accepts --key=value for long options', () => {
  let options = parseShareArgs(
    [
      '--port=9001',
      '--host=0.0.0.0',
      '--data-dir=./store',
      '--brand=Feelings Docs',
    ],
    '/srv',
  )
  assert.equal(options.port, 9001)
  assert.equal(options.portExplicit, true)
  assert.equal(options.host, '0.0.0.0')
  assert.equal(options.dataDir, '/srv/store')
  assert.equal(options.brand, 'Feelings Docs')
})

test('parseShareArgs accepts short aliases', () => {
  assert.equal(parseShareArgs(['-p', '9000'], '/srv').port, 9000)
  assert.equal(parseShareArgs(['-H', '0.0.0.0'], '/srv').host, '0.0.0.0')
  assert.equal(parseShareArgs(['-h'], '/srv').flags.show_help, true)
  assert.equal(parseShareArgs(['-v'], '/srv').flags.show_version, true)
})

test('parseShareArgs rejects unknown options and missing values', () => {
  assert.throws(() => parseShareArgs(['--nope'], '/srv'), /Unknown option/)
  // The site name is `--brand`; the old spelling is gone, not aliased.
  assert.throws(() => parseShareArgs(['--title', 'Docs'], '/srv'), /Unknown option/)
  assert.throws(() => parseShareArgs(['--port'], '/srv'), /needs a value/)
  assert.throws(() => parseShareArgs(['--port='], '/srv'), /needs a value/)
  assert.throws(() => parseShareArgs(['--data-dir='], '/srv'), /needs a value/)
  assert.throws(() => parseShareArgs(['--port', 'nope'], '/srv'), /Invalid port/)
  assert.throws(() => parseShareArgs(['docs'], '/srv'), /Unexpected argument/)
})
