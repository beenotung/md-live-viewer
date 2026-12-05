import fs from 'node:fs'
import http from 'node:http'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * md-share: a key-gated document host.
 *
 * Skeleton stage: serves the shared page in `docs` mode and one in-memory
 * demo document. No store and no auth yet.
 *
 * The layout this is being built towards:
 *
 *   <data>/db.sqlite3                  metadata + markdown content
 *   <data>/uploads/<ab>/<uuid>.<ext>   pdf/image payloads, 2-char sharded
 *   <data>/uploads/.tmp/               in-progress uploads (same fs, atomic rename)
 *
 * The shard keeps each directory small as the document count grows; the DB is
 * the index, so serving never scans `uploads/`.
 */

const DEFAULT_PORT = 8138
const DEFAULT_HOST = 'localhost'
const DEFAULT_BRAND = 'md-share'
const DEMO_ID = 'demo'

const DEMO_CONTENT = [
  '# md-share',
  '',
  'A key-gated markdown host. This page is the **skeleton**: it renders the',
  'same pipeline as `md-live-viewer` (KaTeX, Mermaid, Prism, click-to-copy),',
  'with the folder picker and index hidden.',
  '',
  '## Inline math',
  '',
  'Euler: $e^{i\\pi} + 1 = 0$',
  '',
  '## Code',
  '',
  '```ts',
  'export function hello(name: string) {',
  '  return `hello ${name}`',
  '}',
  '```',
  '',
  '## Diagram',
  '',
  '```mermaid',
  'flowchart LR',
  '  upload --> store --> share',
  '```',
  '',
  '## Status',
  '',
  '| stage | state |',
  '| --- | --- |',
  '| docs shell | done |',
  '| store (`db.sqlite3`) | next |',
  '| `uploads/` payloads | next |',
  '| key-gated access | next |',
].join('\n')

export type CliOptions = {
  port: number
  /** True when the port was passed explicitly (no silent fallback). */
  portExplicit: boolean
  host: string
  dataDir: string
  /** Site name shown in the header and sent to the client as `brand`. */
  brand: string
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

export function parseShareArgs(
  argv: string[],
  cwd = process.cwd(),
): CliOptions {
  let options: CliOptions = {
    port: DEFAULT_PORT,
    portExplicit: false,
    host: DEFAULT_HOST,
    dataDir: path.resolve(cwd, 'data'),
    brand: DEFAULT_BRAND,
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

const HELP = `md-share v${PACKAGE_VERSION} - key-gated markdown host

Usage:
  md-share [options]

Options:
  -p, --port <n>    Port to listen on (default ${DEFAULT_PORT}, 0 = any free port)
  -H, --host <h>    Host to bind (default localhost; 0.0.0.0 to expose)
      --data-dir <dir>  Data directory for db.sqlite3 and uploads/ (default <cwd>/data)
      --brand <name>  Site name shown in the header (default md-share)
  -v, --version     Show the version
  -h, --help        Show this help

Layout:
  <data>/db.sqlite3   metadata + markdown content (next stage)
  <data>/uploads/     pdf/image payloads, sharded under 2-char folders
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
 * Serve the same page as the viewer, branded and pre-set to docs mode, so the
 * folder UI never flashes before the client boots.
 */
function readPage(publicDir: string, brand: string): string {
  let html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8')
  html = inject(html, '<html lang="en">', '<html lang="en" data-mode="docs">')
  html = inject(
    html,
    '<title>md-live-viewer</title>',
    `<title>${escapeHtml(brand)}</title>`,
  )
  html = inject(
    html,
    '<span class="brand">md-live-viewer</span>',
    `<span class="brand">${escapeHtml(brand)}</span>`,
  )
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
  try {
    let id = decodeURIComponent(raw)
    return id === '' ? null : id
  } catch {
    return null
  }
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

export function createShareServer(options: CliOptions): http.Server {
  let publicDir = path.join(packageRoot, 'public')
  let pageHtml = readPage(publicDir, options.brand)
  let demoUpdatedAt = new Date().toISOString()

  return http.createServer((request, response) => {
    let url = new URL(
      request.url ?? '/',
      `http://${request.headers.host ?? 'localhost'}`,
    )

    if (request.method !== 'GET') {
      response.writeHead(405, { Allow: 'GET' })
      response.end()
      return
    }

    let pathname = url.pathname

    if (pathname === '/api/config') {
      sendJson(response, 200, { mode: 'docs', brand: options.brand })
      return
    }

    if (pathname.startsWith('/api/docs/')) {
      let id = decodeId(pathname.slice('/api/docs/'.length))
      if (id === null) {
        sendJson(response, 400, { error: 'Malformed document id' })
        return
      }
      if (id !== DEMO_ID) {
        sendJson(response, 404, { error: 'Document not found' })
        return
      }
      sendJson(response, 200, {
        id: DEMO_ID,
        kind: 'markdown',
        title: 'Welcome to md-share',
        content: DEMO_CONTENT,
        version: 1,
        updatedAt: demoUpdatedAt,
      })
      return
    }

    if (pathname === '/') {
      response.writeHead(302, { Location: `/d/${DEMO_ID}` })
      response.end()
      return
    }

    if (pathname === '/d' || pathname.startsWith('/d/')) {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      })
      response.end(pageHtml)
      return
    }

    if (pathname === '/app.js') {
      servePublic(response, publicDir, 'app.js')
      return
    }

    if (pathname.startsWith('/katex/')) {
      servePublic(response, publicDir, pathname.slice(1))
      return
    }

    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    response.end('Not found')
  })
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
  try {
    fs.mkdirSync(path.join(uploadsDir, '.tmp'), { recursive: true })
  } catch (error) {
    process.stderr.write(
      `Error: cannot create ${options.dataDir}: ${(error as Error).message}\n`,
    )
    process.exitCode = 1
    return
  }

  let server: http.Server
  try {
    server = createShareServer(options)
  } catch (error) {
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
      server.listen(port, options.host)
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
  let displayHost = options.host === '0.0.0.0' ? 'localhost' : options.host
  let url = `http://${displayHost}:${port}/`

  console.log(
    [
      `md-share${PACKAGE_VERSION ? ` v${PACKAGE_VERSION}` : ''}`,
      `  url:     ${url}`,
      `  data:    ${options.dataDir}`,
      `  db:      ${path.join(options.dataDir, 'db.sqlite3')}`,
      `  uploads: ${uploadsDir}`,
      '  stage:   skeleton (demo document, no store/auth yet)',
      'server ready.',
    ].join('\n'),
  )

  let shutdown = () => {
    server.close()
    process.exit(0)
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}
