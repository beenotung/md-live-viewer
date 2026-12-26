import type { DatabaseSync } from 'node:sqlite'

/**
 * Forward-only migrations, tracked with `PRAGMA user_version`.
 *
 * Rules:
 * - never edit a migration that has shipped — append version N+1;
 * - the whole run is one `BEGIN IMMEDIATE`, so a crash rolls back;
 * - a database newer than this build refuses to start (an old binary must not
 *   write a schema it does not understand).
 */

export type Migration = {
  version: number
  up: (db: DatabaseSync) => void
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    /**
     * `file_version.id` is the blob name (`<uploads>/<id groups>.<ext>`), so it
     * carries AUTOINCREMENT: an id must never be reused after a purge, or a new
     * version would be written over another row's blob.
     */
    up(db) {
      db.exec(/* sql */ `
        CREATE TABLE file (
          id              INTEGER PRIMARY KEY,
          slug            TEXT NOT NULL UNIQUE,
          view_expires_at TEXT,
          view_key        TEXT NOT NULL UNIQUE,
          edit_key        TEXT NOT NULL UNIQUE,
          created_at      TEXT NOT NULL,
          updated_at      TEXT NOT NULL,
          deleted_at      TEXT
        );

        CREATE TABLE file_version (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          file_id     INTEGER NOT NULL REFERENCES file(id) ON DELETE CASCADE,
          version     INTEGER NOT NULL,
          filename    TEXT NOT NULL,
          size        INTEGER NOT NULL,
          title       TEXT NOT NULL,
          mime_type   TEXT NOT NULL,
          created_at  TEXT NOT NULL,
          updated_at  TEXT NOT NULL,
          deleted_at  TEXT,
          UNIQUE (file_id, version)
        );

        CREATE INDEX file_version_current ON file_version(file_id, version DESC);
        CREATE INDEX file_active ON file(deleted_at);
      `)
    },
  },
  {
    version: 2,
    /**
     * `file.current_version` is the version *number* of the live version, so
     * the admin list can join one row per file instead of scanning every
     * version. It is denormalised: every write that changes a file's live
     * version keeps it updated (createFileWithVersion, insertVersion,
     * deleteVersion, restoreVersion), and `listFiles` reads it.
     */
    up(db) {
      db.exec(/* sql */ `
        ALTER TABLE file ADD COLUMN current_version INTEGER;

        UPDATE file SET current_version = (
          SELECT MAX(version) FROM file_version
          WHERE file_id = file.id AND deleted_at IS NULL
        );
      `)
    },
  },
]

export const LATEST_VERSION =
  MIGRATIONS.length === 0 ? 0 : MIGRATIONS[MIGRATIONS.length - 1].version

export function userVersion(db: DatabaseSync): number {
  let row = db.prepare('PRAGMA user_version').get() as
    { user_version: number } | undefined
  return row ? Number(row.user_version) : 0
}

export function migrate(db: DatabaseSync): void {
  // Per-connection settings: `foreign_keys` is not persisted in the file.
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA busy_timeout = 5000')

  db.exec('BEGIN IMMEDIATE')
  try {
    let current = userVersion(db)
    if (current > LATEST_VERSION) {
      throw new Error(
        `database is v${current}, this build supports v${LATEST_VERSION}`,
      )
    }
    for (let migration of MIGRATIONS) {
      if (migration.version <= current) continue
      migration.up(db)
      db.exec(`PRAGMA user_version = ${migration.version}`)
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
