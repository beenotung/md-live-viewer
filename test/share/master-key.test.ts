import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadOrCreateMasterKey } from '../../src/share/server.ts'

let rootDir = path.dirname(
  path.dirname(path.dirname(fileURLToPath(import.meta.url))),
)
let serverModule = pathToFileURL(path.join(rootDir, 'src/share/server.ts')).href

type StartedServer = {
  base: string
  stdout: string
  stop: () => Promise<void>
}

function startShareServer(
  dataDir: string,
  readyPattern?: RegExp,
): Promise<StartedServer> {
  let script = `
    let { start } = await import(${JSON.stringify(serverModule)})
    await start(['--port', '0', '--host', '127.0.0.1', '--data-dir', ${JSON.stringify(dataDir)}])
  `
  let child = spawn(
    process.execPath,
    ['--input-type=module', '--eval', script],
    { cwd: rootDir, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => {
    stderr += chunk
  })
  return new Promise((resolve, reject) => {
    let settled = false
    let timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGKILL')
      reject(new Error(`server did not start:\n${stdout}\n${stderr}`))
    }, 5000)
    child.once('error', error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.once('exit', code => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new Error(`server exited ${code}:\n${stdout}\n${stderr}`))
    })
    child.stdout.on('data', chunk => {
      stdout += chunk
      let match = /url:\s+(http:\/\/[^\s]+)/.exec(stdout)
      if (!match || !stdout.includes('server ready.')) return
      if (readyPattern && !readyPattern.test(stdout)) return
      if (settled) return
      settled = true
      clearTimeout(timer)
      let stop = () =>
        new Promise<void>(resolveStop => {
          if (child.exitCode !== null) return resolveStop()
          child.once('exit', () => resolveStop())
          child.kill('SIGTERM')
        })
      resolve({ base: match[1].replace(/\/$/, ''), stdout, stop })
    })
  })
}

test('loadOrCreateMasterKey creates master-key and adopts a legacy admin-key', () => {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-master-key-'))
  try {
    let freshDir = path.join(dir, 'fresh')
    let fresh = loadOrCreateMasterKey(freshDir)
    assert.equal(fresh.created, true)
    assert.equal(fresh.legacyRenamed, false)
    assert.match(fresh.value, /^m_/)
    let freshFile = path.join(freshDir, 'master-key')
    assert.equal(fs.readFileSync(freshFile, 'utf8').trim(), fresh.value)
    assert.equal(fs.statSync(freshFile).mode & 0o777, 0o600)
    assert.equal(fs.existsSync(path.join(freshDir, 'admin-key')), false)

    let legacyDir = path.join(dir, 'legacy')
    fs.mkdirSync(legacyDir)
    let legacyKey = 'a_legacy_key_1234567890'
    fs.writeFileSync(path.join(legacyDir, 'admin-key'), legacyKey + '\n', {
      mode: 0o600,
    })
    let adopted = loadOrCreateMasterKey(legacyDir)
    assert.equal(adopted.value, legacyKey)
    assert.equal(adopted.created, false)
    assert.equal(adopted.legacyRenamed, true)
    assert.equal(
      fs.readFileSync(path.join(legacyDir, 'master-key'), 'utf8').trim(),
      legacyKey,
    )
    assert.equal(fs.existsSync(path.join(legacyDir, 'admin-key')), false)
    assert.equal(
      fs.statSync(path.join(legacyDir, 'master-key')).mode & 0o777,
      0o600,
    )

    // An empty master-key still adopts the legacy file.
    let emptyDir = path.join(dir, 'empty-master')
    fs.mkdirSync(emptyDir)
    fs.writeFileSync(path.join(emptyDir, 'master-key'), '')
    fs.writeFileSync(path.join(emptyDir, 'admin-key'), legacyKey + '\n', {
      mode: 0o600,
    })
    let emptyAdopted = loadOrCreateMasterKey(emptyDir)
    assert.equal(emptyAdopted.value, legacyKey)
    assert.equal(emptyAdopted.legacyRenamed, true)
    assert.equal(fs.existsSync(path.join(emptyDir, 'admin-key')), false)

    // Both present: master-key wins and admin-key is left untouched.
    let bothDir = path.join(dir, 'both')
    fs.mkdirSync(bothDir)
    let currentKey = 'a_current_key_1234567890'
    fs.writeFileSync(path.join(bothDir, 'master-key'), currentKey + '\n')
    fs.writeFileSync(path.join(bothDir, 'admin-key'), legacyKey + '\n')
    let both = loadOrCreateMasterKey(bothDir)
    assert.equal(both.value, currentKey)
    assert.equal(both.legacyRenamed, false)
    assert.equal(
      fs.readFileSync(path.join(bothDir, 'admin-key'), 'utf8').trim(),
      legacyKey,
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('startup prints the master key and adopts a legacy admin-key file', async () => {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-startup-key-'))
  let freshDir = path.join(dir, 'fresh')
  let legacyDir = path.join(dir, 'legacy')
  try {
    fs.mkdirSync(legacyDir)
    let legacyKey = 'a_legacy_startup_key_1234567890'
    fs.writeFileSync(path.join(legacyDir, 'admin-key'), legacyKey + '\n', {
      mode: 0o600,
    })

    // Wait for the generated line too: "master key:" can arrive in its own
    // stdout chunk before the "(generated …)" line that follows it.
    let fresh = await startShareServer(
      freshDir,
      /master key: m_[A-Za-z0-9_-]+\n\s+\(generated [^\n]*master-key, mode 0600\)/,
    )
    try {
      let match = /master key: (m_[A-Za-z0-9_-]+)/.exec(fresh.stdout)
      assert.ok(match, fresh.stdout)
      assert.match(
        fresh.stdout,
        new RegExp(
          `\\(generated ${path.join(freshDir, 'master-key').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}, mode 0600\\)`,
        ),
      )
      assert.equal(
        fs.readFileSync(path.join(freshDir, 'master-key'), 'utf8').trim(),
        match[1],
      )
      assert.equal(fs.existsSync(path.join(freshDir, 'admin-key')), false)
      let login = await fetch(`${fresh.base}/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `key=${encodeURIComponent(match[1])}`,
        redirect: 'manual',
      })
      assert.equal(login.status, 302)
    } finally {
      await fresh.stop()
    }

    let legacy = await startShareServer(legacyDir, /renamed legacy/)
    try {
      assert.match(legacy.stdout, /renamed legacy .*admin-key to .*master-key/)
      assert.equal(
        fs.readFileSync(path.join(legacyDir, 'master-key'), 'utf8').trim(),
        legacyKey,
      )
      assert.equal(fs.existsSync(path.join(legacyDir, 'admin-key')), false)
      let login = await fetch(`${legacy.base}/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `key=${encodeURIComponent(legacyKey)}`,
        redirect: 'manual',
      })
      assert.equal(login.status, 302)
      assert.match(login.headers.get('set-cookie') ?? '', /ms_admin=/)
    } finally {
      await legacy.stop()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
