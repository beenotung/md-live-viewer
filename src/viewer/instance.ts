import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
} from 'fs'
import { userInfo, tmpdir, homedir } from 'os'
import { join, resolve } from 'path'
import { isInside } from './files.ts'

function getDir() {
  let dir = process.env.XDG_RUNTIME_DIR
  if (dir) {
    // this is per user already
    return join(dir)
  }
  // this is shared between users on linux, per-user on other platforms
  dir = tmpdir()
  if (process.platform === 'linux') {
    let user = getUser()
    if (user) {
      dir = join(dir, user)
    }
  }
  return dir
}
function getUser() {
  let user = ''

  try {
    user = userInfo().username
  } catch {
    // expected in containerized environments
  }

  try {
    user ||= process.geteuid?.().toString() || ''
  } catch {
    // expected in containerized environments
  }

  try {
    user ||= homedir().split('/').pop() || ''
  } catch {
    // expected in containerized environments
  }

  return user
}
let dir = join(getDir(), 'md-live-viewer')
let file = join(dir, 'registry')

export type Instance = {
  status: 'running' | 'stopped'
  port: number
  root: string
  /** Secret for `POST /api/shutdown`. */
  token: string
  /** The process that wrote the entry; absent from older registries. */
  pid?: number
}

/** A pid is alive unless the OS says it is gone (ESRCH). A reused pid still
 *  counts as alive: the port check decides which process actually serves it. */
function isProcessAlive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

export async function scanInstances(): Promise<Instance[]> {
  let text = existsSync(file) ? readFileSync(file, 'utf-8') : ''
  let lines = text.split('\n')
  let instances: Instance[] = []
  for (let line of lines) {
    // skip empty lines
    line = line.trim()
    if (!line) continue

    let instance: Instance
    try {
      instance = JSON.parse(line) as Instance
    } catch {
      // An append interrupted by a crash leaves a torn line. Ignore it rather
      // than refuse to start: the file is append-only from several processes,
      // so rewriting it here could drop a concurrent viewer's entry.
      continue
    }

    // skip invalid lines
    if (!instance.status || !instance.port || !instance.root) continue
    // an entry written before the token existed has no field.
    if (typeof instance.token !== 'string') instance.token = ''
    // an entry written before the pid existed has no field; the port check
    // remains the authority on liveness for it.
    let alive =
      instance.status !== 'running' ||
      typeof instance.pid !== 'number' ||
      isProcessAlive(instance.pid)

    let index = instances.findIndex(i => i.port === instance.port)

    // check for stopped or dead instance (from file)
    if (instance.status === 'stopped' || !alive) {
      if (index !== -1) {
        instances.splice(index, 1)
      }
      continue
    }

    if (index === -1) {
      instances.push(instance)
    } else {
      instances[index] = instance
    }
  }

  // check for stopped instances (from process)
  for (let i = 0; i < instances.length; i++) {
    try {
      let instance = instances[i]
      let url = `http://localhost:${instance.port}/api/config`
      let res = await fetch(url)
      let json = await res.json()
      if (!json.root) throw new Error(`Invalid response from ${url}`)
      instance.root = json.root
    } catch (error) {
      instances.splice(i, 1)
      i--
    }
  }

  return instances
}

/** Append an entry to the registry. */
export function logInstance(instance: Instance) {
  // The registry holds the shutdown token; keep it private to the user.
  // `mode` only applies at creation, so enforce it for existing files too.
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  let line = JSON.stringify({ ...instance, pid: process.pid }) + '\n'
  appendFileSync(file, line, { mode: 0o600 })
  try {
    chmodSync(dir, 0o700)
    chmodSync(file, 0o600)
  } catch {
    // e.g. a filesystem without POSIX modes; the parent dir still applies.
  }
}

/** The running viewer that serves `target`, preferring the most specific root.
 *  Optionally narrows the match to a specific `port`. */
export function findInstance(
  instances: Instance[],
  target: string,
  port?: number,
): Instance | null {
  let absolute = resolve(target)
  let best: Instance | null = null
  for (let instance of instances) {
    if (!isInside(instance.root, absolute)) continue
    if (port && instance.port !== port) continue
    if (!best || instance.root.length > best.root.length) best = instance
  }
  return best
}
