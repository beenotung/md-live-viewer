import fs from 'node:fs'
import path from 'node:path'
import { unsupportedNodeMessage } from '../shared/node-version.ts'
import { migrate } from './migrations.ts'

/**
 * Field names mirror the ERD (`erd.txt`) and the columns, so a row can be read
 * without a mental rename; the API layer maps them to camelCase for clients.
 */
export type FileRow = {
  id: number
  slug: string
  /** NULL for a loose file; the owning directory otherwise. */
  directory_id: number | null
  view_expires_at: string | null
  /** Null for a directory member: its keys are the directory's. */
  view_key: string | null
  edit_key: string | null
  /** The live version's number; maintained by the store on every write. */
  current_version: number | null
  /** Owning API key; NULL for master-created content. */
  owner_id: number | null
  last_viewed_at: string | null
  view_count: number
  created_at: string
  updated_at: string
  deleted_at: string | null
}

export type DirectoryRow = {
  id: number
  slug: string
  title: string
  view_key: string
  edit_key: string
  /** Owning API key; NULL for master-created content. */
  owner_id: number | null
  last_viewed_at: string | null
  view_count: number
  created_at: string
  updated_at: string
  deleted_at: string | null
}

export type NewDirectory = {
  slug: string
  title: string
  view_key: string
  edit_key: string
  /** Owning API key; omitted/null for master-created content. */
  owner_id?: number | null
  now: string
}

export type ApiKeyRow = {
  id: number
  name: string
  key: string
  created_at: string
  expires_at: string | null
  revoked_at: string | null
  last_used_at: string | null
}

export type NewApiKey = {
  name: string
  key: string
  expires_at?: string | null
  now: string
}

export type ApiKeyUpdate = {
  name?: string
  expires_at?: string | null
}

export type FileVersionRow = {
  id: number
  file_id: number
  version: number
  filename: string
  size: number
  title: string
  mime_type: string
  /** Lines this version added over its predecessor; null when not computed. */
  lines_added: number | null
  /** Lines this version removed from its predecessor; null when not computed. */
  lines_removed: number | null
  created_at: string
  updated_at: string
  deleted_at: string | null
}

export type FileWithVersion = {
  file: FileRow
  version: FileVersionRow | null
  /** Sum of the live versions' payloads, and how many there are. */
  total_size?: number
  version_count?: number
}

export type NewFile = {
  slug: string
  /** Null/omitted for a loose file; the owning directory for a member. */
  directory_id?: number | null
  /** The credential itself; a random string for a loose file, null for a member. */
  view_key: string | null
  /** The credential itself; a random string for a loose file, null for a member. */
  edit_key: string | null
  view_expires_at?: string | null
  /** Owning API key; omitted/null for master-created content. */
  owner_id?: number | null
  now: string
}

export type NewVersion = {
  filename: string
  size: number
  title: string
  mime_type: string
  /** Diff against the predecessor, when the upload path could compute it. */
  lines_added?: number | null
  lines_removed?: number | null
  now: string
}

/** Enough to locate a version's blob: the id names it, the filename gives the extension. */
export type VersionBlob = {
  version_id: number
  filename: string
}

export type InsertResult =
  | { ok: true; version: FileVersionRow }
  | { ok: false; current_version: number }

export type ImportFile = {
  file: NewFile
  version: NewVersion
  /** Receives the new version id before COMMIT so its blob can be moved into place. */
  onBlobReady?: (versionId: number) => void
}

export type ImportResult = {
  /** The newly created directory, or null when importing into an existing one. */
  directory: DirectoryRow | null
  files: FileWithVersion[]
}

export type StoreStats = {
  files: number
  directories: number
  versions: number
  storage_bytes: number
}

export type RecentEntry = {
  kind: 'file' | 'directory'
  id: number
  slug: string
  directory_id: number | null
  directory_slug: string | null
  owner_id: number | null
  title: string
  filename: string
  size: number
  version: number
  updated_at: string
}

export type ViewedRecentEntry = {
  kind: 'file' | 'directory'
  id: number
  slug: string
  directory_id: number | null
  directory_slug: string | null
  owner_id: number | null
  title: string
  filename: string
  size: number
  version: number
  view_count: number
  last_viewed_at: string
}

export type FileListOptions = {
  includeDeleted?: boolean
  /** Number = members of that directory; null = loose files only. */
  directory_id?: number | null
  /** Restrict to rows owned by this API key (or members of its directories). */
  owner_id?: number
  /** Case-insensitive substring matched against slug, filename or title. */
  query?: string
  limit?: number
  offset?: number
}

export type FilePage = {
  files: FileWithVersion[]
  total: number
}

export type DirectoryListOptions = {
  includeDeleted?: boolean
  /** Restrict to directories owned by this API key. */
  owner_id?: number
  /** Case-insensitive substring matched against slug or title. */
  query?: string
  limit?: number
  offset?: number
}

export type DirectoryPage = {
  directories: DirectoryRow[]
  total: number
}

