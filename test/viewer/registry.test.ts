import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

// `instance.ts` resolves the registry path when it is imported, so isolate it
// before loading the module.
let runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdv-registry-'))
let registryDir = path.join(runtimeDir, 'md-live-viewer')
let registryFile = path.join(registryDir, 'registry')
process.env.XDG_RUNTIME_DIR = runtimeDir

let { scanInstances } = await import('../../src/viewer/instance.ts')

after(() => {
  fs.rmSync(runtimeDir, { recursive: true, force: true })
})

function writeRegistry(lines: string[]) {
  fs.mkdirSync(registryDir, { recursive: true })
  fs.writeFileSync(registryFile, lines.join('\n'))
}

/** A pid that has exited, so `process.kill(pid, 0)` reports ESRCH. */
function deadPid(): number {
  let child = spawnSync(process.execPath, ['-e', ''])
  assert.equal(child.status, 0)
  assert.ok(child.pid)
  return child.pid
}

/** Stand in for a viewer, so the port check sees a live server. */
function startConfigServer(root: string) {
  let server = http.createServer((request, response) => {
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ root }))
  })
  return new Promise<{ port: number; close: () => Promise<void> }>(resolve => {
    server.listen(0, () => {
      let port = (server.address() as AddressInfo).port
      let close = () =>
        new Promise<void>((done, fail) =>
          server.close(error => (error ? fail(error) : done())),
        )
      resolve({ port, close })
    })
  })
}

test('scanInstances ignores a torn line and a dead process', async () => {
  let live = await startConfigServer('/work/live')
  let dead = await startConfigServer('/work/dead')
  try {
    writeRegistry([
      JSON.stringify({
        status: 'running',
        port: live.port,
        root: '/work/live',
        token: 'a',
        pid: process.pid,
      }),
      JSON.stringify({
        status: 'running',
        port: dead.port,
        root: '/work/dead',
        token: 'b',
        pid: deadPid(),
      }),
      '{"status":"running","port":40000,"r',
      '',
    ])

    let instances = await scanInstances()

    // The torn line must not throw, and the dead writer is not live even
    // though another process now answers on its port.
    assert.deepEqual(
      instances.map(instance => instance.port),
      [live.port],
    )
  } finally {
    await live.close()
    await dead.close()
  }
})

test('scanInstances still reports a running viewer with a live pid', async () => {
  let live = await startConfigServer('/work/notes')
  try {
    writeRegistry([
      JSON.stringify({
        status: 'running',
        port: live.port,
        root: '/work/notes',
        token: 'a',
        pid: process.pid,
      }),
    ])

    let instances = await scanInstances()

    assert.equal(instances.length, 1)
    assert.equal(instances[0].port, live.port)
    assert.equal(instances[0].root, '/work/notes')
  } finally {
    await live.close()
  }
})
