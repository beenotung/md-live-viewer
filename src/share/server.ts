import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import { homedir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { blobPath } from './blob.ts'
import { planByteRange } from '../shared/byte-range.ts'
import { contentTypeForPath } from '../shared/content-types.ts'
import { ifRangeMatches, matchesETag } from '../shared/etag.ts'
import { MAX_TEXT_FILE_BYTES, isBinary } from '../shared/file-kind.ts'
import { countLineDiff } from '../shared/line-diff.ts'
import {
  answerRequestError,
  parseRequestUrl,
} from '../shared/request.ts'
import { openStore } from './store.ts'
import type { ZipArchive, ZipEntry } from './unzip.ts'
import { openZip, ZipError } from './unzip.ts'
import {
  sanitizeZipEntryPath,
  uniqueZipEntryPath,
  zipStream,
} from './zip.ts'
import type { ZipSource } from './zip.ts'
import { memberSlugFromPath } from '../shared/directory-paths.ts'
import type {
  DirectoryRow,
  FileRow,
  FileVersionRow,
  NewDirectory,
  OpenedRecentKind,
  Store,
} from './store.ts'

/**
 * md-share: a key-gated file host.
 *
 * Every file is a slug with a chain of versions, stored in SQLite with its
 * view/edit keys and metadata; the payloads live in `uploads/`. Admin access
 * needs the admin key file, and `/f/<slug>` is the page handed out.
 *
 * On disk:
 *
 *   <data>/db.sqlite3                  file and file_version rows (the index)
 *   <data>/uploads/<id digits>/<last>.<ext>  payloads, orar-app style sharding
 *   <data>/uploads/.tmp/               in-progress uploads (same fs, atomic rename)
 *
 * The shard keeps each directory small as the file count grows; the DB is
 * the index, so serving never scans `uploads/`.
 */

const DEFAULT_PORT = 8138
const DEFAULT_BRAND = 'md-share'
const DEFAULT_MAX_UPLOAD_BYTES = 50 * 1024 * 1024
const DEFAULT_ADMIN_PAGE_SIZE = 50
const MAX_ADMIN_PAGE_SIZE = 200
/** Total uncompressed size a zip import may extract (200 MiB). */
export const MAX_IMPORT_TOTAL_BYTES = 200 * 1024 * 1024


export type CliOptions = {
  port: number
  /** True when the port was passed explicitly (no silent fallback). */
  portExplicit: boolean
  /** null = all interfaces (Node binds `::` with dual-stack). */
  host: string | null
  dataDir: string
  /** Site name shown in the header and sent to the client as `brand`. */
  brand: string
  /** Largest accepted upload, in bytes (`--max-upload`). */
  maxUploadBytes: number
  flags: {
    show_version: boolean
    show_help: boolean
  }
}

/**
 * (Same walk as viewer.ts.) Sources sit two levels below the package root, the
 * bundled `dist/` one — so walk instead of assuming a depth.
 */
function findPackageRoot(from: string): string {
  for (let directory = from; ; directory = path.dirname(directory)) {
    if (fs.existsSync(path.join(directory, 'package.json'))) return directory
    if (path.dirname(directory) === directory) return from
  }
}

let packageRoot = findPackageRoot(path.dirname(fileURLToPath(import.meta.url)))

/** Version from the shipped package.json, for `--version` and the banner. */
const PACKAGE_VERSION = readPackageVersion()

function readPackageVersion(): string {
  try {
    let raw = fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')
    let value = (JSON.parse(raw) as { version?: unknown }).version
    return typeof value === 'string' ? value : ''
  } catch {
    return ''
  }
}

function normalizePath(path: string): string {
  if (path.startsWith('~')) {
    path = path.replace('~', homedir())
  }
  return path
}

/** `50mb`, `2GB`, `1048576` → bytes. Suffixes are powers of 1024. */
function parseSize(value: string): number {
  let match = /^(\d+)\s*(kb|mb|gb)?$/i.exec(value.trim())
  if (!match) throw new Error(`Invalid size: ${value}`)
  let scale = { kb: 1 << 10, mb: 1 << 20, gb: 1 << 30 }[
    (match[2] ?? '').toLowerCase() as 'kb' | 'mb' | 'gb'
  ] ?? 1
  let bytes = Number(match[1]) * scale
  if (!Number.isSafeInteger(bytes) || bytes <= 0) {
    throw new Error(`Invalid size: ${value}`)
  }
  return bytes
}

export type ShareSecrets = {
  adminKey: string
  cookieSecret: string
}

export function parseShareArgs(
  argv: string[],
  cwd = process.cwd(),
): CliOptions {
  let options: CliOptions = {
    port: DEFAULT_PORT,
    portExplicit: false,
    host: null,
    dataDir: path.resolve(cwd, 'data'),
    brand: DEFAULT_BRAND,
    maxUploadBytes: DEFAULT_MAX_UPLOAD_BYTES,
    flags: {
      show_version: false,
      show_help: false,
    },
  }

  for (let index = 0; index < argv.length; index++) {
    let arg = argv[index]
    // Support `--key=value` as well as `--key value` (long options only).
    let inlineValue: string | undefined
    if (arg.startsWith('--')) {
      let equals = arg.indexOf('=')
      if (equals !== -1) {
        inlineValue = arg.slice(equals + 1)
        arg = arg.slice(0, equals)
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
      if (
        !Number.isInteger(options.port) ||
        options.port < 0 ||
        options.port > 65535
      ) {
        throw new Error(`Invalid port: ${value}`)
      }
      options.portExplicit = true
    } else if (arg === '--host' || arg === '-H') {
      options.host = takeValue()
    } else if (arg === '--data-dir') {
      options.dataDir = path.resolve(cwd, normalizePath(takeValue()))
    } else if (arg === '--brand') {
      options.brand = takeValue()
    } else if (arg === '--max-upload') {
      options.maxUploadBytes = parseSize(takeValue())
    } else if (arg === '--version' || arg === '-v') {
      options.flags.show_version = true
    } else if (arg === '--help' || arg === '-h') {
      options.flags.show_help = true
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`)
    } else {
      throw new Error(`Unexpected argument: ${arg}`)
    }
  }

  return options
}

const HELP = `md-share v${PACKAGE_VERSION} - key-gated file host

Usage:
  md-share [options]

Options:
  -p, --port <n>    Port to listen on (default ${DEFAULT_PORT}, 0 = any free port)
  -H, --host <h>    Host to bind (default: all interfaces; localhost = this machine only)
      --data-dir <dir>  Data directory for db.sqlite3 and uploads/ (default <cwd>/data)
      --brand <name>  Site name shown in the header (default md-share)
      --max-upload <size>  Largest accepted upload (default 50mb; kb/mb/gb or bytes)
  -v, --version     Show the version
  -h, --help        Show this help

Layout:
  <data>/db.sqlite3   file + file_version rows: slugs, keys, version metadata
  <data>/uploads/     payload blobs, sharded under 2-char folders
`

const STATIC_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** Replace a known fragment, failing loudly when the markup moved. */
function inject(html: string, from: string, to: string): string {
  if (!html.includes(from)) {
    throw new Error(`public/index.html no longer contains: ${from}`)
  }
  return html.replace(from, to)
}

/**
 * Serve the same page as the viewer, branded and pre-set to files mode, so the
 * folder UI never flashes before the client boots.
 */
type PageMeta = {
  title: string
  description: string
  url: string
  canonical: string
  /** Loose file or directory member slug. */
  slug?: string
  /** Directory slug for `/d/<dir>` pages and their members. */
  directory?: string
}

function readPage(
  publicDir: string,
  brand: string,
  brandHref?: string,
  meta?: PageMeta,
  pageTitle = brand,
): string {
  let html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8')
  html = inject(html, '<html lang="en">', '<html lang="en" data-mode="files">')
  html = inject(
    html,
    '<title>md-live-viewer</title>',
    `<title>${escapeHtml(pageTitle)}</title>`,
  )
  let brandHtml = brandHref
    ? `<a class="brand" href="${brandHref}" title="Back to admin">${escapeHtml(brand)}</a>`
    : `<span class="brand">${escapeHtml(brand)}</span>`
  html = inject(html, '<span class="brand">md-live-viewer</span>', brandHtml)
  if (meta) {
    let tags = [
      `<meta property="og:title" content="${escapeHtml(meta.title)}">`,
      `<meta property="og:description" content="${escapeHtml(meta.description)}">`,
      '<meta property="og:type" content="article">',
      `<meta property="og:url" content="${escapeHtml(meta.url)}">`,
      `<meta property="og:site_name" content="${escapeHtml(brand)}">`,
      '<meta name="twitter:card" content="summary">',
      ...(meta.slug
        ? [`<meta name="share-slug" content="${escapeHtml(meta.slug)}">`]
        : []),
      ...(meta.directory
        ? [
            `<meta name="share-directory" content="${escapeHtml(meta.directory)}">`,
          ]
        : []),
      `<link rel="canonical" href="${escapeHtml(meta.canonical)}">`,
    ].join('\n')
    html = inject(html, '</head>', `${tags}\n</head>`)
  }
  return html
}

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

function decodeId(raw: string): string | null {
  if (!raw || raw.includes('/')) return null
  // A malformed escape is the client's mistake, so it must surface as a 400:
  // swallowing the URIError here would report it as a missing id instead.
  let id = decodeURIComponent(raw)
  return id === '' ? null : id
}

/** A path inside a directory: no absolute path, dot segment or backslash. */
function decodeDirectoryPath(raw: string): string | null {
  if (!raw) return null
  // A malformed escape is the client's mistake, so it surfaces as a 400.
  let value = decodeURIComponent(raw)
  if (
    value === '' ||
    value.startsWith('/') ||
    value.includes('\\') ||
    value.includes('\0')
  ) {
    return null
  }
  let segments = value.split('/')
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
    return null
  }
  return value
}



function servePublic(
  response: http.ServerResponse,
  publicDir: string,
  relativePath: string,
) {
  let absolute = path.resolve(publicDir, relativePath)
  let inside =
    absolute === publicDir || absolute.startsWith(publicDir + path.sep)
  let stats: fs.Stats
  try {
    if (!inside) throw new Error('outside public/')
    stats = fs.statSync(absolute)
    if (!stats.isFile()) throw new Error('not a file')
  } catch {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    response.end('Not found')
    return
  }
  response.writeHead(200, {
    'Content-Type':
      STATIC_TYPES[path.extname(absolute).toLowerCase()] ??
      'application/octet-stream',
    'Content-Length': stats.size,
    'Cache-Control': 'no-cache',
  })
  fs.createReadStream(absolute).pipe(response)
}

const ADMIN_COOKIE = 'ms_admin'
const ADMIN_DAYS = 7
const VIEW_KEY_PREFIX = 'v_'
const EDIT_KEY_PREFIX = 'e_'

/**
 * Consecutive-failure limiter. Ten wrong keys in a row block that purpose for
 * this client until the window ends; a correct key clears the count, so a
 * reader who eventually gets in is never locked out. The window starts at the
 * first failure and is not extended by later ones, and misses that arrive
 * while blocked are not counted, so a burst cannot extend its own cooldown.
 *
 * State lives in memory, so it resets on restart and is per instance — enough
 * to make online guessing hopeless, not a substitute for a proxy limit.
 */
const FAILURE_LIMIT = 10
const FAILURE_WINDOW_MS = 3 * 60 * 1000
const failures = new Map<string, { count: number; resetAt: number }>()

/**
 * Client address for rate limiting.
 *
 * Headers are only believed when the immediate peer is a trusted proxy:
 * loopback, a private LAN, link-local, or a unique-local IPv6 address. That
 * covers nginx on the same host and a proxy or sidecar on a container network
 * without configuration, while a client that reaches the app directly from a
 * public address is never believed — otherwise one request claiming a fresh
 * `X-Forwarded-For` would mint a fresh bucket per guess and dodge the limit.
 *
 * Between the trusted forms, `Forwarded`/`X-Real-IP` are preferred over
 * `X-Forwarded-For`, because `$proxy_add_x_forwarded_for` *appends*: a client
 * that sends its own XFF leaves a spoofed address at the left, and only the
 * hop our proxy added (the rightmost) is trustworthy.
 */
function clientIp(request: http.IncomingMessage): string {
  let peer = normaliseAddress(request.socket.remoteAddress ?? '')
  if (!isTrustedProxy(peer)) return bucketKey(peer)

  let forwarded = request.headers['forwarded']
  if (typeof forwarded === 'string') {
    let match = /for=("?\[?)([^;,"]+)/i.exec(forwarded)
    if (match) return bucketKey(normaliseAddress(match[2]))
  }
  let real = request.headers['x-real-ip']
  if (typeof real === 'string' && real.trim()) {
    return bucketKey(normaliseAddress(real.trim()))
  }
  let chain = request.headers['x-forwarded-for']
  if (typeof chain === 'string' && chain.trim()) {
    let hops = chain.split(',')
    return bucketKey(normaliseAddress(hops[hops.length - 1].trim()))
  }
  return bucketKey(peer)
}

/** `::ffff:127.0.0.1` → `127.0.0.1`; brackets and ports are stripped. */
function normaliseAddress(value: string): string {
  let address = value.trim()
  // `Forwarded` may carry `[2001:db8::1]:443`, or leave a dangling `]` once
  // its quotes are gone; in both cases the port is not part of the key.
  let bracketed = /^\[?([^\]]+)\]:\d+$/.exec(address)
  if (bracketed) address = bracketed[1]
  address = address.replace(/^\[|\]$/g, '')
  if (/^::ffff:/i.test(address)) address = address.slice(7)
  let withPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(address)
  return withPort ? withPort[1] : address
}

/**
 * Peers whose forwarded-address headers are believed: loopback, RFC1918,
 * link-local and unique-local IPv6. A real proxy sits on one of these; a
 * public peer is never trusted, because the header it sends is its own claim.
 */
export function isTrustedProxy(address: string): boolean {
  if (!address.includes(':')) {
    let octets = address.split('.').map(Number)
    if (
      octets.length !== 4 ||
      octets.some(octet => !Number.isInteger(octet) || octet < 0 || octet > 255)
    ) {
      return false
    }
    if (octets[0] === 127 || octets[0] === 10) return true
    if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) return true
    if (octets[0] === 192 && octets[1] === 168) return true
    if (octets[0] === 169 && octets[1] === 254) return true
    return false
  }
  if (address === '::1') return true
  let first = parseInt(address.split(':')[0] || '0', 16)
  if (!Number.isFinite(first)) return false
  // fe80::/10 (link-local) and fc00::/7 (unique-local)
  return (first & 0xffc0) === 0xfe80 || (first & 0xfe00) === 0xfc00
}

/**
 * Bucket by the /64 for IPv6: one host usually owns a whole prefix, so
 * per-address buckets would let it rotate through millions of them.
 */
function bucketKey(address: string): string {
  if (!address.includes(':')) return address
  return address
    .split(':')
    .slice(0, 4)
    .join(':')
}

/** Seconds until this client may try this purpose again; 0 when allowed. */
function retryAfterSeconds(name: string, request: http.IncomingMessage): number {
  let entry = failures.get(`${name}:${clientIp(request)}`)
  if (!entry || entry.count < FAILURE_LIMIT) return 0
  let remaining = entry.resetAt - Date.now()
  return remaining > 0 ? Math.ceil(remaining / 1000) : 0
}

function recordFailure(name: string, request: http.IncomingMessage): void {
  let now = Date.now()
  if (failures.size > 5000) {
    for (let [key, entry] of failures) if (entry.resetAt <= now) failures.delete(key)
  }
  // Still full of live entries: drop the counters rather than grow without
  // bound. Losing them beats being trivially exhaustible from many hosts.
  if (failures.size > 20000) failures.clear()

  let key = `${name}:${clientIp(request)}`
  let entry = failures.get(key)
  if (!entry || entry.resetAt <= now) {
    failures.set(key, { count: 1, resetAt: now + FAILURE_WINDOW_MS })
    return
  }
  entry.count += 1
}

/** A correct key proves this client is not guessing: forget its misses. */
function clearFailures(name: string, request: http.IncomingMessage): void {
  failures.delete(`${name}:${clientIp(request)}`)
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function randomKey(prefix: string): string {
  return prefix + randomBytes(15).toString('base64url')
}

/** Why a hand-typed key is unusable, or null when it is fine. */
function keyProblem(value: string): string | null {
  if (value.length < 8) {
    return `too short (${value.length} characters, minimum 8)`
  }
  if (value.length > 128) {
    return `too long (${value.length} characters, maximum 128)`
  }
  let invalid = /[^A-Za-z0-9_-]/.exec(value)
  if (invalid) {
    return `may only use letters, digits, - and _ (found ${JSON.stringify(invalid[0])})`
  }
  return null
}

function validSlug(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(value)
}

/**
 * Canonical media types by extension, for uploads whose declared type is
 * useless. Only audio and video: active content must not be guessed here.
 */
const MEDIA_TYPES: Record<string, string> = {
  m4a: 'audio/mp4',
  mp3: 'audio/mpeg',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  wav: 'audio/wav',
  flac: 'audio/flac',
  weba: 'audio/webm',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  ogv: 'video/ogg',
  mkv: 'video/x-matroska',
}

/** A declared type that carries no signal, so the extension may decide. */
function isUnhelpfulMime(type: string): boolean {
  return (
    type === '' ||
    type === 'application/octet-stream' ||
    type === 'application/binary'
  )
}

/**
 * Above this size on either side, an upload stores no line counts. Reading two
 * multi-megabyte payloads to count lines would slow the save for a badge that
 * can be left blank; the compare panel still diffs on demand.
 */
const MAX_DIFF_BYTES = 2 * 1024 * 1024

/** Which built-in viewer fits this payload; `other` means "let the bytes decide". */
const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  apng: 'image/apng',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
}

const TEXT_TYPES: Record<string, string> = {
  txt: 'text/plain',
  text: 'text/plain',
  log: 'text/plain',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  json: 'application/json',
  yaml: 'text/yaml',
  yml: 'text/yaml',
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  xml: 'application/xml',
}

/** MIME type inferred from a zip entry's filename, since the archive carries none. */
function mimeForFilename(filename: string): string {
  let ext = fileExtensionOf(filename)
  if (ext === 'md' || ext === 'markdown' || ext === 'mdx' || ext === 'mdown' || ext === 'mkd') {
    return 'text/markdown'
  }
  if (ext === 'pdf') return 'application/pdf'
  return IMAGE_TYPES[ext] ?? MEDIA_TYPES[ext] ?? TEXT_TYPES[ext] ?? 'application/octet-stream'
}

/** OS archive droppings skipped by imports and reported in `skipped`. */
function isJunkImportPath(filename: string): boolean {
  let segments = filename.split('/')
  if (segments.some(segment => segment.toLowerCase() === '__macosx')) return true
  return segments[segments.length - 1].toLowerCase() === '.ds_store'
}

/** Media type guessed from an extension when the declared type says nothing. */
function fallbackMediaType(ext: string): string | undefined {
  let image = IMAGE_TYPES[ext]
  if (image && image !== 'image/svg+xml') return image
  return MEDIA_TYPES[ext]
}

function viewerForMime(mime: string, filename: string): string {
  let type = mime.toLowerCase()
  let ext = fileExtensionOf(filename)
  if (type === 'text/markdown' || ext === 'md' || ext === 'markdown') {
    return 'markdown'
  }
  if (type === 'application/pdf' || ext === 'pdf') return 'pdf'
  if (type.startsWith('image/') && type !== 'image/svg+xml') return 'image'
  if (type.startsWith('audio/')) return 'audio'
  if (type.startsWith('video/')) return 'video'
  // A client that does not know the type (`curl -T song.m4a`) declares
  // application/octet-stream, so fall back to the extension for media only.
  // HTML/SVG/XML are deliberately excluded: they must keep landing on `other`,
  // where the byte probe and the text/plain + attachment headers contain them,
  // and a declared type still wins when it is a real one.
  if (isUnhelpfulMime(type)) {
    let media = fallbackMediaType(ext)
    if (media?.startsWith('image/')) return 'image'
    if (media?.startsWith('audio/')) return 'audio'
    if (media?.startsWith('video/')) return 'video'
  }
  return 'other'
}

/** Content-Type for stored bytes: the declared one unless it says nothing. */
function contentTypeFor(version: FileVersionRow): string {
  if (!isUnhelpfulMime(version.mime_type.toLowerCase())) {
    return version.mime_type
  }
  return fallbackMediaType(fileExtensionOf(version.filename)) || 'application/octet-stream'
}

/** Lower-case extension without the dot, or '' when there is none. */
function fileExtensionOf(filename: string): string {
  let dot = filename.lastIndexOf('.')
  return dot === -1 ? '' : filename.slice(dot + 1).toLowerCase()
}

export type ArchiveEntryInfo = {
  path: string
  size: number
  compressedSize: number
}

function isZipUpload(version: FileVersionRow): boolean {
  let mime = version.mime_type.toLowerCase()
  return (
    mime === 'application/zip' ||
    mime === 'application/x-zip-compressed' ||
    fileExtensionOf(version.filename) === 'zip'
  )
}

/** Read a zip's entry list, or an error message when it is not a readable zip. */
async function readArchiveEntries(
  uploadsDir: string,
  version: FileVersionRow,
): Promise<{ entries: ArchiveEntryInfo[] } | { error: string }> {
  let archive: ZipArchive | null = null
  try {
    archive = await openZip(blobPath(uploadsDir, version.id, version.filename))
    return {
      entries: archive.entries.map(entry => ({
        path: entry.path,
        size: entry.size,
        compressedSize: entry.compressedSize,
      })),
    }
  } catch (error) {
    return { error: (error as Error).message }
  } finally {
    if (archive) await archive.close()
  }
}

/** Final viewer for a stored version: MIME/extension first, bytes as fallback. */
function resolveViewer(uploadsDir: string, version: FileVersionRow): string {
  if (isZipUpload(version)) return 'archive'
  let viewer = viewerForMime(version.mime_type, version.filename)
  if (viewer !== 'other') return viewer
  if (version.size > MAX_TEXT_FILE_BYTES) return 'download'
  let head: Buffer
  try {
    head = readHead(blobPath(uploadsDir, version.id, version.filename))
  } catch {
    return 'download'
  }
  return isBinary(head) ? 'download' : 'text'
}

/** Types a browser would execute (script/HTML) if it rendered them inline. */
function isActiveContent(mime: string, filename: string): boolean {
  let type = mime.toLowerCase()
  if (type.includes('html') || type.includes('svg') || type.includes('xml')) {
    return true
  }
  return /\.(x?html?|svg|xht)$/i.test(filename)
}

/** HTML/HTM payloads that `?preview=1` renders under CSP sandbox. */
function isHtmlVersion(version: FileVersionRow): boolean {
  let ext = fileExtensionOf(version.filename)
  if (ext === 'html' || ext === 'htm') return true
  return version.mime_type.toLowerCase().includes('html')
}

/** Read the beginning of a file without loading the whole payload. */
function readHead(file: string, maxBytes = 64 * 1024): Buffer {
  let fd = fs.openSync(file, 'r')
  try {
    let buffer = Buffer.alloc(maxBytes)
    let read = fs.readSync(fd, buffer, 0, maxBytes, 0)
    return buffer.subarray(0, read)
  } finally {
    fs.closeSync(fd)
  }
}

const TITLE_MAX = 120

/** Strip inline Markdown so a heading reads as plain text in a page title. */
function cleanTitle(raw: string): string {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*_~]/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/^["']|["']$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, TITLE_MAX)
}

/**
 * Title a Markdown document gives itself: front matter `title:` first (exact
 * author intent), else the first level-1 heading outside a code fence.
 */
function deriveMarkdownTitle(head: string): string | null {
  let lines = head.split(/\r?\n/)

  if (lines[0]?.trim() === '---') {
    let end = lines.findIndex(
      (line, index) =>
        index > 0 && (line.trim() === '---' || line.trim() === '...'),
    )
    if (end > 1) {
      for (let line of lines.slice(1, end)) {
        let match = /^title:\s*(.+)$/i.exec(line)
        if (match) {
          let title = cleanTitle(match[1])
          if (title) return title
        }
      }
    }
  }

  let fenced = false
  for (let line of lines) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    let match = /^#\s+(.+?)\s*#*\s*$/.exec(line)
    if (match) {
      let title = cleanTitle(match[1])
      if (title) return title
    }
  }

  return null
}

/** Filename without its last extension; a dotfile like `.gitignore` keeps its name. */
function titleFromFilename(filename: string): string {
  let stem = filename.replace(/\.[^.]+$/, '').trim()
  return stem || filename
}

/** Lower-case, dashes, 1-64 URL-safe characters; '' when nothing is left. */
function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
}

/** Slug-safe form of a filename: lower-case, dashes, no extension. */
function inferSlug(filename: string): string {
  return memberSlugFromPath(filename)
}

/** Slug-safe form of a directory title, extension left alone. */
function inferDirectorySlug(title: string): string {
  return slugify(title) || 'directory'
}

/** `report`, `report-2`, `report-3`, … — the first free slug. */
function nextFreeSlug(
  store: Store,
  base: string,
  directory_id: number | null = null,
  reserved: Set<string> = new Set(),
): string {
  let exists = (candidate: string) =>
    reserved.has(candidate) ||
    (directory_id === null
      ? Boolean(store.getFileBySlug(candidate))
      : Boolean(store.getMemberFile(directory_id, candidate)))
  if (!exists(base)) return base
  for (let i = 2; i <= 50; i++) {
    let suffix = `-${i}`
    let candidate = base.slice(0, 64 - suffix.length) + suffix
    if (!exists(candidate)) return candidate
  }
  return `${base.slice(0, 52)}-${randomBytes(6).toString('base64url')}`
}

/** `notes`, `notes-2`, … — the first free directory slug. */
function nextFreeDirectorySlug(store: Store, base: string): string {
  if (!store.getDirectoryBySlug(base)) return base
  for (let i = 2; i <= 50; i++) {
    let suffix = `-${i}`
    let candidate = base.slice(0, 64 - suffix.length) + suffix
    if (!store.getDirectoryBySlug(candidate)) return candidate
  }
  return `${base.slice(0, 52)}-${randomBytes(6).toString('base64url')}`
}

type ReceivedUpload = {
  tmpFile: string
  size: number
  filename: string
  mime: string
  title: string
}

/**
 * Stream one raw-body upload into `.tmp` and resolve its metadata. On failure
 * the error response is already sent and this returns null.
 *
 * Title precedence: `X-Title` → Markdown front matter `title:` → first H1 →
 * filename without its extension → filename.
 */
async function receiveUpload(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  uploadsDir: string,
  maxBytes: number,
): Promise<ReceivedUpload | null> {
  let mime =
    String(request.headers['content-type'] ?? 'application/octet-stream')
      .split(';')[0]
      .trim()
      .toLowerCase() || 'application/octet-stream'
  let filename = decodeHeader(request.headers['x-filename']) || 'upload'
  let givenTitle = decodeHeader(request.headers['x-title']).trim()

  let declared = Number(request.headers['content-length'] ?? 0)
  if (Number.isFinite(declared) && declared > maxBytes) {
    sendJson(response, 413, { error: 'Upload too large' })
    return null
  }

  let tmpFile = path.join(uploadsDir, '.tmp', randomUUID())
  let size: number
  try {
    size = await saveUpload(request, tmpFile, maxBytes)
  } catch (error) {
    let message = (error as Error).message
    if (/upload too large/.test(message)) {
      sendJson(response, 413, { error: 'Upload too large' })
      return null
    }
    sendJson(response, 500, { error: message })
    return null
  }
  if (size === 0) {
    fs.rmSync(tmpFile, { force: true })
    sendJson(response, 400, { error: 'Empty upload' })
    return null
  }

  let derived =
    viewerForMime(mime, filename) === 'markdown'
      ? deriveMarkdownTitle(readHead(tmpFile).toString('utf8'))
      : null
  let title = givenTitle || derived || titleFromFilename(filename)

  return { tmpFile, size, filename, mime, title }
}

async function saveUpload(
  request: http.IncomingMessage,
  file: string,
  limit: number,
): Promise<number> {
  let size = 0
  let stream = fs.createWriteStream(file, { mode: 0o600 })
  try {
    for await (let chunk of request) {
      let buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buffer.length
      if (size > limit) throw new Error('upload too large')
      if (!stream.write(buffer)) {
        // `once` removes both its listeners when either fires, so the wait
        // leaves nothing behind and an error still rejects into the catch.
        await once(stream, 'drain')
      }
    }
    await new Promise<void>((resolve, reject) => {
      stream.once('finish', resolve)
      stream.once('error', reject)
      stream.end()
    })
    return size
  } catch (error) {
    // The write stream may still be opening, so the file can appear *after* a
    // naive unlink; wait for it to close before removing.
    await new Promise<void>(resolve => {
      if (stream.closed) return resolve()
      stream.once('close', () => resolve())
      stream.destroy()
    })
    fs.rmSync(file, { force: true })
    throw error
  }
}

function decodeHeader(value: string | string[] | undefined): string {
  let raw = Array.isArray(value) ? value[0] : value
  if (!raw) return ''
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

function parseCookies(header: string | undefined): Record<string, string> {
  let cookies: Record<string, string> = {}
  if (!header) return cookies
  for (let part of header.split(';')) {
    let index = part.indexOf('=')
    if (index === -1) continue
    cookies[part.slice(0, index).trim()] = part.slice(index + 1).trim()
  }
  return cookies
}

function signValue(payload: Record<string, unknown>, secret: string): string {
  let body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  let signature = createHmac('sha256', secret).update(body).digest('base64url')
  return `${body}.${signature}`
}

function verifyValue(
  value: string | undefined,
  secret: string,
): Record<string, unknown> | null {
  if (!value) return null
  let dot = value.lastIndexOf('.')
  if (dot <= 0) return null
  let body = value.slice(0, dot)
  let signature = value.slice(dot + 1)
  let expected = createHmac('sha256', secret).update(body).digest('base64url')
  let given = Buffer.from(signature)
  let wanted = Buffer.from(expected)
  if (given.length !== wanted.length) return null
  if (!timingSafeEqual(given, wanted)) return null
  try {
    let payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
    if (typeof payload.exp === 'number' && payload.exp < Date.now()) return null
    return payload
  } catch {
    return null
  }
}

export type AdminIdentity =
  | { role: 'master'; key_id: null }
  | { role: 'api_key'; key_id: number; name: string }

type AdminAuthResult =
  | { ok: true; admin: AdminIdentity }
  | { ok: false; status: number; message: string }

/**
 * Resolve the admin session cookie to the master key or a live API key. An
 * API-key session is re-checked against the database on every request, so
 * revoking or expiring the key ends sessions already handed out.
 */
function resolveAdmin(
  request: http.IncomingMessage,
  secrets: ShareSecrets,
  store: Store,
): AdminAuthResult {
  let cookies = parseCookies(request.headers.cookie)
  let payload = verifyValue(cookies[ADMIN_COOKIE], secrets.cookieSecret)
  if (!payload || payload.role !== 'admin') {
    return { ok: false, status: 401, message: 'Unauthorized' }
  }
  if (payload.key_id === undefined || payload.key_id === null) {
    return { ok: true, admin: { role: 'master', key_id: null } }
  }
  let key_id = Number(payload.key_id)
  if (!Number.isInteger(key_id) || key_id < 1) {
    return { ok: false, status: 401, message: 'Unauthorized' }
  }
  let row = store.getApiKey(key_id)
  if (!row) {
    return { ok: false, status: 401, message: 'Unauthorized' }
  }
  let now = new Date().toISOString()
  if (row.revoked_at) {
    return { ok: false, status: 401, message: 'This API key was revoked' }
  }
  if (row.expires_at && row.expires_at <= now) {
    return { ok: false, status: 401, message: 'This API key has expired' }
  }
  store.touchApiKeyLastUsed(key_id, now)
  return {
    ok: true,
    admin: { role: 'api_key', key_id, name: row.name },
  }
}

function isAdmin(
  request: http.IncomingMessage,
  secrets: ShareSecrets,
  store: Store,
): boolean {
  return resolveAdmin(request, secrets, store).ok
}

function hasAdminCookie(request: http.IncomingMessage): boolean {
  return Boolean(parseCookies(request.headers.cookie)[ADMIN_COOKIE])
}

type AdminKeyLogin =
  | { ok: true; key_id: number | null }
  | { ok: false; kind: 'wrong' | 'expired' | 'revoked'; message: string }

/** Resolve a key typed at login: the master key or an active API key. */
function checkAdminKey(
  store: Store,
  secrets: ShareSecrets,
  key: string,
  now: string,
): AdminKeyLogin {
  let given = Buffer.from(key)
  let expected = Buffer.from(secrets.adminKey)
  if (given.length === expected.length && timingSafeEqual(given, expected)) {
    return { ok: true, key_id: null }
  }
  if (!key) {
    return { ok: false, kind: 'wrong', message: 'Wrong admin key' }
  }
  let row = store.findApiKeyByKey(key)
  if (!row) {
    return { ok: false, kind: 'wrong', message: 'Wrong admin key' }
  }
  if (row.revoked_at) {
    return { ok: false, kind: 'revoked', message: 'This API key was revoked' }
  }
  if (row.expires_at && row.expires_at <= now) {
    return { ok: false, kind: 'expired', message: 'This API key has expired' }
  }
  store.touchApiKeyLastUsed(row.id, now)
  return { ok: true, key_id: row.id }
}

function requireAdmin(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  secrets: ShareSecrets,
  store: Store,
): AdminIdentity | null {
  let auth = resolveAdmin(request, secrets, store)
  if (!auth.ok) {
    sendJson(response, auth.status, { error: auth.message })
    return null
  }
  return auth.admin
}

function requireMaster(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  secrets: ShareSecrets,
  store: Store,
): AdminIdentity | null {
  let admin = requireAdmin(request, response, secrets, store)
  if (!admin) return null
  if (admin.role !== 'master') {
    sendJson(response, 403, { error: 'Master key required' })
    return null
  }
  return admin
}

function requireApiKeySession(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  secrets: ShareSecrets,
  store: Store,
): Extract<AdminIdentity, { role: 'api_key' }> | null {
  let admin = requireAdmin(request, response, secrets, store)
  if (!admin) return null
  if (admin.role !== 'api_key') {
    sendJson(response, 403, { error: 'API key session required' })
    return null
  }
  return admin
}

function apiKeyScope(admin: AdminIdentity): number | undefined {
  return admin.role === 'api_key' ? admin.key_id : undefined
}

function recordOpenedForKey(
  store: Store,
  api_key_id: number,
  entry: {
    kind: OpenedRecentKind
    slug: string
    directory?: string
    name: string
    url: string
  },
): void {
  try {
    store.recordOpened({
      api_key_id,
      kind: entry.kind,
      slug: entry.slug,
      directory: entry.directory,
      name: entry.name,
      url: entry.url,
      now: new Date().toISOString(),
    })
  } catch {
    // recent-opened tracking must never break serving
  }
}

/**
 * Record a share/dashboard open for an API-key session only. Master sessions
 * and anonymous view/edit-key visitors record nothing.
 */
function recordOpenedForSession(
  request: http.IncomingMessage,
  secrets: ShareSecrets,
  store: Store,
  entry: {
    kind: OpenedRecentKind
    slug: string
    directory?: string
    name: string
    url: string
  },
): void {
  try {
    let auth = resolveAdmin(request, secrets, store)
    if (!auth.ok || auth.admin.role !== 'api_key') return
    recordOpenedForKey(store, auth.admin.key_id, entry)
  } catch {
    // recent-opened tracking must never break serving
  }
}

function adminOwnsFile(
  store: Store,
  admin: AdminIdentity,
  file: FileRow,
): boolean {
  if (admin.role === 'master') return true
  if (file.owner_id === admin.key_id) return true
  if (file.directory_id === null) return false
  return store.getDirectory(file.directory_id)?.owner_id === admin.key_id
}

function adminOwnsDirectory(
  admin: AdminIdentity,
  directory: DirectoryRow,
): boolean {
  return admin.role === 'master' || directory.owner_id === admin.key_id
}

function apiKeyJson(row: {
  id: number
  name: string
  key: string
  created_at: string
  expires_at: string | null
  revoked_at: string | null
  last_used_at: string | null
}) {
  return {
    id: row.id,
    name: row.name,
    key: row.key,
    created_at: row.created_at,
    expires_at: row.expires_at,
    revoked_at: row.revoked_at,
    last_used_at: row.last_used_at,
  }
}

const MAX_API_KEY_NAME_LENGTH = 200

type ApiKeyNameResult =
  | { ok: true; name: string }
  | { ok: false; error: string }

/** Validate an API key label; creation defaults a blank name, rename requires one. */
function parseApiKeyName(
  value: unknown,
  options: { allowEmpty: boolean },
): ApiKeyNameResult {
  let name = String(value ?? '').trim()
  if (!name) {
    return options.allowEmpty
      ? { ok: true, name: 'unnamed' }
      : { ok: false, error: 'Name is required' }
  }
  if (name.length > MAX_API_KEY_NAME_LENGTH) {
    return {
      ok: false,
      error: `Name must be at most ${MAX_API_KEY_NAME_LENGTH} characters`,
    }
  }
  return { ok: true, name }
}

type ApiKeyExpiryInput = {
  expires_at?: unknown
  expires_in_days?: unknown
}

type ApiKeyExpiryResult =
  | { ok: true; hasExpiry: boolean; expires_at: string | null }
  | { ok: false; error: string }

/** Validate the expiry fields shared by API-key create and update. */
function parseApiKeyExpiry(
  input: ApiKeyExpiryInput,
  nowDate: Date,
): ApiKeyExpiryResult {
  let hasExpiresAt =
    input?.expires_at !== undefined &&
    input?.expires_at !== null &&
    input?.expires_at !== ''
  let hasExpiresInDays =
    input?.expires_in_days !== undefined &&
    input?.expires_in_days !== null &&
    input?.expires_in_days !== ''
  if (hasExpiresAt && hasExpiresInDays) {
    return {
      ok: false,
      error: 'Send either expires_at or expires_in_days, not both',
    }
  }
  if (hasExpiresAt) {
    if (typeof input.expires_at !== 'string') {
      return { ok: false, error: 'Invalid expires_at' }
    }
    let date = new Date(input.expires_at)
    if (Number.isNaN(date.getTime())) {
      return { ok: false, error: 'Invalid expires_at' }
    }
    return { ok: true, hasExpiry: true, expires_at: date.toISOString() }
  }
  if (hasExpiresInDays) {
    let days = input.expires_in_days
    if (typeof days !== 'number' || !Number.isFinite(days) || days <= 0) {
      return {
        ok: false,
        error: 'expires_in_days must be a positive number',
      }
    }
    if (days > 3650) {
      return {
        ok: false,
        error: 'expires_in_days must be at most 3650 (10 years)',
      }
    }
    let targetMs = nowDate.getTime() + days * 24 * 60 * 60 * 1000
    return {
      ok: true,
      hasExpiry: true,
      expires_at: new Date(Math.round(targetMs / 1000) * 1000).toISOString(),
    }
  }
  return { ok: true, hasExpiry: false, expires_at: null }
}

function isSecure(request: http.IncomingMessage): boolean {
  if (request.headers['x-forwarded-proto'] === 'https') return true
  return Boolean((request.socket as { encrypted?: boolean }).encrypted)
}

function readBody(
  request: http.IncomingMessage,
  limit = 4096,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let chunks: Buffer[] = []
    let size = 0
    request.on('data', chunk => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('request body too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
}

function adminPage(brand: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(brand)} - admin</title>
<script>
  (function () {
    try {
      var theme = localStorage.getItem('md-live-viewer:theme') || 'system'
      if (theme === 'light' || theme === 'dark') {
        document.documentElement.dataset.theme = theme
      }
    } catch (error) {}
  })()
</script>
<style>
  :root {
    --bg: #fbfbfa; --panel: #ffffff; --fg: #1f2328; --muted: #6b7280;
    --border: rgba(0,0,0,.12); --input-border: rgba(0,0,0,.2);
    --accent: #2563eb; --accent-fg: #ffffff; --accent-soft: rgba(37,99,235,.12);
    --danger: #dc2626; --danger-fg: #ffffff; --danger-soft: rgba(220,38,38,.12);
    --neutral: #4b5563; --neutral-fg: #ffffff; --neutral-soft: rgba(75,85,99,.12);
    --warning: #b45309; --warning-fg: #ffffff; --warning-soft: rgba(180,83,9,.12);
    color-scheme: light;
  }
  :root[data-theme='dark'] {
    --bg: #0d0e10; --panel: #17181b; --fg: #e8eaed; --muted: #9aa0a6;
    --border: rgba(255,255,255,.16); --input-border: rgba(255,255,255,.24);
    --accent: #8ab4f8; --accent-fg: #0d0e10; --accent-soft: rgba(138,180,248,.16);
    --danger: #f87171; --danger-fg: #0d0e10; --danger-soft: rgba(248,113,113,.16);
    --neutral: #9aa0a6; --neutral-fg: #0d0e10; --neutral-soft: rgba(154,160,166,.16);
    --warning: #fbbf24; --warning-fg: #0d0e10; --warning-soft: rgba(251,191,36,.16);
    color-scheme: dark;
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme]) {
      --bg: #0d0e10; --panel: #17181b; --fg: #e8eaed; --muted: #9aa0a6;
      --border: rgba(255,255,255,.16); --input-border: rgba(255,255,255,.24);
      --accent: #8ab4f8; --accent-fg: #0d0e10; --accent-soft: rgba(138,180,248,.16);
      --danger: #f87171; --danger-fg: #0d0e10; --danger-soft: rgba(248,113,113,.16);
    --neutral: #9aa0a6; --neutral-fg: #0d0e10; --neutral-soft: rgba(154,160,166,.16);
    --warning: #fbbf24; --warning-fg: #0d0e10; --warning-soft: rgba(251,191,36,.16);
      color-scheme: dark;
    }
  }
  html { scrollbar-gutter: stable; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; background: var(--bg); color: var(--fg); }
  header { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 1rem; padding: .6rem 1rem; border-bottom: 1px solid var(--border); background: var(--panel); }
  .brand-group { min-width: 0; }
  .brand { font-weight: 600; color: inherit; text-decoration: none; }
  .header-directory { font-weight: 400; color: var(--fg); overflow-wrap: anywhere; }
  .header-directory[hidden] { display: none; }
  .header-actions { display: flex; align-items: center; gap: .5rem; }
  .admin-version { font-size: .8rem; color: var(--muted); white-space: nowrap; }
  main { max-width: 52rem; margin: 2rem auto; padding: 0 1rem; }
  .card { max-width: 24rem; margin: 4rem auto; padding: 1.5rem; border: 1px solid var(--border); border-radius: .6rem; background: var(--panel); }
  .card-head { display: flex; align-items: center; justify-content: space-between; gap: 1rem; }
  .card-head h1 { margin: 0; font-size: 1.25rem; }
  label { display: block; font-size: .85rem; margin-bottom: .4rem; }
  input { width: 100%; box-sizing: border-box; padding: .5rem; border: 1px solid var(--input-border); border-radius: .4rem; background: var(--panel); color: var(--fg); }
  button { margin-top: .8rem; padding: .5rem .9rem; border: 1px solid var(--accent); border-radius: .4rem; background: var(--accent); color: var(--accent-fg); cursor: pointer; }
  .error { color: var(--danger); font-size: .85rem; margin-top: .6rem; }
  .drop { padding: 2rem; border: 2px dashed var(--border); border-radius: .6rem; text-align: center; color: var(--muted); overflow-wrap: anywhere; }
  .drop.over { border-color: var(--accent); background: var(--accent-soft); }
  .drop-hint { color: var(--fg); }
  .drop-target { margin-top: .25rem; font-size: .85rem; color: var(--muted); }
  .drop-target[hidden] { display: none; }
  .drop-picker { margin-top: .35rem; font-size: .9rem; }
  .drop label u { cursor: pointer; color: var(--accent); }
  .upload-panel { margin-top: 1rem; padding: 1rem; border: 1px solid var(--border); border-radius: .6rem; background: var(--panel); }
  .zip-chooser[hidden] { display: none; }
  .zip-chooser #zipChooserDestination { margin-bottom: .6rem; font-size: .9rem; }
  .upload-file { margin-bottom: .6rem; }
  .upload-actions { display: flex; gap: .5rem; margin-top: .4rem; }
  .upload-actions button { margin-top: 0; }
  .progress { margin-top: .6rem; font-size: .85rem; color: var(--accent); }
  .links { margin: 1rem 0; font-size: .9rem; }
  .links code { word-break: break-all; }
  .key-box { margin: 1rem 0; padding: .6rem .8rem; border: 1px solid var(--border); border-radius: .6rem; background: var(--panel); }
  .key-box summary { cursor: pointer; font-size: .9rem; color: var(--muted); }
  .key-row { display: flex; flex-wrap: nowrap; gap: .5rem; align-items: center; margin-top: .6rem; }
  .key-row code { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: .85rem; }
  .key-row button { margin-top: 0; padding: .25rem .55rem; font-size: .8rem; flex: none; }
  .filter-row { display: flex; flex-wrap: wrap; align-items: center; gap: .6rem; margin-top: 1rem; }
  .filter-row input {
    flex: 1 1 16rem;
    padding: .45rem .6rem;
    border: 1px solid var(--input-border);
    border-radius: .4rem;
    background: var(--bg);
    color: var(--fg);
    font: inherit;
  }
  .filter-row #filterCount,
  .filter-row #dirFilterCount,
  .filter-row #dirFileFilterCount,
  .filter-row #recentOpenedCount { white-space: nowrap; }
  .filter-row .page-size { display: inline-flex; align-items: center; gap: .35rem; margin: 0 0 0 auto; font-size: .8rem; color: var(--muted); }
  .filter-row .page-size select { padding: .2rem .3rem; border: 1px solid var(--input-border); border-radius: .4rem; background: var(--panel); color: var(--fg); font: inherit; }
  .pager { display: flex; align-items: center; gap: .6rem; margin-top: .6rem; }
  .pager button { margin-top: 0; }
  .pager button:disabled { opacity: .5; cursor: default; }
  .pager .pager-info { display: inline-flex; align-items: center; gap: .3rem; white-space: nowrap; }
  .pager .pager-info[hidden] { display: none; }
  .pager input[type='number'] {
    width: 4.5ch;
    min-width: 0;
    padding: .25rem .2rem;
    border: 1px solid var(--input-border);
    border-radius: .4rem;
    background: var(--bg);
    color: var(--fg);
    font: inherit;
    text-align: center;
    -moz-appearance: textfield;
    appearance: textfield;
  }
  .pager input[type='number']::-webkit-inner-spin-button,
  .pager input[type='number']::-webkit-outer-spin-button { -webkit-appearance: none; margin: 0; }
  .table-wrap { max-width: 100%; overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; margin-top: .6rem; }
  thead th {
    position: sticky;
    top: 0;
    z-index: 1;
    background: var(--panel);
  }
  th, td { text-align: left; padding: .5rem; border-bottom: 1px solid var(--border); font-size: .9rem; }
  td button { margin-top: 0; padding: .25rem .5rem; font-size: .8rem; }
  td.actions { white-space: nowrap; }
  a.button, button.button { display: inline-block; margin: 0; padding: .25rem .55rem; font-size: .8rem; border: 1px solid var(--accent); border-radius: .4rem; text-decoration: none; color: var(--accent); background: var(--accent-soft); font-weight: 500; cursor: pointer; }
  a.button:hover, button.button:hover { background: var(--accent); color: var(--accent-fg); }
  td a { color: var(--accent); text-decoration: none; }
  td a:hover { text-decoration: underline; }
  button.button.danger { border-color: var(--danger); color: var(--danger); background: var(--danger-soft); }
  button.button.danger:hover { background: var(--danger); color: var(--danger-fg); }
  a.button.neutral, button.button.neutral { border-color: var(--neutral); color: var(--neutral); background: var(--neutral-soft); }
  a.button.neutral:hover, button.button.neutral:hover { background: var(--neutral); color: var(--neutral-fg); }
  button.button.warning { border-color: var(--warning); color: var(--warning); background: var(--warning-soft); }
  button.button.warning:hover { background: var(--warning); color: var(--warning-fg); }
  button.dark { background: var(--fg); border-color: var(--fg); color: var(--bg); }
  header button { margin-top: 0; }
  #themeBtn { margin-top: 0; padding: .3rem .5rem; background: transparent; color: var(--fg); border: 1px solid var(--border); }
  .muted { color: var(--muted); font-size: .8rem; margin-top: .15rem; }
  code.copy:hover { background: var(--accent-soft); }
  .dir-create { display: grid; grid-template-columns: 1fr 1fr auto; gap: .5rem; align-items: end; margin-top: .5rem; }
  .dir-create label { margin-bottom: 0; }
  .dir-create button { margin-top: 0; }
  .header-identity { font-size: .8rem; color: var(--muted); margin-left: .5rem; padding: .1rem .45rem; border: 1px solid var(--border); border-radius: 999px; white-space: nowrap; }
  .tabs { display: flex; flex-wrap: wrap; gap: .35rem; margin: 1rem 0 .9rem; border-bottom: 1px solid var(--border); }
  .tab { margin: 0; padding: .45rem .8rem; border: 1px solid transparent; border-bottom: none; border-radius: .45rem .45rem 0 0; background: transparent; color: var(--muted); font: inherit; font-size: .9rem; font-weight: 500; cursor: pointer; }
  .tab:hover { color: var(--fg); background: var(--accent-soft); }
  .tab.active { color: var(--accent); border-color: var(--border); border-bottom-color: var(--panel); background: var(--panel); }
  .tab-panel[hidden] { display: none; }
  .links:empty { display: none; }
  .api-key-create { display: grid; grid-template-columns: 1fr 1.5fr auto; gap: .5rem; align-items: end; margin-top: .5rem; }
  .api-key-create label { margin-bottom: 0; }
  .api-key-create button { margin-top: 0; }
  .api-key-expiry { display: flex; flex-wrap: wrap; gap: .4rem; align-items: end; }
  .api-key-expiry > label { flex: 1 1 7rem; min-width: 0; }
  .api-key-expiry select, .api-key-expiry input {
    padding: .5rem;
    border: 1px solid var(--input-border);
    border-radius: .4rem;
    background: var(--panel);
    color: var(--fg);
    font: inherit;
  }
  .api-key-expiry select { width: 100%; }
  .api-key-expiry > label select { width: 100%; }
  .api-key-relative { display: inline-flex; flex-wrap: wrap; gap: .3rem; align-items: center; min-width: 0; }
  .api-key-relative input { width: 5rem; }
  .api-key-relative select { width: auto; }
  #apiKeyExact { flex: 1 1 12rem; min-width: 0; width: auto; }
  .api-key-expiry [hidden] { display: none; }
  .dir-create input, .api-key-create input { min-width: 0; }
  @media (max-width: 32rem) {
    .dir-create, .api-key-create { grid-template-columns: 1fr; }
  }
  .api-key-cell { display: flex; align-items: center; gap: .35rem; flex-wrap: nowrap; min-width: 0; }
  .api-key-cell .api-key-value { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: .82rem; }
  .api-key-cell button { flex: none; }
  .api-key-state { font-size: .85rem; }
  .api-key-state[data-state='active'] { color: var(--accent); }
  .api-key-state[data-state='revoked'] { color: var(--danger); }
  .api-key-state[data-state='expired'] { color: var(--warning); }
  .api-keys-muted { margin-top: .25rem; }
  .api-key-rename { display: flex; flex-wrap: wrap; gap: .35rem; align-items: center; }
  .api-key-rename input { flex: 1 1 8rem; min-width: 0; padding: .3rem .45rem; font: inherit; }
  .api-key-rename button { margin-top: 0; }
  .api-key-edit-error { margin-top: .2rem; }
  .api-key-actions { display: inline-flex; align-items: center; gap: .35rem; }
  .api-key-expiry button { margin-top: 0; }
  .api-key-expiry-edit { align-items: center; gap: .3rem; }
  .api-key-expiry-edit select { width: auto; }
  .api-key-expiry-edit .api-key-relative input { width: 4.5rem; }
  .api-key-expiry-edit .api-key-expiry-exact { width: auto; }
  @media (max-width: 40rem) {
    #apiTab .table-wrap { overflow-x: visible; }
    #apiTab table, #apiTab tbody { display: block; }
    #apiTab thead { display: none; }
    #apiTab table { margin-top: 0; }
    #apiTab tbody { display: flex; flex-direction: column; gap: .65rem; margin-top: .65rem; }
    #apiTab tbody tr { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: .3rem .5rem; padding: .6rem .7rem; border: 1px solid var(--border); border-radius: .5rem; background: var(--panel); }
    #apiTab tbody td { display: grid; grid-template-columns: 4.5rem minmax(0, 1fr); gap: .1rem .5rem; align-items: baseline; grid-column: 1 / -1; padding: 0; border: none; min-width: 0; font-size: .88rem; overflow-wrap: anywhere; }
    #apiTab tbody td::before { content: attr(data-label); color: var(--muted); font-size: .78rem; }
    #apiTab tbody td:not([data-label])::before { content: none; }
    #apiTab .api-key-name { grid-column: 1; grid-row: 1; display: block; font-weight: 600; font-size: .95rem; overflow-wrap: anywhere; }
    #apiTab td.api-key-state-cell { grid-column: 2; grid-row: 1; display: block; justify-self: end; }
    #apiTab .api-key-name::before, #apiTab td.api-key-state-cell::before { content: none; }
    #apiTab .api-key-code { align-items: center; }
    #apiTab .api-key-code .api-key-cell { min-width: 0; }
    #apiTab .api-key-code .api-key-value { flex: 1 1 auto; }
    #apiTab tbody td.actions { display: flex; flex-wrap: wrap; gap: .4rem; margin-top: .1rem; white-space: normal; }
    #apiTab tbody td.actions button { min-height: 2.25rem; padding: .45rem .75rem; font-size: .85rem; }
    #apiTab .api-key-expiry-edit { grid-column: 2; min-width: 0; }
    #apiTab .api-key-edit-error { grid-column: 2; }
    #apiTab .api-key-expiry-edit select, #apiTab .api-key-expiry-edit input { max-width: 100%; min-width: 0; }
    #apiTab .api-key-expiry-edit .api-key-expiry-exact { flex: 1 1 10rem; width: auto; }
    #apiTab .api-key-rename { min-width: 0; }
    #apiTab tbody tr.api-key-empty-row { display: block; padding: .2rem 0; border: none; background: transparent; }
    #apiTab .api-key-empty-row td { display: block; color: var(--muted); }
    #apiTab .api-key-empty-row td::before { content: none; }
    #apiTab .api-key-create { grid-template-columns: 1fr; }
    #apiTab .api-key-create button { width: 100%; }
  }
  .upload-target { display: flex; align-items: center; gap: .5rem; margin-top: .6rem; font-size: .85rem; }
  .upload-target[hidden] { display: none; }
  .upload-target label { margin-bottom: 0; white-space: nowrap; }
  .dir-list { list-style: none; margin: .5rem 0 0; padding: 0; display: flex; flex-direction: column; gap: .4rem; }
  .dir-list li { display: flex; flex-wrap: nowrap; align-items: center; gap: .5rem; padding: .5rem .6rem; border: 1px solid var(--border); border-radius: .5rem; background: var(--panel); }
  .dir-list .grow { flex: 1 1 auto; min-width: 0; }
  .dir-actions { display: inline-flex; align-items: center; gap: .4rem; flex: 0 0 auto; white-space: nowrap; }
  .dir-list .dir-title { font-weight: 500; }
  .dir-list .dir-slug { color: var(--muted); font-size: .8rem; }
  .dir-list .dir-viewed { color: var(--muted); font-size: .8rem; white-space: nowrap; }
  .dir-links { margin: .5rem 0; font-size: .9rem; word-break: break-all; }
  .stats-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(8.5rem, 1fr)); gap: .6rem; }
  .stat-card { padding: .7rem .8rem; border: 1px solid var(--border); border-radius: .5rem; background: var(--panel); min-width: 0; }
  .stat-label { color: var(--muted); font-size: .78rem; text-transform: uppercase; letter-spacing: .03em; }
  .stat-value { font-size: 1.35rem; font-weight: 600; margin-top: .2rem; overflow-wrap: anywhere; }
  .stat-detail { color: var(--muted); font-size: .78rem; margin-top: .15rem; overflow-wrap: anywhere; }
  .overview-lists { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem; margin-top: 1.1rem; }
  .overview-card { border: 1px solid var(--border); border-radius: .5rem; background: var(--panel); padding: .8rem .9rem; min-width: 0; }
  .overview-card h2 { margin: 0 0 .5rem; font-size: 1rem; }
  .overview-card-head { display: flex; align-items: center; justify-content: space-between; gap: .5rem; margin-bottom: .5rem; }
  .overview-card-head h2 { margin: 0; }
  .overview-card-head button { margin-top: 0; flex: none; min-height: 2rem; padding: .3rem .65rem; font-size: .8rem; }
  .overview-card-head button[hidden] { display: none; }
  .overview-card .error[hidden] { display: none; }
  .overview-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: .45rem; }
  .overview-list li { display: flex; flex-wrap: wrap; align-items: baseline; gap: .35rem .5rem; min-width: 0; }
  .overview-list .overview-remove { margin-top: 0; flex: none; min-height: 2rem; min-width: 2rem; padding: .3rem .65rem; font-size: .8rem; }
  .overview-list a { color: var(--accent); text-decoration: none; overflow-wrap: anywhere; }
  .overview-list a:hover { text-decoration: underline; }
  .overview-show-all { display: inline-block; margin-top: .6rem; font-size: .85rem; color: var(--accent); text-decoration: none; }
  .overview-show-all:hover { text-decoration: underline; }
  .overview-show-all[hidden] { display: none; }
  .recent-toolbar { margin-top: 1rem; }
  .recent-toolbar button { margin-top: 0; min-height: 2rem; padding: .3rem .65rem; font-size: .8rem; }
  .recent-toolbar button:disabled { opacity: .5; cursor: default; }
  #recentTab .filter-row { margin-top: .6rem; }
  .recent-remove { margin-top: 0; min-height: 2rem; min-width: 2rem; padding: .3rem .65rem; font-size: .8rem; }
  #recentOpenedTabError[hidden] { display: none; }
  .overview-badge { flex: none; font-size: .68rem; padding: .05rem .35rem; border: 1px solid var(--border); border-radius: 999px; color: var(--muted); text-transform: uppercase; letter-spacing: .03em; }
  .overview-meta { color: var(--muted); font-size: .8rem; }
  .overview-empty { color: var(--muted); font-size: .85rem; }
  @media (max-width: 32rem) {
    .stats-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .overview-lists { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>${body}
<script>
  (function () {
    var btn = document.querySelector('#themeBtn')
    if (!btn) return
    var order = ['system', 'light', 'dark']
    var icons = { system: '🖥️', light: '☀️', dark: '🌙' }
    function current() {
      try { return localStorage.getItem('md-live-viewer:theme') || 'system' } catch (error) { return 'system' }
    }
    function apply(theme) {
      if (theme === 'system') document.documentElement.removeAttribute('data-theme')
      else document.documentElement.dataset.theme = theme
      btn.textContent = icons[theme]
      try { localStorage.setItem('md-live-viewer:theme', theme) } catch (error) {}
    }
    btn.addEventListener('click', function () {
      var index = order.indexOf(current())
      apply(order[(index + 1) % order.length])
    })
    apply(current())
  })()
</script>
</body>
</html>`
}

function adminLoginHtml(brand: string, error?: string): string {
  return adminPage(
    brand,
    `<main><div class="card">
      <div class="card-head">
        <h1>${escapeHtml(brand)} admin</h1>
        <button id="themeBtn" type="button" title="Theme: system / light / dark"></button>
      </div>
      <form method="post" action="/admin/login">
        <label for="key">Admin key</label>
        <input id="key" name="key" type="password" autofocus required>
        <button type="submit">Continue</button>
      </form>
      ${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
    </div></main>`,
  )
}

function adminAppHtml(
  brand: string,
  admin: AdminIdentity,
  isDirectoryPage = false,
): string {
  let isMaster = admin.role === 'master'
  let identity = admin.role === 'master' ? 'Master key' : admin.name
  let masterKeyBoxHtml = isMaster && !isDirectoryPage
    ? `<details id="keyBox" class="key-box">
        <summary>Master key</summary>
        <div class="key-row">
          <code id="adminKeyValue">••••••••••••••••</code>
          <button id="revealKey" type="button" class="button neutral">Reveal</button>
          <button id="copyKey" type="button" class="button">Copy</button>
        </div>
        <p class="muted">Master key: anyone with it can manage every API key and every file. Use it to sign in on another device, and share it only over a trusted channel.</p>
      </details>`
    : ''
  let apiKeysHtml = isMaster && !isDirectoryPage
    ? `<section id="apiKeysSection">
        <h2>API keys</h2>
        <p class="muted api-keys-muted">API keys are admin keys scoped to the holder's own files and directories; they cannot manage API keys.</p>
        <div class="api-key-create">
          <label>Name <input id="apiKeyName" placeholder="optional — e.g. alice-laptop, crm-bot" autocomplete="off"></label>
          <div class="api-key-expiry">
            <label>Expires
              <select id="apiKeyExpiryMode">
                <option value="never" selected>Never</option>
                <option value="relative">Relative</option>
                <option value="exact">Exact time</option>
              </select>
            </label>
            <span id="apiKeyRelativeRow" class="api-key-relative" hidden>
              <input id="apiKeyRelativeAmount" type="number" min="1" step="1" value="7" aria-label="Expiry amount">
              <select id="apiKeyRelativeUnit" aria-label="Expiry unit">
                <option value="days" selected>days</option>
                <option value="hours">hours</option>
              </select>
            </span>
            <input id="apiKeyExact" type="datetime-local" hidden aria-label="Exact expiry time">
          </div>
          <button id="createApiKey" type="button">Create API key</button>
        </div>
        <p id="apiKeyError" class="error"></p>
        <div id="newApiKey" class="key-box" hidden>
          <div id="newApiKeyLabel" class="muted"></div>
          <div class="key-row">
            <code id="newApiKeyValue"></code>
            <button id="newApiKeyCopy" type="button" class="button">Copy</button>
          </div>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Name</th><th>Key</th><th>Created</th><th>Expires</th><th>Last used</th><th>State</th><th>Actions</th></tr></thead>
            <tbody id="apiKeys"></tbody>
          </table>
        </div>
      </section>`
    : ''
  let apiKeysScript = isMaster && !isDirectoryPage
    ? `
        var apiKeyName = document.querySelector('#apiKeyName')
        var apiKeyExpiryMode = document.querySelector('#apiKeyExpiryMode')
        var apiKeyRelativeRow = document.querySelector('#apiKeyRelativeRow')
        var apiKeyRelativeAmount = document.querySelector('#apiKeyRelativeAmount')
        var apiKeyRelativeUnit = document.querySelector('#apiKeyRelativeUnit')
        var apiKeyExact = document.querySelector('#apiKeyExact')
        var createApiKeyBtn = document.querySelector('#createApiKey')
        var apiKeyError = document.querySelector('#apiKeyError')
        var newApiKey = document.querySelector('#newApiKey')
        var newApiKeyLabel = document.querySelector('#newApiKeyLabel')
        var newApiKeyValue = document.querySelector('#newApiKeyValue')
        var newApiKeyCopy = document.querySelector('#newApiKeyCopy')
        var apiKeysBody = document.querySelector('#apiKeys')
        var apiKeyList = []
        function apiKeyState(item) {
          if (item.revoked_at) return 'revoked'
          if (item.expires_at && new Date(item.expires_at).getTime() <= Date.now()) return 'expired'
          return 'active'
        }
        function renderApiKeys(list) {
          apiKeyList = list
          apiKeysBody.replaceChildren()
          if (!list.length) {
            var emptyRow = document.createElement('tr')
            emptyRow.className = 'api-key-empty-row'
            var emptyCell = document.createElement('td')
            emptyCell.colSpan = 7
            emptyCell.textContent = 'No API keys yet.'
            emptyRow.append(emptyCell)
            apiKeysBody.append(emptyRow)
            return
          }
          for (var index = 0; index < list.length; index++) {
            var item = list[index]
            var row = document.createElement('tr')
            var nameCell = document.createElement('td')
            nameCell.className = 'api-key-name'
            nameCell.dataset.label = 'Name'
            var nameText = document.createElement('span')
            nameText.textContent = item.name
            nameCell.append(nameText)
            row.append(nameCell)
            var keyCell = document.createElement('td')
            keyCell.className = 'api-key-code'
            keyCell.dataset.label = 'Key'
            var keyCellBox = document.createElement('div')
            keyCellBox.className = 'api-key-cell'
            var keyCode = document.createElement('code')
            keyCode.className = 'api-key-value'
            keyCode.textContent = item.key
            keyCode.title = item.key
            var copyBtn = document.createElement('button')
            copyBtn.type = 'button'
            copyBtn.className = 'button neutral'
            copyBtn.dataset.copy = item.key
            copyBtn.textContent = 'Copy'
            keyCellBox.append(keyCode, copyBtn)
            keyCell.append(keyCellBox)
            row.append(keyCell)
            var createdCell = document.createElement('td')
            createdCell.dataset.label = 'Created'
            createdCell.textContent = formatTime(item.created_at)
            row.append(createdCell)
            var expiresCell = document.createElement('td')
            expiresCell.className = 'api-key-expires'
            expiresCell.dataset.label = 'Expires'
            expiresCell.textContent = item.expires_at ? formatTime(item.expires_at) : 'Never'
            row.append(expiresCell)
            var lastUsedCell = document.createElement('td')
            lastUsedCell.dataset.label = 'Last used'
            lastUsedCell.textContent = item.last_used_at ? formatTime(item.last_used_at) : '-'
            row.append(lastUsedCell)
            var state = apiKeyState(item)
            var stateCell = document.createElement('td')
            stateCell.className = 'api-key-state-cell'
            stateCell.dataset.label = 'State'
            var stateSpan = document.createElement('span')
            stateSpan.className = 'api-key-state'
            stateSpan.dataset.state = state
            stateSpan.textContent = state
            stateCell.append(stateSpan)
            row.append(stateCell)
            var actionsCell = document.createElement('td')
            actionsCell.className = 'actions api-key-actions'
            var expiryBtn = document.createElement('button')
            expiryBtn.type = 'button'
            expiryBtn.className = 'button neutral'
            expiryBtn.dataset.expiry = String(item.id)
            expiryBtn.textContent = 'Expiry'
            actionsCell.append(expiryBtn)
            var renameBtn = document.createElement('button')
            renameBtn.type = 'button'
            renameBtn.className = 'button neutral'
            renameBtn.dataset.rename = String(item.id)
            renameBtn.textContent = 'Rename'
            actionsCell.append(renameBtn)
            if (state !== 'revoked') {
              var revokeBtn = document.createElement('button')
              revokeBtn.type = 'button'
              revokeBtn.className = 'button danger'
              revokeBtn.dataset.revoke = String(item.id)
              revokeBtn.textContent = 'Revoke'
              actionsCell.append(revokeBtn)
            } else {
              var restoreBtn = document.createElement('button')
              restoreBtn.type = 'button'
              restoreBtn.className = 'button'
              restoreBtn.dataset.restore = String(item.id)
              restoreBtn.textContent = 'Restore'
              actionsCell.append(restoreBtn)
            }
            row.append(actionsCell)
            apiKeysBody.append(row)
          }
        }
        function saveApiKeyRename(item, input, errorEl) {
          errorEl.textContent = ''
          fetch('/api/admin/api-keys/' + item.id, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: input.value.trim() }),
          })
            .then(function (response) {
              return response.json().then(function (data) {
                if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status))
                return data
              })
            })
            .then(function (data) {
              var updated = data.api_key
              for (var index = 0; index < apiKeyList.length; index++) {
                if (apiKeyList[index].id === updated.id) {
                  apiKeyList[index] = updated
                  break
                }
              }
              renderApiKeys(apiKeyList)
            })
            .catch(function (error) {
              errorEl.textContent = error.message
              input.focus()
            })
        }
        function startApiKeyRename(row, item) {
          var nameCell = row.querySelector('.api-key-name')
          if (!nameCell) return
          nameCell.replaceChildren()
          var form = document.createElement('div')
          form.className = 'api-key-rename'
          var input = document.createElement('input')
          input.type = 'text'
          input.value = item.name
          input.setAttribute('aria-label', 'New name for ' + item.name)
          var saveBtn = document.createElement('button')
          saveBtn.type = 'button'
          saveBtn.className = 'button'
          saveBtn.textContent = 'Save'
          var cancelBtn = document.createElement('button')
          cancelBtn.type = 'button'
          cancelBtn.className = 'button neutral'
          cancelBtn.textContent = 'Cancel'
          var errorEl = document.createElement('div')
          errorEl.className = 'error api-key-edit-error'
          form.append(input, saveBtn, cancelBtn)
          nameCell.append(form, errorEl)
          input.focus()
          input.select()
          saveBtn.addEventListener('click', function () {
            saveApiKeyRename(item, input, errorEl)
          })
          cancelBtn.addEventListener('click', function () {
            renderApiKeys(apiKeyList)
          })
          input.addEventListener('keydown', function (event) {
            if (event.key === 'Enter') {
              event.preventDefault()
              saveApiKeyRename(item, input, errorEl)
            } else if (event.key === 'Escape') {
              event.preventDefault()
              renderApiKeys(apiKeyList)
            }
          })
        }
        function apiKeyExpiryPayload(mode, amountValue, unitValue, exactValue) {
          if (mode === 'never') {
            return { expires_at: null }
          }
          if (mode === 'relative') {
            var amount = Number(amountValue)
            if (!isFinite(amount) || amount <= 0 || Math.floor(amount) !== amount) {
              return { error: 'Relative expiry must be a positive whole number' }
            }
            if ((unitValue === 'days' && amount > 3650) || (unitValue === 'hours' && amount > 3650 * 24)) {
              return { error: 'Expiry must be at most 3650 days (10 years)' }
            }
            var expiresAt = new Date(
              Date.now() + amount * (unitValue === 'hours' ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000)
            )
            return { expires_at: expiresAt.toISOString() }
          }
          var exact = String(exactValue || '').trim()
          if (!exact) {
            return { error: 'Choose an exact expiry time' }
          }
          var exactDate = new Date(exact)
          if (isNaN(exactDate.getTime())) {
            return { error: 'Invalid expiry time' }
          }
          return { expires_at: exactDate.toISOString() }
        }
        function pad2(value) {
          return (value < 10 ? '0' : '') + value
        }
        function formatLocalDateTimeInput(iso) {
          var date = new Date(iso)
          if (isNaN(date.getTime())) return ''
          return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate()) +
            'T' + pad2(date.getHours()) + ':' + pad2(date.getMinutes())
        }
        function startApiKeyExpiry(row, item) {
          var expiresCell = row.querySelector('.api-key-expires')
          if (!expiresCell) return
          expiresCell.replaceChildren()
          var form = document.createElement('div')
          form.className = 'api-key-expiry api-key-expiry-edit'
          var modeSelect = document.createElement('select')
          modeSelect.setAttribute('aria-label', 'Expiry mode for ' + item.name)
          var modeOptions = [
            ['never', 'Never'],
            ['relative', 'Relative'],
            ['exact', 'Exact time'],
          ]
          for (var optionIndex = 0; optionIndex < modeOptions.length; optionIndex++) {
            var option = document.createElement('option')
            option.value = modeOptions[optionIndex][0]
            option.textContent = modeOptions[optionIndex][1]
            modeSelect.append(option)
          }
          var relativeRow = document.createElement('span')
          relativeRow.className = 'api-key-relative'
          var amountInput = document.createElement('input')
          amountInput.type = 'number'
          amountInput.min = '1'
          amountInput.step = '1'
          amountInput.value = '7'
          amountInput.setAttribute('aria-label', 'Expiry amount')
          var unitSelect = document.createElement('select')
          unitSelect.setAttribute('aria-label', 'Expiry unit')
          var daysOption = document.createElement('option')
          daysOption.value = 'days'
          daysOption.textContent = 'days'
          var hoursOption = document.createElement('option')
          hoursOption.value = 'hours'
          hoursOption.textContent = 'hours'
          unitSelect.append(daysOption, hoursOption)
          relativeRow.append(amountInput, unitSelect)
          var exactInput = document.createElement('input')
          exactInput.type = 'datetime-local'
          exactInput.className = 'api-key-expiry-exact'
          exactInput.setAttribute('aria-label', 'Exact expiry time')
          var saveBtn = document.createElement('button')
          saveBtn.type = 'button'
          saveBtn.className = 'button'
          saveBtn.textContent = 'Save'
          var cancelBtn = document.createElement('button')
          cancelBtn.type = 'button'
          cancelBtn.className = 'button neutral'
          cancelBtn.textContent = 'Cancel'
          var errorEl = document.createElement('div')
          errorEl.className = 'error api-key-edit-error'
          if (item.expires_at) {
            modeSelect.value = 'exact'
            exactInput.value = formatLocalDateTimeInput(item.expires_at)
          } else {
            modeSelect.value = 'never'
          }
          var syncFields = function () {
            relativeRow.hidden = modeSelect.value !== 'relative'
            exactInput.hidden = modeSelect.value !== 'exact'
            amountInput.required = modeSelect.value === 'relative'
            exactInput.required = modeSelect.value === 'exact'
          }
          modeSelect.addEventListener('change', syncFields)
          syncFields()
          form.append(modeSelect, relativeRow, exactInput, saveBtn, cancelBtn)
          expiresCell.append(form, errorEl)
          cancelBtn.addEventListener('click', function () {
            renderApiKeys(apiKeyList)
          })
          saveBtn.addEventListener('click', function () {
            var payload = apiKeyExpiryPayload(
              modeSelect.value,
              amountInput.value,
              unitSelect.value,
              exactInput.value
            )
            if (payload.error) {
              errorEl.textContent = payload.error
              return
            }
            errorEl.textContent = ''
            fetch('/api/admin/api-keys/' + item.id, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            })
              .then(function (response) {
                return response.json().then(function (data) {
                  if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status))
                  return data
                })
              })
              .then(function (data) {
                var updated = data.api_key
                for (var index = 0; index < apiKeyList.length; index++) {
                  if (apiKeyList[index].id === updated.id) {
                    apiKeyList[index] = updated
                    break
                  }
                }
                renderApiKeys(apiKeyList)
              })
              .catch(function (error) {
                errorEl.textContent = error.message
              })
          })
        }
        function loadApiKeys() {
          return fetch('/api/admin/api-keys')
            .then(function (response) {
              return response.json().then(function (data) {
                if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status))
                return data
              })
            })
            .then(function (data) {
              renderApiKeys(data.api_keys || [])
            })
            .catch(function (error) {
              apiKeyError.textContent = 'Could not load API keys: ' + error.message
            })
        }
        function updateExpiryFields() {
          var mode = apiKeyExpiryMode.value
          apiKeyRelativeRow.hidden = mode !== 'relative'
          apiKeyExact.hidden = mode !== 'exact'
          apiKeyRelativeAmount.required = mode === 'relative'
          apiKeyExact.required = mode === 'exact'
        }
        apiKeyExpiryMode.addEventListener('change', updateExpiryFields)
        updateExpiryFields()
        createApiKeyBtn.addEventListener('click', function () {
          var name = apiKeyName.value.trim()
          var expiry = apiKeyExpiryPayload(
            apiKeyExpiryMode.value,
            apiKeyRelativeAmount.value,
            apiKeyRelativeUnit.value,
            apiKeyExact.value
          )
          if (expiry.error) {
            apiKeyError.textContent = expiry.error
            return
          }
          var payload = { name: name, expires_at: expiry.expires_at }
          apiKeyError.textContent = ''
          fetch('/api/admin/api-keys', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          })
            .then(function (response) {
              return response.json().then(function (data) {
                if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status))
                return data
              })
            })
            .then(function (data) {
              var created = data.api_key
              apiKeyName.value = ''
              apiKeyExpiryMode.value = 'never'
              apiKeyRelativeAmount.value = '7'
              apiKeyRelativeUnit.value = 'days'
              apiKeyExact.value = ''
              updateExpiryFields()
              newApiKey.hidden = false
              newApiKeyLabel.textContent =
                'New API key for ' + created.name +
                (created.expires_at ? ' · Expires ' + formatTime(created.expires_at) : ' · Never expires') +
                ' (copy it now or from the list below):'
              newApiKeyValue.textContent = created.key
              newApiKeyCopy.dataset.copy = created.key
              loadApiKeys()
            })
            .catch(function (error) {
              apiKeyError.textContent = error.message
            })
        })
        apiKeysBody.addEventListener('click', function (event) {
          var expiryButton = event.target.closest('[data-expiry]')
          if (expiryButton) {
            var expiryId = Number(expiryButton.dataset.expiry)
            var expiryItem = null
            for (var expiryIndex = 0; expiryIndex < apiKeyList.length; expiryIndex++) {
              if (apiKeyList[expiryIndex].id === expiryId) {
                expiryItem = apiKeyList[expiryIndex]
                break
              }
            }
            var expiryRow = expiryButton.closest('tr')
            if (expiryRow && expiryItem) startApiKeyExpiry(expiryRow, expiryItem)
            return
          }
          var renameButton = event.target.closest('[data-rename]')
          if (renameButton) {
            var renameId = Number(renameButton.dataset.rename)
            var renameItem = null
            for (var index = 0; index < apiKeyList.length; index++) {
              if (apiKeyList[index].id === renameId) {
                renameItem = apiKeyList[index]
                break
              }
            }
            var renameRow = renameButton.closest('tr')
            if (renameRow && renameItem) startApiKeyRename(renameRow, renameItem)
            return
          }
          var restoreButton = event.target.closest('[data-restore]')
          if (restoreButton) {
            apiKeyError.textContent = ''
            fetch('/api/admin/api-keys/' + restoreButton.dataset.restore + '/restore', {
              method: 'POST',
            })
              .then(function (response) {
                return response.json().then(function (data) {
                  if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status))
                  return data
                })
              })
              .then(function () {
                loadApiKeys()
              })
              .catch(function (error) {
                apiKeyError.textContent = error.message
              })
            return
          }
          var button = event.target.closest('[data-revoke]')
          if (!button) return
          apiKeyError.textContent = ''
          fetch('/api/admin/api-keys/' + button.dataset.revoke + '/revoke', {
            method: 'POST',
          })
            .then(function (response) {
              return response.json().then(function (data) {
                if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status))
                return data
              })
            })
            .then(function () {
              loadApiKeys()
            })
            .catch(function (error) {
              apiKeyError.textContent = error.message
            })
        })
        loadApiKeys()
      `
    : ''

  let dropZoneHtml = `<div id="drop" class="drop">
        <div id="dropHint" class="drop-hint">Drop files, a folder or a .zip</div>
        <div id="dropTarget" class="drop-target" hidden></div>
        <div class="drop-picker">or <label for="file"><u>choose files</u></label> or <label for="folder"><u>choose a folder</u></label></div>
        <input id="file" type="file" multiple hidden>
        <input id="folder" type="file" webkitdirectory multiple hidden>
        <div id="progress" class="progress"></div>
      </div>
      <div id="uploadTarget" class="upload-target" hidden>
        <span id="uploadTargetLabel"></span>
      </div>
      <div id="uploadPanel" class="upload-panel" hidden>
        <div class="upload-file"><strong id="uploadName"></strong> <span id="uploadSize" class="muted"></span></div>
        <label>Title <input id="uploadTitle" placeholder="blank = filename"></label>
        <label>Slug <input id="uploadSlug" placeholder="blank = from filename"></label>
        <label id="uploadViewKeyRow">View key <input id="uploadViewKey" placeholder="blank = generate"></label>
        <label id="uploadEditKeyRow">Edit key <input id="uploadEditKey" placeholder="blank = generate"></label>
        <div class="upload-actions">
          <button id="uploadStart" type="button">Upload</button>
          <button id="uploadCancel" type="button" class="button neutral">Cancel</button>
        </div>
      </div>
      <div id="zipChooser" class="upload-panel zip-chooser" hidden>
        <div id="zipChooserInfo" class="upload-file"></div>
        <label id="zipChooserNameRow">Folder name <input id="zipChooserName" placeholder="blank = zip filename" autocomplete="off"></label>
        <div id="zipChooserDestination" hidden></div>
        <div class="upload-actions">
          <button id="zipChooserShare" type="button">Share as a zip</button>
          <button id="zipChooserUnpack" type="button">Unpack into a new folder</button>
          <button id="zipChooserCancel" type="button" class="button neutral">Cancel</button>
        </div>
      </div>`

  let openedCardHtml = isMaster
    ? ''
    : `<div class="overview-card">
            <div class="overview-card-head">
              <h2>Recently opened by you</h2>
              <button id="clearRecentOpened" type="button" class="button danger" hidden disabled>Clear all</button>
            </div>
            <p id="recentOpenedError" class="error" hidden></p>
            <ul id="recentOpenedList" class="overview-list"></ul>
            <a id="recentOpenedShowAll" class="overview-show-all" href="#recent" hidden>Show all</a>
          </div>`

  let overviewTabHtml = `<section id="overviewTab" class="tab-panel" data-tab-panel="overview">
        <div id="statsCards" class="stats-grid"></div>
        <p id="statsError" class="error"></p>
        <div class="overview-lists">
          <div class="overview-card">
            <h2>Recent uploads</h2>
            <ul id="recentList" class="overview-list"></ul>
          </div>
          <div class="overview-card">
            <h2>Recently viewed by others</h2>
            <ul id="viewedRecentList" class="overview-list"></ul>
          </div>
          ${openedCardHtml}
        </div>
      </section>`

  let apiTabHtml = isMaster && !isDirectoryPage
    ? `<section id="apiTab" class="tab-panel" data-tab-panel="api" hidden>
        ${masterKeyBoxHtml}
        ${apiKeysHtml}
      </section>`
    : ''

  let tabsHtml = !isDirectoryPage
    ? `<nav id="adminTabs" class="tabs" role="tablist" aria-label="Admin sections">
        <button type="button" class="tab active" role="tab" data-tab="overview" aria-selected="true">Overview</button>
        <button type="button" class="tab" role="tab" data-tab="dirs" aria-selected="false">Directories</button>
        <button type="button" class="tab" role="tab" data-tab="files" aria-selected="false">Files</button>
        ${isMaster ? '<button type="button" class="tab" role="tab" data-tab="api" aria-selected="false">API keys</button>' : '<button type="button" class="tab" role="tab" data-tab="recent" aria-selected="false">Recent</button>'}
      </nav>`
    : ''

  let dirsTabHtml = `<section id="dirsTab" class="tab-panel" data-tab-panel="dirs" hidden>
        <div class="dir-create">
          <label>Name <input id="dirTitle" placeholder="e.g. Team handbook"></label>
          <label>Slug <input id="dirSlug" placeholder="blank = from name"></label>
          <button id="createDir" type="button">Create directory</button>
        </div>
        <p id="dirError" class="error"></p>
        <div class="filter-row">
          <input id="dirFilter" type="search" placeholder="Filter by title or slug" autocomplete="off">
          <span id="dirFilterCount" class="muted"></span>
          <label class="page-size">Per page
            <select id="dirPageSize">
              <option value="10" selected>10</option>
              <option value="20">20</option>
              <option value="50">50</option>
              <option value="100">100</option>
              <option value="200">200</option>
            </select>
          </label>
        </div>
        <div class="table-wrap">
          <ul id="directories" class="dir-list"></ul>
        </div>
        <div id="dirPager" class="pager">
          <button id="prevDirPage" type="button" class="button neutral">Previous</button>
          <span id="dirPageInfo" class="muted pager-info" hidden>Page <input id="dirPageInput" type="number" min="1" max="1" inputmode="numeric" aria-label="Page" value="1" disabled> of <span id="dirPageTotal">1</span></span>
          <button id="nextDirPage" type="button" class="button neutral">Next</button>
        </div>
      </section>`

  let filesTabHtml = `<section id="filesTab" class="tab-panel" data-tab-panel="files" hidden>
        <div class="filter-row">
          <input id="filter" type="search" placeholder="Filter by name, title or slug" autocomplete="off">
          <span id="filterCount" class="muted"></span>
          <label class="page-size">Per page
            <select id="pageSize">
              <option value="10" selected>10</option>
              <option value="20">20</option>
              <option value="50">50</option>
              <option value="100">100</option>
              <option value="200">200</option>
            </select>
          </label>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>File</th><th>Size</th><th>Version</th><th>Updated</th><th>Viewed</th><th>Actions</th></tr></thead>
            <tbody id="files"></tbody>
          </table>
        </div>
        <div id="filePager" class="pager">
          <button id="prevPage" type="button" class="button neutral">Previous</button>
          <span id="pageInfo" class="muted pager-info" hidden>Page <input id="pageInput" type="number" min="1" max="1" inputmode="numeric" aria-label="Page" value="1" disabled> of <span id="pageTotal">1</span></span>
          <button id="nextPage" type="button" class="button neutral">Next</button>
        </div>
      </section>`

  let recentTabHtml = isMaster
    ? ''
    : `<section id="recentTab" class="tab-panel" data-tab-panel="recent" hidden>
        <div class="recent-toolbar">
          <button id="clearRecentOpenedTab" type="button" class="button danger" disabled>Clear all</button>
        </div>
        <p id="recentOpenedTabError" class="error" hidden></p>
        <div class="filter-row">
          <input id="recentOpenedFilter" type="search" placeholder="Filter by name or URL" autocomplete="off">
          <span id="recentOpenedCount" class="muted"></span>
          <label class="page-size">Per page
            <select id="recentOpenedPageSize">
              <option value="10" selected>10</option>
              <option value="20">20</option>
              <option value="50">50</option>
              <option value="100">100</option>
              <option value="200">200</option>
            </select>
          </label>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Kind</th><th>Name</th><th>Opened</th><th>Actions</th></tr></thead>
            <tbody id="recentOpenedTable"></tbody>
          </table>
        </div>
        <div id="recentOpenedPager" class="pager">
          <button id="prevRecentOpenedPage" type="button" class="button neutral">Previous</button>
          <span id="recentOpenedPageInfo" class="muted pager-info" hidden>Page <input id="recentOpenedPageInput" type="number" min="1" max="1" inputmode="numeric" aria-label="Page" value="1" disabled> of <span id="recentOpenedPageTotal">1</span></span>
          <button id="nextRecentOpenedPage" type="button" class="button neutral">Next</button>
        </div>
      </section>`

  return adminPage(
    brand,
    `<header><div class="brand-group"><a class="brand" href="/admin" title="Admin home">${escapeHtml(brand)} admin</a><span id="headerIdentity" class="header-identity" data-role="${admin.role}">${escapeHtml(identity)}</span><span id="headerDirectory" class="header-directory" hidden></span></div>
      <div class="header-actions">
        <span id="adminVersion" class="admin-version" title="md-share version">v${escapeHtml(PACKAGE_VERSION)}</span>
        <button id="themeBtn" type="button" title="Theme: system / light / dark"></button>
        <form method="post" action="/admin/logout"><button class="dark" type="submit">Log out</button></form>
      </div>
    </header>
    <main>
      ${dropZoneHtml}
      ${tabsHtml}
      <div id="links" class="links"></div>
      <section id="adminHome"${isDirectoryPage ? ' hidden' : ''}>
        ${overviewTabHtml}
        ${apiTabHtml}
        ${dirsTabHtml}
        ${filesTabHtml}
        ${recentTabHtml}
      </section>
      <section id="directoryView" hidden>
        <h2 id="directoryHeading"></h2>
        <div id="directoryLinks" class="dir-links"></div>
        <div class="filter-row">
          <input id="dirFileFilter" type="search" placeholder="Filter by name, title or slug" autocomplete="off">
          <span id="dirFileFilterCount" class="muted"></span>
          <label class="page-size">Per page
            <select id="dirFilePageSize">
              <option value="10" selected>10</option>
              <option value="20">20</option>
              <option value="50">50</option>
              <option value="100">100</option>
              <option value="200">200</option>
            </select>
          </label>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>File</th><th>Size</th><th>Version</th><th>Updated</th><th>Actions</th></tr></thead>
            <tbody id="directoryFiles"></tbody>
          </table>
        </div>
        <div id="dirFilePager" class="pager">
          <button id="dirFilePrevPage" type="button" class="button neutral">Previous</button>
          <span id="dirFilePageInfo" class="muted pager-info" hidden>Page <input id="dirFilePageInput" type="number" min="1" max="1" inputmode="numeric" aria-label="Page" value="1" disabled> of <span id="dirFilePageTotal">1</span></span>
          <button id="dirFileNextPage" type="button" class="button neutral">Next</button>
        </div>
      </section>
    </main>
    <script>
      (function () {
        var headerDirectory = document.querySelector('#headerDirectory')
        var drop = document.querySelector('#drop')
        var dropHint = document.querySelector('#dropHint')
        var dropTarget = document.querySelector('#dropTarget')
        var input = document.querySelector('#file')
        var folderInput = document.querySelector('#folder')
        var zipChooser = document.querySelector('#zipChooser')
        var zipChooserInfo = document.querySelector('#zipChooserInfo')
        var zipChooserNameRow = document.querySelector('#zipChooserNameRow')
        var zipChooserName = document.querySelector('#zipChooserName')
        var zipChooserDestination = document.querySelector('#zipChooserDestination')
        var zipChooserShare = document.querySelector('#zipChooserShare')
        var zipChooserUnpack = document.querySelector('#zipChooserUnpack')
        var zipChooserCancel = document.querySelector('#zipChooserCancel')
        var progress = document.querySelector('#progress')
        var links = document.querySelector('#links')
        var tbody = document.querySelector('#files')
        var filter = document.querySelector('#filter')
        var filterCount = document.querySelector('#filterCount')
        var prevPageBtn = document.querySelector('#prevPage')
        var nextPageBtn = document.querySelector('#nextPage')
        var pageSizeSelect = document.querySelector('#pageSize')
        var pageInfo = document.querySelector('#pageInfo')
        var pageInput = document.querySelector('#pageInput')
        var pageTotal = document.querySelector('#pageTotal')
        var dirFilter = document.querySelector('#dirFilter')
        var dirFilterCount = document.querySelector('#dirFilterCount')
        var dirPageSizeSelect = document.querySelector('#dirPageSize')
        var dirPrevPageBtn = document.querySelector('#prevDirPage')
        var dirNextPageBtn = document.querySelector('#nextDirPage')
        var dirPageInfo = document.querySelector('#dirPageInfo')
        var dirPageInput = document.querySelector('#dirPageInput')
        var dirPageTotal = document.querySelector('#dirPageTotal')
        var keyBox = document.querySelector('#keyBox')
        var keyValue = document.querySelector('#adminKeyValue')
        var revealKey = document.querySelector('#revealKey')
        var copyKey = document.querySelector('#copyKey')
        var dirTitle = document.querySelector('#dirTitle')
        var dirSlug = document.querySelector('#dirSlug')
        var createDirBtn = document.querySelector('#createDir')
        var dirError = document.querySelector('#dirError')
        var directoriesList = document.querySelector('#directories')
        var uploadTarget = document.querySelector('#uploadTarget')
        var uploadTargetLabel = document.querySelector('#uploadTargetLabel')
        var uploadDirectory = ''
        var uploadDirectoryTitle = ''
        var uploadDirectoryShareUrl = ''
        var ADMIN_DROP_HINT = 'Drop files, a folder or a .zip'
        var adminHome = document.querySelector('#adminHome')
        var directoryView = document.querySelector('#directoryView')
        var directoryHeading = document.querySelector('#directoryHeading')
        var directoryLinks = document.querySelector('#directoryLinks')
        var directoryFiles = document.querySelector('#directoryFiles')
        var dirFileFilter = document.querySelector('#dirFileFilter')
        var dirFileFilterCount = document.querySelector('#dirFileFilterCount')
        var dirFilePageSizeSelect = document.querySelector('#dirFilePageSize')
        var dirFilePrevPageBtn = document.querySelector('#dirFilePrevPage')
        var dirFileNextPageBtn = document.querySelector('#dirFileNextPage')
        var dirFilePageInfo = document.querySelector('#dirFilePageInfo')
        var dirFilePageInput = document.querySelector('#dirFilePageInput')
        var dirFilePageTotal = document.querySelector('#dirFilePageTotal')
        var recentOpenedTable = document.querySelector('#recentOpenedTable')
        var recentOpenedFilter = document.querySelector('#recentOpenedFilter')
        var recentOpenedCount = document.querySelector('#recentOpenedCount')
        var recentOpenedPageSizeSelect = document.querySelector('#recentOpenedPageSize')
        var recentPrevPageBtn = document.querySelector('#prevRecentOpenedPage')
        var recentNextPageBtn = document.querySelector('#nextRecentOpenedPage')
        var recentPageInfo = document.querySelector('#recentOpenedPageInfo')
        var recentPageInput = document.querySelector('#recentOpenedPageInput')
        var recentPageTotal = document.querySelector('#recentOpenedPageTotal')
        var clearRecentOpenedTab = document.querySelector('#clearRecentOpenedTab')
        var recentOpenedTabError = document.querySelector('#recentOpenedTabError')
        var recentOpenedShowAll = document.querySelector('#recentOpenedShowAll')
        var uploadViewKeyRow = document.querySelector('#uploadViewKeyRow')
        var uploadEditKeyRow = document.querySelector('#uploadEditKeyRow')
        var directories = []
        var dirSlugTouched = false
        var directoryPageMatch = /^\\/admin\\/directories\\/(\\d+)$/.exec(location.pathname)
        var directoryPageId = directoryPageMatch ? Number(directoryPageMatch[1]) : null
        var loadedKey = null
        var revealed = false
        var FILE_PAGE_SIZE_KEY = 'md-live-viewer:admin-page-size'
        var FILE_PAGE_SIZES = [10, 20, 50, 100, 200]
        var FILE_PAGE_SIZE = 10
        function readFilePageSize() {
          try {
            var stored = Number(localStorage.getItem(FILE_PAGE_SIZE_KEY))
            if (FILE_PAGE_SIZES.indexOf(stored) !== -1) return stored
          } catch (error) {}
          return FILE_PAGE_SIZE
        }
        var fileQuery = ''
        var fileOffset = 0
        var fileLimit = readFilePageSize()
        pageSizeSelect.value = String(fileLimit)
        dirPageSizeSelect.value = String(fileLimit)
        dirFilePageSizeSelect.value = String(fileLimit)
        if (recentOpenedPageSizeSelect) recentOpenedPageSizeSelect.value = String(fileLimit)
        var fileTotal = 0
        var fileRequest = 0
        var filterTimer = null
        var dirQuery = ''
        var dirOffset = 0
        var dirLimit = fileLimit
        var dirTotal = 0
        var dirRequest = 0
        var dirFilterTimer = null
        var dirFileQuery = ''
        var dirFileOffset = 0
        var dirFileLimit = fileLimit
        var dirFileTotal = 0
        var dirFileRequest = 0
        var dirFileFilterTimer = null
        var recentQuery = ''
        var recentOffset = 0
        var recentLimit = fileLimit
        var recentTotal = 0
        var recentRequest = 0
        var recentFilterTimer = null
        function paintKey() {
          if (!loadedKey) {
            keyValue.textContent = '\u2022'.repeat(16)
          } else if (revealed) {
            keyValue.textContent = loadedKey
          } else {
            keyValue.textContent = '\u2022'.repeat(Math.min(loadedKey.length, 32))
          }
        }
        if (keyBox) {
          keyBox.addEventListener('toggle', function () {
            if (!keyBox.open || loadedKey) return
            fetch('/api/admin/key')
              .then(function (res) {
                return res.ok ? res.json() : Promise.reject(res.status)
              })
              .then(function (data) {
                loadedKey = data.key
                paintKey()
              })
              .catch(function () {
                keyValue.textContent = 'Could not load the key'
              })
          })
          revealKey.addEventListener('click', function () {
            revealed = !revealed
            revealKey.textContent = revealed ? 'Hide' : 'Reveal'
            paintKey()
          })
          copyKey.addEventListener('click', function () {
            if (!loadedKey) return
            navigator.clipboard.writeText(loadedKey).then(function () {
              copyKey.textContent = 'Copied'
              setTimeout(function () { copyKey.textContent = 'Copy' }, 1500)
            })
          })
        }
        function escapeText(text) {
          return String(text).replace(/[&<>"]/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]
          })
        }
        function formatSize(bytes) {
          var units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
          var value = bytes
          var unit = 0
          while (value >= 1024 && unit < units.length - 1) {
            value /= 1024
            unit++
          }
          var digits = unit === 0 ? 0 : value >= 10 ? 1 : 2
          return value.toFixed(digits) + ' ' + units[unit]
        }
        function formatTime(iso) {
          if (!iso) return '-'
          var date = new Date(iso)
          if (isNaN(date.getTime())) return iso
          function pad(n) { return (n < 10 ? '0' : '') + n }
          return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' +
            pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' +
            pad(date.getMinutes()) + ':' + pad(date.getSeconds())
        }
        function inferSlug(name) {
          return name
            .replace(/\.[^.]+$/, '')
            .toLowerCase()
            .replace(/[^a-z0-9_-]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 64)
        }
        function slugifySlug(name) {
          return name
            .toLowerCase()
            .replace(/[^a-z0-9_-]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 64)
        }
        function formatViewed(item) {
          if (!item.last_viewed_at || !item.view_count) return '-'
          return item.view_count + '\\u00d7 \\u00b7 ' + formatTime(item.last_viewed_at)
        }
        function render(list) {
          if (!list.length) {
            tbody.innerHTML = '<tr><td colspan="6">' +
              (fileQuery ? 'No files match this filter.' : 'No files yet.') +
              '</td></tr>'
            return
          }
          tbody.innerHTML = list
            .map(function (item) {
              var href = '/f/' + encodeURIComponent(item.slug)
              var label = item.filename || item.title || item.slug
              var baseName = item.filename
                ? item.filename.replace(/\.[^.]+$/, '')
                : ''
              var showTitle = item.title && item.title !== baseName
              return '<tr>' +
                '<td><a href="' + href + '" rel="noreferrer">' +
                  escapeText(label) + '</a>' +
                  (showTitle
                    ? '<div class="muted">' + escapeText(item.title) + '</div>'
                    : '') +
                  '</td>' +
                '<td>' + formatSize(item.size) +
                  (item.version_count > 1
                    ? '<div class="muted">' + formatSize(item.total_size) + ' total</div>'
                    : '') +
                  '</td>' +
                '<td>' + item.version + '</td>' +
                '<td title="' + escapeText(item.updated_at) + '">' +
                  escapeText(formatTime(item.updated_at)) + '</td>' +
                '<td title="' + escapeText(item.last_viewed_at || '') + '">' +
                  escapeText(formatViewed(item)) + '</td>' +
                '<td class="actions"><a class="button neutral" href="' + href + '?key=' + encodeURIComponent(item.view_key || '') + '" title="Open with the view key (read-only)">View</a> ' +
                '<a class="button" href="' + href + '?key=' + encodeURIComponent(item.edit_key || '') + '" title="Open with the edit key (write access)">Edit</a> ' +
                '<button class="button danger" data-delete="' + item.id + '">Delete</button></td>' +
                '</tr>'
            })
            .join('')
        }
        function renderPager(options) {
          if (!options.pages) {
            options.info.hidden = true
            options.input.disabled = true
            options.input.value = '1'
            options.input.min = '1'
            options.input.max = '1'
            options.input.setAttribute('aria-label', 'Page')
            options.totalLabel.textContent = '1'
            return
          }
          options.info.hidden = false
          options.input.disabled = false
          options.input.min = '1'
          options.input.max = String(options.pages)
          options.input.value = String(options.page)
          options.input.setAttribute(
            'aria-label',
            'Page number, ' + options.pages + (options.pages === 1 ? ' page' : ' pages') + ' total',
          )
          options.totalLabel.textContent = options.pages.toLocaleString()
        }
        function bindPageInput(options) {
          var input = options.input
          function revert() {
            input.value = String(options.getCurrentPage())
          }
          function commit() {
            if (input.disabled) return
            var raw = input.value.trim()
            var parsed = Number(raw)
            if (!raw || !Number.isFinite(parsed)) {
              revert()
              return
            }
            var pages = options.getPages()
            if (!(pages >= 1)) {
              revert()
              return
            }
            var page = Math.min(pages, Math.max(1, Math.trunc(parsed)))
            input.value = String(page)
            if (page === options.getCurrentPage()) return
            options.jump(page)
          }
          input.addEventListener('keydown', function (event) {
            if (event.key === 'Enter') {
              event.preventDefault()
              commit()
            } else if (event.key === 'Escape') {
              event.preventDefault()
              revert()
            }
          })
          input.addEventListener('blur', commit)
        }
        function renderFileSummary(data) {
          fileLimit = data.limit
          fileTotal = data.total
          var shown = data.files.length
          if (data.total === 0) {
            filterCount.textContent = '0 files'
          } else if (shown === 0) {
            filterCount.textContent = 'showing 0 of ' + data.total.toLocaleString()
          } else {
            var start = data.offset + 1
            var end = data.offset + shown
            filterCount.textContent = 'showing ' +
              start.toLocaleString() + '\\u2013' +
              end.toLocaleString() + ' of ' + data.total.toLocaleString()
          }
          prevPageBtn.disabled = data.offset <= 0
          nextPageBtn.disabled = data.offset + data.limit >= data.total
          var page = data.total === 0 ? 0 : Math.floor(data.offset / data.limit) + 1
          var pages = data.total === 0 ? 0 : Math.ceil(data.total / data.limit)
          renderPager({
            info: pageInfo,
            input: pageInput,
            totalLabel: pageTotal,
            page: page,
            pages: pages,
          })
        }
        function loadFiles(offset) {
          var targetOffset = typeof offset === 'number' ? offset : fileOffset
          var requestId = ++fileRequest
          var params = new URLSearchParams()
          params.set('loose', '1')
          params.set('limit', String(fileLimit))
          params.set('offset', String(targetOffset))
          if (fileQuery) params.set('q', fileQuery)
          return fetch('/api/admin/files?' + params.toString())
            .then(function (response) {
              if (!response.ok) throw new Error('HTTP ' + response.status)
              return response.json()
            })
            .then(function (data) {
              if (requestId !== fileRequest) return
              if (data.files.length === 0 && data.total > 0 && targetOffset > 0) {
                var lastOffset = Math.floor((data.total - 1) / data.limit) * data.limit
                if (lastOffset !== targetOffset) return loadFiles(lastOffset)
              }
              fileOffset = targetOffset
              render(data.files)
              renderFileSummary(data)
            })
        }
        filter.addEventListener('input', function () {
          if (filterTimer) clearTimeout(filterTimer)
          filterTimer = setTimeout(function () {
            filterTimer = null
            fileQuery = filter.value.trim()
            fileOffset = 0
            loadFiles(0).catch(showLoadError)
          }, 250)
        })
        prevPageBtn.addEventListener('click', function () {
          if (fileOffset <= 0) return
          loadFiles(Math.max(0, fileOffset - fileLimit)).catch(showLoadError)
        })
        nextPageBtn.addEventListener('click', function () {
          if (fileOffset + fileLimit >= fileTotal) return
          loadFiles(fileOffset + fileLimit).catch(showLoadError)
        })
        bindPageInput({
          input: pageInput,
          getCurrentPage: function () {
            return Math.floor(fileOffset / fileLimit) + 1
          },
          getPages: function () {
            return Math.ceil(fileTotal / fileLimit)
          },
          jump: function (page) {
            loadFiles((page - 1) * fileLimit).catch(showLoadError)
          },
        })
        function setPageSize(next) {
          if (FILE_PAGE_SIZES.indexOf(next) === -1) return
          fileLimit = next
          dirLimit = next
          dirFileLimit = next
          recentLimit = next
          pageSizeSelect.value = String(next)
          dirPageSizeSelect.value = String(next)
          dirFilePageSizeSelect.value = String(next)
          if (recentOpenedPageSizeSelect) recentOpenedPageSizeSelect.value = String(next)
          try { localStorage.setItem(FILE_PAGE_SIZE_KEY, String(next)) } catch (error) {}
          fileOffset = 0
          dirOffset = 0
          dirFileOffset = 0
          recentOffset = 0
          if (directoryPageId) {
            loadDirectoryFiles(0).catch(showLoadError)
          } else {
            loadFiles(0).catch(showLoadError)
            loadDirectories(0).catch(showLoadError)
            if (recentOpenedTable) loadRecentOpened(0).catch(showRecentOpenedTabError)
          }
        }
        pageSizeSelect.addEventListener('change', function () {
          setPageSize(Number(pageSizeSelect.value))
        })
        dirPageSizeSelect.addEventListener('change', function () {
          setPageSize(Number(dirPageSizeSelect.value))
        })
        dirFilePageSizeSelect.addEventListener('change', function () {
          setPageSize(Number(dirFilePageSizeSelect.value))
        })
        if (recentOpenedPageSizeSelect) {
          recentOpenedPageSizeSelect.addEventListener('change', function () {
            setPageSize(Number(recentOpenedPageSizeSelect.value))
          })
        }
        function renderDirectories(list) {
          if (!list.length) {
            directoriesList.innerHTML = '<li class="muted">' +
              (dirQuery ? 'No matching directories' : 'No directories yet.') +
              '</li>'
            return
          }
          directoriesList.innerHTML = list.map(function (item) {
            var pageUrl = '/admin/directories/' + item.id
            var viewUrl = '/d/' + encodeURIComponent(item.slug) + '?key=' + encodeURIComponent(item.view_key)
            var editUrl = '/d/' + encodeURIComponent(item.slug) + '?key=' + encodeURIComponent(item.edit_key)
            return '<li>' +
              '<span class="grow"><a href="' + pageUrl + '">' +
                '<span class="dir-title">' + escapeText(item.title) + '</span></a> ' +
                '<span class="dir-slug">/' + escapeText(item.slug) + ' \u00b7 ' +
                item.file_count + ' file' + (item.file_count === 1 ? '' : 's') + '</span>' +
                '<span class="dir-viewed" title="' + escapeText(item.last_viewed_at || '') + '"> \u00b7 Viewed: ' +
                escapeText(formatViewed(item)) + '</span></span>' +
              '<span class="dir-actions">' +
              '<a class="button neutral" href="' + escapeText(viewUrl) + '" target="_blank" rel="noreferrer" title="Open with the view key (read-only)">View</a>' +
              '<a class="button" href="' + escapeText(editUrl) + '" target="_blank" rel="noreferrer" title="Open with the edit key (write access)">Edit</a>' +
              '<button type="button" class="button" data-copy="' + escapeText(item.share_url) + '">Copy link</button>' +
              '</span>' +
              '</li>'
          }).join('')
        }
        function renderDirSummary(data) {
          dirLimit = data.limit
          dirTotal = data.total
          var shown = data.directories.length
          if (data.total === 0) {
            dirFilterCount.textContent = '0 directories'
          } else if (shown === 0) {
            dirFilterCount.textContent = 'showing 0 of ' + data.total.toLocaleString()
          } else {
            var start = data.offset + 1
            var end = data.offset + shown
            dirFilterCount.textContent = 'showing ' +
              start.toLocaleString() + '\u2013' +
              end.toLocaleString() + ' of ' + data.total.toLocaleString()
          }
          dirPrevPageBtn.disabled = data.offset <= 0
          dirNextPageBtn.disabled = data.offset + data.limit >= data.total
          var page = data.total === 0 ? 0 : Math.floor(data.offset / data.limit) + 1
          var pages = data.total === 0 ? 0 : Math.ceil(data.total / data.limit)
          renderPager({
            info: dirPageInfo,
            input: dirPageInput,
            totalLabel: dirPageTotal,
            page: page,
            pages: pages,
          })
        }
        function quoteName(value) {
          return '"' + value + '"'
        }

        function populateUploadTarget(list) {
          dropHint.textContent = ADMIN_DROP_HINT
          if (!directoryPageId) {
            uploadDirectory = ''
            uploadDirectoryTitle = ''
            uploadDirectoryShareUrl = ''
            uploadTarget.hidden = true
            uploadTargetLabel.textContent = ''
            dropTarget.hidden = true
            dropTarget.textContent = ''
            return
          }
          var current = null
          for (var i = 0; i < list.length; i++) {
            if (list[i].id === directoryPageId) current = list[i]
          }
          uploadDirectory = current ? current.slug : ''
          uploadDirectoryTitle = current ? current.title || current.slug : ''
          uploadDirectoryShareUrl = current ? current.share_url : ''
          uploadTarget.hidden = !current
          uploadTargetLabel.textContent = current
            ? 'Uploading into ' + current.title + ' (' + current.slug + ')'
            : ''
          dropTarget.hidden = !current
          dropTarget.textContent = current
            ? 'Adds to ' + quoteName(uploadDirectoryTitle)
            : ''
        }
        function renderHeaderDirectory(current) {
          headerDirectory.replaceChildren()
          if (!current) {
            headerDirectory.hidden = true
            return
          }
          var title = (current.title || '').trim()
          headerDirectory.hidden = false
          headerDirectory.append(' / ')
          if (title) {
            headerDirectory.append(title)
            if (current.slug) {
              var slugSpan = document.createElement('span')
              slugSpan.className = 'muted'
              slugSpan.textContent = ' (' + current.slug + ')'
              headerDirectory.append(slugSpan)
            }
          } else {
            headerDirectory.append(current.slug || '')
          }
        }

        function renderDirectoryView() {
          var current = null
          for (var i = 0; i < directories.length; i++) {
            if (directories[i].id === directoryPageId) current = directories[i]
          }
          adminHome.hidden = true
          directoryView.hidden = false
          if (!current) {
            renderHeaderDirectory(null)
            directoryHeading.textContent = 'Directory not found'
            directoryLinks.innerHTML = ''
            directoryFiles.innerHTML = '<tr><td colspan="5">Directory not found.</td></tr>'
            return
          }
          renderHeaderDirectory(current)
          var headingTitle = (current.title || '').trim()
          directoryHeading.replaceChildren()
          if (headingTitle) {
            directoryHeading.append(headingTitle)
            if (current.slug) {
              var headingSlug = document.createElement('span')
              headingSlug.className = 'muted'
              headingSlug.textContent = ' (' + current.slug + ')'
              directoryHeading.append(headingSlug)
            }
          } else {
            directoryHeading.textContent = current.slug
          }
          var editUrl = '/d/' + encodeURIComponent(current.slug) + '?key=' + encodeURIComponent(current.edit_key)
          directoryLinks.innerHTML =
            '<p>Directory link: ' + shareLinkHtml({ share_url: current.share_url }) + '</p>' +
            '<p>Edit link: <a href="' + escapeText(editUrl) + '" target="_blank" rel="noreferrer">' +
              escapeText(editUrl) + '</a> <button type="button" data-copy="' + escapeText(editUrl) + '">Copy</button></p>' +
            (current.file_count > 0
              ? '<p>Archive: <a href="/d/' + encodeURIComponent(current.slug) + '/archive" download="' + escapeText(current.slug) + '.zip">Download .zip</a></p>'
              : '')
        }
        function loadDirectories(offset) {
          var targetOffset = typeof offset === 'number' ? offset : dirOffset
          var requestId = ++dirRequest
          var params = new URLSearchParams()
          params.set('limit', String(dirLimit))
          params.set('offset', String(targetOffset))
          if (dirQuery) params.set('q', dirQuery)
          return fetch('/api/admin/directories?' + params.toString())
            .then(function (response) {
              if (!response.ok) throw new Error('HTTP ' + response.status)
              return response.json()
            })
            .then(function (data) {
              if (requestId !== dirRequest) return
              if (data.directories.length === 0 && data.total > 0 && targetOffset > 0) {
                var lastOffset = Math.floor((data.total - 1) / data.limit) * data.limit
                if (lastOffset !== targetOffset) return loadDirectories(lastOffset)
              }
              dirOffset = targetOffset
              directories = data.directories
              renderDirectories(data.directories)
              renderDirSummary(data)
              populateUploadTarget(data.directories)
              if (directoryPageId) renderDirectoryView()
            })
        }
        function loadDirectoryForPage(id) {
          function fetchPage(offset) {
            return fetch('/api/admin/directories?limit=200&offset=' + offset)
              .then(function (response) {
                if (!response.ok) throw new Error('HTTP ' + response.status)
                return response.json()
              })
              .then(function (data) {
                var current = null
                for (var i = 0; i < data.directories.length; i++) {
                  if (data.directories[i].id === id) current = data.directories[i]
                }
                if (current) return current
                var nextOffset = offset + data.directories.length
                if (data.directories.length === 0 || nextOffset >= data.total) return null
                return fetchPage(nextOffset)
              })
          }
          return fetchPage(0)
        }
        dirFilter.addEventListener('input', function () {
          if (dirFilterTimer) clearTimeout(dirFilterTimer)
          dirFilterTimer = setTimeout(function () {
            dirFilterTimer = null
            dirQuery = dirFilter.value.trim()
            dirOffset = 0
            loadDirectories(0).catch(showLoadError)
          }, 250)
        })
        dirPrevPageBtn.addEventListener('click', function () {
          if (dirOffset <= 0) return
          loadDirectories(Math.max(0, dirOffset - dirLimit)).catch(showLoadError)
        })
        dirNextPageBtn.addEventListener('click', function () {
          if (dirOffset + dirLimit >= dirTotal) return
          loadDirectories(dirOffset + dirLimit).catch(showLoadError)
        })
        bindPageInput({
          input: dirPageInput,
          getCurrentPage: function () {
            return Math.floor(dirOffset / dirLimit) + 1
          },
          getPages: function () {
            return Math.ceil(dirTotal / dirLimit)
          },
          jump: function (page) {
            loadDirectories((page - 1) * dirLimit).catch(showLoadError)
          },
        })
        function renderDirectoryFiles(list) {
          if (!list.length) {
            directoryFiles.innerHTML = '<tr><td colspan="5">' +
              (dirFileQuery ? 'No files match this filter.' : 'No files yet.') +
              '</td></tr>'
            return
          }
          var current = null
          for (var i = 0; i < directories.length; i++) {
            if (directories[i].id === directoryPageId) current = directories[i]
          }
          directoryFiles.innerHTML = list.map(function (item) {
            var href = '/d/' + encodeURIComponent(item.directory_slug) + '/' + encodeURIComponent(item.slug)
            var label = item.filename || item.title || item.slug
            var baseName = item.filename ? item.filename.replace(/\.[^.]+$/, '') : ''
            var showTitle = item.title && item.title !== baseName
            var viewUrl = current ? href + '?key=' + encodeURIComponent(current.view_key) : href
            var editUrl = current ? href + '?key=' + encodeURIComponent(current.edit_key) : href
            return '<tr>' +
              '<td><a href="' + escapeText(href) + '" rel="noreferrer">' +
                escapeText(label) + '</a>' +
                (showTitle ? '<div class="muted">' + escapeText(item.title) + '</div>' : '') +
                '</td>' +
              '<td>' + formatSize(item.size) + '</td>' +
              '<td>' + item.version + '</td>' +
              '<td title="' + escapeText(item.updated_at) + '">' +
                escapeText(formatTime(item.updated_at)) + '</td>' +
              '<td class="actions"><a class="button neutral" href="' + escapeText(viewUrl) + '" title="Open with the view key (read-only)">View</a> ' +
              '<a class="button" href="' + escapeText(editUrl) + '" title="Open with the edit key (write access)">Edit</a> ' +
              '<button class="button danger" data-delete="' + item.id + '">Delete</button></td>' +
              '</tr>'
          }).join('')
        }
        function renderDirectoryFileSummary(data) {
          dirFileLimit = data.limit
          dirFileTotal = data.total
          var shown = data.files.length
          if (data.total === 0) {
            dirFileFilterCount.textContent = '0 files'
          } else if (shown === 0) {
            dirFileFilterCount.textContent = 'showing 0 of ' + data.total.toLocaleString()
          } else {
            var start = data.offset + 1
            var end = data.offset + shown
            dirFileFilterCount.textContent = 'showing ' +
              start.toLocaleString() + '\u2013' +
              end.toLocaleString() + ' of ' + data.total.toLocaleString()
          }
          dirFilePrevPageBtn.disabled = data.offset <= 0
          dirFileNextPageBtn.disabled = data.offset + data.limit >= data.total
          var page = data.total === 0 ? 0 : Math.floor(data.offset / data.limit) + 1
          var pages = data.total === 0 ? 0 : Math.ceil(data.total / data.limit)
          renderPager({
            info: dirFilePageInfo,
            input: dirFilePageInput,
            totalLabel: dirFilePageTotal,
            page: page,
            pages: pages,
          })
        }
        function loadDirectoryFiles(offset) {
          var targetOffset = typeof offset === 'number' ? offset : dirFileOffset
          var requestId = ++dirFileRequest
          var params = new URLSearchParams()
          params.set('directory_id', String(directoryPageId))
          params.set('limit', String(dirFileLimit))
          params.set('offset', String(targetOffset))
          if (dirFileQuery) params.set('q', dirFileQuery)
          return fetch('/api/admin/files?' + params.toString())
            .then(function (response) {
              if (!response.ok) throw new Error('HTTP ' + response.status)
              return response.json()
            })
            .then(function (data) {
              if (requestId !== dirFileRequest) return
              if (data.files.length === 0 && data.total > 0 && targetOffset > 0) {
                var lastOffset = Math.floor((data.total - 1) / data.limit) * data.limit
                if (lastOffset !== targetOffset) return loadDirectoryFiles(lastOffset)
              }
              dirFileOffset = targetOffset
              renderDirectoryFiles(data.files)
              renderDirectoryFileSummary(data)
            })
        }
        dirFileFilter.addEventListener('input', function () {
          if (dirFileFilterTimer) clearTimeout(dirFileFilterTimer)
          dirFileFilterTimer = setTimeout(function () {
            dirFileFilterTimer = null
            dirFileQuery = dirFileFilter.value.trim()
            dirFileOffset = 0
            loadDirectoryFiles(0).catch(showLoadError)
          }, 250)
        })
        dirFilePrevPageBtn.addEventListener('click', function () {
          if (dirFileOffset <= 0) return
          loadDirectoryFiles(Math.max(0, dirFileOffset - dirFileLimit)).catch(showLoadError)
        })
        dirFileNextPageBtn.addEventListener('click', function () {
          if (dirFileOffset + dirFileLimit >= dirFileTotal) return
          loadDirectoryFiles(dirFileOffset + dirFileLimit).catch(showLoadError)
        })
        bindPageInput({
          input: dirFilePageInput,
          getCurrentPage: function () {
            return Math.floor(dirFileOffset / dirFileLimit) + 1
          },
          getPages: function () {
            return Math.ceil(dirFileTotal / dirFileLimit)
          },
          jump: function (page) {
            loadDirectoryFiles((page - 1) * dirFileLimit).catch(showLoadError)
          },
        })
        function showRecentOpenedTabError(error) {
          if (!recentOpenedTabError) return
          recentOpenedTabError.textContent = error
            ? 'Could not load recently opened links: ' + (error.message || error)
            : ''
          recentOpenedTabError.hidden = !error
        }
        function renderRecentOpened(list) {
          if (!recentOpenedTable) return
          if (!list.length) {
            recentOpenedTable.innerHTML = '<tr><td colspan="4">' +
              (recentQuery ? 'No links match this filter.' : 'Nothing opened yet.') +
              '</td></tr>'
            return
          }
          recentOpenedTable.innerHTML = list.map(function (item) {
            var badge = item.kind === 'directory'
              ? 'DIR'
              : item.kind === 'member'
                ? 'MEMBER'
                : 'FILE'
            return '<tr>' +
              '<td><span class="overview-badge">' + badge + '</span></td>' +
              '<td><a href="' + escapeText(item.url) + '" rel="noreferrer">' +
                escapeText(item.name) + '</a></td>' +
              '<td title="' + escapeText(item.opened_at) + '">' +
                escapeText(formatTime(item.opened_at)) + '</td>' +
              '<td class="actions"><button type="button" class="button danger recent-remove" data-remove-opened-row="' + item.id + '">Remove</button></td>' +
              '</tr>'
          }).join('')
        }
        function renderRecentOpenedSummary(data) {
          recentLimit = data.limit
          recentTotal = data.total
          var shown = data.entries.length
          if (data.total === 0) {
            recentOpenedCount.textContent = '0'
          } else if (shown === 0) {
            recentOpenedCount.textContent = 'showing 0 of ' + data.total.toLocaleString()
          } else {
            var start = data.offset + 1
            var end = data.offset + shown
            recentOpenedCount.textContent = 'showing ' +
              start.toLocaleString() + '\u2013' +
              end.toLocaleString() + ' of ' + data.total.toLocaleString()
          }
          if (clearRecentOpenedTab) clearRecentOpenedTab.disabled = data.total === 0
          recentPrevPageBtn.disabled = data.offset <= 0
          recentNextPageBtn.disabled = data.offset + data.limit >= data.total
          var page = data.total === 0 ? 0 : Math.floor(data.offset / data.limit) + 1
          var pages = data.total === 0 ? 0 : Math.ceil(data.total / data.limit)
          renderPager({
            info: recentPageInfo,
            input: recentPageInput,
            totalLabel: recentPageTotal,
            page: page,
            pages: pages,
          })
        }
        function loadRecentOpened(offset) {
          if (!recentOpenedTable) return Promise.resolve()
          var targetOffset = typeof offset === 'number' ? offset : recentOffset
          var requestId = ++recentRequest
          var params = new URLSearchParams()
          params.set('limit', String(recentLimit))
          params.set('offset', String(targetOffset))
          if (recentQuery) params.set('q', recentQuery)
          return fetch('/api/admin/opened-recent?' + params.toString())
            .then(function (response) {
              return response.json().then(function (data) {
                if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status))
                return data
              })
            })
            .then(function (data) {
              if (requestId !== recentRequest) return
              if (data.entries.length === 0 && data.total > 0 && targetOffset > 0) {
                var lastOffset = Math.floor((data.total - 1) / data.limit) * data.limit
                if (lastOffset !== targetOffset) return loadRecentOpened(lastOffset)
              }
              recentOffset = targetOffset
              renderRecentOpened(data.entries)
              renderRecentOpenedSummary(data)
              showRecentOpenedTabError(null)
            })
        }
        function removeRecentOpenedRow(id) {
          showRecentOpenedTabError(null)
          return fetch('/api/admin/opened-recent/' + encodeURIComponent(id), {
            method: 'DELETE',
          })
            .then(function (response) {
              if (response.ok) return
              return response.json()
                .catch(function () { return {} })
                .then(function (data) {
                  throw new Error(data.error || ('HTTP ' + response.status))
                })
            })
            .then(function () {
              return Promise.all([loadRecentOpened(recentOffset), loadStats()])
            })
            .catch(function (error) {
              showRecentOpenedTabError(error)
            })
        }
        function clearRecentOpenedTabAll() {
          showRecentOpenedTabError(null)
          return fetch('/api/admin/opened-recent', {
            method: 'DELETE',
          })
            .then(function (response) {
              if (response.ok) return
              return response.json()
                .catch(function () { return {} })
                .then(function (data) {
                  throw new Error(data.error || ('HTTP ' + response.status))
                })
            })
            .then(function () {
              return Promise.all([loadRecentOpened(0), loadStats()])
            })
            .catch(function (error) {
              showRecentOpenedTabError(error)
            })
        }
        if (recentOpenedFilter) {
          recentOpenedFilter.addEventListener('input', function () {
            if (recentFilterTimer) clearTimeout(recentFilterTimer)
            recentFilterTimer = setTimeout(function () {
              recentFilterTimer = null
              recentQuery = recentOpenedFilter.value.trim()
              recentOffset = 0
              loadRecentOpened(0).catch(showRecentOpenedTabError)
            }, 250)
          })
        }
        if (recentPrevPageBtn) {
          recentPrevPageBtn.addEventListener('click', function () {
            if (recentOffset <= 0) return
            loadRecentOpened(Math.max(0, recentOffset - recentLimit)).catch(showRecentOpenedTabError)
          })
        }
        if (recentNextPageBtn) {
          recentNextPageBtn.addEventListener('click', function () {
            if (recentOffset + recentLimit >= recentTotal) return
            loadRecentOpened(recentOffset + recentLimit).catch(showRecentOpenedTabError)
          })
        }
        if (recentPageInput) {
          bindPageInput({
            input: recentPageInput,
            getCurrentPage: function () {
              return Math.floor(recentOffset / recentLimit) + 1
            },
            getPages: function () {
              return Math.ceil(recentTotal / recentLimit)
            },
            jump: function (page) {
              loadRecentOpened((page - 1) * recentLimit).catch(showRecentOpenedTabError)
            },
          })
        }
        if (clearRecentOpenedTab) {
          clearRecentOpenedTab.addEventListener('click', clearRecentOpenedTabAll)
        }
        if (recentOpenedTable) {
          recentOpenedTable.addEventListener('click', function (event) {
            var button = event.target.closest('[data-remove-opened-row]')
            if (!button) return
            removeRecentOpenedRow(button.getAttribute('data-remove-opened-row'))
          })
        }
        function load() {
          if (directoryPageId) {
            return loadDirectoryForPage(directoryPageId).then(function (current) {
              directories = current ? [current] : []
              populateUploadTarget(directories)
              renderDirectoryView()
              return loadDirectoryFiles()
            })
          }
          return loadDirectories(dirOffset)
            .then(function () {
              return loadFiles(fileOffset)
            })
            .then(function () {
              if (recentOpenedTable) {
                return loadRecentOpened(recentOffset).catch(showRecentOpenedTabError)
              }
            })
            .then(function () {
              return loadStats()
            })
        }
        dirTitle.addEventListener('input', function () {
          if (!dirSlugTouched) dirSlug.value = slugifySlug(dirTitle.value)
        })
        dirSlug.addEventListener('input', function () { dirSlugTouched = true })
        createDirBtn.addEventListener('click', function () {
          var title = dirTitle.value.trim()
          if (!title) {
            dirError.textContent = 'Name is required'
            return
          }
          dirError.textContent = ''
          var payload = { title: title }
          var slug = dirSlug.value.trim()
          if (slug) payload.slug = slug
          fetch('/api/admin/directories', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          })
            .then(function (response) {
              return response.json().then(function (data) {
                if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status))
                return data
              })
            })
            .then(function (result) {
              dirTitle.value = ''
              dirSlug.value = ''
              dirSlugTouched = false
              links.innerHTML =
                '<p>Directory link: ' + shareLinkHtml(result) + '</p>' +
                '<p>Admin page: ' + pageLinkHtml({ url: '/admin/directories/' + result.id }) + '</p>'
              load().catch(showLoadError)
            })
            .catch(function (error) {
              dirError.textContent = error.message
            })
        })
        var pending = null
        var panel = document.querySelector('#uploadPanel')
        var uploadName = document.querySelector('#uploadName')
        var uploadSize = document.querySelector('#uploadSize')
        var uploadTitle = document.querySelector('#uploadTitle')
        var uploadSlug = document.querySelector('#uploadSlug')
        var uploadViewKey = document.querySelector('#uploadViewKey')
        var uploadEditKey = document.querySelector('#uploadEditKey')

        function chooseFile(file) {
          pending = file
          panel.hidden = false
          uploadName.textContent = file.name
          uploadSize.textContent = formatSize(file.size)
          uploadTitle.value = ''
          uploadSlug.value = inferSlug(file.name)
          uploadViewKey.value = ''
          uploadEditKey.value = ''
          uploadTitle.focus()
          var directory = uploadDirectory
          uploadViewKeyRow.hidden = Boolean(directory)
          uploadEditKeyRow.hidden = Boolean(directory)
        }

        function shareLinkHtml(result) {
          return '<a href="' + escapeText(result.share_url) + '" target="_blank" rel="noreferrer">' +
            escapeText(result.share_url) + '</a> ' +
            '<button type="button" data-copy="' + escapeText(result.share_url) + '">Copy</button>'
        }

        function pageLinkHtml(result) {
          return '<a href="' + escapeText(result.url) + '" target="_blank" rel="noreferrer">' +
            escapeText(result.url) + '</a> ' +
            '<button type="button" data-copy="' + escapeText(result.url) + '">Copy</button>'
        }

        function failureText(xhr) {
          var reason = ''
          try {
            var body = JSON.parse(xhr.responseText)
            if (body && body.error) reason = String(body.error)
          } catch (error) {
            reason = String(xhr.responseText || '').slice(0, 200)
          }
          return xhr.status + ' ' + (reason || xhr.statusText || 'upload failed')
        }

        // One request, reported through callbacks so the single-file panel and
        // the multi-file queue share it.
        function sendUpload(file, meta, handlers) {
          var sourceName = meta.filename || file.name
          var xhr = new XMLHttpRequest()
          xhr.open('POST', '/api/admin/files')
          xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream')
          xhr.setRequestHeader('X-Filename', encodeURIComponent(sourceName))
          if (meta.title) xhr.setRequestHeader('X-Title', encodeURIComponent(meta.title))
          // An untouched slug means "infer from the filename", which also lets the
          // server add -2, -3 on a collision. A typed slug is sent as-is.
          var slug = meta.slug && meta.slug !== inferSlug(sourceName) ? meta.slug : ''
          if (slug) xhr.setRequestHeader('X-Slug', encodeURIComponent(slug))
          if (meta.directory) {
            // A directory member shares the directory's keys; there is no
            // per-file key to send.
            xhr.setRequestHeader('X-Directory', encodeURIComponent(meta.directory))
          } else {
            if (meta.view_key) xhr.setRequestHeader('X-View-Key', encodeURIComponent(meta.view_key))
            if (meta.edit_key) xhr.setRequestHeader('X-Edit-Key', encodeURIComponent(meta.edit_key))
          }
          xhr.upload.onprogress = function (event) {
            if (event.lengthComputable && event.total > 0) {
              handlers.onProgress(Math.round(event.loaded / event.total * 100))
            }
          }
          xhr.onload = function () {
            if (xhr.status !== 201) {
              handlers.onResult({ error: failureText(xhr) })
              return
            }
            var result
            try {
              result = JSON.parse(xhr.responseText)
            } catch (error) {
              handlers.onResult({ error: xhr.status + ' unreadable response' })
              return
            }
            handlers.onResult({ result: result })
          }
          xhr.onerror = function () {
            handlers.onResult({ error: 'network error' })
          }
          try {
            xhr.send(file)
          } catch (error) {
            handlers.onResult({ error: 'could not start the upload' })
          }
        }

        function clearLinks() {
          links.replaceChildren()
        }

        function addMessage(text, isError) {
          var paragraph = document.createElement('p')
          if (isError) paragraph.className = 'error'
          paragraph.textContent = text
          links.append(paragraph)
          return paragraph
        }

        function addLinkLine(prefix, href, label) {
          var paragraph = document.createElement('p')
          paragraph.append(prefix)
          var anchor = document.createElement('a')
          anchor.href = href
          anchor.target = '_blank'
          anchor.rel = 'noreferrer'
          anchor.textContent = label || href
          paragraph.append(anchor)
          var copy = document.createElement('button')
          copy.type = 'button'
          copy.className = 'button neutral'
          copy.dataset.copy = href
          copy.textContent = 'Copy'
          paragraph.append(' ', copy)
          links.append(paragraph)
          return paragraph
        }

        function addResultLine(text, href) {
          var paragraph = document.createElement('p')
          paragraph.className = 'result-line'
          paragraph.append(text + ' · ')
          var anchor = document.createElement('a')
          anchor.href = href
          anchor.target = '_blank'
          anchor.rel = 'noreferrer'
          anchor.textContent = 'View'
          paragraph.append(anchor)
          links.append(paragraph)
          return paragraph
        }

        function uploadPending() {
          if (!pending) return
          var directory = uploadDirectory
          sendUpload(pending, {
            directory: directory,
            title: uploadTitle.value.trim(),
            slug: uploadSlug.value.trim(),
            view_key: directory ? '' : uploadViewKey.value.trim(),
            edit_key: directory ? '' : uploadEditKey.value.trim(),
          }, {
            onProgress: function (percent) {
              progress.textContent = percent + '%'
            },
            onResult: function (outcome) {
              progress.textContent = ''
              if (outcome.error) {
                alert('Upload failed: ' + outcome.error)
                return
              }
              var result = outcome.result
              panel.hidden = true
              pending = null
              input.value = ''
              links.innerHTML =
                '<p>Share link: ' + shareLinkHtml(result) + '</p>' +
                '<p>Page (admin): ' + pageLinkHtml(result) + '</p>'
              load()
            },
          })
        }

        function isZipFile(file) {
          if (!file) return false
          if (/\\.zip$/i.test(String(file.name || ''))) return true
          var type = String(file.type || '').toLowerCase()
          return type === 'application/zip' ||
            type === 'application/x-zip-compressed' ||
            type === 'application/x-zip'
        }

        function readZipSlice(file, start, end) {
          return file.slice(start, end).arrayBuffer().then(function (buffer) {
            return new Uint8Array(buffer)
          })
        }

        function readZipU16(bytes, offset) {
          return bytes[offset] | (bytes[offset + 1] << 8)
        }

        function readZipU32(bytes, offset) {
          return (bytes[offset] |
            (bytes[offset + 1] << 8) |
            (bytes[offset + 2] << 16) |
            (bytes[offset + 3] << 24)) >>> 0
        }

        async function countZipFiles(file) {
          try {
            if (file.size < 22) return null
            var tailLength = Math.min(file.size, 65557)
            var tailStart = file.size - tailLength
            var tail = await readZipSlice(file, tailStart, file.size)
            var eocd = -1
            for (var index = tail.length - 22; index >= 0; index--) {
              if (tail[index] === 0x50 && tail[index + 1] === 0x4b &&
                  tail[index + 2] === 0x05 && tail[index + 3] === 0x06) {
                var commentLength = readZipU16(tail, index + 20)
                if (index + 22 + commentLength === tail.length) {
                  eocd = index
                  break
                }
              }
            }
            if (eocd === -1) return null
            var total = readZipU16(tail, eocd + 10)
            var centralSize = readZipU32(tail, eocd + 12)
            var centralOffset = readZipU32(tail, eocd + 16)
            if (total === 0xffff || centralSize === 0xffffffff ||
                centralOffset === 0xffffffff) return null
            if (centralSize === 0) return 0
            if (centralOffset + centralSize > file.size) return null
            var central = await readZipSlice(
              file,
              centralOffset,
              centralOffset + centralSize,
            )
            var decoder = new TextDecoder()
            var cursor = 0
            var count = 0
            for (var entryIndex = 0; entryIndex < total; entryIndex++) {
              if (cursor + 46 > central.length) return null
              if (central[cursor] !== 0x50 || central[cursor + 1] !== 0x4b ||
                  central[cursor + 2] !== 0x01 || central[cursor + 3] !== 0x02) {
                return null
              }
              var nameLength = readZipU16(central, cursor + 28)
              var extraLength = readZipU16(central, cursor + 30)
              var recordCommentLength = readZipU16(central, cursor + 32)
              var nameStart = cursor + 46
              if (nameStart + nameLength > central.length) return null
              var name = decoder.decode(
                central.subarray(nameStart, nameStart + nameLength),
              )
              if (!name.endsWith('/')) count++
              cursor = nameStart + nameLength + extraLength +
                recordCommentLength
            }
            return count
          } catch (error) {
            return null
          }
        }

        function chooseZip(file) {
          return countZipFiles(file).then(function (count) {
            return new Promise(function (resolve) {
              var detail = count === null
                ? formatSize(file.size)
                : count + ' file' + (count === 1 ? '' : 's') + ', ' +
                  formatSize(file.size)
              var inDirectory = Boolean(uploadDirectory)
              zipChooserInfo.textContent = file.name + ' · ' + detail
              if (inDirectory) {
                zipChooserNameRow.hidden = true
                zipChooserDestination.hidden = false
                zipChooserDestination.textContent =
                  'Adds to ' + quoteName(uploadDirectoryTitle) +
                  ' (' + uploadDirectory + ')'
                zipChooserUnpack.textContent = count === null
                  ? 'Add files to ' + quoteName(uploadDirectoryTitle)
                  : 'Add ' + count + ' file' +
                    (count === 1 ? '' : 's') + ' to ' +
                    quoteName(uploadDirectoryTitle)
                zipChooserShare.title =
                  'Share the zip as a member of ' +
                  quoteName(uploadDirectoryTitle)
              } else {
                zipChooserNameRow.hidden = false
                zipChooserDestination.hidden = true
                zipChooserDestination.textContent = ''
                zipChooserName.value = zipFolderName(file.name)
                zipChooserUnpack.textContent = 'Unpack into a new folder'
                zipChooserShare.title = 'Share the zip as a download'
              }
              zipChooser.hidden = false
              function finish(choice) {
                var name = zipChooserName.value.trim()
                if (choice === 'unpack' && !inDirectory && !name) {
                  zipChooserName.focus()
                  return
                }
                zipChooser.hidden = true
                zipChooserInfo.textContent = ''
                zipChooserDestination.textContent = ''
                zipChooserName.value = ''
                zipChooserNameRow.hidden = true
                zipChooserDestination.hidden = true
                zipChooserShare.onclick = null
                zipChooserShare.title = ''
                zipChooserUnpack.onclick = null
                zipChooserCancel.onclick = null
                input.value = ''
                resolve({
                  choice: choice,
                  name: !inDirectory && name ? name : zipFolderName(file.name),
                })
              }
              zipChooserShare.onclick = function () { finish('share') }
              zipChooserUnpack.onclick = function () { finish('unpack') }
              zipChooserCancel.onclick = function () { finish('cancel') }
            })
          })
        }

        function zipFolderName(name) {
          var value = String(name || '')
          var stem = value.replace(/\\.zip$/i, '').trim()
          return stem || value || 'import'
        }

        function sendImport(file, target, handlers) {
          var xhr = new XMLHttpRequest()
          xhr.open('POST', '/api/admin/directories/import')
          xhr.setRequestHeader('Content-Type', 'application/zip')
          if (target.directory) {
            xhr.setRequestHeader('X-Directory', encodeURIComponent(target.directory))
          } else {
            xhr.setRequestHeader('X-Name', encodeURIComponent(target.name))
          }
          xhr.upload.onprogress = function (event) {
            if (event.lengthComputable && event.total > 0) {
              handlers.onProgress(Math.round(event.loaded / event.total * 100))
            }
          }
          xhr.onload = function () {
            if (xhr.status !== 201) {
              handlers.onResult({ error: failureText(xhr) })
              return
            }
            var result
            try {
              result = JSON.parse(xhr.responseText)
            } catch (error) {
              handlers.onResult({ error: xhr.status + ' unreadable response' })
              return
            }
            handlers.onResult({ result: result })
          }
          xhr.onerror = function () {
            handlers.onResult({ error: 'network error' })
          }
          try {
            xhr.send(file)
          } catch (error) {
            handlers.onResult({ error: 'could not start the import' })
          }
        }

        function unpackZip(file, keepLinks, newName) {
          return new Promise(function (resolve) {
            var intoDirectory = Boolean(uploadDirectory)
            var targetTitle = uploadDirectoryTitle
            var folderName = newName || zipFolderName(file.name)
            var target = intoDirectory
              ? { directory: uploadDirectory }
              : { name: folderName }
            var label = intoDirectory
              ? 'Adding ' + file.name + ' to ' + quoteName(targetTitle)
              : 'Unpacking ' + file.name + ' into ' + quoteName(folderName)
            progress.textContent = label
            sendImport(file, target, {
              onProgress: function (percent) {
                progress.textContent = label + ' — ' + percent + '%'
              },
              onResult: function (outcome) {
                progress.textContent = ''
                if (outcome.error) {
                  addMessage(file.name + ' failed (' + outcome.error + ')', true)
                  resolve()
                  return
                }
                var result = outcome.result
                if (!keepLinks) clearLinks()
                var title = result.directory.title || targetTitle || folderName
                var count = result.files.length
                var fileWord = count === 1 ? 'file' : 'files'
                if (intoDirectory) {
                  addResultLine(
                    'Added ' + count + ' ' + fileWord + ' to ' +
                      quoteName(title),
                    result.directory.share_url,
                  )
                } else {
                  addResultLine(
                    'Created ' + quoteName(title) + ' (' + count + ' ' +
                      fileWord + ')',
                    result.directory.share_url,
                  )
                }
                var list = document.createElement('ul')
                for (var index = 0; index < result.files.length; index++) {
                  var entry = result.files[index]
                  var item = document.createElement('li')
                  item.textContent = entry.filename + ' -> ' + entry.slug +
                    ' (' + formatSize(entry.size) + ', ' + entry.viewer + ')'
                  list.append(item)
                }
                links.append(list)
                for (var j = 0; j < result.skipped.length; j++) {
                  addMessage('Skipped ' + result.skipped[j])
                }
                load().catch(showLoadError)
                resolve()
              },
            })
          })
        }

        function isJunkFolderPath(relativePath) {
          var parts = relativePath.split('/')
          for (var index = 0; index < parts.length; index++) {
            if (parts[index] === '__MACOSX') return true
          }
          return parts[parts.length - 1] === '.DS_Store'
        }

        function readAllDirectoryEntries(reader) {
          return new Promise(function (resolve, reject) {
            var all = []
            function readNext() {
              reader.readEntries(function (batch) {
                if (!batch.length) {
                  resolve(all)
                  return
                }
                for (var index = 0; index < batch.length; index++) {
                  all.push(batch[index])
                }
                readNext()
              }, reject)
            }
            readNext()
          })
        }

        function fileFromEntry(entry) {
          return new Promise(function (resolve, reject) {
            entry.file(resolve, reject)
          })
        }

        async function walkDirectoryEntry(directoryEntry, basePath, result) {
          var reader = directoryEntry.createReader()
          var children = await readAllDirectoryEntries(reader)
          for (var index = 0; index < children.length; index++) {
            var child = children[index]
            var childPath = basePath ? basePath + '/' + child.name : child.name
            if (child.isDirectory) {
              if (child.name === '__MACOSX') {
                result.skipped.push(childPath + '/')
                continue
              }
              try {
                await walkDirectoryEntry(child, childPath, result)
              } catch (error) {
                result.errors.push({
                  path: childPath,
                  message: String(error && error.message || error),
                })
              }
              continue
            }
            if (!child.isFile) continue
            if (child.name === '.DS_Store') {
              result.skipped.push(childPath)
              continue
            }
            try {
              var file = await fileFromEntry(child)
              result.files.push({ file: file, path: childPath })
            } catch (error) {
              result.errors.push({
                path: childPath,
                message: String(error && error.message || error),
              })
            }
          }
        }

        function createDirectoryForImport(name) {
          return fetch('/api/admin/directories', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: name }),
          }).then(function (response) {
            return response.json().then(function (data) {
              if (!response.ok) {
                throw new Error(data.error || ('HTTP ' + response.status))
              }
              return data
            })
          })
        }

        function currentUploadTarget() {
          if (!uploadDirectory) return null
          return {
            slug: uploadDirectory,
            title: uploadDirectoryTitle,
            share_url: uploadDirectoryShareUrl,
          }
        }

        async function uploadFolder(
          folderName,
          files,
          skipped,
          errors,
          targetDirectory,
        ) {
          if (!files.length) {
            addMessage(
              'Folder "' + folderName +
              '" is empty (or contains only ignored files) — nothing ' +
              (targetDirectory
                ? 'added to ' +
                  quoteName(targetDirectory.title || targetDirectory.slug)
                : 'imported') + '.',
              true,
            )
            for (var e = 0; e < errors.length; e++) {
              addMessage(
                'Could not read ' + errors[e].path + ' (' + errors[e].message + ')',
                true,
              )
            }
            for (var s = 0; s < skipped.length; s++) {
              addMessage('Skipped ' + skipped[s])
            }
            return
          }
          var directory = targetDirectory
          if (!directory) {
            progress.textContent = 'Creating folder "' + folderName + '"...'
            try {
              directory = await createDirectoryForImport(folderName)
            } catch (error) {
              progress.textContent = ''
              addMessage(
                'Folder "' + folderName + '" failed (' +
                (error && error.message || error) + ')',
                true,
              )
              return
            }
          }
          var total = files.length
          var results = []
          for (var index = 0; index < total; index++) {
            var item = files[index]
            var targetTitle = directory.title || directory.slug
            var label = targetDirectory
              ? 'Adding folder "' + folderName + '" to ' +
                quoteName(targetTitle) + ' — ' + (index + 1) + ' of ' +
                total + ': ' + item.path
              : 'Importing folder "' + folderName + '" — ' +
                (index + 1) + ' of ' + total + ': ' + item.path
            progress.textContent = label
            var outcome = await new Promise(function (resolve) {
              sendUpload(item.file, {
                directory: directory.slug,
                filename: item.path,
              }, {
                onProgress: function (percent) {
                  progress.textContent = label + ' — ' + percent + '%'
                },
                onResult: function (result) {
                  resolve(result)
                },
              })
            })
            results.push({
              name: item.path,
              result: outcome.result,
              error: outcome.error,
            })
          }
          progress.textContent = ''
          var imported = 0
          for (var i = 0; i < results.length; i++) {
            if (!results[i].error) imported++
          }
          var countText =
            imported === total ? String(total) : imported + ' of ' + total
          var fileWord = total === 1 ? 'file' : 'files'
          var title = directory.title || folderName
          if (targetDirectory) {
            addResultLine(
              'Added ' + countText + ' ' + fileWord + ' to ' +
                quoteName(title),
              targetDirectory.share_url || directory.share_url,
            )
          } else {
            addResultLine(
              'Created ' + quoteName(title) + ' (' + countText + ' ' +
                fileWord + ')',
              directory.share_url,
            )
          }
          for (var j = 0; j < results.length; j++) {
            if (results[j].error) {
              addMessage(
                results[j].name + ' failed (' + results[j].error + ')',
                true,
              )
            } else {
              addMessage(
                results[j].name + ' -> /' + directory.slug + '/' +
                results[j].result.slug,
              )
            }
          }
          for (var k = 0; k < skipped.length; k++) {
            addMessage('Skipped ' + skipped[k])
          }
          for (var m = 0; m < errors.length; m++) {
            addMessage(
              'Could not read ' + errors[m].path + ' (' + errors[m].message + ')',
              true,
            )
          }
          await load().catch(showLoadError)
        }

        // Several files: no panel (a shared title makes no sense, and the slug
        // must stay inferred so the server can add -2, -3), and one at a time
        // because each upload is a streamed write of up to --max-upload.
        var batchActive = false
        var chooseBusy = false
        var dropBusy = false
        function uploadBatch(files, keepLinks) {
          var total = files.length
          var results = []
          var directory = uploadDirectory
          batchActive = true
          pending = null
          panel.hidden = true
          if (!keepLinks) links.innerHTML = ''
          return new Promise(function (resolve) {
            function finish() {
              if (keepLinks) {
                for (var index = 0; index < results.length; index++) {
                  var item = results[index]
                  if (item.error) {
                    addMessage(item.name + ' failed (' + item.error + ')', true)
                  } else {
                    addLinkLine(
                      item.name + ': ',
                      item.result.share_url,
                      item.result.share_url,
                    )
                  }
                }
              } else {
                links.innerHTML = results
                  .map(function (item) {
                    if (item.error) {
                      return '<p class="error">' + escapeText(item.name) +
                        ' failed (' + escapeText(item.error) + ')</p>'
                    }
                    return '<p>' + escapeText(item.name) + ': ' +
                      shareLinkHtml(item.result) + '</p>'
                  })
                  .join('')
              }
              progress.textContent = ''
              input.value = ''
              batchActive = false
              load().catch(showLoadError)
              resolve()
            }
            function next(index) {
              if (index >= total) {
                finish()
                return
              }
              var file = files[index]
              var label = 'Uploading ' + (index + 1) + ' of ' + total + ': ' + file.name
              progress.textContent = label
              sendUpload(file, { directory: directory }, {
                onProgress: function (percent) {
                  progress.textContent = label + ' — ' + percent + '%'
                },
                onResult: function (outcome) {
                  results.push({
                    name: file.name,
                    result: outcome.result,
                    error: outcome.error,
                  })
                  next(index + 1)
                },
              })
            }
            next(0)
          })
        }

        async function chooseFiles(files, options) {
          if (!files || !files.length || batchActive || chooseBusy) return
          var list = Array.prototype.slice.call(files)
          var keepLinks = Boolean(options && options.keepLinks)
          chooseBusy = true
          try {
            var shareFiles = []
            var unpackFiles = []
            for (var index = 0; index < list.length; index++) {
              var file = list[index]
              if (isZipFile(file)) {
                var pick = await chooseZip(file)
                if (pick.choice === 'share') shareFiles.push(file)
                else if (pick.choice === 'unpack') {
                  unpackFiles.push({ file: file, name: pick.name })
                }
              } else {
                shareFiles.push(file)
              }
            }
            for (var i = 0; i < unpackFiles.length; i++) {
              await unpackZip(
                unpackFiles[i].file,
                keepLinks,
                unpackFiles[i].name,
              )
            }
            if (!shareFiles.length) return
            if (shareFiles.length === 1 && list.length === 1) {
              chooseFile(shareFiles[0])
              return
            }
            await uploadBatch(shareFiles, keepLinks)
          } finally {
            chooseBusy = false
          }
        }

        function collectDropped(event) {
          var transfer = event.dataTransfer
          var folders = []
          var files = []
          var fileEntries = []
          if (transfer && transfer.items && transfer.items.length) {
            for (var index = 0; index < transfer.items.length; index++) {
              var item = transfer.items[index]
              if (item.kind !== 'file') continue
              var entry = null
              try {
                if (typeof item.webkitGetAsEntry === 'function') {
                  entry = item.webkitGetAsEntry()
                }
              } catch (error) {
                entry = null
              }
              if (entry && entry.isDirectory) {
                folders.push(entry)
                continue
              }
              if (entry && entry.isFile) {
                fileEntries.push(entry)
                continue
              }
              var file = item.getAsFile ? item.getAsFile() : null
              if (file) files.push(file)
            }
          } else if (transfer && transfer.files) {
            for (var fileIndex = 0; fileIndex < transfer.files.length; fileIndex++) {
              files.push(transfer.files[fileIndex])
            }
          }
          return { folders: folders, files: files, fileEntries: fileEntries }
        }

        async function handleDropped(collected) {
          if (dropBusy || chooseBusy || batchActive) return
          if (!collected.folders.length && !collected.files.length &&
              !collected.fileEntries.length) return
          dropBusy = true
          try {
            var hadFolders = collected.folders.length > 0
            if (hadFolders) {
              links.replaceChildren()
              for (var index = 0; index < collected.folders.length; index++) {
                var folderEntry = collected.folders[index]
                var folderName = folderEntry.name || 'folder'
                var walkResult = { files: [], skipped: [], errors: [] }
                try {
                  await walkDirectoryEntry(folderEntry, '', walkResult)
                } catch (error) {
                  walkResult.errors.push({
                    path: folderName,
                    message: String(error && error.message || error),
                  })
                }
                await uploadFolder(
                  folderName,
                  walkResult.files,
                  walkResult.skipped,
                  walkResult.errors,
                  currentUploadTarget(),
                )
              }
            }
            var files = collected.files.slice()
            for (var entryIndex = 0; entryIndex < collected.fileEntries.length; entryIndex++) {
              try {
                files.push(await fileFromEntry(collected.fileEntries[entryIndex]))
              } catch (error) {
                addMessage(
                  'Could not read dropped file (' +
                  String(error && error.message || error) + ')',
                  true,
                )
              }
            }
            if (files.length) {
              await chooseFiles(files, { keepLinks: hadFolders })
              if (hadFolders) {
                addMessage('Folders were imported before the files in this drop.')
              }
            }
          } finally {
            dropBusy = false
          }
        }

        document.querySelector('#uploadStart').addEventListener('click', uploadPending)
        document.querySelector('#uploadCancel').addEventListener('click', function () {
          pending = null
          panel.hidden = true
          input.value = ''
        })
        drop.addEventListener('dragover', function (event) {
          event.preventDefault()
          drop.classList.add('over')
        })
        drop.addEventListener('dragleave', function () {
          drop.classList.remove('over')
        })
        drop.addEventListener('drop', function (event) {
          event.preventDefault()
          drop.classList.remove('over')
          var collected = collectDropped(event)
          handleDropped(collected).catch(function (error) {
            addMessage(
              'Drop failed (' + (error && error.message || error) + ')',
              true,
            )
          })
        })
        input.addEventListener('change', function () {
          chooseFiles(input.files).catch(function (error) {
            addMessage(
              'Upload failed (' + (error && error.message || error) + ')',
              true,
            )
          })
        })
        folderInput.addEventListener('change', function () {
          var list = Array.prototype.slice.call(folderInput.files || [])
          folderInput.value = ''
          if (!list.length) {
            addMessage('No files were found in the selected folder.', true)
            return
          }
          var files = []
          var skipped = []
          var rootName = ''
          for (var index = 0; index < list.length; index++) {
            var file = list[index]
            var relative = file.webkitRelativePath || file.name
            var parts = relative.split('/')
            if (parts.length > 1) {
              if (!rootName) rootName = parts.shift()
              else parts.shift()
              relative = parts.join('/')
            }
            if (isJunkFolderPath(relative)) {
              skipped.push(relative)
              continue
            }
            files.push({ file: file, path: relative })
          }
          if (!rootName) rootName = 'folder'
          if (!files.length) {
            addMessage(
              'Folder "' + rootName +
              '" is empty (or contains only ignored files) — nothing imported.',
              true,
            )
            for (var j = 0; j < skipped.length; j++) {
              addMessage('Skipped ' + skipped[j])
            }
            return
          }
          if (dropBusy || chooseBusy || batchActive) return
          dropBusy = true
          uploadFolder(rootName, files, skipped, [], currentUploadTarget())
            .catch(function (error) {
              addMessage(
                'Folder import failed (' +
                (error && error.message || error) + ')',
                true,
              )
            })
            .then(function () {
              dropBusy = false
            })
        })
        var mainNode = document.querySelector('main')
        mainNode.addEventListener('click', function (event) {
          var target = event.target.closest('[data-copy]')
          if (!target) return
          var text = target.getAttribute('data-copy')
          navigator.clipboard.writeText(text).then(function () {
            var previous = target.textContent
            target.textContent = 'Copied'
            setTimeout(function () { target.textContent = previous }, 900)
          })
        })
        mainNode.addEventListener('click', function (event) {
          var button = event.target.closest('button')
          if (!button) return
          if (button.dataset.delete) {
            if (!confirm('Delete this file?')) return
            fetch('/api/admin/files/' + button.dataset.delete, {
              method: 'DELETE',
            }).then(load)
          }
        })
        function showLoadError(error) {
          var message = escapeText(error.message)
          tbody.innerHTML = '<tr><td colspan="6">' + message + '</td></tr>'
          if (directoryPageId) {
            directoryFiles.innerHTML = '<tr><td colspan="5">' + message + '</td></tr>'
          }
        }
        var statsCards = document.querySelector('#statsCards')
        var statsError = document.querySelector('#statsError')
        var recentList = document.querySelector('#recentList')
        var viewedRecentList = document.querySelector('#viewedRecentList')
        var recentOpenedList = document.querySelector('#recentOpenedList')
        var clearRecentOpened = document.querySelector('#clearRecentOpened')
        var recentOpenedError = document.querySelector('#recentOpenedError')
        function addStatCard(label, value, detail) {
          var card = document.createElement('div')
          card.className = 'stat-card'
          var labelEl = document.createElement('div')
          labelEl.className = 'stat-label'
          labelEl.textContent = label
          var valueEl = document.createElement('div')
          valueEl.className = 'stat-value'
          valueEl.textContent = value
          card.append(labelEl, valueEl)
          if (detail) {
            var detailEl = document.createElement('div')
            detailEl.className = 'stat-detail'
            detailEl.textContent = detail
            card.append(detailEl)
          }
          statsCards.append(card)
        }
        function renderStatsCards(data) {
          statsCards.replaceChildren()
          addStatCard('Files', data.files.toLocaleString())
          addStatCard('Directories', data.directories.toLocaleString())
          addStatCard('Versions', data.versions.toLocaleString())
          addStatCard('Storage', formatSize(data.storage_bytes))
          ${isMaster ? `if (data.api_keys) {
            addStatCard('API keys', data.api_keys.active.toLocaleString() + ' active')
          }` : ''}
        }
        function renderOverviewList(listEl, items, emptyText) {
          listEl.replaceChildren()
          if (!items.length) {
            var empty = document.createElement('li')
            empty.className = 'overview-empty'
            empty.textContent = emptyText
            listEl.append(empty)
            return
          }
          for (var index = 0; index < items.length; index++) {
            var item = items[index]
            var row = document.createElement('li')
            var badge = document.createElement('span')
            badge.className = 'overview-badge'
            badge.textContent = item.kind === 'directory'
              ? 'DIR'
              : item.kind === 'member'
                ? 'MEMBER'
                : 'FILE'
            var link = document.createElement('a')
            link.href = item.url
            link.textContent = item.name
            var meta = document.createElement('span')
            meta.className = 'overview-meta'
            meta.textContent = item.meta
            row.append(badge, link, meta)
            listEl.append(row)
          }
        }
        function renderOverviewRecent(list) {
          renderOverviewList(
            recentList,
            list.map(function (item) {
              return {
                kind: item.kind,
                name: item.name,
                url: item.url,
                meta: item.meta + ' · ' + formatTime(item.updated_at),
              }
            }),
            'Nothing uploaded yet.',
          )
        }
        function renderOverviewViewed(list) {
          if (!viewedRecentList) return
          renderOverviewList(
            viewedRecentList,
            list.map(function (item) {
              return {
                kind: item.kind,
                name: item.name,
                url: item.url,
                meta: item.view_count + '\\u00d7 \\u00b7 ' + formatTime(item.last_viewed_at),
              }
            }),
            'No views yet.',
          )
        }
        function showRecentOpenedError(message) {
          if (!recentOpenedError) return
          recentOpenedError.textContent = message || ''
          recentOpenedError.hidden = !message
        }
        function renderOverviewOpened(list, total) {
          if (!recentOpenedList) return
          if (recentOpenedShowAll) {
            recentOpenedShowAll.hidden = !total
            recentOpenedShowAll.textContent = 'Show all (' +
              total.toLocaleString() + ') ' + String.fromCharCode(8594)
          }
          if (clearRecentOpened) {
            clearRecentOpened.hidden = !list.length
            clearRecentOpened.disabled = !list.length
          }
          recentOpenedList.replaceChildren()
          if (!list.length) {
            var empty = document.createElement('li')
            empty.className = 'overview-empty'
            empty.textContent = 'Nothing opened yet.'
            recentOpenedList.append(empty)
            return
          }
          for (var index = 0; index < list.length; index++) {
            var item = list[index]
            var row = document.createElement('li')
            var badge = document.createElement('span')
            badge.className = 'overview-badge'
            badge.textContent = item.kind === 'directory'
              ? 'DIR'
              : item.kind === 'member'
                ? 'MEMBER'
                : 'FILE'
            var link = document.createElement('a')
            link.href = item.url
            link.textContent = item.name
            var meta = document.createElement('span')
            meta.className = 'overview-meta'
            meta.textContent = formatTime(item.opened_at)
            var remove = document.createElement('button')
            remove.type = 'button'
            remove.className = 'button danger overview-remove'
            remove.textContent = 'Remove'
            remove.setAttribute('aria-label', 'Remove ' + item.name + ' from recently opened')
            remove.dataset.removeOpened = String(item.id)
            row.append(badge, link, meta, remove)
            recentOpenedList.append(row)
          }
        }
        function removeRecentOpened(id) {
          showRecentOpenedError('')
          return fetch('/api/admin/opened-recent/' + encodeURIComponent(id), {
            method: 'DELETE',
          })
            .then(function (response) {
              if (response.ok) return
              return response.json()
                .catch(function () { return {} })
                .then(function (data) {
                  throw new Error(data.error || ('HTTP ' + response.status))
                })
            })
            .then(loadStats)
            .catch(function (error) {
              showRecentOpenedError('Could not remove link: ' + error.message)
            })
        }
        function clearRecentOpenedAll() {
          showRecentOpenedError('')
          return fetch('/api/admin/opened-recent', {
            method: 'DELETE',
          })
            .then(function (response) {
              if (response.ok) return
              return response.json()
                .catch(function () { return {} })
                .then(function (data) {
                  throw new Error(data.error || ('HTTP ' + response.status))
                })
            })
            .then(loadStats)
            .catch(function (error) {
              showRecentOpenedError('Could not clear links: ' + error.message)
            })
        }
        if (recentOpenedList) {
          recentOpenedList.addEventListener('click', function (event) {
            var button = event.target.closest('[data-remove-opened]')
            if (!button) return
            removeRecentOpened(button.getAttribute('data-remove-opened'))
          })
        }
        if (clearRecentOpened) {
          clearRecentOpened.addEventListener('click', clearRecentOpenedAll)
        }
        function loadStats() {
          if (!statsCards) return Promise.resolve()
          return fetch('/api/admin/stats')
            .then(function (response) {
              return response.json().then(function (data) {
                if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status))
                return data
              })
            })
            .then(function (data) {
              statsError.textContent = ''
              renderStatsCards(data)
              renderOverviewRecent(data.recent || [])
              renderOverviewViewed(data.viewed_recent || [])
              renderOverviewOpened(
                data.opened_recent || [],
                data.opened_recent_total || 0,
              )
            })
            .catch(function (error) {
              statsError.textContent = 'Could not load overview: ' + error.message
            })
        }
        var adminTabs = document.querySelector('#adminTabs')
        function currentAdminTab() {
          var tab = location.hash.replace(/^#/, '')
          var buttons = adminTabs ? adminTabs.querySelectorAll('[data-tab]') : []
          for (var index = 0; index < buttons.length; index++) {
            if (buttons[index].getAttribute('data-tab') === tab) return tab
          }
          return 'overview'
        }
        function applyAdminTab(tab) {
          var panels = document.querySelectorAll('[data-tab-panel]')
          for (var panelIndex = 0; panelIndex < panels.length; panelIndex++) {
            panels[panelIndex].hidden =
              panels[panelIndex].getAttribute('data-tab-panel') !== tab
          }
          if (adminTabs) {
            var buttons = adminTabs.querySelectorAll('[data-tab]')
            for (var buttonIndex = 0; buttonIndex < buttons.length; buttonIndex++) {
              var button = buttons[buttonIndex]
              var active = button.getAttribute('data-tab') === tab
              button.classList.toggle('active', active)
              button.setAttribute('aria-selected', active ? 'true' : 'false')
            }
          }
          if (tab === 'overview') loadStats()
          if (tab === 'recent' && recentOpenedTable) {
            loadRecentOpened(recentOffset).catch(showRecentOpenedTabError)
          }
        }
        function syncAdminTab() {
          if (!adminTabs) return
          applyAdminTab(currentAdminTab())
        }
        if (adminTabs) {
          adminTabs.addEventListener('click', function (event) {
            var button = event.target.closest('[data-tab]')
            if (!button || !adminTabs.contains(button)) return
            var tab = button.getAttribute('data-tab')
            if (location.hash === '#' + tab) {
              applyAdminTab(tab)
              return
            }
            location.hash = tab
          })
          window.addEventListener('hashchange', syncAdminTab)
          syncAdminTab()
        }
        ${apiKeysScript}
        load().catch(showLoadError)
      })()
    </script>`,
  )
}

function sendHtml(
  response: http.ServerResponse,
  status: number,
  body: string,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    ...headers,
  })
  response.end(body)
}

function adminCookie(
  secrets: ShareSecrets,
  secure: boolean,
  key_id?: number,
): string {
  let maxAge = ADMIN_DAYS * 24 * 60 * 60
  let payload: Record<string, unknown> = { role: 'admin' }
  if (key_id !== undefined) payload.key_id = key_id
  payload.exp = Date.now() + maxAge * 1000
  let value = signValue(payload, secrets.cookieSecret)
  return `${ADMIN_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`
}

function viewCookieName(id: number): string {
  return `v_${id}`
}

/**
 * The cookie is bound to the key hash it was redeemed with, so rotating a key
 * revokes the cookies it handed out — otherwise "revocation by rotation" would
 * only stop new redemptions for up to ${ADMIN_DAYS} days.
 */
function viewCookie(
  file_id: number,
  key_hash: string,
  secrets: ShareSecrets,
  secure: boolean,
): string {
  let maxAge = ADMIN_DAYS * 24 * 60 * 60
  let value = signValue(
    { role: 'view', file_id, key: key_hash, exp: Date.now() + maxAge * 1000 },
    secrets.cookieSecret,
  )
  return `${viewCookieName(file_id)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`
}

/** Directory cookies share the `v_<id>` name and carry `directory_id` instead. */
function directoryCookie(
  directory_id: number,
  key_hash: string,
  secrets: ShareSecrets,
  secure: boolean,
): string {
  let maxAge = ADMIN_DAYS * 24 * 60 * 60
  let value = signValue(
    {
      role: 'view',
      directory_id,
      key: key_hash,
      exp: Date.now() + maxAge * 1000,
    },
    secrets.cookieSecret,
  )
  return `${viewCookieName(directory_id)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`
}

type KeyKind = 'admin' | 'edit' | 'view' | null

/** Which credential (if any) this request presents for a directory. */
function directoryKeyKind(
  request: http.IncomingMessage,
  secrets: ShareSecrets,
  store: Store,
  directory: DirectoryRow,
): KeyKind {
  if (isAdmin(request, secrets, store)) return 'admin'

  let cookies = parseCookies(request.headers.cookie)
  let payload = verifyValue(
    cookies[viewCookieName(directory.id)],
    secrets.cookieSecret,
  )
  if (
    payload?.role === 'view' &&
    Number(payload.directory_id) === directory.id
  ) {
    if (payload.key === directory.edit_key) return 'edit'
    if (payload.key === directory.view_key) return 'view'
  }

  let header = request.headers.authorization
  if (header?.startsWith('Bearer ')) {
    let key = header.slice('Bearer '.length).trim()
    if (store.findDirectoryByEditKey(key)?.id === directory.id) return 'edit'
    if (store.findDirectoryByViewKey(key)?.id === directory.id) return 'view'
  }
  return null
}

function keysForFile(
  store: Store,
  file: FileRow,
): { view_key: string | null; edit_key: string | null; directory: DirectoryRow | null } {
  if (file.directory_id === null) {
    return { view_key: file.view_key, edit_key: file.edit_key, directory: null }
  }
  let directory = store.getDirectory(file.directory_id)
  if (!directory || directory.deleted_at) {
    return { view_key: null, edit_key: null, directory: null }
  }
  return {
    view_key: directory.view_key,
    edit_key: directory.edit_key,
    directory,
  }
}

/** Which credential (if any) this request presents for the file. */
function keyKindFor(
  request: http.IncomingMessage,
  secrets: ShareSecrets,
  store: Store,
  file: FileRow,
): KeyKind {
  if (file.directory_id !== null) {
    if (isAdmin(request, secrets, store)) return 'admin'
    let directory = store.getDirectory(file.directory_id)
    if (!directory || directory.deleted_at) return null
    return directoryKeyKind(request, secrets, store, directory)
  }
  if (isAdmin(request, secrets, store)) return 'admin'

  let cookies = parseCookies(request.headers.cookie)
  let payload = verifyValue(
    cookies[viewCookieName(file.id)],
    secrets.cookieSecret,
  )
  if (payload?.role === 'view' && Number(payload.file_id) === file.id) {
    if (payload.key === file.edit_key) return 'edit'
    if (payload.key === file.view_key) return 'view'
  }

  let header = request.headers.authorization
  if (header?.startsWith('Bearer ')) {
    let key = header.slice('Bearer '.length).trim()
    if (store.findFileByEditKey(key)?.id === file.id) return 'edit'
    if (store.findFileByViewKey(key)?.id === file.id) return 'view'
  }
  return null
}

/**
 * Writes need the edit key (or an admin session). A cookie minted from the
 * edit key counts too, which is what lets the view page offer editing to
 * whoever opened it with `?key=<edit_key>`.
 */
function canEdit(
  request: http.IncomingMessage,
  secrets: ShareSecrets,
  store: Store,
  file_id: number,
): boolean {
  let file = store.getFile(file_id)
  if (!file) return false
  let kind = keyKindFor(request, secrets, store, file)
  return kind === 'admin' || kind === 'edit'
}

function isViewer(
  request: http.IncomingMessage,
  secrets: ShareSecrets,
  store: Store,
  file_id: number,
): boolean {
  if (isAdmin(request, secrets, store)) return true

  let file = store.getFile(file_id)
  if (!file) return false
  if (file.directory_id !== null) {
    let directory = store.getDirectory(file.directory_id)
    if (!directory || directory.deleted_at) return false
    let kind = directoryKeyKind(request, secrets, store, directory)
    if (kind) {
      if (request.headers.authorization?.startsWith('Bearer ')) {
        clearFailures('bearer', request)
      }
      return true
    }
    return false
  }

  let cookies = parseCookies(request.headers.cookie)
  let payload = verifyValue(
    cookies[viewCookieName(file_id)],
    secrets.cookieSecret,
  )
  if (payload?.role === 'view' && Number(payload.file_id) === file_id) {
    // The key may have been rotated (or revoked) since this cookie was issued.
    if (
      payload.key === file.view_key ||
      payload.key === file.edit_key
    ) {
      return true
    }
  }

  let header = request.headers.authorization
  if (header?.startsWith('Bearer ')) {
    let key = header.slice('Bearer '.length).trim()
    let keyFile =
      store.findFileByViewKey(key) ?? store.findFileByEditKey(key)
    if (keyFile?.id === file_id) {
      clearFailures('bearer', request)
      return true
    }
  }
  return false
}

function canEditDirectory(
  request: http.IncomingMessage,
  secrets: ShareSecrets,
  store: Store,
  directory_id: number,
): boolean {
  let directory = store.getDirectory(directory_id)
  if (!directory || directory.deleted_at) return false
  let kind = directoryKeyKind(request, secrets, store, directory)
  return kind === 'admin' || kind === 'edit'
}

function isDirectoryViewer(
  request: http.IncomingMessage,
  secrets: ShareSecrets,
  store: Store,
  directory: DirectoryRow,
): boolean {
  let kind = directoryKeyKind(request, secrets, store, directory)
  if (kind) {
    if (request.headers.authorization?.startsWith('Bearer ')) {
      clearFailures('bearer', request)
    }
    return true
  }
  return false
}

/**
 * Guard the two endpoints that accept `Authorization: Bearer`.
 *
 * A bearer key that names no file is a guess, so it counts against the same
 * per-address window as the typed forms. A key that is valid for *another*
 * file does not count: the caller simply lacked permission for this slug.
 * Returns the seconds to wait once the window is spent, which makes the caller
 * answer 429 before any lookup and stops a guesser from testing a key.
 */
function bearerRetryAfter(store: Store, request: http.IncomingMessage): number {
  let header = request.headers.authorization
  if (!header?.startsWith('Bearer ')) return 0
  let blocked = retryAfterSeconds('bearer', request)
  if (blocked) return blocked
  let key = header.slice('Bearer '.length).trim()
  let known =
    store.findFileByViewKey(key) ??
    store.findFileByEditKey(key) ??
    store.findDirectoryByViewKey(key) ??
    store.findDirectoryByEditKey(key)
  if (!known) recordFailure('bearer', request)
  return 0
}

function readBlob(uploadsDir: string, version: FileVersionRow): string {
  return fs.readFileSync(
    blobPath(uploadsDir, version.id, version.filename),
    'utf8',
  )
}

function formatBytes(bytes: number): string {
  let units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  let digits = unit === 0 ? 0 : value >= 10 ? 1 : 2
  return `${value.toFixed(digits)} ${units[unit]}`
}

/** One line for unfurls: the first prose line of a markdown file, else type+size. */
function describeShare(
  uploadsDir: string,
  version: FileVersionRow | null,
): string {
  if (!version) return 'Shared file'
  if (viewerForMime(version.mime_type, version.filename) === 'markdown') {
    try {
      let first = readBlob(uploadsDir, version)
        .split('\n')
        .map(line => line.replace(/^[#>\s*-]+/, '').trim())
        .find(line => line.length > 0)
      if (first) return first.slice(0, 160)
    } catch {
      // unreadable blob: fall through to the generic description
    }
  }
  return `${version.mime_type} · ${formatBytes(version.size)}`
}

type KeyLookup =
  | { ok: true; file: FileRow }
  | { ok: false; status: number; message: string }

/** Resolve a view or edit key to its file, honouring the view expiry. */
function resolveViewKey(store: Store, key: string): KeyLookup {
  let file =
    store.findFileByViewKey(key) ?? store.findFileByEditKey(key)
  if (!file) return { ok: false, status: 404, message: 'Link not found.' }
  let now = new Date().toISOString()
  if (file.view_expires_at && file.view_expires_at <= now) {
    return { ok: false, status: 410, message: 'This link has expired.' }
  }
  return { ok: true, file }
}

type DirectoryKeyLookup =
  | { ok: true; directory: DirectoryRow }
  | { ok: false; status: number; message: string }

function resolveDirectoryViewKey(
  store: Store,
  key: string,
): DirectoryKeyLookup {
  let directory =
    store.findDirectoryByViewKey(key) ?? store.findDirectoryByEditKey(key)
  if (!directory) return { ok: false, status: 404, message: 'Link not found.' }
  return { ok: true, directory }
}

function loadOrCreateSecret(
  file: string,
  options: { bytes: number; prefix?: string },
): { value: string; created: boolean } {
  try {
    let value = fs.readFileSync(file, 'utf8').trim()
    if (value) return { value, created: false }
  } catch {
    // missing: create below
  }
  let value =
    (options.prefix ?? '') + randomBytes(options.bytes).toString('base64url')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, value + '\n', {
    flag: fs.existsSync(file) ? 'w' : 'wx',
    mode: 0o600,
  })
  return { value, created: true }
}

function readSecret(file: string): string | null {
  try {
    let value = fs.readFileSync(file, 'utf8').trim()
    return value || null
  } catch {
    return null
  }
}

/**
 * Load `<data>/master-key`, creating it on first run. A data directory from
 * before the rename has `admin-key` instead: adopt it by renaming it to
 * `master-key` so the key value (and every existing link/session) keeps
 * working. When both files exist, the new `master-key` wins.
 */
export function loadOrCreateMasterKey(dataDir: string): {
  value: string
  created: boolean
  legacyRenamed: boolean
} {
  let masterKeyFile = path.join(dataDir, 'master-key')
  let legacyKeyFile = path.join(dataDir, 'admin-key')
  let existing = readSecret(masterKeyFile)
  if (existing) {
    return { value: existing, created: false, legacyRenamed: false }
  }
  let legacy = readSecret(legacyKeyFile)
  if (legacy) {
    fs.mkdirSync(dataDir, { recursive: true })
    if (fs.existsSync(masterKeyFile)) fs.rmSync(masterKeyFile, { force: true })
    fs.renameSync(legacyKeyFile, masterKeyFile)
    try {
      fs.chmodSync(masterKeyFile, 0o600)
    } catch {
      // best effort: the legacy file keeps its own mode if chmod is denied
    }
    return { value: legacy, created: false, legacyRenamed: true }
  }
  let secret = loadOrCreateSecret(masterKeyFile, { bytes: 24, prefix: 'm_' })
  return { value: secret.value, created: secret.created, legacyRenamed: false }
}

export function createShareServer(
  options: CliOptions,
  secrets: ShareSecrets,
  store: Store,
): http.Server {
  let publicDir = path.join(packageRoot, 'public')
  // Read once and reuse, but notice when index.html changes: a new bundle
  // against a stale shell is exactly how a missing element becomes a crash.
  let pageCache: { mtimeMs: number; html: string } | null = null
  function pageShell(): string {
    let file = path.join(publicDir, 'index.html')
    try {
      let mtimeMs = fs.statSync(file).mtimeMs
      if (pageCache?.mtimeMs !== mtimeMs) {
        pageCache = {
          mtimeMs,
          html: readPage(publicDir, options.brand, '/admin'),
        }
      }
      return pageCache!.html
    } catch {
      return pageCache?.html ?? readPage(publicDir, options.brand, '/admin')
    }
  }
  let uploadsDir = path.join(options.dataDir, 'uploads')
  let tmpDir = path.join(uploadsDir, '.tmp')
  fs.mkdirSync(tmpDir, { recursive: true })
  // Sweep partial uploads left by a killed process. An hour of slack keeps a
  // second instance's in-flight uploads safe.
  try {
    let cutoff = Date.now() - 60 * 60 * 1000
    for (let name of fs.readdirSync(tmpDir)) {
      let file = path.join(tmpDir, name)
      try {
        if (fs.statSync(file).mtimeMs < cutoff) fs.rmSync(file, { force: true })
      } catch {
        // vanished between readdir and stat: nothing to do
      }
    }
  } catch {
    // an unreadable .tmp is not worth refusing to start
  }

  /**
   * The line counts for the step a new upload introduces: its text against the
   * highest version below it, deleted or not (a deleted version's blob is kept,
   * and the step it introduced is still what happened). Null when there is no
   * predecessor, either side is binary or too large, or the diff itself fails:
   * a version without a badge is fine; a failed upload is not.
   */
  function lineCountsForUpload(input: {
    fileId: number
    tmpFile: string
    filename: string
    mime: string
    size: number
  }): { lines_added: number | null; lines_removed: number | null } {
    let none = { lines_added: null, lines_removed: null }
    try {
      let versions = store.listVersions(input.fileId)
      let predecessor = versions[0]
      if (!predecessor) return none
      if (input.size > MAX_DIFF_BYTES || predecessor.size > MAX_DIFF_BYTES) {
        return none
      }
      let beforeViewer = resolveViewer(uploadsDir, predecessor)
      if (beforeViewer !== 'markdown' && beforeViewer !== 'text') return none

      let newViewer = viewerForMime(input.mime, input.filename)
      if (newViewer === 'other') {
        newViewer = isBinary(readHead(input.tmpFile)) ? 'download' : 'text'
      }
      if (newViewer !== 'markdown' && newViewer !== 'text') return none

      let before = fs.readFileSync(
        blobPath(uploadsDir, predecessor.id, predecessor.filename),
        'utf8',
      )
      let after = fs.readFileSync(input.tmpFile, 'utf8')
      let counts = countLineDiff(before, after)
      return {
        lines_added: counts.added,
        lines_removed: counts.removed,
      }
    } catch (error) {
      console.error(
        'could not compute line counts for the new version; storing none',
        error,
      )
      return none
    }
  }

  async function adminFileRows(
    page: ReturnType<Store['listFilesPage']>,
    owner_id: number | undefined,
  ) {
    let directorySlugs = new Map(
      store
        .listDirectories({ includeDeleted: true, owner_id })
        .map(directory => [directory.id, directory.slug]),
    )
    return Promise.all(
      page.files.map(async item => {
        let { file, version } = item
        return {
          id: file.id,
          slug: file.slug,
          directory_id: file.directory_id,
          directory_slug:
            file.directory_id === null
              ? null
              : (directorySlugs.get(file.directory_id) ?? null),
          owner_id: file.owner_id,
          title: version?.title ?? '',
          filename: version?.filename ?? '',
          mime_type: version?.mime_type ?? '',
          viewer: version ? resolveViewer(uploadsDir, version) : 'download',
          size: version?.size ?? 0,
          version: version?.version ?? 0,
          total_size: item.total_size ?? 0,
          version_count: item.version_count ?? 0,
          updated_at: version?.updated_at ?? file.updated_at,
          last_viewed_at: file.last_viewed_at,
          view_count: file.view_count,
          share_expires_at: file.view_expires_at,
          view_key: file.view_key,
          edit_key: file.edit_key,
        }
      }),
    )
  }

  /**
   * The share page for a key holder: a 200 shell carrying OpenGraph tags, so
   * chat/Slack unfurls see the title. The tags are only emitted on the keyed
   * routes, never on a bare `/f/<slug>`, so knowing the slug is not enough to
   * read the title. The client swaps the URL to `/f/<slug>` after boot.
   */
  function renderShare(
    request: http.IncomingMessage,
    file: FileRow,
    pagePath: string,
  ): string {
    let version = store.getCurrentVersion(file.id)
    let title = version?.title || version?.filename || file.slug
    let meta: PageMeta = {
      title,
      description: describeShare(uploadsDir, version),
      url: `${isSecure(request) ? 'https' : 'http'}://${request.headers.host ?? 'localhost'}${pagePath}`,
      canonical: `/f/${encodeURIComponent(file.slug)}`,
      slug: file.slug,
    }
    return readPage(
      publicDir,
      options.brand,
      '/admin',
      meta,
      `${title} - ${options.brand}`,
    )
  }

  function sendShare(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    file: FileRow,
    pagePath: string,
    key_hash: string,
  ): void {
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Set-Cookie': viewCookie(file.id, key_hash, secrets, isSecure(request)),
    })
    response.end(renderShare(request, file, pagePath))
  }

  function renderDirectoryShare(
    request: http.IncomingMessage,
    directory: DirectoryRow,
    pagePath: string,
  ): string {
    let title = directory.title || directory.slug
    let files = store.listDirectoryFiles(directory.id)
    let meta: PageMeta = {
      title,
      description: `Shared directory · ${files.length} file${files.length === 1 ? '' : 's'}`,
      url: `${isSecure(request) ? 'https' : 'http'}://${request.headers.host ?? 'localhost'}${pagePath}`,
      canonical: `/d/${encodeURIComponent(directory.slug)}`,
      directory: directory.slug,
    }
    return readPage(
      publicDir,
      options.brand,
      '/admin',
      meta,
      `${title} - ${options.brand}`,
    )
  }

  function renderMemberShare(
    request: http.IncomingMessage,
    directory: DirectoryRow,
    file: FileRow,
    pagePath: string,
  ): string {
    let version = store.getCurrentVersion(file.id)
    let title = version?.title || version?.filename || file.slug
    let meta: PageMeta = {
      title,
      description: describeShare(uploadsDir, version),
      url: `${isSecure(request) ? 'https' : 'http'}://${request.headers.host ?? 'localhost'}${pagePath}`,
      canonical: `/d/${encodeURIComponent(directory.slug)}/${encodeURIComponent(file.slug)}`,
      slug: file.slug,
      directory: directory.slug,
    }
    return readPage(
      publicDir,
      options.brand,
      '/admin',
      meta,
      `${title} - ${options.brand}`,
    )
  }

  function sendDirectoryPage(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    directory: DirectoryRow,
    pagePath: string,
    key_hash: string,
  ): void {
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Set-Cookie': directoryCookie(directory.id, key_hash, secrets, isSecure(request)),
    })
    response.end(renderDirectoryShare(request, directory, pagePath))
  }

  function sendMemberPage(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    directory: DirectoryRow,
    file: FileRow,
    pagePath: string,
    key_hash: string,
  ): void {
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Set-Cookie': directoryCookie(directory.id, key_hash, secrets, isSecure(request)),
    })
    response.end(renderMemberShare(request, directory, file, pagePath))
  }

  /**
   * A member reachable by its slug, or by the filename a relative link used
   * (`./img.png`), which keeps the extension the slug dropped.
   */
  function findDirectoryMemberByPath(
    directory: DirectoryRow,
    value: string,
  ): FileRow | null {
    let exact = store.getMemberFile(directory.id, value)
    if (exact) return exact
    let byFilename = store
      .listDirectoryFiles(directory.id)
      .find(item => item.version?.filename === value)
    if (byFilename) return byFilename.file
    let inferred = inferSlug(value)
    if (inferred !== value) return store.getMemberFile(directory.id, inferred)
    return null
  }

  async function serveArchiveEntries(
    response: http.ServerResponse,
    version: FileVersionRow,
  ): Promise<void> {
    if (!isZipUpload(version)) {
      sendJson(response, 404, { error: 'Not a zip archive' })
      return
    }
    let result = await readArchiveEntries(uploadsDir, version)
    if ('error' in result) {
      sendJson(response, 422, {
        error: `Could not read this zip: ${result.error}`,
      })
      return
    }
    sendJson(response, 200, { entries: result.entries })
  }

  async function serveZipEntry(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    version: FileVersionRow,
    entryPath: string,
    method: string,
  ): Promise<void> {
    let archive: ZipArchive | null = null
    try {
      try {
        archive = await openZip(
          blobPath(uploadsDir, version.id, version.filename),
        )
      } catch {
        response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        response.end('Not found')
        return
      }
      let entry = archive.entries.find(candidate => candidate.path === entryPath)
      if (!entry) {
        response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        response.end('Not found')
        return
      }
      let contentType = contentTypeForPath(entry.path)
      let active = isActiveContent(contentType, entry.path)
      let baseName = entry.path.split('/').pop() || entry.path
      let headers: http.OutgoingHttpHeaders = {
        'Content-Type': active ? 'text/plain; charset=utf-8' : contentType,
        'Content-Length': entry.size,
        'Content-Disposition': `${active ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(baseName)}`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-cache',
      }
      let stream: Readable
      try {
        stream = archive.openEntry(entry)
      } catch {
        response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        response.end('Not found')
        return
      }
      if (method === 'HEAD') {
        stream.destroy()
        response.writeHead(200, headers)
        response.end()
        return
      }
      response.writeHead(200, headers)
      try {
        await pipeline(stream, response)
      } catch {
        response.destroy()
      }
    } finally {
      if (archive) await archive.close()
    }
  }

  /**
   * Rendered HTML preview for the "Open page ↗" tab. The response keeps a
   * bare `sandbox` CSP so scripts cannot run and the page has an opaque
   * origin; plain `/raw` still serves HTML as a text/plain attachment.
   */
  async function serveHtmlPreview(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    version: FileVersionRow,
    method: string,
  ): Promise<void> {
    let blob = blobPath(uploadsDir, version.id, version.filename)
    let stream = fs.createReadStream(blob)
    try {
      await once(stream, 'open')
    } catch (error) {
      stream.destroy()
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      response.end('Not found')
      return
    }
    stream.on('error', () => response.destroy())
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': version.size,
      'Content-Disposition': 'inline',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-cache',
      'Content-Security-Policy': 'sandbox',
    })
    if (method === 'HEAD') {
      stream.destroy()
      response.end()
      return
    }
    stream.pipe(response)
  }

  async function serveRawVersion(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    version: FileVersionRow,
    method: string,
  ): Promise<void> {
    let viewer = resolveViewer(uploadsDir, version)
    // HTML/SVG/XML can run script when a browser renders them inline, so they
    // are never served as their own type from this origin.
    let active = isActiveContent(version.mime_type, version.filename)
    let inline = viewer !== 'download' && viewer !== 'archive' && !active
    // A version's bytes never change: the version id names the blob on disk,
    // so the ETag can be strong and a new upload of the same slug gets a new
    // one. `private` matches the key-gated response.
    let etag = `"v${version.id}"`
    if (matchesETag(request.headers['if-none-match'], etag)) {
      response.writeHead(304, {
        'ETag': etag,
        'Cache-Control': 'private, no-cache',
      })
      response.end()
      return
    }
    let plan = planByteRange(
      // `If-Range` is resolved before the range is planned, so a stale
      // validator turns even an unsatisfiable range into a full `200`, never
      // a `416` of the new bytes.
      ifRangeMatches(request.headers['if-range'], etag)
        ? request.headers.range
        : undefined,
      version.size,
    )
    if (plan.status === 416) {
      response.writeHead(416, {
        'Accept-Ranges': 'bytes',
        'Content-Range': plan.contentRange,
      })
      response.end()
      return
    }
    let blob = blobPath(uploadsDir, version.id, version.filename)
    // The blob is opened before the headers are written: the row can be
    // inserted before the atomic rename lands, or the file can be purged in
    // between, and only an unsent status can still answer 404. A failure
    // after this point can only drop the socket.
    let stream = fs.createReadStream(
      blob,
      plan.status === 206 ? { start: plan.start, end: plan.end } : {},
    )
    try {
      await once(stream, 'open')
    } catch (error) {
      stream.destroy()
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      response.end('Not found')
      return
    }
    stream.on('error', () => response.destroy())
    let headers: http.OutgoingHttpHeaders = {
      'Content-Type': active
        ? 'text/plain; charset=utf-8'
        : contentTypeFor(version),
      'Content-Length': plan.status === 206 ? plan.length : version.size,
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(version.filename)}`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-cache',
      'Accept-Ranges': 'bytes',
      'ETag': etag,
    }
    if (plan.status === 206) headers['Content-Range'] = plan.contentRange
    response.writeHead(plan.status, headers)
    if (method === 'HEAD') {
      stream.destroy()
      response.end()
      return
    }
    stream.pipe(response)
  }

  async function handle(
    request: http.IncomingMessage,
    response: http.ServerResponse,
  ) {
    let url = parseRequestUrl(request)
    let pathname = url.pathname
    let method = request.method ?? 'GET'

    if (pathname === '/api/config' && method === 'GET') {
      sendJson(response, 200, { mode: 'files', brand: options.brand })
      return
    }

    if (pathname === '/api/view-key' && method === 'POST') {
      let retryAfter = retryAfterSeconds('view-key', request)
      if (retryAfter) {
        response.writeHead(429, {
          'Retry-After': String(retryAfter),
          'Content-Type': 'application/json; charset=utf-8',
        })
        response.end(JSON.stringify({ error: 'Too many wrong keys' }))
        return
      }
      let body: string
      try {
        body = await readBody(request)
      } catch {
        sendJson(response, 413, { error: 'Request too large' })
        return
      }
      let key = new URLSearchParams(body).get('key')?.trim() ?? ''

      // An admin key (master or API) works here too: it buys a session, not a
      // file cookie, so the key never has to travel in a URL.
      let login = checkAdminKey(store, secrets, key, new Date().toISOString())
      if (login.ok) {
        clearFailures('view-key', request)
        response.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'Set-Cookie': adminCookie(
            secrets,
            isSecure(request),
            login.key_id ?? undefined,
          ),
        })
        response.end(JSON.stringify({ ok: true, admin: true }))
        return
      }
      if (login.kind !== 'wrong') {
        recordFailure('view-key', request)
        sendJson(response, 401, { error: login.message })
        return
      }

      if (!key) {
        recordFailure('view-key', request)
        sendJson(response, 404, { error: 'Invalid key' })
        return
      }
      let fileLookup = resolveViewKey(store, key)
      if (fileLookup.ok) {
        clearFailures('view-key', request)
        response.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'Set-Cookie': viewCookie(
            fileLookup.file.id,
            key,
            secrets,
            isSecure(request),
          ),
        })
        response.end(
          JSON.stringify({ ok: true, slug: fileLookup.file.slug }),
        )
        return
      }
      let directoryLookup = resolveDirectoryViewKey(store, key)
      if (directoryLookup.ok) {
        clearFailures('view-key', request)
        let directory = directoryLookup.directory
        response.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'Set-Cookie': directoryCookie(directory.id, key, secrets, isSecure(request)),
        })
        response.end(
          JSON.stringify({
            ok: true,
            directory: directory.slug,
            directory_id: directory.id,
            url: `/d/${directory.slug}`,
          }),
        )
        return
      }
      recordFailure('view-key', request)
      sendJson(response, fileLookup.status, { error: fileLookup.message })
      return
    }

    if (pathname === '/api/admin/key' && method === 'GET') {
      if (!requireMaster(request, response, secrets, store)) return
      sendJson(response, 200, { key: secrets.adminKey })
      return
    }

    if (pathname === '/api/admin/api-keys' && method === 'GET') {
      if (!requireMaster(request, response, secrets, store)) return
      sendJson(response, 200, {
        api_keys: store.listApiKeys().map(apiKeyJson),
      })
      return
    }

    if (pathname === '/api/admin/api-keys' && method === 'POST') {
      if (!requireMaster(request, response, secrets, store)) return
      let body: string
      try {
        body = await readBody(request)
      } catch {
        sendJson(response, 413, { error: 'Request too large' })
        return
      }
      let input: {
        name?: unknown
        expires_at?: unknown
        expires_in_days?: unknown
      }
      try {
        input = JSON.parse(body) as typeof input
      } catch {
        sendJson(response, 400, { error: 'Expected a JSON body' })
        return
      }
      let checkedName = parseApiKeyName(input?.name, { allowEmpty: true })
      if (!checkedName.ok) {
        sendJson(response, 400, { error: checkedName.error })
        return
      }
      let name = checkedName.name
      let nowDate = new Date()
      let now = nowDate.toISOString()
      let expiry = parseApiKeyExpiry(input ?? {}, nowDate)
      if (!expiry.ok) {
        sendJson(response, 400, { error: expiry.error })
        return
      }
      try {
        let created = store.createApiKey({
          name,
          key: randomKey('a_'),
          expires_at: expiry.expires_at,
          now,
        })
        sendJson(response, 201, { api_key: apiKeyJson(created) })
      } catch (error) {
        let message = (error as Error).message
        if (/UNIQUE constraint failed/i.test(message)) {
          sendJson(response, 409, { error: 'Key already in use' })
          return
        }
        sendJson(response, 500, { error: message })
      }
      return
    }

    let apiKeyRoute = /^\/api\/admin\/api-keys\/(\d+)$/.exec(pathname)
    if (apiKeyRoute) {
      if (method !== 'PATCH') {
        sendJson(response, 405, { error: 'Method not allowed' })
        return
      }
      if (!requireMaster(request, response, secrets, store)) return
      let body: string
      try {
        body = await readBody(request)
      } catch {
        sendJson(response, 413, { error: 'Request too large' })
        return
      }
      let input: {
        name?: unknown
        expires_at?: unknown
        expires_in_days?: unknown
      }
      try {
        input = JSON.parse(body) as typeof input
      } catch {
        sendJson(response, 400, { error: 'Expected a JSON body' })
        return
      }
      let hasName = input?.name !== undefined
      let clearsExpiresAt = input?.expires_at === null
      let hasExpiresAtField =
        input?.expires_at !== undefined &&
        input?.expires_at !== null &&
        input?.expires_at !== ''
      let hasExpiresInDaysField =
        input?.expires_in_days !== undefined &&
        input?.expires_in_days !== null &&
        input?.expires_in_days !== ''
      if (
        !hasName &&
        !hasExpiresAtField &&
        !clearsExpiresAt &&
        !hasExpiresInDaysField
      ) {
        sendJson(response, 400, { error: 'Nothing to update' })
        return
      }
      let name: string | undefined
      if (hasName) {
        let checkedName = parseApiKeyName(input.name, { allowEmpty: false })
        if (!checkedName.ok) {
          sendJson(response, 400, { error: checkedName.error })
          return
        }
        name = checkedName.name
      }
      let updateExpiresAt: string | null | undefined
      if (hasExpiresAtField || hasExpiresInDaysField) {
        let expiry = parseApiKeyExpiry(input, new Date())
        if (!expiry.ok) {
          sendJson(response, 400, { error: expiry.error })
          return
        }
        updateExpiresAt = expiry.expires_at
      } else if (clearsExpiresAt) {
        updateExpiresAt = null
      }
      let updated = store.updateApiKey(Number(apiKeyRoute[1]), {
        name,
        expires_at: updateExpiresAt,
      })
      if (!updated) {
        sendJson(response, 404, { error: 'API key not found' })
        return
      }
      sendJson(response, 200, { api_key: apiKeyJson(updated) })
      return
    }

    let restoreApiKeyRoute = /^\/api\/admin\/api-keys\/(\d+)\/restore$/.exec(
      pathname,
    )
    if (restoreApiKeyRoute) {
      if (method !== 'POST') {
        sendJson(response, 405, { error: 'Method not allowed' })
        return
      }
      if (!requireMaster(request, response, secrets, store)) return
      let restored = store.restoreApiKey(Number(restoreApiKeyRoute[1]))
      if (!restored) {
        sendJson(response, 404, { error: 'API key not found' })
        return
      }
      sendJson(response, 200, { api_key: apiKeyJson(restored) })
      return
    }

    let revokeApiKeyRoute = /^\/api\/admin\/api-keys\/(\d+)\/revoke$/.exec(
      pathname,
    )
    if (revokeApiKeyRoute) {
      if (method !== 'POST') {
        sendJson(response, 405, { error: 'Method not allowed' })
        return
      }
      if (!requireMaster(request, response, secrets, store)) return
      let updated = store.revokeApiKey(
        Number(revokeApiKeyRoute[1]),
        new Date().toISOString(),
      )
      if (!updated) {
        sendJson(response, 404, { error: 'API key not found' })
        return
      }
      sendJson(response, 200, { api_key: apiKeyJson(updated) })
      return
    }

    if (pathname === '/api/admin/opened-recent' && method === 'DELETE') {
      let admin = requireApiKeySession(request, response, secrets, store)
      if (!admin) return
      store.clearOpened(admin.key_id)
      response.writeHead(204, { 'Cache-Control': 'no-store' })
      response.end()
      return
    }

    if (pathname === '/api/admin/opened-recent' && method === 'GET') {
      let admin = requireApiKeySession(request, response, secrets, store)
      if (!admin) return
      let limit = DEFAULT_ADMIN_PAGE_SIZE
      let rawLimit = url.searchParams.get('limit')
      if (rawLimit !== null && rawLimit !== '') {
        if (!/^\d+$/.test(rawLimit)) {
          sendJson(response, 400, { error: 'Invalid limit' })
          return
        }
        limit = Number(rawLimit)
        if (!Number.isSafeInteger(limit) || limit < 1) {
          sendJson(response, 400, { error: 'Invalid limit' })
          return
        }
        limit = Math.min(limit, MAX_ADMIN_PAGE_SIZE)
      }

      let offset = 0
      let rawOffset = url.searchParams.get('offset')
      if (rawOffset !== null && rawOffset !== '') {
        if (!/^\d+$/.test(rawOffset)) {
          sendJson(response, 400, { error: 'Invalid offset' })
          return
        }
        offset = Number(rawOffset)
        if (!Number.isSafeInteger(offset)) {
          sendJson(response, 400, { error: 'Invalid offset' })
          return
        }
      }

      let page = store.listOpenedRecentPage({
        api_key_id: admin.key_id,
        query: url.searchParams.get('q') ?? '',
        limit,
        offset,
      })
      let entries = page.entries.map(entry => ({
        id: entry.id,
        kind: entry.kind,
        name: entry.name,
        url: entry.url,
        opened_at: entry.opened_at,
      }))
      sendJson(response, 200, {
        entries,
        total: page.total,
        limit,
        offset,
      })
      return
    }

    let openedRecentRoute = /^\/api\/admin\/opened-recent\/(\d+)$/.exec(
      pathname,
    )
    if (openedRecentRoute) {
      if (method !== 'DELETE') {
        sendJson(response, 405, { error: 'Method not allowed' })
        return
      }
      let admin = requireApiKeySession(request, response, secrets, store)
      if (!admin) return
      if (!store.deleteOpened(admin.key_id, Number(openedRecentRoute[1]))) {
        sendJson(response, 404, { error: 'Opened link not found' })
        return
      }
      response.writeHead(204, { 'Cache-Control': 'no-store' })
      response.end()
      return
    }

    if (pathname === '/api/admin/stats' && method === 'GET') {
      let admin = requireAdmin(request, response, secrets, store)
      if (!admin) return
      let owner_id = apiKeyScope(admin)
      let summary = store.stats({ owner_id })
      let now = new Date().toISOString()
      let api_keys: {
        total: number
        active: number
        revoked: number
        expired: number
      } | null = null
      if (admin.role === 'master') {
        let keys = store.listApiKeys()
        api_keys = { total: keys.length, active: 0, revoked: 0, expired: 0 }
        for (let key of keys) {
          if (key.revoked_at) api_keys.revoked++
          else if (key.expires_at && key.expires_at <= now) api_keys.expired++
          else api_keys.active++
        }
      }
      let recent = store.recent({ limit: 5, owner_id: owner_id }).map(entry => {
        if (entry.kind === 'directory') {
          let count = store.listDirectoryFiles(entry.id).length
          return {
            kind: 'directory' as const,
            name: entry.title || entry.slug,
            meta: `${count} file${count === 1 ? '' : 's'}`,
            updated_at: entry.updated_at,
            url: `/admin/directories/${entry.id}`,
          }
        }
        let url = entry.directory_slug
          ? `/d/${encodeURIComponent(entry.directory_slug)}/${encodeURIComponent(entry.slug)}`
          : `/f/${encodeURIComponent(entry.slug)}`
        return {
          kind: 'file' as const,
          name: entry.title || entry.filename || entry.slug,
          meta: `${formatBytes(entry.size)} · v${entry.version}`,
          updated_at: entry.updated_at,
          url,
        }
      })
      let viewed_recent = store
        .viewedRecent({ limit: 5, owner_id: owner_id })
        .map(entry => {
          if (entry.kind === 'directory') {
            let count = store.listDirectoryFiles(entry.id).length
            return {
              kind: 'directory' as const,
              name: entry.title || entry.slug,
              meta: `${count} file${count === 1 ? '' : 's'}`,
              view_count: entry.view_count,
              last_viewed_at: entry.last_viewed_at,
              url: `/admin/directories/${entry.id}`,
            }
          }
          let url = entry.directory_slug
            ? `/d/${encodeURIComponent(entry.directory_slug)}/${encodeURIComponent(entry.slug)}`
            : `/f/${encodeURIComponent(entry.slug)}`
          return {
            kind: 'file' as const,
            name: entry.title || entry.filename || entry.slug,
            meta: `${formatBytes(entry.size)} · v${entry.version}`,
            view_count: entry.view_count,
            last_viewed_at: entry.last_viewed_at,
            url,
          }
        })
      let openedPage =
        admin.role === 'api_key'
          ? store.listOpenedRecentPage({ api_key_id: admin.key_id, limit: 5 })
          : null
      let opened_recent = openedPage
        ? openedPage.entries.map(entry => ({
            id: entry.id,
            kind: entry.kind,
            name: entry.name,
            url: entry.url,
            opened_at: entry.opened_at,
          }))
        : null
      let opened_recent_total = openedPage ? openedPage.total : null
      sendJson(response, 200, {
        ...summary,
        api_keys,
        recent,
        viewed_recent,
        opened_recent,
        opened_recent_total,
      })
      return
    }

    if (pathname === '/api/admin/files' && method === 'GET') {
      let admin = requireAdmin(request, response, secrets, store)
      if (!admin) return
      let owner_id = apiKeyScope(admin)
      let directory_id: number | null | undefined
      let filter = url.searchParams.get('directory_id')
      if (filter !== null) {
        let parsed = Number(filter)
        if (!Number.isInteger(parsed) || parsed < 1) {
          sendJson(response, 400, { error: 'Invalid directory_id' })
          return
        }
        directory_id = parsed
      }
      if (url.searchParams.get('loose') === '1') directory_id = null

      let limit = DEFAULT_ADMIN_PAGE_SIZE
      let rawLimit = url.searchParams.get('limit')
      if (rawLimit !== null && rawLimit !== '') {
        if (!/^\d+$/.test(rawLimit)) {
          sendJson(response, 400, { error: 'Invalid limit' })
          return
        }
        limit = Number(rawLimit)
        if (!Number.isSafeInteger(limit) || limit < 1) {
          sendJson(response, 400, { error: 'Invalid limit' })
          return
        }
        limit = Math.min(limit, MAX_ADMIN_PAGE_SIZE)
      }

      let offset = 0
      let rawOffset = url.searchParams.get('offset')
      if (rawOffset !== null && rawOffset !== '') {
        if (!/^\d+$/.test(rawOffset)) {
          sendJson(response, 400, { error: 'Invalid offset' })
          return
        }
        offset = Number(rawOffset)
        if (!Number.isSafeInteger(offset)) {
          sendJson(response, 400, { error: 'Invalid offset' })
          return
        }
      }

      let page = store.listFilesPage({
        directory_id,
        owner_id,
        query: url.searchParams.get('q') ?? '',
        limit,
        offset,
      })
      let files = await adminFileRows(page, owner_id)
      sendJson(response, 200, { files, total: page.total, limit, offset })
      return
    }

    if (pathname === '/api/admin/files' && method === 'POST') {
      let admin = requireAdmin(request, response, secrets, store)
      if (!admin) return
      let owner_id = apiKeyScope(admin)

      let suppliedView = decodeHeader(request.headers['x-view-key']).trim()
      let suppliedEdit = decodeHeader(request.headers['x-edit-key']).trim()
      let suppliedSlug = decodeHeader(request.headers['x-slug']).trim()
      let suppliedDirectory = decodeHeader(request.headers['x-directory']).trim()
      let directory: DirectoryRow | null = null
      if (suppliedDirectory) {
        directory = store.getDirectoryBySlug(suppliedDirectory)
        if (
          !directory ||
          directory.deleted_at ||
          (admin.role === 'api_key' && directory.owner_id !== admin.key_id)
        ) {
          sendJson(response, 404, { error: 'Directory not found' })
          return
        }
        if (suppliedView || suppliedEdit) {
          sendJson(response, 400, {
            error: 'Directory members share the directory keys',
          })
          return
        }
      }
      if (suppliedView) {
        let problem = keyProblem(suppliedView)
        if (problem) {
          sendJson(response, 400, { error: `View key ${problem}` })
          return
        }
      }
      if (suppliedEdit) {
        let problem = keyProblem(suppliedEdit)
        if (problem) {
          sendJson(response, 400, { error: `Edit key ${problem}` })
          return
        }
      }
      if (suppliedSlug && !validSlug(suppliedSlug)) {
        sendJson(response, 400, {
          error: 'Slug must be 1-64 URL-safe characters',
        })
        return
      }
      let upload = await receiveUpload(
        request,
        response,
        uploadsDir,
        options.maxUploadBytes,
      )
      if (!upload) return
      let { tmpFile, size, title, filename, mime } = upload

      let view_key = directory
        ? null
        : suppliedView || randomKey(VIEW_KEY_PREFIX)
      let edit_key = directory
        ? null
        : suppliedEdit || randomKey(EDIT_KEY_PREFIX)
      let slug =
        suppliedSlug ||
        nextFreeSlug(store, inferSlug(filename), directory?.id ?? null)
      let now = new Date().toISOString()
      let target: string | null = null
      try {
        let created = store.createFileWithVersion(
          {
            slug,
            directory_id: directory?.id ?? null,
            view_key: view_key,
            edit_key: edit_key,
            owner_id: owner_id ?? null,
            now,
          },
          { filename, size, title, mime_type: mime, now },
          versionId => {
            // The row is not visible until COMMIT, so the bytes are in place
            // before anything can read the version. A crash here leaves an
            // orphan blob, never a row without content.
            target = blobPath(uploadsDir, versionId, filename)
            fs.mkdirSync(path.dirname(target), { recursive: true })
            fs.renameSync(tmpFile, target)
          },
        )
        let versionNumber = created.version?.version ?? 1
        let viewer = created.version
          ? resolveViewer(uploadsDir, created.version)
          : 'download'
        if (directory) {
          let memberPath = `/d/${directory.slug}/${slug}`
          sendJson(response, 201, {
            id: created.file.id,
            slug,
            url: memberPath,
            share_url: `${memberPath}?key=${encodeURIComponent(directory.view_key)}`,
            view_key: directory.view_key,
            edit_key: directory.edit_key,
            directory_id: directory.id,
            directory_slug: directory.slug,
            version: versionNumber,
            viewer,
          })
        } else {
          sendJson(response, 201, {
            id: created.file.id,
            slug,
            url: `/f/${slug}`,
            share_url: `/f/${slug}?key=${encodeURIComponent(view_key ?? '')}`,
            view_key,
            edit_key,
            version: versionNumber,
            viewer,
          })
        }
      } catch (error) {
        fs.rmSync(tmpFile, { force: true })
        if (target) fs.rmSync(target, { force: true })
        let message = (error as Error).message
        if (/UNIQUE constraint failed/i.test(message)) {
          let label = /file\.slug/.test(message) ? 'Slug' : 'Key'
          sendJson(response, 409, { error: `${label} already in use` })
          return
        }
        sendJson(response, 500, { error: message })
      }
      return
    }

    let restoreRoute =
      /^\/api\/admin\/files\/(\d+)\/versions\/(\d+)\/restore$/.exec(pathname)
    if (restoreRoute) {
      let id = Number(restoreRoute[1])
      let version_number = Number(restoreRoute[2])
      if (method !== 'POST') {
        sendJson(response, 405, { error: 'Method not allowed' })
        return
      }
      let auth = resolveAdmin(request, secrets, store)
      if (!canEdit(request, secrets, store, id)) {
        if (!auth.ok && hasAdminCookie(request)) {
          sendJson(response, auth.status, { error: auth.message })
        } else {
          sendJson(response, 401, { error: 'Unauthorized' })
        }
        return
      }
      if (auth.ok && auth.admin.role === 'api_key') {
        let file = store.getFile(id)
        if (!file || !adminOwnsFile(store, auth.admin, file)) {
          sendJson(response, 404, { error: 'File not found' })
          return
        }
      }
      if (!store.restoreVersion(id, version_number, new Date().toISOString())) {
        sendJson(response, 404, { error: 'Version not found or not deleted' })
        return
      }
      sendJson(response, 200, { ok: true })
      return
    }

    let adminFile =
      /^\/api\/admin\/files\/(\d+)(?:\/(purge|rotate-view|rotate-edit|versions|keys)(?:\/(\d+))?)?$/.exec(
        pathname,
      )
    if (adminFile) {
      let id = Number(adminFile[1])
      let action = adminFile[2]
      let version_number = adminFile[3] ? Number(adminFile[3]) : null
      let auth = resolveAdmin(request, secrets, store)
      let admin = auth.ok ? auth.admin : null
      // Writes are for the edit key too; destructive admin ops stay admin-only.
      let byEditKey =
        action === 'rotate-edit' ||
        // An edit key already outranks the file: it can rename, re-version and
        // delete, so rotating the view link is within the same grant.
        action === 'rotate-view' ||
        action === 'keys' ||
        (action === 'versions' && method !== 'GET') ||
        (method === 'PATCH' && !action) ||
        (method === 'DELETE' && !action)
      let allowed = byEditKey
        ? canEdit(request, secrets, store, id)
        : action === 'versions'
          ? isViewer(request, secrets, store, id)
          : admin !== null
      if (!allowed) {
        if (!auth.ok && hasAdminCookie(request)) {
          sendJson(response, auth.status, { error: auth.message })
        } else {
          sendJson(response, 401, { error: 'Unauthorized' })
        }
        return
      }
      if (admin?.role === 'api_key') {
        let file = store.getFile(id)
        if (!file || !adminOwnsFile(store, admin, file)) {
          sendJson(response, 404, { error: 'File not found' })
          return
        }
      }
      if (method === 'GET' && action === 'keys') {
        let file = store.getFile(id)
        if (!file || file.deleted_at) {
          sendJson(response, 404, { error: 'File not found' })
          return
        }
        if (file.directory_id !== null) {
          let directory = store.getDirectory(file.directory_id)
          if (!directory || directory.deleted_at) {
            sendJson(response, 404, { error: 'Directory not found' })
            return
          }
          // A member has no keys of its own: answer with the directory's.
          sendJson(response, 200, {
            view_key: directory.view_key,
            edit_key: directory.edit_key,
            share_url: `/d/${directory.slug}?key=${encodeURIComponent(directory.view_key)}`,
            directory_id: directory.id,
            directory_slug: directory.slug,
            url: `/d/${directory.slug}/${file.slug}`,
          })
          return
        }
        // Read-only: copying a link never rotates a key.
        sendJson(response, 200, {
          view_key: file.view_key,
          edit_key: file.edit_key,
          share_url: `/f/${file.slug}?key=${encodeURIComponent(file.view_key ?? '')}`,
        })
        return
      }
      if (method === 'GET' && action === 'versions') {
        let current = store.getCurrentVersion(id)
        let versions = await Promise.all(
          store.listVersions(id).map(async version => ({
            version: version.version,
            title: version.title,
            filename: version.filename,
            size: version.size,
            created_at: version.created_at,
            deleted: version.deleted_at !== null,
            current: version.version === current?.version,
            lines_added: version.lines_added,
            lines_removed: version.lines_removed,
            // The panel needs this to offer compare only for text/markdown —
            // a binary version has no source text to diff.
            viewer: resolveViewer(uploadsDir, version),
          })),
        )
        sendJson(response, 200, versions)
        return
      }
      if (method === 'DELETE' && action === 'versions') {
        if (version_number === null) {
          sendJson(response, 400, { error: 'Version number is required' })
          return
        }
        let active = store
          .listVersions(id)
          .filter(version => version.deleted_at === null)
        if (active.length <= 1 && active.some(v => v.version === version_number)) {
          sendJson(response, 409, {
            error: 'This is the only version — delete the file instead',
          })
          return
        }
        let blob = store.deleteVersion(id, version_number, new Date().toISOString())
        if (!blob) {
          sendJson(response, 404, { error: 'Version not found' })
          return
        }
        // The blob stays: a deleted version can be restored until the file is
        // purged, which is when the bytes actually go.
        response.writeHead(204, { 'Cache-Control': 'no-store' })
        response.end()
        return
      }
      if (method === 'DELETE' && !action) {
        if (!store.softDeleteFile(id, new Date().toISOString())) {
          sendJson(response, 404, { error: 'File not found' })
          return
        }
        response.writeHead(204, { 'Cache-Control': 'no-store' })
        response.end()
        return
      }
      if (method === 'POST' && action === 'purge') {
        let blobs = store.purgeFile(id)
        if (blobs.length === 0) {
          sendJson(response, 404, { error: 'File not found' })
          return
        }
        for (let blob of blobs) {
          fs.rmSync(blobPath(uploadsDir, blob.version_id, blob.filename), {
            force: true,
          })
        }
        response.writeHead(204, { 'Cache-Control': 'no-store' })
        response.end()
        return
      }
      if (method === 'PATCH' && !action) {
        let body: string
        try {
          body = await readBody(request)
        } catch {
          sendJson(response, 413, { error: 'Request too large' })
          return
        }
        let title = ''
        try {
          title = String((JSON.parse(body) as { title?: unknown }).title ?? '')
            .trim()
            .slice(0, 200)
        } catch {
          sendJson(response, 400, { error: 'Expected a JSON body' })
          return
        }
        if (!title) {
          sendJson(response, 400, { error: 'Title is required' })
          return
        }
        if (!store.updateCurrentTitle(id, title, new Date().toISOString())) {
          sendJson(response, 404, { error: 'File not found' })
          return
        }
        sendJson(response, 200, { ok: true, title })
        return
      }

      if (method === 'POST' && action === 'versions') {
        let file = store.getFile(id)
        if (!file || file.deleted_at) {
          sendJson(response, 404, { error: 'File not found' })
          return
        }
        let expected = Number(request.headers['x-expected-version'])
        if (!Number.isInteger(expected) || expected < 1) {
          sendJson(response, 400, { error: 'X-Expected-Version is required' })
          return
        }
        let upload = await receiveUpload(
          request,
          response,
          uploadsDir,
          options.maxUploadBytes,
        )
        if (!upload) return

        let counts = lineCountsForUpload({
          fileId: id,
          tmpFile: upload.tmpFile,
          filename: upload.filename,
          mime: upload.mime,
          size: upload.size,
        })

        let target: string | null = null
        try {
          let result = store.insertVersion({
            file_id: id,
            expectedVersion: expected,
            version: {
              filename: upload.filename,
              size: upload.size,
              title: upload.title,
              mime_type: upload.mime,
              lines_added: counts.lines_added,
              lines_removed: counts.lines_removed,
              now: new Date().toISOString(),
            },
            onBlobReady: versionId => {
              target = blobPath(uploadsDir, versionId, upload.filename)
              fs.mkdirSync(path.dirname(target), { recursive: true })
              fs.renameSync(upload.tmpFile, target)
            },
          })
          if (!result.ok) {
            fs.rmSync(upload.tmpFile, { force: true })
            sendJson(response, 409, {
              error: 'Version conflict',
              current_version: result.current_version,
            })
            return
          }
          sendJson(response, 200, {
            id: file.id,
            slug: file.slug,
            version: result.version.version,
            title: result.version.title,
            filename: result.version.filename,
            size: result.version.size,
            viewer: resolveViewer(uploadsDir, result.version),
            updated_at: result.version.updated_at,
          })
        } catch (error) {
          fs.rmSync(upload.tmpFile, { force: true })
          if (target) fs.rmSync(target, { force: true })
          sendJson(response, 500, { error: (error as Error).message })
        }
        return
      }

      if (
        method === 'POST' &&
        (action === 'rotate-edit' || action === 'rotate-view')
      ) {
        let file = store.getFile(id)
        if (file && file.directory_id !== null) {
          sendJson(response, 400, {
            error:
              'Directory members share the directory keys; rotate the directory key instead',
          })
          return
        }
      }

      if (method === 'POST' && action === 'rotate-edit') {
        let supplied = decodeHeader(request.headers['x-edit-key']).trim()
        if (supplied) {
          let problem = keyProblem(supplied)
          if (problem) {
            sendJson(response, 400, { error: `Edit key ${problem}` })
            return
          }
        }
        let edit_key = supplied || randomKey(EDIT_KEY_PREFIX)
        let ok: boolean
        try {
          ok = store.rotateEditKey(id, edit_key, new Date().toISOString())
        } catch (error) {
          if (/UNIQUE constraint failed/i.test((error as Error).message)) {
            sendJson(response, 409, { error: 'Edit key already in use' })
            return
          }
          throw error
        }
        if (!ok) {
          sendJson(response, 404, { error: 'File not found' })
          return
        }
        sendJson(response, 200, { edit_key: edit_key })
        return
      }

      if (method === 'POST' && action === 'rotate-view') {
        let supplied = decodeHeader(request.headers['x-view-key']).trim()
        if (supplied) {
          let problem = keyProblem(supplied)
          if (problem) {
            sendJson(response, 400, { error: `View key ${problem}` })
            return
          }
        }
        let view_key = supplied || randomKey(VIEW_KEY_PREFIX)
        let ok: boolean
        try {
          ok = store.rotateViewKey(id, view_key, null, new Date().toISOString())
        } catch (error) {
          if (/UNIQUE constraint failed/i.test((error as Error).message)) {
            sendJson(response, 409, { error: 'View key already in use' })
            return
          }
          throw error
        }
        if (!ok) {
          sendJson(response, 404, { error: 'File not found' })
          return
        }
        let file = store.getFile(id)
        sendJson(response, 200, {
          view_key: view_key,
          share_url: `/f/${file?.slug ?? id}?key=${encodeURIComponent(view_key)}`,
        })
        return
      }
      sendJson(response, 405, { error: 'Method not allowed' })
      return
    }

    if (pathname === '/api/admin/directories' && method === 'GET') {
      let admin = requireAdmin(request, response, secrets, store)
      if (!admin) return
      let owner_id = apiKeyScope(admin)
      let limit = DEFAULT_ADMIN_PAGE_SIZE
      let rawLimit = url.searchParams.get('limit')
      if (rawLimit !== null && rawLimit !== '') {
        if (!/^\d+$/.test(rawLimit)) {
          sendJson(response, 400, { error: 'Invalid limit' })
          return
        }
        limit = Number(rawLimit)
        if (!Number.isSafeInteger(limit) || limit < 1) {
          sendJson(response, 400, { error: 'Invalid limit' })
          return
        }
        limit = Math.min(limit, MAX_ADMIN_PAGE_SIZE)
      }

      let offset = 0
      let rawOffset = url.searchParams.get('offset')
      if (rawOffset !== null && rawOffset !== '') {
        if (!/^\d+$/.test(rawOffset)) {
          sendJson(response, 400, { error: 'Invalid offset' })
          return
        }
        offset = Number(rawOffset)
        if (!Number.isSafeInteger(offset)) {
          sendJson(response, 400, { error: 'Invalid offset' })
          return
        }
      }

      let page = store.listDirectoriesPage({
        owner_id,
        query: url.searchParams.get('q') ?? '',
        limit,
        offset,
      })
      let directories = page.directories.map(directory => ({
        id: directory.id,
        slug: directory.slug,
        title: directory.title,
        owner_id: directory.owner_id,
        url: `/d/${directory.slug}`,
        share_url: `/d/${directory.slug}?key=${encodeURIComponent(directory.view_key)}`,
        view_key: directory.view_key,
        edit_key: directory.edit_key,
        updated_at: directory.updated_at,
        last_viewed_at: directory.last_viewed_at,
        view_count: directory.view_count,
        file_count: store.listDirectoryFiles(directory.id).length,
      }))
      sendJson(response, 200, {
        directories,
        total: page.total,
        limit,
        offset,
      })
      return
    }

    if (pathname === '/api/admin/directories' && method === 'POST') {
      let admin = requireAdmin(request, response, secrets, store)
      if (!admin) return
      let owner_id = apiKeyScope(admin)
      let body: string
      try {
        body = await readBody(request)
      } catch {
        sendJson(response, 413, { error: 'Request too large' })
        return
      }
      let input: {
        title?: unknown
        name?: unknown
        slug?: unknown
        view_key?: unknown
        edit_key?: unknown
      }
      try {
        input = JSON.parse(body) as typeof input
      } catch {
        sendJson(response, 400, { error: 'Expected a JSON body' })
        return
      }
      let title = String(input.title ?? input.name ?? input.slug ?? '')
        .trim()
        .slice(0, 200)
      if (!title) {
        sendJson(response, 400, { error: 'Title is required' })
        return
      }
      let suppliedSlug = String(input.slug ?? '').trim()
      if (suppliedSlug && !validSlug(suppliedSlug)) {
        sendJson(response, 400, {
          error: 'Slug must be 1-64 URL-safe characters',
        })
        return
      }
      let suppliedView = String(input.view_key ?? '').trim()
      let suppliedEdit = String(input.edit_key ?? '').trim()
      if (suppliedView) {
        let problem = keyProblem(suppliedView)
        if (problem) {
          sendJson(response, 400, { error: `View key ${problem}` })
          return
        }
        if (
          store.findFileByViewKey(suppliedView) ||
          store.findFileByEditKey(suppliedView)
        ) {
          sendJson(response, 409, { error: 'View key already in use' })
          return
        }
      }
      if (suppliedEdit) {
        let problem = keyProblem(suppliedEdit)
        if (problem) {
          sendJson(response, 400, { error: `Edit key ${problem}` })
          return
        }
        if (
          store.findFileByViewKey(suppliedEdit) ||
          store.findFileByEditKey(suppliedEdit)
        ) {
          sendJson(response, 409, { error: 'Edit key already in use' })
          return
        }
      }
      let slug =
        suppliedSlug ||
        nextFreeDirectorySlug(store, inferDirectorySlug(title))
      let view_key = suppliedView || randomKey(VIEW_KEY_PREFIX)
      let edit_key = suppliedEdit || randomKey(EDIT_KEY_PREFIX)
      try {
        let created = store.createDirectory({
          slug,
          title,
          view_key,
          edit_key,
          owner_id: owner_id ?? null,
          now: new Date().toISOString(),
        })
        sendJson(response, 201, {
          id: created.id,
          slug: created.slug,
          title: created.title,
          owner_id: created.owner_id,
          url: `/d/${created.slug}`,
          share_url: `/d/${created.slug}?key=${encodeURIComponent(created.view_key)}`,
          view_key: created.view_key,
          edit_key: created.edit_key,
        })
      } catch (error) {
        let message = (error as Error).message
        if (/UNIQUE constraint failed/i.test(message)) {
          let label = /directory\.slug/.test(message) ? 'Slug' : 'Key'
          sendJson(response, 409, { error: `${label} already in use` })
          return
        }
        sendJson(response, 500, { error: message })
      }
      return
    }

    if (pathname === '/api/admin/directories/import' && method === 'POST') {
      let adminAuth = resolveAdmin(request, secrets, store)
      let admin = adminAuth.ok ? adminAuth.admin : null
      let owner_id = admin ? (apiKeyScope(admin) ?? null) : null
      let suppliedDirectory = decodeHeader(request.headers['x-directory']).trim()
      let suppliedName = decodeHeader(request.headers['x-name']).trim()
      if (suppliedDirectory && suppliedName) {
        sendJson(response, 400, {
          error: 'Send either X-Directory or X-Name, not both',
        })
        return
      }
      if (!suppliedDirectory && !suppliedName) {
        sendJson(response, 400, {
          error: 'X-Directory or X-Name is required',
        })
        return
      }
      let existingDirectory: DirectoryRow | null = null
      if (suppliedDirectory) {
        let found = store.getDirectoryBySlug(suppliedDirectory)
        if (
          !found ||
          found.deleted_at ||
          (admin?.role === 'api_key' && !adminOwnsDirectory(admin, found))
        ) {
          sendJson(response, 404, { error: 'Directory not found' })
          return
        }
        if (!canEditDirectory(request, secrets, store, found.id)) {
          if (!adminAuth.ok && hasAdminCookie(request)) {
            sendJson(response, adminAuth.status, { error: adminAuth.message })
          } else {
            sendJson(response, 401, { error: 'Unauthorized' })
          }
          return
        }
        existingDirectory = found
      } else {
        if (!adminAuth.ok) {
          sendJson(response, adminAuth.status, { error: adminAuth.message })
          return
        }
        let inferred = inferDirectorySlug(suppliedName)
        if (store.getDirectoryBySlug(inferred)) {
          sendJson(response, 409, { error: 'Slug already in use' })
          return
        }
      }

      let upload = await receiveUpload(
        request,
        response,
        uploadsDir,
        options.maxUploadBytes,
      )
      if (!upload) return
      let tmpFile = upload.tmpFile
      let archive: Awaited<ReturnType<typeof openZip>> | null = null
      let staging: {
        entry: ZipEntry
        stagedFile: string
        filename: string
        size: number
      }[] = []
      let skipped: string[] = []
      let targets: string[] = []
      let committed = false
      try {
        try {
          archive = await openZip(tmpFile, {
            maxEntries: 0xffff,
            maxEntrySize: options.maxUploadBytes,
            maxTotalSize: MAX_IMPORT_TOTAL_BYTES,
          })
        } catch (error) {
          let status =
            error instanceof ZipError &&
            (error.code === 'too-many-entries' || error.code === 'size-limit')
              ? 413
              : 400
          sendJson(response, status, {
            error: error instanceof Error ? error.message : 'Not a zip archive',
          })
          return
        }

        let usable = archive.entries.filter(entry => {
          if (isJunkImportPath(entry.path)) {
            skipped.push(entry.path)
            return false
          }
          return true
        })
        if (usable.length === 0) {
          sendJson(response, 400, { error: 'Zip archive has no usable files' })
          return
        }

        // Extract to staging files first: every entry's declared size, actual
        // size and CRC are verified before any database row is created.
        for (let entry of usable) {
          let stagedFile = path.join(tmpDir, randomUUID())
          try {
            await pipeline(
              archive.openEntry(entry),
              fs.createWriteStream(stagedFile, { mode: 0o600 }),
            )
          } catch (error) {
            fs.rmSync(stagedFile, { force: true })
            let status =
              error instanceof ZipError && error.code === 'size-limit'
                ? 413
                : 400
            sendJson(response, status, {
              error:
                error instanceof Error
                  ? error.message
                  : 'Could not extract zip entry',
            })
            return
          }
          staging.push({
            entry,
            stagedFile,
            filename: entry.path,
            size: entry.size,
          })
        }
        await archive.close()
        archive = null

        let now = new Date().toISOString()
        let directoryInput: NewDirectory | undefined
        if (!existingDirectory) {
          let slug = inferDirectorySlug(suppliedName)
          if (store.getDirectoryBySlug(slug)) {
            sendJson(response, 409, { error: 'Slug already in use' })
            return
          }
          directoryInput = {
            slug,
            title: suppliedName.slice(0, 200),
            view_key: randomKey(VIEW_KEY_PREFIX),
            edit_key: randomKey(EDIT_KEY_PREFIX),
            owner_id,
            now,
          }
        }

        let reserved = new Set<string>()
        let plan = staging.map(item => {
          let mime = mimeForFilename(item.filename)
          let slug = nextFreeSlug(
            store,
            inferSlug(item.filename),
            existingDirectory?.id ?? null,
            reserved,
          )
          reserved.add(slug)
          let title =
            viewerForMime(mime, item.filename) === 'markdown'
              ? deriveMarkdownTitle(
                  readHead(item.stagedFile).toString('utf8'),
                ) ?? titleFromFilename(item.filename)
              : titleFromFilename(item.filename)
          return { ...item, mime, slug, title }
        })

        let result
        try {
          result = store.createFilesWithVersions({
            directory: directoryInput,
            files: plan.map(item => ({
              file: {
                slug: item.slug,
                directory_id: existingDirectory?.id ?? null,
                view_key: null,
                edit_key: null,
                owner_id,
                now,
              },
              version: {
                filename: item.filename,
                size: item.size,
                title: item.title,
                mime_type: item.mime,
                now,
              },
              onBlobReady: versionId => {
                let target = blobPath(uploadsDir, versionId, item.filename)
                fs.mkdirSync(path.dirname(target), { recursive: true })
                fs.renameSync(item.stagedFile, target)
                targets.push(target)
              },
            })),
          })
          committed = true
        } catch (error) {
          let message = (error as Error).message
          if (/UNIQUE constraint failed/i.test(message)) {
            sendJson(response, 409, { error: 'Slug already in use' })
            return
          }
          sendJson(response, 500, { error: message })
          return
        }

        let directoryRow = result.directory ?? existingDirectory
        if (!directoryRow) {
          sendJson(response, 500, { error: 'Directory vanished after import' })
          return
        }
        let files = result.files.map((item, index) => ({
          slug: item.file.slug,
          filename: item.version?.filename ?? plan[index].filename,
          size: item.version?.size ?? plan[index].size,
          viewer: item.version
            ? resolveViewer(uploadsDir, item.version)
            : 'download',
        }))
        sendJson(response, 201, {
          directory: {
            id: directoryRow.id,
            slug: directoryRow.slug,
            title: directoryRow.title,
            owner_id: directoryRow.owner_id,
            url: `/d/${directoryRow.slug}`,
            share_url: `/d/${directoryRow.slug}?key=${encodeURIComponent(directoryRow.view_key)}`,
            view_key: directoryRow.view_key,
            edit_key: directoryRow.edit_key,
          },
          files,
          skipped,
        })
      } finally {
        if (archive) await Promise.resolve(archive.close()).catch(() => {})
        fs.rmSync(tmpFile, { force: true })
        for (let item of staging) {
          fs.rmSync(item.stagedFile, { force: true })
        }
        if (!committed) {
          for (let target of targets) fs.rmSync(target, { force: true })
        }
      }
      return
    }

    let adminDirectoryFiles =
      /^\/api\/admin\/directories\/(\d+)\/files$/.exec(pathname)
    if (adminDirectoryFiles) {
      if (method !== 'GET') {
        sendJson(response, 405, { error: 'Method not allowed' })
        return
      }
      let admin = requireAdmin(request, response, secrets, store)
      if (!admin) return
      let id = Number(adminDirectoryFiles[1])
      let directory = store.getDirectory(id)
      if (
        !directory ||
        directory.deleted_at ||
        !adminOwnsDirectory(admin, directory)
      ) {
        sendJson(response, 404, { error: 'Directory not found' })
        return
      }
      let limit = DEFAULT_ADMIN_PAGE_SIZE
      let rawLimit = url.searchParams.get('limit')
      if (rawLimit !== null && rawLimit !== '') {
        if (!/^\d+$/.test(rawLimit)) {
          sendJson(response, 400, { error: 'Invalid limit' })
          return
        }
        limit = Number(rawLimit)
        if (!Number.isSafeInteger(limit) || limit < 1) {
          sendJson(response, 400, { error: 'Invalid limit' })
          return
        }
        limit = Math.min(limit, MAX_ADMIN_PAGE_SIZE)
      }
      let offset = 0
      let rawOffset = url.searchParams.get('offset')
      if (rawOffset !== null && rawOffset !== '') {
        if (!/^\d+$/.test(rawOffset)) {
          sendJson(response, 400, { error: 'Invalid offset' })
          return
        }
        offset = Number(rawOffset)
        if (!Number.isSafeInteger(offset)) {
          sendJson(response, 400, { error: 'Invalid offset' })
          return
        }
      }
      let owner_id = apiKeyScope(admin)
      let page = store.listFilesPage({
        directory_id: id,
        owner_id,
        query: url.searchParams.get('q') ?? '',
        limit,
        offset,
      })
      let files = await adminFileRows(page, owner_id)
      sendJson(response, 200, { files, total: page.total, limit, offset })
      return
    }

    let adminDirectory =
      /^\/api\/admin\/directories\/(\d+)(?:\/(keys|rotate-view|rotate-edit))?$/.exec(
        pathname,
      )
    if (adminDirectory) {
      let id = Number(adminDirectory[1])
      let action = adminDirectory[2]
      let auth = resolveAdmin(request, secrets, store)
      if (!canEditDirectory(request, secrets, store, id)) {
        if (!auth.ok && hasAdminCookie(request)) {
          sendJson(response, auth.status, { error: auth.message })
        } else {
          sendJson(response, 401, { error: 'Unauthorized' })
        }
        return
      }
      if (auth.ok && auth.admin.role === 'api_key') {
        let directory = store.getDirectory(id)
        if (!directory || !adminOwnsDirectory(auth.admin, directory)) {
          sendJson(response, 404, { error: 'Directory not found' })
          return
        }
      }
      if (method === 'GET' && action === 'keys') {
        let directory = store.getDirectory(id)
        if (!directory || directory.deleted_at) {
          sendJson(response, 404, { error: 'Directory not found' })
          return
        }
        sendJson(response, 200, {
          view_key: directory.view_key,
          edit_key: directory.edit_key,
          share_url: `/d/${directory.slug}?key=${encodeURIComponent(directory.view_key)}`,
        })
        return
      }
      if (method === 'DELETE' && !action) {
        if (!store.softDeleteDirectory(id, new Date().toISOString())) {
          sendJson(response, 404, { error: 'Directory not found' })
          return
        }
        response.writeHead(204, { 'Cache-Control': 'no-store' })
        response.end()
        return
      }
      if (method === 'PATCH' && !action) {
        let body: string
        try {
          body = await readBody(request)
        } catch {
          sendJson(response, 413, { error: 'Request too large' })
          return
        }
        let title = ''
        try {
          title = String((JSON.parse(body) as { title?: unknown }).title ?? '')
            .trim()
            .slice(0, 200)
        } catch {
          sendJson(response, 400, { error: 'Expected a JSON body' })
          return
        }
        if (!title) {
          sendJson(response, 400, { error: 'Title is required' })
          return
        }
        if (!store.updateDirectoryTitle(id, title, new Date().toISOString())) {
          sendJson(response, 404, { error: 'Directory not found' })
          return
        }
        sendJson(response, 200, { ok: true, title })
        return
      }
      if (method === 'POST' && action === 'rotate-edit') {
        let supplied = decodeHeader(request.headers['x-edit-key']).trim()
        if (supplied) {
          let problem = keyProblem(supplied)
          if (problem) {
            sendJson(response, 400, { error: `Edit key ${problem}` })
            return
          }
        }
        let edit_key = supplied || randomKey(EDIT_KEY_PREFIX)
        try {
          if (
            store.findFileByViewKey(edit_key) ||
            store.findFileByEditKey(edit_key)
          ) {
            sendJson(response, 409, { error: 'Edit key already in use' })
            return
          }
          if (
            !store.rotateDirectoryEditKey(
              id,
              edit_key,
              new Date().toISOString(),
            )
          ) {
            sendJson(response, 404, { error: 'Directory not found' })
            return
          }
        } catch (error) {
          if (/UNIQUE constraint failed/i.test((error as Error).message)) {
            sendJson(response, 409, { error: 'Edit key already in use' })
            return
          }
          throw error
        }
        sendJson(response, 200, { edit_key })
        return
      }
      if (method === 'POST' && action === 'rotate-view') {
        let supplied = decodeHeader(request.headers['x-view-key']).trim()
        if (supplied) {
          let problem = keyProblem(supplied)
          if (problem) {
            sendJson(response, 400, { error: `View key ${problem}` })
            return
          }
        }
        let view_key = supplied || randomKey(VIEW_KEY_PREFIX)
        try {
          if (
            store.findFileByViewKey(view_key) ||
            store.findFileByEditKey(view_key)
          ) {
            sendJson(response, 409, { error: 'View key already in use' })
            return
          }
          if (
            !store.rotateDirectoryViewKey(
              id,
              view_key,
              new Date().toISOString(),
            )
          ) {
            sendJson(response, 404, { error: 'Directory not found' })
            return
          }
        } catch (error) {
          if (/UNIQUE constraint failed/i.test((error as Error).message)) {
            sendJson(response, 409, { error: 'View key already in use' })
            return
          }
          throw error
        }
        let directory = store.getDirectory(id)
        sendJson(response, 200, {
          view_key,
          share_url: `/d/${directory?.slug ?? id}?key=${encodeURIComponent(view_key)}`,
        })
        return
      }
      sendJson(response, 405, { error: 'Method not allowed' })
      return
    }

    if (pathname === '/admin/login' && method === 'POST') {
      let retryAfter = retryAfterSeconds('login', request)
      if (retryAfter) {
        response.writeHead(429, {
          'Retry-After': String(retryAfter),
          'Content-Type': 'text/plain; charset=utf-8',
        })
        response.end('Too many wrong keys. Try again later.')
        return
      }
      let body: string
      try {
        body = await readBody(request)
      } catch {
        sendHtml(
          response,
          413,
          adminLoginHtml(options.brand, 'Request too large'),
        )
        return
      }
      let key = new URLSearchParams(body).get('key') ?? ''
      let login = checkAdminKey(store, secrets, key, new Date().toISOString())
      if (!login.ok) {
        recordFailure('login', request)
        sendHtml(response, 401, adminLoginHtml(options.brand, login.message))
        return
      }
      clearFailures('login', request)
      response.writeHead(302, {
        Location: '/admin',
        'Set-Cookie': adminCookie(
          secrets,
          isSecure(request),
          login.key_id ?? undefined,
        ),
        'Cache-Control': 'no-store',
      })
      response.end()
      return
    }

    if (pathname === '/admin/logout' && method === 'POST') {
      response.writeHead(302, {
        Location: '/admin',
        'Set-Cookie': `${ADMIN_COOKIE}=; Path=/; HttpOnly; Max-Age=0`,
        'Cache-Control': 'no-store',
      })
      response.end()
      return
    }

    if (
      (pathname === '/admin' ||
        /^\/admin\/directories\/\d+$/.test(pathname)) &&
      method === 'GET'
    ) {
      let auth = resolveAdmin(request, secrets, store)
      if (!auth.ok) {
        response.writeHead(302, { Location: '/', 'Cache-Control': 'no-store' })
        response.end()
        return
      }
      let directoryPage = /^\/admin\/directories\/(\d+)$/.exec(pathname)
      if (directoryPage && auth.admin.role === 'api_key') {
        let directory = store.getDirectory(Number(directoryPage[1]))
        if (
          !directory ||
          directory.deleted_at ||
          !adminOwnsDirectory(auth.admin, directory)
        ) {
          sendHtml(
            response,
            404,
            adminPage(
              options.brand,
              '<main><div class="card"><h1>Directory not found</h1></div></main>',
            ),
          )
          return
        }
        recordOpenedForKey(store, auth.admin.key_id, {
          kind: 'directory',
          slug: directory.slug,
          name: directory.title || directory.slug,
          url: `/admin/directories/${directory.id}`,
        })
      }
      sendHtml(
        response,
        200,
        adminAppHtml(options.brand, auth.admin, Boolean(directoryPage)),
      )
      return
    }

    if (pathname === '/' && method === 'GET') {
      if (isAdmin(request, secrets, store)) {
        response.writeHead(302, { Location: '/admin' })
        response.end()
        return
      }
      sendHtml(response, 200, adminLoginHtml(options.brand))
      return
    }

    if (pathname === '/api/forget-key' && method === 'POST') {
      // Forget this browser's per-file key cookie. Harmless unauthenticated.
      let body: string
      try {
        body = await readBody(request)
      } catch {
        sendJson(response, 413, { error: 'Request too large' })
        return
      }
      let slug = ''
      let directorySlug = ''
      try {
        let payload = JSON.parse(body) as {
          slug?: unknown
          directory?: unknown
        }
        slug = String(payload.slug ?? '')
        directorySlug = String(payload.directory ?? '')
      } catch {
        let params = new URLSearchParams(body)
        slug = params.get('slug') ?? ''
        directorySlug = params.get('directory') ?? ''
      }
      if (directorySlug) {
        let directory = store.getDirectoryBySlug(directorySlug)
        if (!directory) {
          sendJson(response, 404, { error: 'Directory not found' })
          return
        }
        response.writeHead(204, {
          'Cache-Control': 'no-store',
          'Set-Cookie': `${viewCookieName(directory.id)}=; Path=/; HttpOnly; Max-Age=0`,
        })
        response.end()
        return
      }
      let file = slug ? store.getFileBySlug(slug) : null
      if (!file) {
        sendJson(response, 404, { error: 'File not found' })
        return
      }
      response.writeHead(204, {
        'Cache-Control': 'no-store',
        'Set-Cookie': `${viewCookieName(file.id)}=; Path=/; HttpOnly; Max-Age=0`,
      })
      response.end()
      return
    }

    let directoryMemberEntriesApi =
      /^\/api\/directories\/([^/]+)\/files\/([^/]+)\/entries$/.exec(pathname)
    let directoryMemberApi =
      /^\/api\/directories\/([^/]+)\/files\/([^/]+)$/.exec(pathname)
    let directoryMemberMatch = directoryMemberEntriesApi ?? directoryMemberApi
    let directoryApi = /^\/api\/directories\/([^/]+)\/?$/.exec(pathname)
    if ((directoryMemberMatch || directoryApi) && method === 'GET') {
      let retryAfter = bearerRetryAfter(store, request)
      if (retryAfter) {
        response.writeHead(429, {
          'Retry-After': String(retryAfter),
          'Content-Type': 'application/json; charset=utf-8',
        })
        response.end(JSON.stringify({ error: 'Too many wrong keys' }))
        return
      }
      let directorySlug = decodeId(directoryMemberMatch?.[1] ?? directoryApi?.[1] ?? '')
      let directory = directorySlug
        ? store.getDirectoryBySlug(directorySlug)
        : null
      if (!directory || directory.deleted_at) {
        sendJson(response, 404, { error: 'Directory not found' })
        return
      }
      if (!isDirectoryViewer(request, secrets, store, directory)) {
        sendJson(response, 401, { error: 'Unauthorized' })
        return
      }
      let kind = directoryKeyKind(request, secrets, store, directory)
      let editable = kind === 'admin' || kind === 'edit'
      let labelKind = kind
      let page_key = decodeHeader(request.headers['x-page-key']).trim()
      if (page_key) {
        if (page_key === directory.edit_key) labelKind = 'edit'
        else if (page_key === directory.view_key) labelKind = 'view'
      }

      if (directoryMemberMatch) {
        let slug = decodeId(directoryMemberMatch[2])
        let file = slug ? store.getMemberFile(directory.id, slug) : null
        if (!file || file.deleted_at) {
          sendJson(response, 404, { error: 'File not found' })
          return
        }
        let requested_version = url.searchParams.get('version')
        let allow_deleted = url.searchParams.get('allow_deleted') === '1'
        let version = requested_version
          ? store.getVersion(file.id, Number(requested_version))
          : store.getCurrentVersion(file.id)
        if (!version || (version.deleted_at && !allow_deleted)) {
          sendJson(response, 404, { error: 'Version not found' })
          return
        }
        if (directoryMemberEntriesApi) {
          await serveArchiveEntries(response, version)
          return
        }
        let currentVersion = store.getCurrentVersion(file.id)
        let fileKind = keyKindFor(request, secrets, store, file)
        let fileEditable = fileKind === 'admin' || fileKind === 'edit'
        let viewer = resolveViewer(uploadsDir, version)
        let head = {
          id: file.id,
          slug: file.slug,
          directory_id: directory.id,
          directory_slug: directory.slug,
          directory_title: directory.title,
          directory_url: `/d/${directory.slug}`,
          viewer,
          title: version.title,
          filename: version.filename,
          mime_type: version.mime_type,
          size: version.size,
          version: version.version,
          updated_at: version.updated_at,
          raw_url: `/d/${directory.slug}/raw/${encodeURIComponent(file.slug)}?version=${version.version}`,
          editable: fileEditable,
          key_kind: labelKind,
          admin: fileKind === 'admin',
          is_current: version.version === currentVersion?.version,
          current_version: currentVersion?.version ?? null,
        }
        recordOpenedForSession(request, secrets, store, {
          kind: 'member',
          slug: file.slug,
          directory: directory.slug,
          name: version.title || version.filename || file.slug,
          url: `/d/${encodeURIComponent(directory.slug)}/${encodeURIComponent(file.slug)}`,
        })
        if (viewer === 'markdown' || viewer === 'text') {
          sendJson(response, 200, {
            ...head,
            content: readBlob(uploadsDir, version),
          })
        } else {
          sendJson(response, 200, head)
        }
        return
      }

      let files = (
        await Promise.all(
          store.listDirectoryFiles(directory.id).map(async item => {
            let { file, version } = item
            if (!version) return null
            return {
              id: file.id,
              slug: file.slug,
              viewer: resolveViewer(uploadsDir, version),
              title: version.title,
              filename: version.filename,
              mime_type: version.mime_type,
              size: version.size,
              version: version.version,
              updated_at: version.updated_at,
              url: `/d/${directory.slug}/${file.slug}`,
              raw_url: `/d/${directory.slug}/raw/${encodeURIComponent(file.slug)}?version=${version.version}`,
            }
          }),
        )
      ).filter(item => item !== null)
      if (kind === 'view') {
        try {
          store.recordDirectoryView(directory.id, new Date().toISOString())
        } catch {
          // view tracking must never break serving
        }
      }
      recordOpenedForSession(request, secrets, store, {
        kind: 'directory',
        slug: directory.slug,
        name: directory.title || directory.slug,
        url: `/d/${encodeURIComponent(directory.slug)}`,
      })
      sendJson(response, 200, {
        id: directory.id,
        slug: directory.slug,
        title: directory.title,
        url: `/d/${directory.slug}`,
        editable,
        key_kind: labelKind,
        admin: kind === 'admin',
        files,
      })
      return
    }

    let fileEntriesApi = /^\/api\/files\/([^/]+)\/entries$/.exec(pathname)
    if (fileEntriesApi && method === 'GET') {
      let retryAfter = bearerRetryAfter(store, request)
      if (retryAfter) {
        response.writeHead(429, {
          'Retry-After': String(retryAfter),
          'Content-Type': 'application/json; charset=utf-8',
        })
        response.end(JSON.stringify({ error: 'Too many wrong keys' }))
        return
      }
      let slug = decodeId(fileEntriesApi[1])
      let file = slug ? store.getFileBySlug(slug) : null
      if (!file || file.deleted_at) {
        sendJson(response, 404, { error: 'File not found' })
        return
      }
      if (!isViewer(request, secrets, store, file.id)) {
        sendJson(response, 401, { error: 'Unauthorized' })
        return
      }
      let requested_version = url.searchParams.get('version')
      let allow_deleted = url.searchParams.get('allow_deleted') === '1'
      let version = requested_version
        ? store.getVersion(file.id, Number(requested_version))
        : store.getCurrentVersion(file.id)
      if (!version || (version.deleted_at && !allow_deleted)) {
        sendJson(response, 404, { error: 'Version not found' })
        return
      }
      await serveArchiveEntries(response, version)
      return
    }

    if (pathname.startsWith('/api/files/') && method === 'GET') {
      let retryAfter = bearerRetryAfter(store, request)
      if (retryAfter) {
        response.writeHead(429, {
          'Retry-After': String(retryAfter),
          'Content-Type': 'application/json; charset=utf-8',
        })
        response.end(JSON.stringify({ error: 'Too many wrong keys' }))
        return
      }
      let slug = decodeId(pathname.slice('/api/files/'.length))
      let file = slug ? store.getFileBySlug(slug) : null
      if (!file || file.deleted_at) {
        sendJson(response, 404, { error: 'File not found' })
        return
      }
      if (!isViewer(request, secrets, store, file.id)) {
        sendJson(response, 401, { error: 'Unauthorized' })
        return
      }
      let requested_version = url.searchParams.get('version')
      // The compare picker offers deleted versions, whose blobs are kept.
      // Links without this opt-in still 404, so a deleted version's URL does
      // not quietly keep showing its old bytes.
      let allow_deleted = url.searchParams.get('allow_deleted') === '1'
      let version = requested_version
        ? store.getVersion(file.id, Number(requested_version))
        : store.getCurrentVersion(file.id)
      if (!version || (version.deleted_at && !allow_deleted)) {
        sendJson(response, 404, { error: 'Version not found' })
        return
      }
      let currentVersion = store.getCurrentVersion(file.id)
      let kind = keyKindFor(request, secrets, store, file)
      let editable = kind === 'admin' || kind === 'edit'
      // The page may have been opened with a key while also holding a session;
      // the key in the URL is what the user is sharing, so label that first —
      // but capabilities still come from the session, not from the label.
      let labelKind = kind
      let page_key = decodeHeader(request.headers['x-page-key']).trim()
      if (page_key) {
        if (page_key === file.edit_key) labelKind = 'edit'
        else if (page_key === file.view_key) labelKind = 'view'
      }
      let viewer = resolveViewer(uploadsDir, version)
      let head = {
        id: file.id,
        slug: file.slug,
        viewer,
        title: version.title,
        filename: version.filename,
        mime_type: version.mime_type,
        size: version.size,
        version: version.version,
        updated_at: version.updated_at,
        raw_url: `/raw/${file.slug}?version=${version.version}`,
        editable,
        key_kind: labelKind,
        admin: kind === 'admin',
        is_current: version.version === currentVersion?.version,
        current_version: currentVersion?.version ?? null,
      }
      recordOpenedForSession(request, secrets, store, {
        kind: 'file',
        slug: file.slug,
        name: version.title || version.filename || file.slug,
        url: `/f/${encodeURIComponent(file.slug)}`,
      })
      if (kind === 'view') {
        try {
          store.recordFileView(file.id, new Date().toISOString())
        } catch {
          // view tracking must never break serving
        }
      }
      if (viewer === 'markdown' || viewer === 'text') {
        sendJson(response, 200, { ...head, content: readBlob(uploadsDir, version) })
      } else {
        // Binary (or too large to send inline): the client shows a card.
        sendJson(response, 200, head)
      }
      return
    }

    if (
      pathname.startsWith('/raw/') &&
      (method === 'GET' || method === 'HEAD')
    ) {
      let retryAfter = bearerRetryAfter(store, request)
      if (retryAfter) {
        response.writeHead(429, {
          'Retry-After': String(retryAfter),
          'Content-Type': 'text/plain; charset=utf-8',
        })
        response.end('Too many wrong keys')
        return
      }
      let slug = decodeId(pathname.slice('/raw/'.length))
      let file = slug ? store.getFileBySlug(slug) : null
      if (!file || file.deleted_at) {
        response.writeHead(404)
        response.end('Not found')
        return
      }
      if (!isViewer(request, secrets, store, file.id)) {
        response.writeHead(401)
        response.end('Unauthorized')
        return
      }
      let requested_version = url.searchParams.get('version')
      let version = requested_version
        ? store.getVersion(file.id, Number(requested_version))
        : store.getCurrentVersion(file.id)
      if (!version || version.deleted_at) {
        response.writeHead(404)
        response.end('Not found')
        return
      }
      let entryPath = url.searchParams.get('entry')
      if (entryPath !== null) {
        await serveZipEntry(request, response, version, entryPath, method)
        return
      }
      if (url.searchParams.get('preview') === '1' && isHtmlVersion(version)) {
        await serveHtmlPreview(request, response, version, method)
        return
      }
      await serveRawVersion(request, response, version, method)
      return
    }

    let directoryRawRoute = /^\/d\/([^/]+)\/raw\/(.+)$/.exec(pathname)
    if (
      directoryRawRoute &&
      (method === 'GET' || method === 'HEAD')
    ) {
      let retryAfter = bearerRetryAfter(store, request)
      if (retryAfter) {
        response.writeHead(429, {
          'Retry-After': String(retryAfter),
          'Content-Type': 'text/plain; charset=utf-8',
        })
        response.end('Too many wrong keys')
        return
      }
      let directorySlug = decodeId(directoryRawRoute[1])
      let directory = directorySlug
        ? store.getDirectoryBySlug(directorySlug)
        : null
      if (!directory || directory.deleted_at) {
        response.writeHead(404)
        response.end('Not found')
        return
      }
      if (!isDirectoryViewer(request, secrets, store, directory)) {
        response.writeHead(401)
        response.end('Unauthorized')
        return
      }
      let memberPath = decodeDirectoryPath(directoryRawRoute[2])
      let file = memberPath
        ? findDirectoryMemberByPath(directory, memberPath)
        : null
      if (!file || file.deleted_at) {
        response.writeHead(404)
        response.end('Not found')
        return
      }
      let requested_version = url.searchParams.get('version')
      let version = requested_version
        ? store.getVersion(file.id, Number(requested_version))
        : store.getCurrentVersion(file.id)
      if (!version || version.deleted_at) {
        response.writeHead(404)
        response.end('Not found')
        return
      }
      let entryPath = url.searchParams.get('entry')
      if (entryPath !== null) {
        await serveZipEntry(request, response, version, entryPath, method)
        return
      }
      if (url.searchParams.get('preview') === '1' && isHtmlVersion(version)) {
        await serveHtmlPreview(request, response, version, method)
        return
      }
      await serveRawVersion(request, response, version, method)
      return
    }

    let directoryArchiveRoute = /^\/d\/([^/]+)\/archive$/.exec(pathname)
    if (
      directoryArchiveRoute &&
      (method === 'GET' || method === 'HEAD')
    ) {
      let directorySlug = decodeId(directoryArchiveRoute[1])
      let directory = directorySlug
        ? store.getDirectoryBySlug(directorySlug)
        : null
      if (!directory || directory.deleted_at) {
        response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        response.end('Not found')
        return
      }
      let key = url.searchParams.get('key')
      if (key) {
        let retryAfter = retryAfterSeconds('redeem', request)
        if (retryAfter) {
          response.writeHead(429, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Retry-After': String(retryAfter),
          })
          response.end('Too many wrong keys')
          return
        }
        let lookup = resolveDirectoryViewKey(store, key)
        if (!lookup.ok) {
          recordFailure('redeem', request)
          response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
          response.end('Not found')
          return
        }
        if (lookup.directory.id !== directory.id) {
          response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
          response.end('Not found')
          return
        }
        clearFailures('redeem', request)
      } else {
        let retryAfter = bearerRetryAfter(store, request)
        if (retryAfter) {
          response.writeHead(429, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Retry-After': String(retryAfter),
          })
          response.end('Too many wrong keys')
          return
        }
        if (!isDirectoryViewer(request, secrets, store, directory)) {
          response.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' })
          response.end('Unauthorized')
          return
        }
      }

      let sources: ZipSource[] = []
      let usedNames = new Set<string>()
      for (let item of store.listDirectoryFiles(directory.id)) {
        let version = item.version
        if (!version) continue
        let name = sanitizeZipEntryPath(version.filename)
        if (!name) {
          let ext = path.extname(version.filename)
          let fallback =
            item.file.slug + (/^\.[A-Za-z0-9]{1,10}$/.test(ext) ? ext : '')
          name = sanitizeZipEntryPath(fallback) || item.file.slug
        }
        name = uniqueZipEntryPath(name, usedNames)
        let filePath = blobPath(uploadsDir, version.id, version.filename)
        try {
          let stats = await fs.promises.stat(filePath)
          if (!stats.isFile()) throw new Error('not a file')
        } catch {
          response.writeHead(500, {
            'Content-Type': 'text/plain; charset=utf-8',
          })
          response.end('Archive member missing')
          return
        }
        sources.push({
          name,
          size: version.size,
          mtime: new Date(version.updated_at),
          open: () => fs.createReadStream(filePath),
        })
      }
      response.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${directory.slug}.zip"`,
        'Cache-Control': 'no-store',
      })
      if (method === 'HEAD') {
        response.end()
        return
      }
      try {
        await pipeline(Readable.from(zipStream(sources)), response)
      } catch {
        response.destroy()
      }
      return
    }

    if ((pathname === '/f' || pathname.startsWith('/f/')) && method === 'GET') {
      let key = url.searchParams.get('key')
      if (key) {
        let retryAfter = retryAfterSeconds('redeem', request)
        if (retryAfter) {
          sendHtml(
            response,
            429,
            '<p>Too many wrong keys. Try again later.</p>',
            { 'Retry-After': String(retryAfter) },
          )
          return
        }
        let lookup = resolveViewKey(store, key)
        if (!lookup.ok) {
          recordFailure('redeem', request)
          sendHtml(response, lookup.status, `<p>${lookup.message}</p>`)
          return
        }
        clearFailures('redeem', request)
        sendShare(request, response, lookup.file, pathname, key)
        return
      }
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      })
      response.end(pageShell())
      return
    }

    if (
      (pathname === '/d' || pathname.startsWith('/d/')) &&
      method === 'GET'
    ) {
      let rest = pathname.replace(/^\/d\/?/, '')
      let parts = rest ? rest.split('/').filter(part => part !== '') : []
      if (parts.length > 2) {
        response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        response.end('Not found')
        return
      }
      let memberRaw = parts[1] ?? ''
      let key = url.searchParams.get('key')
      if (key) {
        let retryAfter = retryAfterSeconds('redeem', request)
        if (retryAfter) {
          sendHtml(
            response,
            429,
            '<p>Too many wrong keys. Try again later.</p>',
            { 'Retry-After': String(retryAfter) },
          )
          return
        }
        let lookup = resolveDirectoryViewKey(store, key)
        if (!lookup.ok) {
          recordFailure('redeem', request)
          sendHtml(response, lookup.status, `<p>${lookup.message}</p>`)
          return
        }
        clearFailures('redeem', request)
        let directory = lookup.directory
        if (memberRaw) {
          let memberSlug = decodeDirectoryPath(memberRaw)
          let file = memberSlug
            ? store.getMemberFile(directory.id, memberSlug)
            : null
          if (!file || file.deleted_at) {
            sendHtml(response, 404, '<p>File not found.</p>')
            return
          }
          sendMemberPage(request, response, directory, file, pathname, key)
          return
        }
        sendDirectoryPage(request, response, directory, pathname, key)
        return
      }
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      })
      response.end(pageShell())
      return
    }

    if (method === 'GET' && pathname === '/app.js') {
      servePublic(response, publicDir, 'app.js')
      return
    }

    if (method === 'GET' && pathname.startsWith('/katex/')) {
      servePublic(response, publicDir, pathname.slice(1))
      return
    }

    if (method !== 'GET') {
      response.writeHead(405, { Allow: 'GET' })
      response.end()
      return
    }

    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    response.end('Not found')
  }

  return http.createServer((request, response) => {
    handle(request, response).catch(error =>
      answerRequestError(request, response, error),
    )
  })
}

