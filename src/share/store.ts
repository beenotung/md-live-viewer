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
  view_expires_at: string | null
  view_key: string
  edit_key: string
  /** The live version's number; maintained by the store on every write. */
  current_version: number | null
  created_at: string
  updated_at: string
  deleted_at: string | null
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
  /** The credential itself; a random string, unique per file. */
  view_key: string
  /** The credential itself; a random string, unique per file. */
  edit_key: string
  view_expires_at?: string | null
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
  getFile(id: number): FileRow | null
  getFileBySlug(slug: string): FileRow | null
  findFileByViewKey(view_key: string): FileRow | null
  findFileByEditKey(edit_key: string): FileRow | null
  getCurrentVersion(file_id: number): FileVersionRow | null
  getVersion(file_id: number, version: number): FileVersionRow | null
  /** Every version, newest first, including soft-deleted ones. */
  listVersions(file_id: number): FileVersionRow[]
  listFiles(options?: { includeDeleted?: boolean }): FileWithVersion[]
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
    view_expires_at: text(row.view_expires_at),
    view_key: String(row.view_key),
    edit_key: String(row.edit_key),
    current_version:
      row.current_version === null || row.current_version === undefined
        ? null
        : Number(row.current_version),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    deleted_at: text(row.deleted_at),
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
    let row = db.prepare('SELECT * FROM file WHERE slug = ?').get(slug) as
      | Row
      | undefined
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
             slug, view_key, edit_key, view_expires_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          file.slug,
          file.view_key,
          file.edit_key,
          file.view_expires_at ?? null,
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

  function listFiles(
    listOptions: { includeDeleted?: boolean } = {},
  ): FileWithVersion[] {
    let where = listOptions.includeDeleted ? '' : 'WHERE deleted_at IS NULL'
    let rows = db
      .prepare(/* sql */ `SELECT * FROM file ${where} ORDER BY updated_at DESC, id`)
      .all() as Row[]

    // One row per file from the denormalised pointer, plus the totals. No
    // per-file lookups, and no scan of every version.
    let current = new Map<number, FileVersionRow>()
    let live = db
      .prepare(
        /* sql */ `SELECT v.* FROM file_version v
         JOIN file f ON f.id = v.file_id AND f.current_version = v.version
         WHERE v.deleted_at IS NULL`,
      )
      .all() as Row[]
    for (let row of live) {
      let version = versionFromRow(row)
      current.set(version.file_id, version)
    }

    let totals = new Map<number, { size: number; count: number }>()
    let aggregate = db
      .prepare(
        /* sql */ `SELECT file_id, SUM(size) AS total, COUNT(*) AS count
         FROM file_version WHERE deleted_at IS NULL GROUP BY file_id`,
      )
      .all() as { file_id: number; total: number; count: number }[]
    for (let row of aggregate) {
      totals.set(Number(row.file_id), {
        size: Number(row.total),
        count: Number(row.count),
      })
    }

    return rows.map(row => {
      let file = fileFromRow(row)
      let total = totals.get(file.id)
      return {
        file,
        version: current.get(file.id) ?? null,
        total_size: total?.size ?? 0,
        version_count: total?.count ?? 0,
      }
    })
  }

  return {
    close: () => db.close(),
    createFileWithVersion,
    getFile,
    getFileBySlug,
    findFileByViewKey,
    findFileByEditKey,
    getCurrentVersion,
    getVersion,
    listVersions,
    listFiles,
    insertVersion,
    deleteVersion,
    restoreVersion,
    rotateViewKey,
    rotateEditKey,
    updateCurrentTitle,
    softDeleteFile,
    purgeFile,
  }
}