export type Store = {
  close(): void
  /**
   * Insert the file and its first version in one transaction. `onBlobReady`
   * receives the new version id before COMMIT, so the caller can rename the
   * uploaded bytes into place: either the row and blob both exist, or only an
   * orphan blob is left (sweepable), never a row pointing at nothing.
   */
  createFileWithVersion(
    file: NewFile,
    version: NewVersion,
    onBlobReady?: (versionId: number) => void,
  ): FileWithVersion
  /**
   * Insert an optional new directory and all its member files in one
   * transaction, so a failed import leaves neither a half-built directory nor
   * partial members. Each blob is moved through `onBlobReady` before COMMIT.
   */
  createFilesWithVersions(input: {
    directory?: NewDirectory
    files: ImportFile[]
  }): ImportResult
  getFile(id: number): FileRow | null
  /** A loose file by slug; directory members are addressed by directory_id + slug. */
  getFileBySlug(slug: string): FileRow | null
  getMemberFile(directory_id: number, slug: string): FileRow | null
  findFileByViewKey(view_key: string): FileRow | null
  findFileByEditKey(edit_key: string): FileRow | null
  getCurrentVersion(file_id: number): FileVersionRow | null
  getVersion(file_id: number, version: number): FileVersionRow | null
  /** Every version, newest first, including soft-deleted ones. */
  listVersions(file_id: number): FileVersionRow[]
  listFiles(options?: FileListOptions): FileWithVersion[]
  listFilesPage(options?: FileListOptions): FilePage
  createApiKey(input: NewApiKey): ApiKeyRow
  getApiKey(id: number): ApiKeyRow | null
  findApiKeyByKey(key: string): ApiKeyRow | null
  listApiKeys(): ApiKeyRow[]
  /** Sets revoked_at once; an already-revoked row keeps its original time. */
  revokeApiKey(id: number, now: string): ApiKeyRow | null
  restoreApiKey(id: number): ApiKeyRow | null
  updateApiKey(id: number, update: ApiKeyUpdate): ApiKeyRow | null
  touchApiKeyLastUsed(id: number, now: string): void
  createDirectory(directory: NewDirectory): DirectoryRow
  getDirectory(id: number): DirectoryRow | null
  getDirectoryBySlug(slug: string): DirectoryRow | null
  findDirectoryByViewKey(view_key: string): DirectoryRow | null
  findDirectoryByEditKey(edit_key: string): DirectoryRow | null
  listDirectories(options?: {
    includeDeleted?: boolean
    owner_id?: number
  }): DirectoryRow[]
  listDirectoriesPage(options?: DirectoryListOptions): DirectoryPage
  updateDirectoryTitle(directory_id: number, title: string, now: string): boolean
  rotateDirectoryViewKey(
    directory_id: number,
    view_key: string,
    now: string,
  ): boolean
  rotateDirectoryEditKey(
    directory_id: number,
    edit_key: string,
    now: string,
  ): boolean
  softDeleteDirectory(directory_id: number, now: string): boolean
  listDirectoryFiles(
    directory_id: number,
    options?: { includeDeleted?: boolean },
  ): FileWithVersion[]
  insertVersion(input: {
    file_id: number
    expectedVersion: number
    version: NewVersion
    onBlobReady?: (versionId: number) => void
  }): InsertResult
  /** Marks the version deleted. The blob is kept so it can be restored. */
  deleteVersion(
    file_id: number,
    version: number,
    now: string,
  ): VersionBlob | null
  /** Reverses `deleteVersion` for a version whose blob is still on disk. */
  restoreVersion(file_id: number, version: number, now: string): boolean
  rotateViewKey(
    file_id: number,
    view_key: string,
    viewExpiresAt: string | null,
    now: string,
  ): boolean
  rotateEditKey(file_id: number, edit_key: string, now: string): boolean
  /** Titles live on the version, so this retitles the current one. */
  updateCurrentTitle(file_id: number, title: string, now: string): boolean
  softDeleteFile(id: number, now: string): boolean
  /** Removes the file + versions and returns every blob to delete. */
  purgeFile(id: number): VersionBlob[]
  /** Counts one view when the last one is at least 60 seconds old. */
  recordFileView(file_id: number, now: string): boolean
  recordDirectoryView(directory_id: number, now: string): boolean
  stats(options?: { owner_id?: number }): StoreStats
  recent(options: { limit: number; owner_id?: number }): RecentEntry[]
  viewedRecent(options: {
    limit: number
    owner_id?: number
  }): ViewedRecentEntry[]
  recordOpened(input: RecordOpenedInput): void
  openedRecent(options: {
    api_key_id: number
    limit: number
  }): OpenedRecentEntry[]
  deleteOpened(api_key_id: number, id: number): boolean
  clearOpened(api_key_id: number): number
  listOpenedRecentPage(options: OpenedRecentListOptions): OpenedRecentPage
}

export type OpenedRecentListOptions = {
  api_key_id: number
  /** Case-insensitive substring matched against name or url. */
  query?: string
  limit?: number
  offset?: number
}

export type OpenedRecentPage = {
  entries: OpenedRecentEntry[]
  total: number
}

export type OpenedRecentKind = 'file' | 'directory' | 'member'

export type OpenedRecentEntry = {
  id: number
  api_key_id: number
  kind: OpenedRecentKind
  slug: string
  /** Directory slug for a member; empty string otherwise. */
  directory: string
  name: string
  url: string
  opened_at: string
}

export type RecordOpenedInput = {
  api_key_id: number
  kind: OpenedRecentKind
  slug: string
  directory?: string | null
  name: string
  url: string
  now: string
}

export type StoreOptions = {
  dbFile: string
}

type Row = Record<string, unknown>

function text(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value)
}

function numberOrNull(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value)
}

function fileFromRow(row: Row): FileRow {
  return {
    id: Number(row.id),
    slug: String(row.slug),
    directory_id:
      row.directory_id === null || row.directory_id === undefined
        ? null
        : Number(row.directory_id),
    view_expires_at: text(row.view_expires_at),
    view_key: text(row.view_key),
    edit_key: text(row.edit_key),
    current_version:
      row.current_version === null || row.current_version === undefined
        ? null
        : Number(row.current_version),
    owner_id: numberOrNull(row.owner_id),
    last_viewed_at: text(row.last_viewed_at),
    view_count: Number(row.view_count ?? 0),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    deleted_at: text(row.deleted_at),
  }
}

function directoryFromRow(row: Row): DirectoryRow {
  return {
    id: Number(row.id),
    slug: String(row.slug),
    title: String(row.title),
    view_key: String(row.view_key),
    edit_key: String(row.edit_key),
    owner_id: numberOrNull(row.owner_id),
    last_viewed_at: text(row.last_viewed_at),
    view_count: Number(row.view_count ?? 0),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    deleted_at: text(row.deleted_at),
  }
}

function apiKeyFromRow(row: Row): ApiKeyRow {
  return {
    id: Number(row.id),
    name: String(row.name),
    key: String(row.key),
    created_at: String(row.created_at),
    expires_at: text(row.expires_at),
    revoked_at: text(row.revoked_at),
    last_used_at: text(row.last_used_at),
  }
}

