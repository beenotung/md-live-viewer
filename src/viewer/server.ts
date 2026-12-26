import http from 'node:http'
import { homedir } from 'node:os'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import fs, { existsSync, statSync } from 'node:fs'
import { once } from 'node:events'
import path from 'node:path'
import { execSync, spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  brotliCompressSync,
  constants as zlibConstants,
  gzipSync,
} from 'node:zlib'
import { planByteRange } from '../shared/byte-range.ts'
import { ifRangeMatches, matchesETag } from '../shared/etag.ts'
import { MAX_TEXT_FILE_BYTES, isBinary } from '../shared/file-kind.ts'
import {
  answerRequestError,
  parseRequestUrl,
} from '../shared/request.ts'
import {
  isMarkdownFile,
  listFiles,
  resolveWithinRoot,
  searchFiles,
} from './files.ts'
import { FileWatcher } from './watch.ts'
import {
  findInstance,
  logInstance,
  scanInstances,
  type Instance,
} from './instance.ts'

/**
 * Nearest ancestor that holds a package.json: the folder with `public/` and the
 * version. `dist/viewer.js` sits directly below it, while `src/viewer/server.ts`
 * (the sources, run directly) sits two levels below — so walk instead of
 * assuming a depth.
 */
function findPackageRoot(from: string): string {
  for (let directory = from; ; directory = path.dirname(directory)) {
    if (fs.existsSync(path.join(directory, 'package.json'))) return directory
    // Filesystem root reached without a package.json: keep the old behaviour.
    if (path.dirname(directory) === directory) return from
  }
}

let packageRoot = findPackageRoot(path.dirname(fileURLToPath(import.meta.url)))

/** Version from the shipped package.json, for the startup banner. */
const PACKAGE_VERSION = readPackageVersion()

/** Per-process secret: `--stop` reads it from the registry to shut this viewer server down. */
const SHUTDOWN_TOKEN = randomBytes(15).toString('base64url')

function readPackageVersion(): string {
  try {
    let raw = fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')
    let value = (JSON.parse(raw) as { version?: unknown }).version
    return typeof value === 'string' ? value : ''
  } catch {
    return ''
  }
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.flac': 'audio/flac',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.mov': 'video/quicktime',
  '.pdf': 'application/pdf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
}

/** Lower-case extension without the dot, or '' when there is none. */
function fileExtension(filePath: string): string {
  let slash = filePath.lastIndexOf('/')
  let dot = filePath.lastIndexOf('.')
  return dot > slash ? filePath.slice(dot + 1).toLowerCase() : ''
}

/** Document/archive/binary types we never read as text — shown as a card. */
const UNPREVIEWABLE_EXTENSIONS = new Set([
  'pptx',
  'ppt',
  'ppsx',
  'pps',
  'docx',
  'doc',
  'xlsx',
  'xls',
  'odt',
  'ods',
  'odp',
  'pages',
  'numbers',
  'key',
  'zip',
  'rar',
  '7z',
  'tar',
  'gz',
  'tgz',
  'bz2',
  'xz',
  'exe',
  'dll',
  'so',
  'dylib',
  'bin',
  'dmg',
  'iso',
  'apk',
  'jar',
  'class',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'eot',
  'psd',
  'ai',
  'db',
  'sqlite',
])

/** What `--stop` selected; one of these is always set when stopping. */
type StopTarget =
  | { kind: 'all' }
  | { kind: 'port'; port: number }
  | { kind: 'path'; path: string }

export type CliOptions = {
  root: string
  host: string
  port: number
  open: boolean
  includeAllFiles: boolean
  /** How long the "recently changed" tint lasts, in ms (0 disables it). */
  fadeMs: number
  /** Absolute path whose serving instance `--where` should report. */
  where: string | null
  /** True when the port was passed explicitly (`-p` / `--port`). */
  portExplicit: boolean
  /** Serve in the background, print the URL and exit. */
  detach: boolean
  /** Viewer(s) to stop (`--stop <port|path>` / `--stop-all`), or null. */
  stop: StopTarget | null
  /** Also print each viewer's shutdown token (`--show-token`). */
  showToken: boolean
  flags: {
    show_version: boolean
    show_help: boolean
    list_instances: boolean
  }
}

/** Parse a duration like `300`, `90s`, `5m`, `1500ms`, or `off` (0) → ms. */
export function parseDuration(value: string): number {
  let trimmed = value.trim()
  if (/^(off|none|no|false)$/i.test(trimmed)) return 0
  let match = /^(\d+(?:\.\d+)?)\s*(ms|s|m)?$/i.exec(trimmed)
  if (!match) throw new Error(`Invalid duration: ${value}`)
  let amount = Number(match[1])
  let unit = (match[2] ?? 's').toLowerCase()
  let factor = unit === 'ms' ? 1 : unit === 'm' ? 60000 : 1000
  return Math.round(amount * factor)
}

