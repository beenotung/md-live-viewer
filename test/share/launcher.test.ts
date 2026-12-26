import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

// test/share/ sits two levels below the package root that holds `bin/`.
let rootDir = path.dirname(
  path.dirname(path.dirname(fileURLToPath(import.meta.url))),
)
let launcher = path.join(rootDir, 'bin/md-share.js')

test('bin/md-share.js serves --help and exits 0 on this Node', () => {
  let result = spawnSync(process.execPath, [launcher, '--help'], {
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(
    result.stdout,
    /^md-share v\d+\.\d+\.\d+ - key-gated file host\n/,
  )
  assert.ok(
    !result.stdout.includes('--lan'),
    'the help text must not advertise a LAN option',
  )
})

test('bin/md-share.js refuses an old Node before importing the store', () => {
  // `process.versions.node` is the launcher's only input, and it is
  // configurable, so the child can present itself as Node 18 without an
  // actual 18 install. `process.argv` is set too: if the guard ever goes
  // missing, `--help` makes that fail as a wrong exit code instead of
  // starting a real server.
  let script = `
    Object.defineProperty(process.versions, 'node', { value: '18.0.0' })
    process.argv = [process.execPath, 'md-share', '--help']
    await import(${JSON.stringify(pathToFileURL(launcher).href)})
  `
  let result = spawnSync(
    process.execPath,
    ['--input-type=module', '--eval', script],
    { encoding: 'utf8' },
  )
  assert.equal(result.status, 1, result.stdout)
  assert.equal(result.stdout, '')
  assert.equal(
    result.stderr.trim(),
    'md-share needs Node.js 22.13+ or 23.4+ (node:sqlite without a flag); this is Node.js 18.0.0',
  )
})