function versionFromRow(row: Row): FileVersionRow {
  return {
    id: Number(row.id),
    file_id: Number(row.file_id),
    version: Number(row.version),
    filename: String(row.filename),
    size: Number(row.size),
    title: String(row.title),
    mime_type: String(row.mime_type),
    lines_added: numberOrNull(row.lines_added),
    lines_removed: numberOrNull(row.lines_removed),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    deleted_at: text(row.deleted_at),
  }
}

/**
 * `node:sqlite` exists from 22.5 but needs `--experimental-sqlite` until
 * 22.13 / 23.4. The launcher checks this first; the fallback repeats the same
 * line for anyone importing `dist/share.js` directly.
 */
async function loadSqlite(): Promise<typeof import('node:sqlite')> {
  try {
    return await import('node:sqlite')
  } catch {
    throw new Error(unsupportedNodeMessage(process.versions.node))
  }
}

export async function openStore(options: StoreOptions): Promise<Store> {
  let sqlite = await loadSqlite()

  if (options.dbFile !== ':memory:') {
    fs.mkdirSync(path.dirname(options.dbFile), { recursive: true })
    if (!fs.existsSync(options.dbFile)) {
      fs.closeSync(fs.openSync(options.dbFile, 'a', 0o600))
    }
  }

  let db = new sqlite.DatabaseSync(options.dbFile)
  migrate(db)

  function getFile(id: number): FileRow | null {
    let row = db.prepare('SELECT * FROM file WHERE id = ?').get(id) as
      | Row
      | undefined
    return row ? fileFromRow(row) : null
  }

  function getFileBySlug(slug: string): FileRow | null {
    let row = db
      .prepare('SELECT * FROM file WHERE slug = ? AND directory_id IS NULL')
      .get(slug) as Row | undefined
    return row ? fileFromRow(row) : null
  }

  function getMemberFile(directory_id: number, slug: string): FileRow | null {
    let row = db
      .prepare('SELECT * FROM file WHERE directory_id = ? AND slug = ?')
      .get(directory_id, slug) as Row | undefined
    return row ? fileFromRow(row) : null
  }

  function findFileByViewKey(view_key: string): FileRow | null {
    let row = db
      .prepare('SELECT * FROM file WHERE view_key = ? AND deleted_at IS NULL')
      .get(view_key) as Row | undefined
    return row ? fileFromRow(row) : null
  }

  function findFileByEditKey(edit_key: string): FileRow | null {
    let row = db
      .prepare('SELECT * FROM file WHERE edit_key = ? AND deleted_at IS NULL')
      .get(edit_key) as Row | undefined
    return row ? fileFromRow(row) : null
  }

  function getVersion(file_id: number, version: number): FileVersionRow | null {
    let row = db
      .prepare('SELECT * FROM file_version WHERE file_id = ? AND version = ?')
      .get(file_id, version) as Row | undefined
    return row ? versionFromRow(row) : null
  }

  function getCurrentVersion(file_id: number): FileVersionRow | null {
    let row = db
      .prepare(
        /* sql */ `SELECT * FROM file_version
         WHERE file_id = ? AND deleted_at IS NULL
         ORDER BY version DESC LIMIT 1`,
      )
      .get(file_id) as Row | undefined
    return row ? versionFromRow(row) : null
  }

  function listVersions(file_id: number): FileVersionRow[] {
    let rows = db
      .prepare(
        /* sql */ `SELECT * FROM file_version
         WHERE file_id = ? ORDER BY version DESC`,
      )
      .all(file_id) as Row[]
    return rows.map(versionFromRow)
  }

  function currentVersionNumber(file_id: number): number {
    let row = db
      .prepare(
        /* sql */ `SELECT MAX(version) AS version FROM file_version
         WHERE file_id = ? AND deleted_at IS NULL`,
      )
      .get(file_id) as { version: number | null } | undefined
    return row?.version == null ? 0 : Number(row.version)
  }

  function maxVersionNumber(file_id: number): number {
    let row = db
      .prepare(
        'SELECT MAX(version) AS version FROM file_version WHERE file_id = ?',
      )
      .get(file_id) as { version: number | null } | undefined
    return row?.version == null ? 0 : Number(row.version)
  }

  function createFileWithVersion(
    file: NewFile,
    version: NewVersion,
    onBlobReady?: (versionId: number) => void,
  ): FileWithVersion {
    let file_id = 0
    db.exec('BEGIN IMMEDIATE')
    try {
      let result = db
        .prepare(
          /* sql */ `INSERT INTO file (
             slug, directory_id, view_key, edit_key, view_expires_at,
             owner_id, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          file.slug,
          file.directory_id ?? null,
          file.view_key,
          file.edit_key,
          file.view_expires_at ?? null,
          file.owner_id ?? null,
          file.now,
          file.now,
        )
      file_id = Number(result.lastInsertRowid)

      let versionResult = db
        .prepare(
          /* sql */ `INSERT INTO file_version (
             file_id, version, filename, size, title, mime_type,
             lines_added, lines_removed, created_at, updated_at
           ) VALUES (?, 1, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
        )
        .run(
          file_id,
          version.filename,
          version.size,
          version.title,
          version.mime_type,
          version.now,
          version.now,
        )
      onBlobReady?.(Number(versionResult.lastInsertRowid))
      db.prepare(
        /* sql */ 'UPDATE file SET current_version = 1 WHERE id = ?',
      ).run(file_id)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }

    let createdFile = getFile(file_id)
    let createdVersion = getCurrentVersion(file_id)
    if (!createdFile || !createdVersion) {
      throw new Error('file vanished after insert')
    }
    return { file: createdFile, version: createdVersion }
  }

  function createFilesWithVersions(input: {
    directory?: NewDirectory
    files: ImportFile[]
  }): ImportResult {
    let directoryId: number | null = null
    let fileIds: number[] = []
    db.exec('BEGIN IMMEDIATE')
    try {
      if (input.directory) {
        let directoryResult = db
          .prepare(
            /* sql */ `INSERT INTO directory (
               slug, title, view_key, edit_key, owner_id, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            input.directory.slug,
            input.directory.title,
            input.directory.view_key,
            input.directory.edit_key,
            input.directory.owner_id ?? null,
            input.directory.now,
            input.directory.now,
          )
        directoryId = Number(directoryResult.lastInsertRowid)
      }
      for (let item of input.files) {
        let directory_id = directoryId ?? item.file.directory_id ?? null
        let fileResult = db
          .prepare(
            /* sql */ `INSERT INTO file (
               slug, directory_id, view_key, edit_key, view_expires_at,
               owner_id, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            item.file.slug,
            directory_id,
            item.file.view_key,
            item.file.edit_key,
            item.file.view_expires_at ?? null,
            item.file.owner_id ?? null,
            item.file.now,
            item.file.now,
          )
        let fileId = Number(fileResult.lastInsertRowid)
        let versionResult = db
          .prepare(
            /* sql */ `INSERT INTO file_version (
               file_id, version, filename, size, title, mime_type,
               lines_added, lines_removed, created_at, updated_at
             ) VALUES (?, 1, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
          )
          .run(
            fileId,
            item.version.filename,
            item.version.size,
            item.version.title,
            item.version.mime_type,
            item.version.now,
            item.version.now,
          )
        item.onBlobReady?.(Number(versionResult.lastInsertRowid))
        db.prepare(
          /* sql */ 'UPDATE file SET current_version = 1 WHERE id = ?',
        ).run(fileId)
        fileIds.push(fileId)
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }

    let directory = directoryId === null ? null : getDirectory(directoryId)
    let files = fileIds.map(id => {
      let file = getFile(id)
      let version = getCurrentVersion(id)
      if (!file || !version) throw new Error('file vanished after insert')
      return { file, version }
    })
    return { directory, files }
  }

  function insertVersion(input: {
    file_id: number
    expectedVersion: number
    version: NewVersion
    onBlobReady?: (versionId: number) => void
  }): InsertResult {
    db.exec('BEGIN IMMEDIATE')
    try {
      let current = currentVersionNumber(input.file_id)
      if (current !== input.expectedVersion) {
        db.exec('COMMIT')
        return { ok: false, current_version: current }
      }

      let next = maxVersionNumber(input.file_id) + 1
      let result = db
        .prepare(
          /* sql */ `INSERT INTO file_version (
             file_id, version, filename, size, title, mime_type,
             lines_added, lines_removed, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.file_id,
          next,
          input.version.filename,
          input.version.size,
          input.version.title,
          input.version.mime_type,
          input.version.lines_added ?? null,
          input.version.lines_removed ?? null,
          input.version.now,
          input.version.now,
        )
      input.onBlobReady?.(Number(result.lastInsertRowid))
      db.prepare(
        /* sql */ 'UPDATE file SET current_version = ? WHERE id = ?',
      ).run(next, input.file_id)
      db.exec('COMMIT')

      let created = getVersion(input.file_id, next)
      if (!created) throw new Error('version vanished after insert')
      return { ok: true, version: created }
    } catch (error) {
      db.exec('ROLLBACK')
      // A concurrent writer may have won the version race; report the truth.
      let current = currentVersionNumber(input.file_id)
      if (current !== input.expectedVersion) {
        return { ok: false, current_version: current }
      }
      throw error
    }
  }

  function deleteVersion(
    file_id: number,
    version: number,
    now: string,
  ): VersionBlob | null {
    let row = db
      .prepare(
        'SELECT id, filename FROM file_version WHERE file_id = ? AND version = ?',
      )
      .get(file_id, version) as { id: number; filename: string } | undefined
    if (!row) return null

    let result = db
      .prepare(
        /* sql */ `UPDATE file_version SET deleted_at = ?, updated_at = ?
         WHERE file_id = ? AND version = ? AND deleted_at IS NULL`,
      )
      .run(now, now, file_id, version)
    if (Number(result.changes) === 0) return null
    recomputeCurrentVersion(file_id)
    return { version_id: Number(row.id), filename: String(row.filename) }
  }

  function restoreVersion(file_id: number, version: number, now: string): boolean {
    let result = db
      .prepare(
        /* sql */ `UPDATE file_version SET deleted_at = NULL, updated_at = ?
         WHERE file_id = ? AND version = ? AND deleted_at IS NOT NULL`,
      )
      .run(now, file_id, version)
    if (Number(result.changes) === 0) return false
    recomputeCurrentVersion(file_id)
    return true
  }

  /** Keep `file.current_version` pointing at the newest live version. */
  function recomputeCurrentVersion(file_id: number): void {
    db.prepare(
      /* sql */ `UPDATE file SET current_version = (
        SELECT MAX(version) FROM file_version
        WHERE file_id = ? AND deleted_at IS NULL
      ) WHERE id = ?`,
    ).run(file_id, file_id)
  }

  function rotateViewKey(
    file_id: number,
    view_key: string,
    viewExpiresAt: string | null,
    now: string,
  ): boolean {
    let result = db
      .prepare(
        /* sql */ `UPDATE file SET view_key = ?, view_expires_at = ?, updated_at = ?
         WHERE id = ? AND deleted_at IS NULL`,
      )
      .run(view_key, viewExpiresAt, now, file_id)
    return Number(result.changes) > 0
  }

  function rotateEditKey(
    file_id: number,
    edit_key: string,
    now: string,
  ): boolean {
    let result = db
      .prepare(
        /* sql */ `UPDATE file SET edit_key = ?, updated_at = ?
         WHERE id = ? AND deleted_at IS NULL`,
      )
      .run(edit_key, now, file_id)
    return Number(result.changes) > 0
  }

  function updateCurrentTitle(
    file_id: number,
    title: string,
    now: string,
  ): boolean {
    let version = getCurrentVersion(file_id)
    if (!version) return false
    let result = db
      .prepare(
        /* sql */ `UPDATE file_version SET title = ?, updated_at = ?
         WHERE id = ? AND deleted_at IS NULL`,
      )
      .run(title, now, version.id)
    return Number(result.changes) > 0
  }

  function softDeleteFile(id: number, now: string): boolean {
    let result = db
      .prepare(
        /* sql */ `UPDATE file SET deleted_at = ?, updated_at = ?
         WHERE id = ? AND deleted_at IS NULL`,
      )
      .run(now, now, id)
    return Number(result.changes) > 0
  }

  function purgeFile(id: number): VersionBlob[] {
    let rows = db
      .prepare('SELECT id, filename FROM file_version WHERE file_id = ?')
      .all(id) as { id: number; filename: string }[]
    let blobs = rows.map(row => ({
      version_id: Number(row.id),
      filename: String(row.filename),
    }))
    db.prepare('DELETE FROM file WHERE id = ?').run(id)
    return blobs
  }

  function recordFileView(file_id: number, now: string): boolean {
    let cutoff = new Date(new Date(now).getTime() - 60_000).toISOString()
    let result = db
      .prepare(
        /* sql */ `UPDATE file
         SET view_count = view_count + 1, last_viewed_at = ?
         WHERE id = ? AND (last_viewed_at IS NULL OR last_viewed_at <= ?)`,
      )
      .run(now, file_id, cutoff)
    return Number(result.changes) > 0
  }

  function recordDirectoryView(directory_id: number, now: string): boolean {
    let cutoff = new Date(new Date(now).getTime() - 60_000).toISOString()
    let result = db
      .prepare(
        /* sql */ `UPDATE directory
         SET view_count = view_count + 1, last_viewed_at = ?
         WHERE id = ? AND (last_viewed_at IS NULL OR last_viewed_at <= ?)`,
      )
      .run(now, directory_id, cutoff)
    return Number(result.changes) > 0
  }

  function stats(options: { owner_id?: number } = {}): StoreStats {
    let owner_id = options.owner_id
    let fileScope =
      owner_id === undefined ? '' : 'AND (f.owner_id = ? OR d.owner_id = ?)'
    let fileParams = owner_id === undefined ? [] : [owner_id, owner_id]
    let directoryScope = owner_id === undefined ? '' : 'AND owner_id = ?'
    let directoryParams = owner_id === undefined ? [] : [owner_id]

    let filesRow = db
      .prepare(
        /* sql */ `SELECT COUNT(*) AS count FROM file f
         LEFT JOIN directory d ON d.id = f.directory_id
         WHERE f.deleted_at IS NULL ${fileScope}`,
      )
      .get(...fileParams) as { count: number } | undefined
    let directoriesRow = db
      .prepare(
        /* sql */ `SELECT COUNT(*) AS count FROM directory
         WHERE deleted_at IS NULL ${directoryScope}`,
      )
      .get(...directoryParams) as { count: number } | undefined
    let versionsRow = db
      .prepare(
        /* sql */ `SELECT COUNT(*) AS count FROM file_version v
         JOIN file f ON f.id = v.file_id
         LEFT JOIN directory d ON d.id = f.directory_id
         WHERE v.deleted_at IS NULL AND f.deleted_at IS NULL ${fileScope}`,
      )
      .get(...fileParams) as { count: number } | undefined
    let storageRow = db
      .prepare(
        /* sql */ `SELECT COALESCE(SUM(v.size), 0) AS total FROM file_version v
         JOIN file f ON f.id = v.file_id AND f.current_version = v.version
         LEFT JOIN directory d ON d.id = f.directory_id
         WHERE v.deleted_at IS NULL AND f.deleted_at IS NULL ${fileScope}`,
      )
      .get(...fileParams) as { total: number } | undefined

    return {
      files: Number(filesRow?.count ?? 0),
      directories: Number(directoriesRow?.count ?? 0),
      versions: Number(versionsRow?.count ?? 0),
      storage_bytes: Number(storageRow?.total ?? 0),
    }
  }

  function recent(options: {
    limit: number
    owner_id?: number
  }): RecentEntry[] {
    let owner_id = options.owner_id
    let fileScope =
      owner_id === undefined ? '' : 'AND (f.owner_id = ? OR d.owner_id = ?)'
    let directoryScope = owner_id === undefined ? '' : 'AND d.owner_id = ?'
    let params =
      owner_id === undefined ? [] : [owner_id, owner_id, owner_id]
    let rows = db
      .prepare(
        /* sql */ `SELECT
           'file' AS kind,
           f.id AS id,
           f.slug AS slug,
           f.directory_id AS directory_id,
           d.slug AS directory_slug,
           f.owner_id AS owner_id,
           COALESCE(v.title, '') AS title,
           COALESCE(v.filename, '') AS filename,
           COALESCE(v.size, 0) AS size,
           COALESCE(v.version, 0) AS version,
           COALESCE(v.updated_at, f.updated_at) AS updated_at
         FROM file f
         LEFT JOIN file_version v
           ON v.file_id = f.id
           AND v.version = f.current_version
           AND v.deleted_at IS NULL
         LEFT JOIN directory d ON d.id = f.directory_id
         WHERE f.deleted_at IS NULL ${fileScope}
         UNION ALL
         SELECT
           'directory' AS kind,
           d.id AS id,
           d.slug AS slug,
           NULL AS directory_id,
           NULL AS directory_slug,
           d.owner_id AS owner_id,
           d.title AS title,
           '' AS filename,
           0 AS size,
           0 AS version,
           d.updated_at AS updated_at
         FROM directory d
         WHERE d.deleted_at IS NULL ${directoryScope}
         ORDER BY updated_at DESC, kind ASC, id DESC
         LIMIT ?`,
      )
      .all(...params, options.limit) as Row[]
    return rows.map(row => ({
      kind: row.kind === 'directory' ? 'directory' : 'file',
      id: Number(row.id),
      slug: String(row.slug),
      directory_id: numberOrNull(row.directory_id),
      directory_slug: text(row.directory_slug),
      owner_id: numberOrNull(row.owner_id),
      title: String(row.title ?? ''),
      filename: String(row.filename ?? ''),
      size: Number(row.size ?? 0),
      version: Number(row.version ?? 0),
      updated_at: String(row.updated_at),
    }))
  }

  function viewedRecent(options: {
    limit: number
    owner_id?: number
  }): ViewedRecentEntry[] {
    let owner_id = options.owner_id
    let fileScope =
      owner_id === undefined ? '' : 'AND (f.owner_id = ? OR d.owner_id = ?)'
    let directoryScope = owner_id === undefined ? '' : 'AND d.owner_id = ?'
    let params =
      owner_id === undefined ? [] : [owner_id, owner_id, owner_id]
    let rows = db
      .prepare(
        /* sql */ `SELECT
           'file' AS kind,
           f.id AS id,
           f.slug AS slug,
           f.directory_id AS directory_id,
           d.slug AS directory_slug,
           f.owner_id AS owner_id,
           COALESCE(v.title, '') AS title,
           COALESCE(v.filename, '') AS filename,
           COALESCE(v.size, 0) AS size,
           COALESCE(v.version, 0) AS version,
           f.view_count AS view_count,
           f.last_viewed_at AS last_viewed_at
         FROM file f
         LEFT JOIN file_version v
           ON v.file_id = f.id
           AND v.version = f.current_version
           AND v.deleted_at IS NULL
         LEFT JOIN directory d ON d.id = f.directory_id
         WHERE f.deleted_at IS NULL
           AND f.view_count > 0
           AND f.last_viewed_at IS NOT NULL ${fileScope}
         UNION ALL
         SELECT
           'directory' AS kind,
           d.id AS id,
           d.slug AS slug,
           NULL AS directory_id,
           NULL AS directory_slug,
           d.owner_id AS owner_id,
           d.title AS title,
           '' AS filename,
           0 AS size,
           0 AS version,
           d.view_count AS view_count,
           d.last_viewed_at AS last_viewed_at
         FROM directory d
         WHERE d.deleted_at IS NULL
           AND d.view_count > 0
           AND d.last_viewed_at IS NOT NULL ${directoryScope}
         ORDER BY last_viewed_at DESC, kind ASC, id DESC
         LIMIT ?`,
      )
      .all(...params, options.limit) as Row[]
    return rows.map(row => ({
      kind: row.kind === 'directory' ? 'directory' : 'file',
      id: Number(row.id),
      slug: String(row.slug),
      directory_id: numberOrNull(row.directory_id),
      directory_slug: text(row.directory_slug),
      owner_id: numberOrNull(row.owner_id),
      title: String(row.title ?? ''),
      filename: String(row.filename ?? ''),
      size: Number(row.size ?? 0),
      version: Number(row.version ?? 0),
      view_count: Number(row.view_count ?? 0),
      last_viewed_at: String(row.last_viewed_at),
    }))
  }

  function recordOpened(input: RecordOpenedInput): void {
    let directory = input.directory ?? ''
    db.prepare(
      /* sql */ `INSERT INTO recent_opened (
         api_key_id, kind, slug, directory, name, url, opened_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (api_key_id, kind, slug, directory) DO UPDATE SET
         name = excluded.name,
         url = excluded.url,
         opened_at = excluded.opened_at`,
    ).run(
      input.api_key_id,
      input.kind,
      input.slug,
      directory,
      input.name,
      input.url,
      input.now,
    )
  }

  function deleteOpened(api_key_id: number, id: number): boolean {
    let result = db
      .prepare('DELETE FROM recent_opened WHERE id = ? AND api_key_id = ?')
      .run(id, api_key_id)
    return Number(result.changes) > 0
  }

  function clearOpened(api_key_id: number): number {
    let result = db
      .prepare('DELETE FROM recent_opened WHERE api_key_id = ?')
      .run(api_key_id)
    return Number(result.changes)
  }

  function openedRecentFromRow(row: Row): OpenedRecentEntry {
    return {
      id: Number(row.id),
      api_key_id: Number(row.api_key_id),
      kind:
        row.kind === 'directory'
          ? 'directory'
          : row.kind === 'member'
            ? 'member'
            : 'file',
      slug: String(row.slug),
      directory: String(row.directory ?? ''),
      name: String(row.name),
      url: String(row.url),
      opened_at: String(row.opened_at),
    }
  }

  function openedRecent(options: {
    api_key_id: number
    limit: number
  }): OpenedRecentEntry[] {
    let rows = db
      .prepare(
        /* sql */ `SELECT * FROM recent_opened
         WHERE api_key_id = ?
         ORDER BY opened_at DESC, id DESC
         LIMIT ?`,
      )
      .all(options.api_key_id, options.limit) as Row[]
    return rows.map(openedRecentFromRow)
  }

  function listOpenedRecentPage(
    listOptions: OpenedRecentListOptions,
  ): OpenedRecentPage {
    let clauses = ['api_key_id = ?']
    let params: (number | string)[] = [listOptions.api_key_id]
    let query = (listOptions.query ?? '').trim()
    if (query) {
      clauses.push(
        /* sql */ `(instr(lower(name), lower(?)) > 0
          OR instr(lower(url), lower(?)) > 0)`,
      )
      params.push(query, query)
    }
    let where = `WHERE ${clauses.join(' AND ')}`
    let countRow = db
      .prepare(
        /* sql */ `SELECT COUNT(*) AS total FROM recent_opened ${where}`,
      )
      .get(...params) as { total: number } | undefined
    let total = countRow ? Number(countRow.total) : 0
    let pageParams = [...params]
    let limitClause = ''
    if (typeof listOptions.limit === 'number') {
      limitClause = 'LIMIT ? OFFSET ?'
      pageParams.push(listOptions.limit, listOptions.offset ?? 0)
    }
    let rows = db
      .prepare(
        /* sql */ `SELECT * FROM recent_opened ${where}
         ORDER BY opened_at DESC, id DESC ${limitClause}`,
      )
      .all(...pageParams) as Row[]
    return { entries: rows.map(openedRecentFromRow), total }
  }

  function listFilesPage(listOptions: FileListOptions = {}): FilePage {
    let clauses: string[] = []
    let params: (number | string | null)[] = []
    if (!listOptions.includeDeleted) clauses.push('f.deleted_at IS NULL')
    if (listOptions.directory_id !== undefined) {
      if (listOptions.directory_id === null) {
        clauses.push('f.directory_id IS NULL')
      } else {
        clauses.push('f.directory_id = ?')
        params.push(listOptions.directory_id)
      }
    }
    if (listOptions.owner_id !== undefined) {
      clauses.push('(f.owner_id = ? OR d.owner_id = ?)')
      params.push(listOptions.owner_id, listOptions.owner_id)
    }
    let query = (listOptions.query ?? '').trim()
    if (query) {
      clauses.push(
        /* sql */ `(instr(lower(f.slug), lower(?)) > 0
          OR instr(lower(COALESCE(v.title, '')), lower(?)) > 0
          OR instr(lower(COALESCE(v.filename, '')), lower(?)) > 0)`,
      )
      params.push(query, query, query)
    }
    let where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    let from = /* sql */ `FROM file f
      LEFT JOIN file_version v
        ON v.file_id = f.id
        AND v.version = f.current_version
        AND v.deleted_at IS NULL
      LEFT JOIN directory d ON d.id = f.directory_id`

    let countRow = db
      .prepare(/* sql */ `SELECT COUNT(*) AS total ${from} ${where}`)
      .get(...params) as { total: number } | undefined
    let total = countRow ? Number(countRow.total) : 0

    let pageParams = [...params]
    let limitClause = ''
    if (typeof listOptions.limit === 'number') {
      limitClause = 'LIMIT ? OFFSET ?'
      pageParams.push(listOptions.limit, listOptions.offset ?? 0)
    }
    let rows = db
      .prepare(
        /* sql */ `SELECT f.* ${from} ${where}
         ORDER BY f.updated_at DESC, f.id ${limitClause}`,
      )
      .all(...pageParams) as Row[]
    if (rows.length === 0) return { files: [], total }

    let ids = rows.map(row => Number(row.id))
    let placeholders = ids.map(() => '?').join(', ')

    // One row per file from the denormalised pointer, plus the totals, limited
    // to the page just read so a large library never loads every version.
    let current = new Map<number, FileVersionRow>()
    let live = db
      .prepare(
        /* sql */ `SELECT v.* FROM file_version v
         JOIN file f ON f.id = v.file_id AND f.current_version = v.version
         WHERE v.deleted_at IS NULL AND f.id IN (${placeholders})`,
      )
      .all(...ids) as Row[]
    for (let row of live) {
      let version = versionFromRow(row)
      current.set(version.file_id, version)
    }

    let totals = new Map<number, { size: number; count: number }>()
    let aggregate = db
      .prepare(
        /* sql */ `SELECT file_id, SUM(size) AS total, COUNT(*) AS count
         FROM file_version
         WHERE deleted_at IS NULL AND file_id IN (${placeholders})
         GROUP BY file_id`,
      )
      .all(...ids) as { file_id: number; total: number; count: number }[]
    for (let row of aggregate) {
      totals.set(Number(row.file_id), {
        size: Number(row.total),
        count: Number(row.count),
      })
    }

    let files = rows.map(row => {
      let file = fileFromRow(row)
      let itemTotals = totals.get(file.id)
      return {
        file,
        version: current.get(file.id) ?? null,
        total_size: itemTotals?.size ?? 0,
        version_count: itemTotals?.count ?? 0,
      }
    })
    return { files, total }
  }

  function listFiles(listOptions: FileListOptions = {}): FileWithVersion[] {
    return listFilesPage(listOptions).files
  }

  function createApiKey(input: NewApiKey): ApiKeyRow {
    let result = db
      .prepare(
        /* sql */ `INSERT INTO api_key (
           name, key, created_at, expires_at
         ) VALUES (?, ?, ?, ?)`,
      )
      .run(
        input.name,
        input.key,
        input.now,
        input.expires_at ?? null,
      )
    let created = getApiKey(Number(result.lastInsertRowid))
    if (!created) throw new Error('api key vanished after insert')
    return created
  }

  function getApiKey(id: number): ApiKeyRow | null {
    let row = db.prepare('SELECT * FROM api_key WHERE id = ?').get(id) as
      | Row
      | undefined
    return row ? apiKeyFromRow(row) : null
  }

  function findApiKeyByKey(key: string): ApiKeyRow | null {
    let row = db
      .prepare('SELECT * FROM api_key WHERE key = ?')
      .get(key) as Row | undefined
    return row ? apiKeyFromRow(row) : null
  }

  function listApiKeys(): ApiKeyRow[] {
    let rows = db
      .prepare(
        /* sql */ `SELECT * FROM api_key ORDER BY created_at DESC, id DESC`,
      )
      .all() as Row[]
    return rows.map(apiKeyFromRow)
  }

  function revokeApiKey(id: number, now: string): ApiKeyRow | null {
    db.prepare(
      /* sql */ `UPDATE api_key SET revoked_at = ?
         WHERE id = ? AND revoked_at IS NULL`,
    ).run(now, id)
    return getApiKey(id)
  }

  function restoreApiKey(id: number): ApiKeyRow | null {
    db.prepare(/* sql */ `UPDATE api_key SET revoked_at = NULL WHERE id = ?`).run(
      id,
    )
    return getApiKey(id)
  }

  function updateApiKey(id: number, update: ApiKeyUpdate): ApiKeyRow | null {
    let existing = getApiKey(id)
    if (!existing) return null
    let name = update.name ?? existing.name
    let expires_at =
      update.expires_at !== undefined ? update.expires_at : existing.expires_at
    db.prepare(
      /* sql */ `UPDATE api_key SET name = ?, expires_at = ? WHERE id = ?`,
    ).run(name, expires_at, id)
    return getApiKey(id)
  }

  function touchApiKeyLastUsed(id: number, now: string): void {
    db.prepare(
      /* sql */ `UPDATE api_key SET last_used_at = ? WHERE id = ?`,
    ).run(now, id)
  }

  function createDirectory(directory: NewDirectory): DirectoryRow {
    let result = db
      .prepare(
        /* sql */ `INSERT INTO directory (
           slug, title, view_key, edit_key, owner_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        directory.slug,
        directory.title,
        directory.view_key,
        directory.edit_key,
        directory.owner_id ?? null,
        directory.now,
        directory.now,
      )
    let created = getDirectory(Number(result.lastInsertRowid))
    if (!created) throw new Error('directory vanished after insert')
    return created
  }

  function getDirectory(id: number): DirectoryRow | null {
    let row = db.prepare('SELECT * FROM directory WHERE id = ?').get(id) as
      | Row
      | undefined
    return row ? directoryFromRow(row) : null
  }

  function getDirectoryBySlug(slug: string): DirectoryRow | null {
    let row = db
      .prepare('SELECT * FROM directory WHERE slug = ?')
      .get(slug) as Row | undefined
    return row ? directoryFromRow(row) : null
  }

  function findDirectoryByViewKey(view_key: string): DirectoryRow | null {
    let row = db
      .prepare(
        'SELECT * FROM directory WHERE view_key = ? AND deleted_at IS NULL',
      )
      .get(view_key) as Row | undefined
    return row ? directoryFromRow(row) : null
  }

  function findDirectoryByEditKey(edit_key: string): DirectoryRow | null {
    let row = db
      .prepare(
        'SELECT * FROM directory WHERE edit_key = ? AND deleted_at IS NULL',
      )
      .get(edit_key) as Row | undefined
    return row ? directoryFromRow(row) : null
  }

  function listDirectories(
    listOptions: { includeDeleted?: boolean; owner_id?: number } = {},
  ): DirectoryRow[] {
    let clauses: string[] = []
    let params: number[] = []
    if (!listOptions.includeDeleted) clauses.push('deleted_at IS NULL')
    if (listOptions.owner_id !== undefined) {
      clauses.push('owner_id = ?')
      params.push(listOptions.owner_id)
    }
    let where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    let rows = db
      .prepare(
        /* sql */ `SELECT * FROM directory ${where} ORDER BY updated_at DESC, id`,
      )
      .all(...params) as Row[]
    return rows.map(directoryFromRow)
  }

  function listDirectoriesPage(
    listOptions: DirectoryListOptions = {},
  ): DirectoryPage {
    let clauses: string[] = []
    let params: (number | string | null)[] = []
    if (!listOptions.includeDeleted) clauses.push('deleted_at IS NULL')
    if (listOptions.owner_id !== undefined) {
      clauses.push('owner_id = ?')
      params.push(listOptions.owner_id)
    }
    let query = (listOptions.query ?? '').trim()
    if (query) {
      clauses.push(
        /* sql */ `(instr(lower(title), lower(?)) > 0
          OR instr(lower(slug), lower(?)) > 0)`,
      )
      params.push(query, query)
    }
    let where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    let countRow = db
      .prepare(/* sql */ `SELECT COUNT(*) AS total FROM directory ${where}`)
      .get(...params) as { total: number } | undefined
    let total = countRow ? Number(countRow.total) : 0
    let pageParams = [...params]
    let limitClause = ''
    if (typeof listOptions.limit === 'number') {
      limitClause = 'LIMIT ? OFFSET ?'
      pageParams.push(listOptions.limit, listOptions.offset ?? 0)
    }
    let rows = db
      .prepare(
        /* sql */ `SELECT * FROM directory ${where}
         ORDER BY updated_at DESC, id ${limitClause}`,
      )
      .all(...pageParams) as Row[]
    return { directories: rows.map(directoryFromRow), total }
  }

  function updateDirectoryTitle(
    directory_id: number,
    title: string,
    now: string,
  ): boolean {
    let result = db
      .prepare(
        /* sql */ `UPDATE directory SET title = ?, updated_at = ?
         WHERE id = ? AND deleted_at IS NULL`,
      )
      .run(title, now, directory_id)
    return Number(result.changes) > 0
  }

  function rotateDirectoryViewKey(
    directory_id: number,
    view_key: string,
    now: string,
  ): boolean {
    let result = db
      .prepare(
        /* sql */ `UPDATE directory SET view_key = ?, updated_at = ?
         WHERE id = ? AND deleted_at IS NULL`,
      )
      .run(view_key, now, directory_id)
    return Number(result.changes) > 0
  }

  function rotateDirectoryEditKey(
    directory_id: number,
    edit_key: string,
    now: string,
  ): boolean {
    let result = db
      .prepare(
        /* sql */ `UPDATE directory SET edit_key = ?, updated_at = ?
         WHERE id = ? AND deleted_at IS NULL`,
      )
      .run(edit_key, now, directory_id)
    return Number(result.changes) > 0
  }

  function softDeleteDirectory(directory_id: number, now: string): boolean {
    let result = db
      .prepare(
        /* sql */ `UPDATE directory SET deleted_at = ?, updated_at = ?
         WHERE id = ? AND deleted_at IS NULL`,
      )
      .run(now, now, directory_id)
    return Number(result.changes) > 0
  }

  function listDirectoryFiles(
    directory_id: number,
    listOptions: { includeDeleted?: boolean } = {},
  ): FileWithVersion[] {
    return listFiles({
      includeDeleted: listOptions.includeDeleted,
      directory_id,
    })
  }

  return {
    close: () => db.close(),
    createFileWithVersion,
    createFilesWithVersions,
    getFile,
    getFileBySlug,
    getMemberFile,
    findFileByViewKey,
    findFileByEditKey,
    getCurrentVersion,
    getVersion,
    listVersions,
    listFiles,
    listFilesPage,
    createApiKey,
    getApiKey,
    findApiKeyByKey,
    listApiKeys,
    revokeApiKey,
    restoreApiKey,
    updateApiKey,
    touchApiKeyLastUsed,
    createDirectory,
    getDirectory,
    getDirectoryBySlug,
    findDirectoryByViewKey,
    findDirectoryByEditKey,
    listDirectories,
    listDirectoriesPage,
    updateDirectoryTitle,
    rotateDirectoryViewKey,
    rotateDirectoryEditKey,
    softDeleteDirectory,
    listDirectoryFiles,
    insertVersion,
    deleteVersion,
    restoreVersion,
    rotateViewKey,
    rotateEditKey,
    updateCurrentTitle,
    softDeleteFile,
    purgeFile,
    recordFileView,
    recordDirectoryView,
    stats,
    recent,
    viewedRecent,
    recordOpened,
    openedRecent,
    deleteOpened,
    clearOpened,
    listOpenedRecentPage,
  }
}