export function parseArgs(argv: string[], cwd = process.cwd()): CliOptions {
  let options: CliOptions = {
    root: cwd,
    host: 'localhost',
    port: 8137,
    open: true,
    includeAllFiles: false,
    fadeMs: 300000,
    where: null,
    portExplicit: false,
    detach: false,
    stop: null,
    showToken: false,
    flags: {
      show_version: false,
      show_help: false,
      list_instances: false,
    },
  }
  let positional: string[] = []
  for (let index = 0; index < argv.length; index++) {
    let arg = argv[index]
    // Support `--key=value` as well as `--key value` (long options only).
    let inlineValue: string | undefined
    if (arg.startsWith('--')) {
      let eq = arg.indexOf('=')
      if (eq !== -1) {
        inlineValue = arg.slice(eq + 1)
        arg = arg.slice(0, eq)
      }
    }
    let takeValue = () => {
      let value = inlineValue !== undefined ? inlineValue : argv[++index]
      if (value === undefined || value === '') {
        throw new Error(`${arg} needs a value`)
      }
      return value
    }

    if (arg === '--port' || arg === '-p') {
      let value = takeValue()
      options.port = Number(value)
      if (!Number.isInteger(options.port) || options.port < 0) {
        throw new Error(`Invalid port: ${value}`)
      }
      options.portExplicit = true
    } else if (arg === '--host' || arg === '-H') {
      options.host = takeValue()
    } else if (arg === '--open' || arg === '-o') {
      options.open = true
    } else if (arg === '--no-open' || arg === '-n') {
      options.open = false
    } else if (arg === '--all' || arg === '-a') {
      options.includeAllFiles = true
    } else if (arg === '--detach' || arg === '-d') {
      options.detach = true
    } else if (arg === '--fade') {
      options.fadeMs = parseDuration(takeValue())
    } else if (arg === '--no-fade') {
      options.fadeMs = 0
    } else if (arg === '--version' || arg === '-v') {
      options.flags.show_version = true
    } else if (arg === '--help' || arg === '-h') {
      options.flags.show_help = true
    } else if (arg === '--list' || arg === '-l') {
      options.flags.list_instances = true
    } else if (arg === '--where' || arg === '-w') {
      let value = takeValue()
      if (!value)
        throw new Error('--where needs a path (use --list to list all)')
      options.where = path.resolve(cwd, normalizePath(value))
    } else if (arg === '--stop') {
      let value = takeValue()
      if (!value) {
        throw new Error('--stop needs a port or a path (or use --stop-all)')
      }
      if (options.stop) {
        throw new Error('Use either --stop <port|path> or --stop-all')
      }
      let port = Number(value)
      options.stop =
        Number.isInteger(port) && port > 0 && port <= 65535
          ? { kind: 'port', port }
          : { kind: 'path', path: path.resolve(cwd, normalizePath(value)) }
    } else if (arg === '--stop-all') {
      if (options.stop) {
        throw new Error('Use either --stop <port|path> or --stop-all')
      }
      options.stop = { kind: 'all' }
    } else if (arg === '--show-token') {
      options.showToken = true
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`)
    } else {
      positional.push(arg)
    }
  }
  if (positional.length > 0) {
    options.root = path.resolve(cwd, normalizePath(positional[0]))
  }
  return options
}

function normalizePath(path: string): string {
  if (path.startsWith('~')) {
    path = path.replace('~', homedir())
  }
  return path
}

/** A path argument is either a folder to serve or a file to open. */
export function resolveTarget(target: string): {
  root: string
  file: string | null
} {
  let stats: fs.Stats
  try {
    stats = fs.statSync(target)
  } catch {
    throw new Error(`No such file or directory: ${target}`)
  }
  if (stats.isDirectory()) return { root: target, file: null }
  return { root: path.dirname(target), file: target }
}

const HELP = `md-live-viewer v${PACKAGE_VERSION} - live-updating markdown viewer

Usage:
  npx md-live-viewer [options] [path]

Options and the optional [path] may appear in any order.

Options:
  -p, --port <n>   Port to listen on (default 8137, use 0 for a random port)
  -H, --host <h>   Host to bind (default localhost)
  -o, --open       Open the browser (default)
  -n, --no-open    Do not open the browser
  -a, --all        List all files, not only markdown
  -d, --detach     Serve in the background; print the banner and exit
      --fade <d>   How long "recently changed" stays tinted (default 5m;
                   e.g. 60s, 5m)
      --no-fade    Turn the "recently changed" tint off
  -l, --list       List running viewers (port and root folder)
  -w, --where <path>
                   Show the running viewer that serves <path>
      --stop <port|path>
                   Stop the viewer on that port, or the one serving <path>
      --stop-all   Stop every running viewer
      --show-token Also print each viewer's shutdown token (with --list / --where)
  -v, --version    Show the version
  -h, --help       Show this help

Examples:
  npx md-live-viewer                 # serve the current directory
  npx md-live-viewer ~/notes --open  # serve a specific folder
  npx md-live-viewer notes/todo.md   # open a file (reuse a viewer, else serve its folder)

Installed commands (equivalent): md-view, md-viewer, md-live-viewer.
`

function sendJson(
  response: http.ServerResponse,
  status: number,
  body: unknown,
) {
  let payload = JSON.stringify(body)
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  response.end(payload)
}

type ContentEncoding = 'br' | 'gzip'

/** Brotli is both smaller and, at this quality, cheaper than gzip here. */
const BROTLI_QUALITY = 9
const GZIP_LEVEL = 9
/** Below this, compression headers cost more than they save. */
const MIN_COMPRESS_BYTES = 1024
/** Above this, the one-off CPU cost is no longer worth caching. */
const MAX_COMPRESS_BYTES = 8 * 1024 * 1024
/** Memory budget for the compressed cache, evicting the oldest variants. */
const MAX_COMPRESS_CACHE_BYTES = 16 * 1024 * 1024

type CompressedEntry = {
  /** `${size}-${mtimeMs}`; a rebuilt file is recompressed on the next request. */
  version: string
  body: Buffer
}

/** Compressed bodies, keyed by `${encoding}:${absolutePath}`. */
const compressedCache = new Map<string, CompressedEntry>()
let compressedCacheBytes = 0

/** Types worth compressing; already-compressed media (png, woff2, mp4) is not. */
function isCompressible(contentType: string): boolean {
  let mime = contentType.split(';')[0].trim().toLowerCase()
  return (
    mime.startsWith('text/') ||
    mime === 'application/javascript' ||
    mime === 'application/json' ||
    mime === 'application/xml' ||
    mime === 'image/svg+xml'
  )
}

/**
 * Best encoding the client accepts, preferring brotli. Safari only offers `br`
 * over HTTPS, so plain-HTTP clients fall back to gzip rather than to nothing.
 */
export function negotiateEncoding(
  header: string | string[] | undefined,
): ContentEncoding | null {
  if (!header) return null
  let value = Array.isArray(header) ? header.join(',') : header
  let accepted = new Map<string, number>()
  for (let part of value.split(',')) {
    let [name, ...params] = part
      .trim()
      .toLowerCase()
      .split(';')
      .map(piece => piece.trim())
    if (!name) continue
    let quality = 1
    for (let param of params) {
      let match = /^\s*q\s*=\s*([\d.]+)\s*$/.exec(param)
      if (match) quality = Number(match[1])
    }
    // Keep the first entry per name; an explicit `br;q=0` must beat `*`.
    if (!accepted.has(name)) accepted.set(name, quality)
  }
  let wildcard = accepted.get('*') ?? 0
  if ((accepted.get('br') ?? wildcard) > 0) return 'br'
  if ((accepted.get('gzip') ?? wildcard) > 0) return 'gzip'
  return null
}

/**
 * Compress on first request and cache, rather than shipping `.br`/`.gz` files:
 * one build artifact stays the source of truth (so `--watch` rebuilds can't
 * serve a stale variant) and the npm tarball does not grow by ~800 KB.
 */
function getCompressedBody(
  filePath: string,
  version: string,
  encoding: ContentEncoding,
): Buffer | null {
  let cacheKey = `${encoding}:${filePath}`
  let cached = compressedCache.get(cacheKey)
  if (cached) {
    if (cached.version === version) {
      // Re-insert to refresh the eviction order (Map keeps insertion order).
      compressedCache.delete(cacheKey)
      compressedCache.set(cacheKey, cached)
      return cached.body
    }
    compressedCache.delete(cacheKey)
    compressedCacheBytes -= cached.body.length
  }

  let body: Buffer
  try {
    let source = fs.readFileSync(filePath)
    body =
      encoding === 'br'
        ? brotliCompressSync(source, {
            params: { [zlibConstants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY },
          })
        : gzipSync(source, { level: GZIP_LEVEL })
  } catch {
    return null // Unreadable now (deleted mid-flight): fall back to the file.
  }

  compressedCache.set(cacheKey, { version, body })
  compressedCacheBytes += body.length
  for (let [key, entry] of compressedCache) {
    if (compressedCacheBytes <= MAX_COMPRESS_CACHE_BYTES || key === cacheKey)
      break
    compressedCache.delete(key)
    compressedCacheBytes -= entry.body.length
  }
  return body
}

/** Weak validator from size + mtime, so a touched file gets a fresh ETag. */
function fileVersion(stats: fs.Stats): string {
  return `${stats.size.toString(16)}-${Math.floor(stats.mtimeMs).toString(16)}`
}

/**
 * Open a file, or one slice of it, and wait for the descriptor. A file that
 * vanished after `stat` then still gets an error status instead of a truncated
 * `200`; on failure the descriptor is closed rather than leaked.
 */
async function openFile(
  filePath: string,
  slice?: { start: number; end: number },
): Promise<fs.ReadStream> {
  let stream = slice
    ? fs.createReadStream(filePath, { start: slice.start, end: slice.end })
    : fs.createReadStream(filePath)
  try {
    await once(stream, 'open')
  } catch (error) {
    stream.destroy()
    throw error
  }
  return stream
}

/**
 * Pipe an already-open file to the response. The status and headers are out by
 * now, so a read error has nowhere to put a code: drop the connection rather
 * than throw from an event handler.
 */
function pipeFile(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  stream: fs.ReadStream,
) {
  stream.on('error', () => response.destroy())
  if (request.method === 'HEAD') {
    stream.destroy()
    response.end()
    return
  }
  stream.pipe(response)
}

/** Serve a file from disk, compressed when the client can take it. */
async function sendFile(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  filePath: string,
  stats: fs.Stats,
) {
  let contentType =
    CONTENT_TYPES[path.extname(filePath).toLowerCase()] ??
    'application/octet-stream'
  let version = fileVersion(stats)
  // A range always selects the unencoded bytes, so the validator a resuming
  // client echoes is the identity ETag. `If-Range` is resolved before the
  // range is planned: a stale validator must produce a full `200`, not a
  // `416` of the changed file.
  let identityEtag = `"${version}"`
  let plan = planByteRange(
    ifRangeMatches(request.headers['if-range'], identityEtag)
      ? request.headers.range
      : undefined,
    stats.size,
  )
  // A range counts bytes of the unencoded file, so compression is skipped for
  // it. That also keeps the identity ETag valid for the slice.
  let compressible =
    plan.status === 200 &&
    stats.size >= MIN_COMPRESS_BYTES &&
    stats.size <= MAX_COMPRESS_BYTES &&
    isCompressible(contentType)
  let encoding = compressible
    ? negotiateEncoding(request.headers['accept-encoding'])
    : null
  let body = encoding ? getCompressedBody(filePath, version, encoding) : null
  if (!body) encoding = null

  // The encoding is part of the validator: `br` and identity must not share.
  let etag = `"${version}${encoding ? `-${encoding}` : ''}"`
  let headers: http.OutgoingHttpHeaders = {
    'Content-Type': contentType,
    'Cache-Control': 'no-cache',
    'ETag': etag,
  }
  if (compressible) headers['Vary'] = 'Accept-Encoding'

  if (matchesETag(request.headers['if-none-match'], etag)) {
    // No body on a 304, and no Content-Length/Content-Encoding with it.
    response.writeHead(304, headers)
    response.end()
    return
  }

  if (plan.status === 416) {
    response.writeHead(416, {
      'Cache-Control': 'no-cache',
      'Accept-Ranges': 'bytes',
      'Content-Range': plan.contentRange,
    })
    response.end()
    return
  }

  headers['Accept-Ranges'] = 'bytes'

  if (plan.status === 206) {
    let stream = await openFile(filePath, { start: plan.start, end: plan.end })
    headers['Content-Range'] = plan.contentRange
    headers['Content-Length'] = plan.length
    response.writeHead(206, headers)
    pipeFile(request, response, stream)
    return
  }

  if (body && encoding) {
    headers['Content-Encoding'] = encoding
    headers['Content-Length'] = body.length
    response.writeHead(200, headers)
    response.end(body)
    return
  }

  headers['Content-Length'] = stats.size
  let stream = await openFile(filePath)
  response.writeHead(200, headers)
  pipeFile(request, response, stream)
}

async function serveStatic(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  relativePath: string,
) {
  let publicDir = path.join(packageRoot, 'public')
  let filePath = resolveWithinRoot(publicDir, relativePath)
  let stats: fs.Stats
  try {
    stats = fs.statSync(filePath)
    if (stats.isDirectory()) {
      filePath = path.join(filePath, 'index.html')
      stats = fs.statSync(filePath)
    }
  } catch {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    response.end('Not found')
    return
  }
  await sendFile(request, response, filePath, stats)
}

/** Deep link into a viewer: `http://localhost:<port>/#file=<path relative to root>`. */
export function deepLink(instance: Instance, file: string): string {
  let relative = path.relative(instance.root, file).split(path.sep).join('/')
  let url = new URL(`http://localhost:${instance.port}/`)
  url.hash = 'file=' + relative
  return url.toString()
}

/** `.gitignore` matches for `root`, plus whether it is a git work tree at all.
 *  `git check-ignore` exits 0 (matches), 1 (none) and 128 (not a repo), so one
 *  spawn answers both questions. */
function gitInfo(
  root: string,
  files: string[],
): { ignored: string[]; isRepo: boolean } {
  if (files.length === 0) return { ignored: [], isRepo: false }
  try {
    let result = spawnSync('git', ['-C', root, 'check-ignore', '--stdin'], {
      input: files.join('\n') + '\n',
      encoding: 'utf-8',
      maxBuffer: 32 * 1024 * 1024,
    })
    if (result.status === 128) return { ignored: [], isRepo: false }
    if (result.status !== 0 && result.status !== 1) {
      return { ignored: [], isRepo: false }
    }
    let ignored =
      result.status === 0 && result.stdout
        ? result.stdout.split('\n').filter(Boolean)
        : []
    return { ignored, isRepo: true }
  } catch {
    return { ignored: [], isRepo: false }
  }
}

export async function start(argv = process.argv.slice(2)): Promise<void> {
  let options: CliOptions
  try {
    options = parseArgs(argv)
  } catch (error) {
    process.stderr.write(
      `Error: ${(error as Error).message}\nRun with --help for usage.\n`,
    )
    process.exitCode = 1
    return
  }
  if (options.flags.show_version) {
    process.stdout.write(`md-live-viewer v${PACKAGE_VERSION}\n`)
    return
  }
  if (options.flags.show_help) {
    process.stdout.write(HELP)
    return
  }
  if (options.where) {
    let instances = await scanInstances()
    let match = findInstance(instances, options.where)
    if (!match) {
      process.stderr.write(`no running viewer covers ${options.where}\n`)
      process.exitCode = 1
      return
    }
    let relative = path.relative(match.root, options.where)
    let url = deepLink(match, options.where)
    let lines = [
      'md-live-viewer instance matched.',
      `  port: ${match.port}`,
      `  root: ${match.root}`,
      `  relative: ${relative}`,
      `  url: ${url}`,
    ]
    if (options.showToken) {
      lines.push(`  token: ${match.token || '(none)'}`)
    }
    if (!existsSync(options.where)) {
      lines.push(`warning: target file does not exist.`)
    } else if (statSync(options.where).isDirectory()) {
      lines.push(`warning: target is a directory.`)
    }
    console.log(lines.join('\n'))
    return
  }
  if (options.flags.list_instances) {
    let instances = await scanInstances()
    let lines = [`md-live-viewer running instances:`]
    if (instances.length === 0) {
      lines[0] += ' (none)'
    }
    for (let i = 0; i < instances.length; i++) {
      let instance = instances[i]
      let line = `${i + 1}. port: ${instance.port} | root: ${instance.root}`
      if (options.showToken) {
        line += ` | token: ${instance.token || '(none)'}`
      }
      lines.push(line)
    }
    console.log(lines.join('\n'))
    return
  }
  if (options.stop) {
    await stopViewers(options.stop)
    return
  }
  let target: { root: string; file: string | null }
  try {
    target = resolveTarget(options.root)
  } catch (error) {
    process.stderr.write(`Error: ${(error as Error).message}\n`)
    process.exitCode = 1
    return
  }
  let { root, file: openFile } = target
  // Reuse a covering viewer; if a port was pinned, it must match.
  let instances = await scanInstances()
  let instance = findInstance(
    instances,
    openFile || root,
    options.portExplicit ? options.port : undefined,
  )
  if (instance) {
    let relative = path.relative(instance.root, openFile || root)
    let url = openFile
      ? deepLink(instance, openFile)
      : `http://localhost:${instance.port}/`
    let lines = [
      'md-live-viewer instance reused.',
      `  port: ${instance.port}`,
      `  root: ${instance.root}`,
      relative ? `  relative: ${relative}` : '',
      `  url: ${url}`,
    ].filter(line => line !== '')
    console.log(lines.join('\n'))
    if (options.open) {
      openBrowser({ url })
    }
    return
  }
  if (options.detach) {
    try {
      await serveDetached(argv)
    } catch (error) {
      process.stderr.write(`Error: ${(error as Error).message}\n`)
      process.exitCode = 1
    }
    return
  }

  let fileCache: {
    at: number
    files: string[]
    entries: { path: string; mtimeMs: number; size: number }[]
    ignored: string[]
    isRepo: boolean
  } = { at: 0, files: [], entries: [], ignored: [], isRepo: false }
  function getFiles(force = false): string[] {
    let now = Date.now()
    if (force || now - fileCache.at > 5000) {
      let files = listFiles(root, { includeAllFiles: options.includeAllFiles })
      let entries = files.map(file => {
        try {
          let stats = statSync(path.join(root, file))
          return { path: file, mtimeMs: stats.mtimeMs, size: stats.size }
        } catch {
          return { path: file, mtimeMs: 0, size: 0 }
        }
      })
      let git = gitInfo(root, files)
      fileCache = {
        at: now,
        files,
        entries,
        ignored: git.ignored,
        isRepo: git.isRepo,
      }
    }
    return fileCache.files
  }

  let watcher = new FileWatcher(root)
  let clients = new Set<http.ServerResponse>()
  let unsubscribeWatcher: () => void = () => {}

  function broadcast(event: { path: string | null; type: string; at: number }) {
    let payload = `event: change\ndata: ${JSON.stringify(event)}\n\n`
    for (let client of clients) client.write(payload)
  }

  /** (Re)subscribe the broadcast fan-out to the current watcher. */
  function subscribeWatcher() {
    unsubscribeWatcher()
    unsubscribeWatcher = watcher.subscribe(event => {
      if (
        event.path &&
        !options.includeAllFiles &&
        !isMarkdownFile(event.path)
      ) {
        return
      }
      broadcast(event)
    })
  }

  async function handle(
    request: http.IncomingMessage,
    response: http.ServerResponse,
  ) {
    let url = parseRequestUrl(request)

    // `--stop` calls this with the per-process token from the registry.
    if (url.pathname === '/api/shutdown') {
      if (request.method !== 'POST') {
        response.writeHead(405, { Allow: 'POST' })
        response.end()
        return
      }
      // The token is the auth; only local file access (the registry) reveals it.
      let given = request.headers['x-shutdown-token']
      let expected = Buffer.from(SHUTDOWN_TOKEN)
      let supplied = Buffer.from(typeof given === 'string' ? given : '')
      let allowed =
        supplied.length === expected.length &&
        timingSafeEqual(supplied, expected)
      if (!allowed) {
        sendJson(response, 403, { error: 'Forbidden' })
        return
      }
      sendJson(response, 200, { ok: true })
      // Let the response flush before the process exits.
      setTimeout(shutdown, 50)
      return
    }

    if (url.pathname === '/api/config') {
      sendJson(response, 200, {
        root,
        includeAllFiles: options.includeAllFiles,
        fadeMs: options.fadeMs,
      })
      return
    }

    if (url.pathname === '/api/files') {
      let files = getFiles(true)
      sendJson(response, 200, {
        root,
        files,
        entries: fileCache.entries,
        ignored: fileCache.ignored,
        isRepo: fileCache.isRepo,
      })
      return
    }

    if (url.pathname === '/api/search') {
      let query = url.searchParams.get('q') ?? ''
      let limit = Number(url.searchParams.get('limit') ?? '50') || 50
      sendJson(response, 200, {
        files: searchFiles(getFiles(), query, limit),
      })
      return
    }

    if (url.pathname === '/api/stat') {
      let relative = url.searchParams.get('path') ?? ''
      try {
        let absolute = resolveWithinRoot(root, relative)
        let stats = fs.statSync(absolute)
        sendJson(response, 200, {
          path: relative,
          size: stats.size,
          mtimeMs: stats.mtimeMs,
        })
      } catch (error) {
        let statusCode = (error as { statusCode?: number }).statusCode ?? 404
        sendJson(response, statusCode, { error: (error as Error).message })
      }
      return
    }

    if (url.pathname === '/api/file') {
      let relative = url.searchParams.get('path') ?? ''
      try {
        let absolute = resolveWithinRoot(root, relative)
        let stats = fs.statSync(absolute)
        if (UNPREVIEWABLE_EXTENSIONS.has(fileExtension(relative))) {
          // Known document/archive/binary types: card them without reading.
          sendJson(response, 415, { error: 'Not supported', size: stats.size })
          return
        }
        if (stats.size > MAX_TEXT_FILE_BYTES) {
          sendJson(response, 413, {
            error: 'Too large to show as text',
            size: stats.size,
          })
          return
        }
        let buffer = fs.readFileSync(absolute)
        if (isBinary(buffer)) {
          // Binary (zip/office/executable): the client shows a "not supported" card.
          sendJson(response, 415, { error: 'Not supported', size: stats.size })
          return
        }
        sendJson(response, 200, {
          path: relative,
          content: buffer.toString('utf8'),
        })
      } catch (error) {
        let statusCode = (error as { statusCode?: number }).statusCode ?? 404
        sendJson(response, statusCode, { error: (error as Error).message })
      }
      return
    }

    if (url.pathname.startsWith('/raw/')) {
      let relative = decodeURIComponent(url.pathname.slice('/raw/'.length))
      let absolute: string
      let stats: fs.Stats
      try {
        absolute = resolveWithinRoot(root, relative)
        stats = fs.statSync(absolute)
      } catch {
        response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        response.end('Not found')
        return
      }
      // Past this point an unreadable file is our failure, not a missing one:
      // the throw reaches the request catch, which answers 500 while the
      // headers are still unsent.
      await sendFile(request, response, absolute, stats)
      return
    }

    if (url.pathname === '/api/events') {
      response.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      response.write(`retry: 3000\n\n`)
      response.write(
        `event: ready\ndata: ${JSON.stringify({ mode: watcher.mode })}\n\n`,
      )

      clients.add(response)
      let keepAlive = setInterval(() => response.write(': ping\n\n'), 25000)
      request.on('close', () => {
        clearInterval(keepAlive)
        clients.delete(response)
      })
      return
    }

    let relative = url.pathname === '/' ? '/index.html' : url.pathname
    await serveStatic(request, response, decodeURIComponent(relative))
  }

  let server = http.createServer((request, response) => {
    handle(request, response).catch(error =>
      answerRequestError(request, response, error),
    )
  })

  watcher.start()
  subscribeWatcher()

  let listen = (port: number) =>
    new Promise<void>((resolve, reject) => {
      let onError = (error: Error) => reject(error)
      server.once('error', onError)
      server.listen(port, options.host, () => {
        server.off('error', onError)
        resolve()
      })
    })
  try {
    await listen(options.port)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
    // fallback to any available port when the port was not chosen.
    if (!options.portExplicit) {
      await listen(0)
    } else {
      unsubscribeWatcher()
      watcher.close()
      process.stderr.write(
        `Error: Port ${options.port} is already in use.\nUse --port 0 or another port.\n`,
      )
      process.exitCode = 1
      return
    }
  }

  let address = server.address()
  let port =
    typeof address === 'object' && address ? address.port : options.port
  let displayHost = options.host === '0.0.0.0' ? 'localhost' : options.host
  let url = `http://${displayHost}:${port}/`
  let openUrl = openFile
    ? deepLink(
        { status: 'running', port, root, token: SHUTDOWN_TOKEN },
        openFile,
      )
    : url

  let fadeLabel =
    options.fadeMs <= 0
      ? 'off'
      : options.fadeMs % 60000 === 0
        ? `${options.fadeMs / 60000}m`
        : `${Math.round(options.fadeMs / 1000)}s`

  let lines = [
    `md-live-viewer${PACKAGE_VERSION ? ` v${PACKAGE_VERSION}` : ''}`,
    `  root: ${root}`,
    `  url:  ${url}`,
    openUrl !== url ? `  open: ${openUrl}` : '',
    `  watch mode: ${watcher.mode}`,
    `  fade: ${fadeLabel} (--fade <dur>)`,
    `server ready.`,
  ]
  lines = lines.filter(line => line !== '')
  console.log(lines.join('\n'))
  if (options.open) {
    openBrowser({ url: openUrl })
  }

  let shutdown = () => {
    logInstance({ status: 'stopped', port, root, token: SHUTDOWN_TOKEN })
    unsubscribeWatcher()
    watcher.close()
    for (let client of clients) client.end()
    server.close()
    process.exit(0)
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)

  logInstance({ status: 'running', port, root, token: SHUTDOWN_TOKEN })
}

/** Stop viewers selected by `--stop <port|path>` or `--stop-all`. */
async function stopViewers(target: StopTarget): Promise<void> {
  let instances = await scanInstances()

  let targets: Instance[]
  if (target.kind === 'all') {
    targets = instances
    if (targets.length === 0) {
      process.stderr.write('no running viewers\n')
      return
    }
  } else if (target.kind === 'port') {
    targets = instances.filter(instance => instance.port === target.port)
    if (targets.length === 0) {
      process.stderr.write(`no running viewer on port ${target.port}\n`)
      process.exitCode = 1
      return
    }
  } else if (target.kind === 'path') {
    let match = findInstance(instances, target.path)
    if (!match) {
      process.stderr.write(`no running viewer covers ${target.path}\n`)
      process.exitCode = 1
      return
    }
    targets = [match]
  } else {
    // A new StopTarget kind must be handled here; this fails to compile until it is.
    let unexpected: never = target
    throw new Error(`Unhandled stop target: ${JSON.stringify(unexpected)}`)
  }

  let stopped = 0
  for (let instance of targets) {
    if (await requestShutdown(instance)) {
      stopped++
      console.log(`Stopped :${instance.port}  ${instance.root}`)
    } else {
      process.stderr.write(
        `Could not stop :${instance.port}  ${instance.root}  (kill it by port or pid instead)\n`,
      )
    }
  }
  if (stopped < targets.length) process.exitCode = 1
  let remaining = instances.length - stopped
  console.log(
    remaining > 0
      ? `${remaining} viewer${remaining === 1 ? '' : 's'} still running.`
      : 'no viewers running now.',
  )
}

/** Ask one viewer to shut down, then wait for its port to go away. */
async function requestShutdown(instance: Instance): Promise<boolean> {
  if (!instance.token) return false
  try {
    let response = await fetch(
      `http://localhost:${instance.port}/api/shutdown`,
      {
        method: 'POST',
        headers: { 'x-shutdown-token': instance.token },
      },
    )
    if (!response.ok) return false
  } catch {
    return false
  }
  let deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    if (!(await isViewerUp(instance.port))) return true
    await sleep(50)
  }
  return false
}

async function isViewerUp(port: number): Promise<boolean> {
  try {
    let response = await fetch(`http://localhost:${port}/api/config`, {
      signal: AbortSignal.timeout(300),
    })
    return response.ok
  } catch {
    return false
  }
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, milliseconds))
}

