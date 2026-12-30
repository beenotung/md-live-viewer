import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

/**
 * Forward-only migrations, recorded in `schema_migration` and mirrored into
 * `PRAGMA user_version` for old databases and for the newer-build guard.
 *
 * Rules:
 * - never edit a migration that has shipped — append version N+1;
 * - every migration has a stable slug, so two branches cannot silently claim
 *   the same position: the ledger catches a different slug at the same seq;
 * - the schema after each step is fingerprinted, so an edited migration is
 *   caught on the next open instead of drifting quietly;
 * - the whole run is one `BEGIN IMMEDIATE`, so a crash rolls back;
 * - foreign-key enforcement is off for the run (SQLite ignores the pragma
 *   inside a transaction) and `PRAGMA foreign_key_check` must pass before
 *   COMMIT, so a table rebuild cannot cascade-delete child rows on DROP;
 * - a database newer than this build refuses to start (an old binary must not
 *   write a schema it does not understand).
 */

export type Migration = {
  version: number
  id: string
  up: (db: DatabaseSync) => void
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    id: 'initial-schema',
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
    id: 'denormalise-current-version',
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
  {
    version: 3,
    id: 'add-version-line-counts',
    /**
     * Line counts for the step each version introduced, so the version list
     * can show a badge without downloading two payloads per row. Nullable:
     * versions uploaded before this migration have no counts, and binary,
     * oversized or first versions never will.
     */
    up(db) {
      db.exec(/* sql */ `
        ALTER TABLE file_version ADD COLUMN lines_added INTEGER;
        ALTER TABLE file_version ADD COLUMN lines_removed INTEGER;
      `)
    },
  },
  {
    version: 4,
    id: 'create-directory',
    /**
     * A directory groups related files under one key pair. `file` has to be
     * rebuilt rather than altered: SQLite cannot drop the NOT NULL/UNIQUE on
     * view_key and edit_key, nor add a nullable FK column with a partial
     * uniqueness rule. The rebuild runs with foreign_keys OFF (set by
     * migrate() before BEGIN, since the pragma is a no-op inside a
     * transaction), and DROP TABLE would otherwise cascade-delete file_version
     * through its ON DELETE CASCADE. `file_version` still references `file`
     * after the swap; migrate() checks with PRAGMA foreign_key_check before
     * COMMIT.
     */
    up(db) {
      db.exec(/* sql */ `
        CREATE TABLE directory (
          id         INTEGER PRIMARY KEY,
          slug       TEXT NOT NULL UNIQUE,
          title      TEXT NOT NULL,
          view_key   TEXT NOT NULL UNIQUE,
          edit_key   TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          deleted_at TEXT
        );

        CREATE TABLE file_new (
          id              INTEGER PRIMARY KEY,
          slug            TEXT NOT NULL,
          directory_id    INTEGER REFERENCES directory(id),
          view_expires_at TEXT,
          view_key        TEXT,
          edit_key        TEXT,
          current_version INTEGER,
          created_at      TEXT NOT NULL,
          updated_at      TEXT NOT NULL,
          deleted_at      TEXT
        );

        INSERT INTO file_new (
          id, slug, directory_id, view_expires_at, view_key, edit_key,
          current_version, created_at, updated_at, deleted_at
        )
        SELECT
          id, slug, NULL, view_expires_at, view_key, edit_key,
          current_version, created_at, updated_at, deleted_at
        FROM file;

        DROP TABLE file;
        ALTER TABLE file_new RENAME TO file;

        CREATE UNIQUE INDEX file_view_key
          ON file(view_key) WHERE view_key IS NOT NULL;
        CREATE UNIQUE INDEX file_edit_key
          ON file(edit_key) WHERE edit_key IS NOT NULL;
        CREATE UNIQUE INDEX file_directory_slug
          ON file(directory_id, slug) WHERE directory_id IS NOT NULL;
        CREATE UNIQUE INDEX file_loose_slug
          ON file(slug) WHERE directory_id IS NULL;
        CREATE INDEX file_active ON file(deleted_at);
        CREATE INDEX file_directory ON file(directory_id);
      `)
    },
  },
  {
    version: 5,
    id: 'add-api-keys',
    /**
     * Named admin API keys for team members live in `api_key`; content rows
     * carry the issuing key's id in `owner_id` so an API-key session only sees
     * its own files and directories. Existing rows stay NULL (the master
     * key's content), and the master still sees every row.
     */
    up(db) {
      db.exec(/* sql */ `
        CREATE TABLE api_key (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          name         TEXT NOT NULL,
          key          TEXT NOT NULL UNIQUE,
          created_at   TEXT NOT NULL,
          expires_at   TEXT NULL,
          revoked_at   TEXT NULL,
          last_used_at TEXT NULL
        );

        ALTER TABLE file ADD COLUMN owner_id INTEGER REFERENCES api_key(id);
        ALTER TABLE directory ADD COLUMN owner_id INTEGER REFERENCES api_key(id);

        CREATE INDEX file_owner ON file(owner_id);
        CREATE INDEX directory_owner ON directory(owner_id);
      `)
    },
  },
  {
    version: 6,
    id: 'add-view-tracking',
    /**
     * View tracking counts readers who opened a share with the view key. The
     * timestamp doubles as the throttle clock: a view only increments when
     * `last_viewed_at` is null or at least 60 seconds old.
     */
    up(db) {
      db.exec(/* sql */ `
        ALTER TABLE file ADD COLUMN last_viewed_at TEXT NULL;
        ALTER TABLE file ADD COLUMN view_count INTEGER NOT NULL DEFAULT 0;

        ALTER TABLE directory ADD COLUMN last_viewed_at TEXT NULL;
        ALTER TABLE directory ADD COLUMN view_count INTEGER NOT NULL DEFAULT 0;
      `)
    },
  },
  {
    version: 7,
    id: 'add-recent-opened',
    /**
     * Links opened by an API-key session, one row per key and target so a
     * reopen bumps `opened_at` instead of duplicating. `directory` is the
     * directory slug for a member and `''` otherwise, so the UNIQUE key also
     * covers loose files and directories (SQLite treats NULLs as distinct).
     */
    up(db) {
      db.exec(/* sql */ `
        CREATE TABLE recent_opened (
          id         INTEGER PRIMARY KEY AUTOINCREMENT,
          api_key_id INTEGER NOT NULL REFERENCES api_key(id) ON DELETE CASCADE,
          kind       TEXT NOT NULL,
          slug       TEXT NOT NULL,
          directory  TEXT NOT NULL DEFAULT '',
          name       TEXT NOT NULL,
          url        TEXT NOT NULL,
          opened_at  TEXT NOT NULL,
          UNIQUE (api_key_id, kind, slug, directory)
        );

        CREATE INDEX recent_opened_key
          ON recent_opened(api_key_id, opened_at DESC);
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

type SqlObject = {
  type: string
  name: string
  sql: string | null
}

type LedgerRow = {
  seq: number
  id: string
  fingerprint: string | null
  applied_at: string
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function quoteIdentifier(name: string): string {
  return '"' + name.replaceAll('"', '""') + '"'
}

function schemaObjects(db: DatabaseSync): SqlObject[] {
  let rows = db
    .prepare(/* sql */ `SELECT type, name, sql FROM sqlite_master`)
    .all() as unknown as SqlObject[]
  return rows
    .filter(row => !row.name.startsWith('sqlite_'))
    .sort(
      (a, b) => compareText(a.type, b.type) || compareText(a.name, b.name),
    )
}

/**
 * A description of the schema derived from pragmas, not from the stored
 * `sqlite_master.sql` text. The stored text is verbatim (and `ALTER TABLE`
 * appends to it and re-quotes the table name), so reformatting or squashing a
 * migration would produce a false alarm.
 */
export function canonicalSchema(db: DatabaseSync): string {
  let objects = schemaObjects(db)
  let lines: string[] = []

  for (let object of objects) {
    if (object.type !== 'table') continue
    lines.push(`table ${object.name}`)

    let columns = db
      .prepare(`PRAGMA table_info(${quoteIdentifier(object.name)})`)
      .all() as unknown as {
      cid: number
      name: string
      type: string
      notnull: number
      dflt_value: string | null
      pk: number
    }[]
    for (let column of columns) {
      lines.push(
        `  column ${column.cid} ${column.name} ${column.type} notnull=${column.notnull} default=${JSON.stringify(column.dflt_value)} pk=${column.pk}`,
      )
    }

    let foreignKeys = db
      .prepare(`PRAGMA foreign_key_list(${quoteIdentifier(object.name)})`)
      .all() as unknown as {
      id: number
      seq: number
      table: string
      from: string
      to: string | null
      on_update: string
      on_delete: string
    }[]
    foreignKeys.sort((a, b) => a.id - b.id || a.seq - b.seq)
    for (let foreignKey of foreignKeys) {
      lines.push(
        `  foreign-key ${foreignKey.id}.${foreignKey.seq} ${foreignKey.from} -> ${foreignKey.table}.${foreignKey.to} on-update=${foreignKey.on_update} on-delete=${foreignKey.on_delete}`,
      )
    }

    let indexes = db
      .prepare(`PRAGMA index_list(${quoteIdentifier(object.name)})`)
      .all() as unknown as {
      seq: number
      name: string
      unique: number
      origin: string
    }[]
    indexes.sort((a, b) => compareText(a.name, b.name))
    for (let index of indexes) {
      let indexColumns = db
        .prepare(`PRAGMA index_info(${quoteIdentifier(index.name)})`)
        .all() as unknown as { seqno: number; cid: number; name: string | null }[]
      indexColumns.sort((a, b) => a.seqno - b.seqno)
      let columnNames = indexColumns
        .map(column => column.name ?? `<expression ${column.cid}>`)
        .join(', ')
      lines.push(
        `  index ${index.name} unique=${index.unique} origin=${index.origin} columns=${columnNames}`,
      )
    }
  }

  for (let object of objects) {
    if (object.type !== 'view' && object.type !== 'trigger') continue
    let body = (object.sql ?? '').replace(/\s+/g, ' ').trim()
    lines.push(`${object.type} ${object.name} ${body}`)
  }

  return lines.join('\n')
}

export function schemaFingerprint(db: DatabaseSync): string {
  return createHash('sha256').update(canonicalSchema(db)).digest('hex')
}

function createLedger(db: DatabaseSync): void {
  db.exec(/* sql */ `
    CREATE TABLE IF NOT EXISTS schema_migration (
      seq         INTEGER PRIMARY KEY,
      id          TEXT NOT NULL UNIQUE,
      fingerprint TEXT,
      applied_at  TEXT NOT NULL
    )
  `)
}

function readLedger(db: DatabaseSync): LedgerRow[] {
  return db
    .prepare(
      /* sql */ `SELECT seq, id, fingerprint, applied_at
         FROM schema_migration ORDER BY seq`,
    )
    .all() as unknown as LedgerRow[]
}

/**
 * An existing database has no ledger, and its intermediate schemas are gone.
 * Record one row per migration `user_version` says has run; only the top row
 * can be checked against the current schema, so the rest stay NULL
 * ("adopted, unverified") and must not be treated as a mismatch.
 */
function backfillLedger(
  db: DatabaseSync,
  currentVersion: number,
  appliedAt: string,
): void {
  let topFingerprint = schemaFingerprint(db)
  let applied = MIGRATIONS.map((migration, index) => ({
    migration,
    seq: index + 1,
  })).filter(entry => entry.migration.version <= currentVersion)

  let insert = db.prepare(
    /* sql */ `INSERT INTO schema_migration (seq, id, fingerprint, applied_at)
       VALUES (?, ?, ?, ?)`,
  )
  for (let index = 0; index < applied.length; index++) {
    let entry = applied[index]
    let isTop = index === applied.length - 1
    insert.run(
      entry.seq,
      entry.migration.id,
      isTop ? topFingerprint : null,
      appliedAt,
    )
  }
}

function dumpSchemaSql(db: DatabaseSync): void {
  for (let object of schemaObjects(db)) {
    if (!object.sql) continue
    console.error(`-- ${object.type} ${object.name}`)
    console.error(`${object.sql};`)
  }
}

function verifyLedger(db: DatabaseSync, rows: LedgerRow[]): void {
  for (let index = 0; index < rows.length; index++) {
    let row = rows[index]
    let expected = MIGRATIONS[index]
    if (row.seq !== index + 1) {
      throw new Error(
        `schema_migration is missing version ${index + 1}; the next row is "${row.id}" at version ${row.seq}`,
      )
    }
    if (!expected) {
      throw new Error(
        `schema_migration records "${row.id}" at version ${row.seq}, but this build has no such migration`,
      )
    }
    if (row.id !== expected.id) {
      throw new Error(
        `schema_migration records "${row.id}" at version ${row.seq}, but this build expects "${expected.id}" at version ${expected.version}`,
      )
    }
  }

  let top = rows[rows.length - 1]
  if (!top || !top.fingerprint) return
  let actual = schemaFingerprint(db)
  if (top.fingerprint === actual) return

  dumpSchemaSql(db)
  throw new Error(
    `schema fingerprint for "${top.id}" at version ${top.seq} does not match the current schema (stored ${top.fingerprint}, current ${actual}); a migration may have been edited after it ran`,
  )
}

function assertForeignKeysValid(db: DatabaseSync): void {
  let violations = db
    .prepare('PRAGMA foreign_key_check')
    .all() as unknown as { table: string; rowid: number | null; parent: string }[]
  if (violations.length > 0) {
    let first = violations[0]
    throw new Error(
      `foreign key check failed after migration: ${first.table} row ${first.rowid} -> ${first.parent} (${violations.length} violation(s))`,
    )
  }
}

export function migrate(db: DatabaseSync): void {
  // Per-connection settings: `foreign_keys` is not persisted in the file.
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA busy_timeout = 5000')
  // SQLite ignores `PRAGMA foreign_keys` inside a transaction, so disable
  // enforcement before BEGIN and verify the whole schema with
  // `foreign_key_check` before COMMIT. This lets a rebuild drop a parent table
  // without its ON DELETE CASCADE deleting child rows, and leaves the
  // connection enforcing foreign keys again afterwards for normal writes.
  db.exec('PRAGMA foreign_keys = OFF')
  try {
    migrateTransaction(db)
  } finally {
    db.exec('PRAGMA foreign_keys = ON')
  }
}

function migrateTransaction(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    let current = userVersion(db)
    if (current > LATEST_VERSION) {
      throw new Error(
        `database is v${current}, this build supports v${LATEST_VERSION}`,
      )
    }

    createLedger(db)
    let rows = readLedger(db)
    if (rows.length === 0 && current > 0) {
      backfillLedger(db, current, new Date().toISOString())
      rows = readLedger(db)
    }
    verifyLedger(db, rows)

    let appliedSeq = rows.length
    let insert = db.prepare(
      /* sql */ `INSERT INTO schema_migration (seq, id, fingerprint, applied_at)
         VALUES (?, ?, ?, ?)`,
    )
    for (let index = appliedSeq; index < MIGRATIONS.length; index++) {
      let migration = MIGRATIONS[index]
      migration.up(db)
      appliedSeq = index + 1
      insert.run(
        appliedSeq,
        migration.id,
        schemaFingerprint(db),
        new Date().toISOString(),
      )
      db.exec(`PRAGMA user_version = ${appliedSeq}`)
    }
    db.exec(`PRAGMA user_version = ${appliedSeq}`)

    assertForeignKeysValid(db)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
