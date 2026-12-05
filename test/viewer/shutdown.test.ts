import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

// test/ lives one level below the package root that the server serves `public/` from.
let projectRoot = path.dirname(
  path.dirname(path.dirname(fileURLToPath(import.meta.url))),
)

type RegistryEntry = {
  status: 'running' | 'stopped'
  port: number
  root: string
  token?: string
}

/** Start the real CLI against `root`, with its registry isolated in `runtimeDir`. */
function startViewer(runtimeDir: string, root: string) {
  let child = spawn(
    process.execPath,
    [
      '-e',
      "import('./src/viewer/server.ts').then(module => module.start(process.argv.slice(1)))",
      root,
      '--port',
      '0',
      '--no-open',
    ],
    {
      cwd: projectRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, XDG_RUNTIME_DIR: runtimeDir },
    },
  )
  let output = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => (output += chunk))

  let exited = new Promise<number | null>(resolve => {
    child.once('exit', code => resolve(code))
  })

  let port = new Promise<number>((resolve, reject) => {
    let timer = setTimeout(
      () => reject(new Error(`viewer did not start: ${output}`)),
      15000,
    )
    child.stdout.on('data', (chunk: string) => {
      output += chunk
      let match = /url:\s+http:\/\/localhost:(\d+)/.exec(output)
      if (!match) return
      clearTimeout(timer)
      resolve(Number(match[1]))
    })
    child.once('exit', code => {
      clearTimeout(timer)
      reject(new Error(`viewer exited with ${code}: ${output}`))
    })
  })

  return { child, port, exited }
}

/** The registry is append-only; the last entry for a port is the current one. */
function readEntry(runtimeDir: string, port: number): RegistryEntry | null {
  let file = path.join(runtimeDir, 'md-live-viewer', 'registry')
  if (!fs.existsSync(file)) return null
  let latest: RegistryEntry | null = null
  for (let line of fs.readFileSync(file, 'utf-8').split('\n')) {
    if (!line.trim()) continue
    let entry = JSON.parse(line) as RegistryEntry
    if (entry.port === port) latest = entry
  }
  return latest
}

async function waitForEntry(
  runtimeDir: string,
  port: number,
  status: RegistryEntry['status'],
) {
  let deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    let entry = readEntry(runtimeDir, port)
    if (entry?.status === status) return entry
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error(`registry never reached ${status} for :${port}`)
}

function shutdown(port: number, token?: string) {
  return fetch(`http://localhost:${port}/api/shutdown`, {
    method: 'POST',
    headers: token ? { 'x-shutdown-token': token } : {},
  })
}

test('shutdown endpoint needs the token and then stops the viewer', async t => {
  let runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdv-shutdown-rt-'))
  let root = fs.mkdtempSync(path.join(os.tmpdir(), 'mdv-shutdown-root-'))
  fs.writeFileSync(path.join(root, 'a.md'), '# a\n')

  let viewer = startViewer(runtimeDir, root)
  try {
    let port = await viewer.port
    let entry = await waitForEntry(runtimeDir, port, 'running')
    assert.ok(entry.token, 'a running entry should carry a token')

    // GET is not allowed; a missing or wrong token is rejected.
    let get = await fetch(`http://localhost:${port}/api/shutdown`)
    assert.equal(get.status, 405)
    assert.equal((await shutdown(port)).status, 403)
    assert.equal((await shutdown(port, 'wrong')).status, 403)

    // The viewer is still running after the rejected attempts.
    assert.equal(viewer.child.exitCode, null)

    // The real token stops it; the process exits 0 and logs a tombstone.
    assert.equal((await shutdown(port, entry.token)).status, 200)
    assert.equal(await viewer.exited, 0)
    let stopped = await waitForEntry(runtimeDir, port, 'stopped')
    assert.equal(stopped.root, root)
  } finally {
    if (viewer.child.exitCode === null) viewer.child.kill('SIGTERM')
    fs.rmSync(runtimeDir, { recursive: true, force: true })
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('--stop <port> stops the viewer and reports the remaining state', async t => {
  let runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdv-stop-rt-'))
  let root = fs.mkdtempSync(path.join(os.tmpdir(), 'mdv-stop-root-'))
  fs.writeFileSync(path.join(root, 'a.md'), '# a\n')

  let viewer = startViewer(runtimeDir, root)
  try {
    let port = await viewer.port
    await waitForEntry(runtimeDir, port, 'running')

    let cli = spawn(
      process.execPath,
      [
        '-e',
        "import('./src/viewer/server.ts').then(module => module.start(process.argv.slice(1)))",
        // A positional first, so Node stops parsing its own options here; the
        // root is unused in --stop mode.
        root,
        '--stop',
        String(port),
      ],
      {
        cwd: projectRoot,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, XDG_RUNTIME_DIR: runtimeDir },
      },
    )
    let stdout = ''
    let stderr = ''
    cli.stdout.setEncoding('utf8')
    cli.stderr.setEncoding('utf8')
    cli.stdout.on('data', (chunk: string) => (stdout += chunk))
    cli.stderr.on('data', (chunk: string) => (stderr += chunk))
    let code = await new Promise<number | null>(resolve =>
      cli.once('exit', resolve),
    )

    assert.equal(code, 0, stderr)
    assert.match(stdout, new RegExp(`Stopped :${port}\\s`))
    assert.match(stdout, /no viewers running now\./)
    assert.equal(await viewer.exited, 0)
    await waitForEntry(runtimeDir, port, 'stopped')
  } finally {
    if (viewer.child.exitCode === null) viewer.child.kill('SIGTERM')
    fs.rmSync(runtimeDir, { recursive: true, force: true })
    fs.rmSync(root, { recursive: true, force: true })
  }
})