const DETACH_TIMEOUT_MS = 15000

/**
 * Start the same command in the background (without `--detach` / `-d`), then
 * print its banner once it reports a URL on stdout. The child keeps running
 * after we exit, so the banner is all we read from it.
 */
function serveDetached(argv: string[]): Promise<void> {
  let args = argv.filter(arg => arg !== '--detach' && arg !== '-d')
  let child = spawn(process.execPath, [process.argv[1], ...args], {
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return new Promise((resolve, reject) => {
    let output = ''
    let errors = ''
    let done = false
    let timer: NodeJS.Timeout
    let finish = (error: Error | null) => {
      if (done) return
      done = true
      clearTimeout(timer)
      child.stdout.destroy()
      child.stderr.destroy()
      child.unref()
      if (error) {
        reject(error)
      } else {
        console.log(output.trim())
        resolve()
      }
    }
    let fail = (message: string) => {
      // Surface the child's own message (and its hint line) when it printed one.
      let match = errors.match(/^Error: .*$/m)
      finish(
        new Error(
          match
            ? errors
                .slice(match.index)
                .trim()
                .replace(/^Error: /, '')
            : `${message}${errors ? `\n${errors.trim()}` : ''}`,
        ),
      )
    }
    timer = setTimeout(
      () => fail(`viewer did not report a URL within ${DETACH_TIMEOUT_MS}ms`),
      DETACH_TIMEOUT_MS,
    )

    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf-8')
      // The banner ends with `server ready.`: by then every line has arrived.
      if (/^server ready\.$/m.test(output)) finish(null)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      errors += chunk.toString('utf-8')
    })
    child.on('error', error => finish(error))
    child.on('exit', code => {
      if (code !== 0) fail(`viewer exited with code ${code}`)
    })
    // A detached child can also exit cleanly after printing a banner, e.g. when
    // a viewer started in between now covers the file: show that banner.
    child.on('close', () => {
      if (output.trim()) finish(null)
    })
  })
}

function openBrowser(options: { url: string }) {
  let command: string
  let args: string[]
  if (process.platform === 'darwin') {
    command = 'open'
    args = [options.url]
  } else if (process.platform === 'win32') {
    command = 'cmd'
    args = ['/c', 'start', '', options.url]
  } else {
    command = 'xdg-open'
    args = [options.url]
  }
  try {
    let child = spawn(command, args, { stdio: 'ignore', detached: true })
    child.on('error', () => {
      // No browser available; the URL is printed for manual opening.
    })
    child.unref()
  } catch {
    // ignore
  }
}