export type BannerOptions = {
  /** The address the server bound; null means every interface. */
  host: string | null
  port: number
  dataDir: string
  /** Printed after the program name; empty when the version is unknown. */
  version: string
}

/** null, `0.0.0.0` and `::` all mean "bind every interface". */
function isWildcardHost(
  host: string | null,
): host is null | '0.0.0.0' | '::' {
  return host === null || host === '0.0.0.0' || host === '::'
}

function hostUrl(host: string, port: number): string {
  let displayHost = host.includes(':') ? `[${host}]` : host
  return `http://${displayHost}:${port}/`
}

/** The URL on the `url:` line: the bound host, or loopback for a wildcard. */
function bannerUrl(host: string | null, port: number): string {
  if (isWildcardHost(host)) return `http://localhost:${port}/`
  return hostUrl(host, port)
}

/** Startup banner as plain lines. */
export function formatBanner(options: BannerOptions): string[] {
  let url = bannerUrl(options.host, options.port)
  let lines = [
    `md-share${options.version ? ` v${options.version}` : ''}`,
    `  url:     ${url}`,
    `  data:    ${options.dataDir}`,
    'server ready.',
  ]
  return lines
}

export async function start(argv = process.argv.slice(2)): Promise<void> {
  let options: CliOptions
  try {
    options = parseShareArgs(argv)
  } catch (error) {
    process.stderr.write(
      `Error: ${(error as Error).message}\nRun with --help for usage.\n`,
    )
    process.exitCode = 1
    return
  }

  if (options.flags.show_help) {
    process.stdout.write(HELP)
    return
  }
  if (options.flags.show_version) {
    process.stdout.write(`md-share v${PACKAGE_VERSION}\n`)
    return
  }

  let uploadsDir = path.join(options.dataDir, 'uploads')
  let masterKeyFile = path.join(options.dataDir, 'master-key')
  let legacyAdminKeyFile = path.join(options.dataDir, 'admin-key')
  let cookieSecretFile = path.join(options.dataDir, 'cookie-secret')
  let masterKey = { value: '', created: false, legacyRenamed: false }
  let cookieSecret = { value: '', created: false }
  try {
    fs.mkdirSync(path.join(uploadsDir, '.tmp'), { recursive: true })
    masterKey = loadOrCreateMasterKey(options.dataDir)
    cookieSecret = loadOrCreateSecret(cookieSecretFile, { bytes: 32 })
  } catch (error) {
    process.stderr.write(
      `Error: cannot create ${options.dataDir}: ${(error as Error).message}\n`,
    )
    process.exitCode = 1
    return
  }

  let store: Store
  try {
    store = await openStore({
      dbFile: path.join(options.dataDir, 'db.sqlite3'),
    })
  } catch (error) {
    process.stderr.write(
      `Error: cannot open database: ${(error as Error).message}\n`,
    )
    process.exitCode = 1
    return
  }

  let server: http.Server
  let shareSecrets = {
    adminKey: masterKey.value,
    cookieSecret: cookieSecret.value,
  }
  try {
    server = createShareServer(options, shareSecrets, store)
  } catch (error) {
    store.close()
    process.stderr.write(
      `Error: ${(error as Error).message}\nRun \`npm run build\` first.\n`,
    )
    process.exitCode = 1
    return
  }

  let listen = (port: number) =>
    new Promise<void>((resolve, reject) => {
      let onError = (error: NodeJS.ErrnoException) => {
        server.off('listening', onListening)
        reject(error)
      }
      let onListening = () => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, options.host ?? undefined)
    })

  try {
    await listen(options.port)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') {
      process.stderr.write(`Error: ${(error as Error).message}\n`)
      process.exitCode = 1
      return
    }
    if (options.portExplicit) {
      process.stderr.write(
        `Error: Port ${options.port} is already in use.\nUse --port 0 or another port.\n`,
      )
      process.exitCode = 1
      return
    }
    await listen(0)
  }

  let address = server.address()
  let port =
    typeof address === 'object' && address ? address.port : options.port
  console.log(
    formatBanner({
      host: options.host,
      port,
      dataDir: options.dataDir,
      version: PACKAGE_VERSION,
    }).join('\n'),
  )
  if (masterKey.legacyRenamed) {
    console.log(
      `note: renamed legacy ${legacyAdminKeyFile} to ${masterKeyFile}`,
    )
  }
  if (masterKey.created) {
    console.log(`master key: ${masterKey.value}`)
    console.log(`  (generated ${masterKeyFile}, mode 0600)`)
  }

  let shutdown = () => {
    store.close()
    server.close()
    process.exit(0)
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}
