export type DirectoryPathResolution =
  | { ok: true; path: string; suffix: string }
  | { ok: false; reason: 'empty' | 'absolute' | 'escape' | 'malformed' }

/**
 * Resolve a relative reference inside a directory, keeping it from escaping
 * that directory. Absolute paths and schemes are rejected; `..` may step
 * within the directory but never above its root. `baseDirectory` is the
 * folder of the referencing member (e.g. `notes` for `notes/index.md`), so a
 * nested document's `./assets/img.png` resolves under `notes/`.
 */
export function resolveDirectoryPath(
  value: string,
  baseDirectory = '',
): DirectoryPathResolution {
  let hash = ''
  let rest = value
  let hashIndex = rest.indexOf('#')
  if (hashIndex !== -1) {
    hash = rest.slice(hashIndex)
    rest = rest.slice(0, hashIndex)
  }
  let query = ''
  let queryIndex = rest.indexOf('?')
  if (queryIndex !== -1) {
    query = rest.slice(queryIndex)
    rest = rest.slice(0, queryIndex)
  }
  if (!rest) return { ok: false, reason: 'empty' }
  if (rest.startsWith('/') || rest.startsWith('\\')) {
    return { ok: false, reason: 'absolute' }
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(rest)) {
    return { ok: false, reason: 'absolute' }
  }

  let decoded: string
  try {
    decoded = decodeURIComponent(rest)
  } catch {
    return { ok: false, reason: 'malformed' }
  }
  if (decoded.includes('\\') || decoded.includes('\0')) {
    return { ok: false, reason: 'escape' }
  }
  if (decoded.startsWith('/')) return { ok: false, reason: 'absolute' }

  let stack: string[] = []
  if (baseDirectory) {
    if (baseDirectory.startsWith('/') || baseDirectory.includes('\\')) {
      return { ok: false, reason: 'escape' }
    }
    for (let segment of baseDirectory.split('/')) {
      if (segment === '' || segment === '.') continue
      if (segment === '..') return { ok: false, reason: 'escape' }
      stack.push(segment)
    }
  }
  for (let segment of decoded.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (stack.length === 0) return { ok: false, reason: 'escape' }
      stack.pop()
      continue
    }
    stack.push(segment)
  }
  if (stack.length === 0) return { ok: false, reason: 'empty' }
  return { ok: true, path: stack.join('/'), suffix: query + hash }
}

/** The slug the server infers from a filename or relative path. */
export function memberSlugFromPath(path: string): string {
  let slug = path
    .replace(/\.[^.]+$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return slug || 'file'
}

export function directoryPageUrl(
  directorySlug: string,
  path: string,
  suffix = '',
): string {
  return `/d/${encodeURIComponent(directorySlug)}/${encodeURIComponent(memberSlugFromPath(path))}${suffix}`
}

export function directoryRawUrl(
  directorySlug: string,
  path: string,
  suffix = '',
): string {
  let encodedPath = path.split('/').map(encodeURIComponent).join('/')
  return `/d/${encodeURIComponent(directorySlug)}/raw/${encodedPath}${suffix}`
}
