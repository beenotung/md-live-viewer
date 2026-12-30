import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { DatabaseSync } from 'node:sqlite'
import {
  LATEST_VERSION,
  MIGRATIONS,
  canonicalSchema,
  migrate,
  schemaFingerprint,
  userVersion,
} from '../../src/share/migrations.ts'

type LedgerRow = {
  seq: number
  id: string
  fingerprint: string | null
  applied_at: string
}

async function newDb(file = ':memory:'): Promise<DatabaseSync> {
  let { DatabaseSync } = await import('node:sqlite')
  return new DatabaseSync(file)
}

function hasLedger(db: DatabaseSync): boolean {
  let row = db
    .prepare(
      /* sql */ `SELECT name FROM sqlite_master
         WHERE type = 'table' AND name = 'schema_migration'`,
    )
    .get()
  return !!row
}

function ledger(db: DatabaseSync): LedgerRow[] {
  return db
    .prepare(
      /* sql */ `SELECT seq, id, fingerprint, applied_at
         FROM schema_migration ORDER BY seq`,
    )
    .all() as unknown as LedgerRow[]
}

function storedSql(db: DatabaseSync, name: string): string | null {
  let row = db
    .prepare(/* sql */ `SELECT sql FROM sqlite_master WHERE name = ?`)
    .get(name) as { sql: string | null } | undefined
  return row?.sql ?? null
}

test('a fresh database records every migration and reaches the latest version', async () => {
  let db = await newDb()
  try {
    assert.equal(hasLedger(db), false)
    migrate(db)

    assert.equal(hasLedger(db), true)
    let rows = ledger(db)
    assert.equal(rows.length, MIGRATIONS.length)
    assert.deepEqual(
      rows.map(row => row.id),
      MIGRATIONS.map(migration => migration.id),
    )
    assert.deepEqual(
      rows.map(row => row.seq),
      MIGRATIONS.map((_, index) => index + 1),
    )
    assert.equal(userVersion(db), LATEST_VERSION)
    for (let row of rows) {
      assert.match(row.fingerprint ?? '', /^[0-9a-f]{64}$/)
    }
  } finally {
    db.close()
  }
})

test('a fresh database has the directory shape', async () => {
  let db = await newDb()
  try {
    migrate(db)

    let columns = db.prepare('PRAGMA table_info(file)').all() as unknown as {
      name: string
      notnull: number
    }[]
    let columnMap = new Map(columns.map(column => [column.name, column]))
    assert.ok(columnMap.has('directory_id'))
    assert.equal(columnMap.get('directory_id')?.notnull, 0)
    assert.ok(columnMap.has('view_key'))
    assert.equal(columnMap.get('view_key')?.notnull, 0)
    assert.ok(columnMap.has('edit_key'))
    assert.equal(columnMap.get('edit_key')?.notnull, 0)

    assert.ok(columnMap.has('owner_id'))
    assert.equal(columnMap.get('owner_id')?.notnull, 0)

    assert.ok(columnMap.has('last_viewed_at'))
    assert.equal(columnMap.get('last_viewed_at')?.notnull, 0)
    assert.ok(columnMap.has('view_count'))
    assert.equal(columnMap.get('view_count')?.notnull, 1)

    let foreignKeys = db
      .prepare('PRAGMA foreign_key_list(file)')
      .all() as unknown as { table: string; from: string; to: string }[]
    assert.deepEqual(
      foreignKeys.map(fk => [fk.table, fk.from, fk.to]).sort(),
      [
        ['api_key', 'owner_id', 'id'],
        ['directory', 'directory_id', 'id'],
      ],
    )

    let indexes = db
      .prepare('PRAGMA index_list(file)')
      .all() as unknown as { name: string; unique: number }[]
    let indexMap = new Map(indexes.map(index => [index.name, index]))
    for (let name of [
      'file_view_key',
      'file_edit_key',
      'file_directory_slug',
      'file_loose_slug',
      'file_active',
      'file_directory',
    ]) {
      assert.ok(indexMap.has(name), `missing index ${name}`)
    }
    for (let name of [
      'file_view_key',
      'file_edit_key',
      'file_directory_slug',
      'file_loose_slug',
    ]) {
      assert.equal(indexMap.get(name)?.unique, 1, `${name} must be unique`)
    }
    let viewIndexSql = storedSql(db, 'file_view_key')
    assert.match(viewIndexSql ?? '', /WHERE view_key IS NOT NULL/i)

    let directoryColumns = db
      .prepare('PRAGMA table_info(directory)')
      .all() as unknown as { name: string }[]
    assert.deepEqual(
      directoryColumns.map(column => column.name),
      [
        'id',
        'slug',
        'title',
        'view_key',
        'edit_key',
        'created_at',
        'updated_at',
        'deleted_at',
        'owner_id',
        'last_viewed_at',
        'view_count',
      ],
    )

    let apiKeyColumns = db
      .prepare('PRAGMA table_info(api_key)')
      .all() as unknown as {
      name: string
      notnull: number
      pk: number
    }[]
    assert.deepEqual(
      apiKeyColumns.map(column => column.name),
      [
        'id',
        'name',
        'key',
        'created_at',
        'expires_at',
        'revoked_at',
        'last_used_at',
      ],
    )
    assert.equal(apiKeyColumns.find(column => column.name === 'key')?.notnull, 1)
    let apiKeyIndexes = db
      .prepare('PRAGMA index_list(api_key)')
      .all() as unknown as { name: string; unique: number }[]
    assert.ok(
      apiKeyIndexes.some(index => index.unique === 1),
      'api_key.key must be unique',
    )
    let directoryForeignKeys = db
      .prepare('PRAGMA foreign_key_list(directory)')
      .all() as unknown as { table: string; from: string; to: string }[]
    assert.deepEqual(
      directoryForeignKeys.map(fk => [fk.table, fk.from, fk.to]),
      [['api_key', 'owner_id', 'id']],
    )

    let openedColumns = db
      .prepare('PRAGMA table_info(recent_opened)')
      .all() as unknown as {
      name: string
      notnull: number
      dflt_value: string | null
    }[]
    assert.deepEqual(
      openedColumns.map(column => column.name),
      [
        'id',
        'api_key_id',
        'kind',
        'slug',
        'directory',
        'name',
        'url',
        'opened_at',
      ],
    )
    assert.equal(
      openedColumns.find(column => column.name === 'api_key_id')?.notnull,
      1,
    )
    assert.equal(
      openedColumns.find(column => column.name === 'directory')?.notnull,
      1,
    )
    assert.equal(
      openedColumns.find(column => column.name === 'directory')?.dflt_value,
      "''",
    )
    let openedForeignKeys = db
      .prepare('PRAGMA foreign_key_list(recent_opened)')
      .all() as unknown as {
      table: string
      from: string
      to: string
      on_delete: string
    }[]
    assert.deepEqual(
      openedForeignKeys.map(fk => [fk.table, fk.from, fk.to, fk.on_delete]),
      [['api_key', 'api_key_id', 'id', 'CASCADE']],
    )
    let openedIndexes = db
      .prepare('PRAGMA index_list(recent_opened)')
      .all() as unknown as { name: string; unique: number; origin: string }[]
    assert.ok(
      openedIndexes.some(index => index.unique === 1 && index.origin === 'u'),
      'recent_opened must have a UNIQUE constraint',
    )
    assert.ok(
      openedIndexes.some(index => index.name === 'recent_opened_key'),
      'missing index recent_opened_key',
    )
  } finally {
    db.close()
  }
})

test('a v2 database with rows upgrades with its rows and ledger intact', async () => {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdv-migrations-'))
  let file = path.join(dir, 'store.db')
  try {
    // Build the exact v2 state the previous build left behind, ledger included.
    let db = await newDb(file)
    MIGRATIONS[0].up(db)
    MIGRATIONS[1].up(db)
    db.exec(/* sql */ `
      CREATE TABLE schema_migration (
        seq         INTEGER PRIMARY KEY,
        id          TEXT NOT NULL UNIQUE,
        fingerprint TEXT,
        applied_at  TEXT NOT NULL
      );
    `)
    let appliedAt = '2026-12-01T00:00:00.000Z'
    let v2Fingerprint = schemaFingerprint(db)
    db.prepare(
      /* sql */ `INSERT INTO schema_migration (seq, id, fingerprint, applied_at)
         VALUES (1, 'initial-schema', NULL, ?),
                (2, 'denormalise-current-version', ?, ?)`,
    ).run(appliedAt, v2Fingerprint, appliedAt)
    db.exec(`PRAGMA user_version = 2`)
    db.exec(/* sql */ `
      INSERT INTO file (slug, view_key, edit_key, created_at, updated_at)
      VALUES ('notes', 'v_loose_view_key', 'e_loose_edit_key', '2026-12-01', '2026-12-01');
      INSERT INTO file_version (file_id, version, filename, size, title, mime_type, created_at, updated_at)
      VALUES (1, 1, 'notes.md', 5, 'Notes', 'text/markdown', '2026-12-01', '2026-12-01');
      UPDATE file SET current_version = 1 WHERE id = 1;
    `)
    assert.equal(userVersion(db), 2)
    db.close()

    db = await newDb(file)
    migrate(db)
    let rows = ledger(db)
    assert.equal(rows.length, MIGRATIONS.length)
    assert.equal(rows[1].id, 'denormalise-current-version')
    assert.equal(rows[1].fingerprint, v2Fingerprint)
    for (let row of rows.slice(2)) {
      assert.match(row.fingerprint ?? '', /^[0-9a-f]{64}$/)
    }
    assert.equal(userVersion(db), LATEST_VERSION)

    let stored = db.prepare('SELECT * FROM file WHERE id = 1').get() as Record<
      string,
      unknown
    >
    assert.equal(stored.slug, 'notes')
    assert.equal(stored.view_key, 'v_loose_view_key')
    assert.equal(stored.edit_key, 'e_loose_edit_key')
    assert.equal(stored.directory_id, null)
    assert.equal(stored.current_version, 1)

    let versions = db
      .prepare('SELECT file_id, version FROM file_version')
      .all() as unknown as { file_id: number; version: number }[]
    assert.deepEqual(
      versions.map(version => [version.file_id, version.version]),
      [[1, 1]],
    )
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
    let versionSql = storedSql(db, 'file_version') ?? ''
    assert.match(versionSql, /REFERENCES file\(id\)/i)
    db.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a v2 database without a ledger is adopted, then opening again is a no-op', async () => {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdv-migrations-'))
  let file = path.join(dir, 'store.db')
  try {
    // The old path: run the first two migrations and track only `user_version`.
    let db = await newDb(file)
    for (let migration of MIGRATIONS.slice(0, 2)) {
      migration.up(db)
      db.exec(`PRAGMA user_version = ${migration.version}`)
    }
    assert.equal(hasLedger(db), false)
    assert.equal(userVersion(db), 2)
    db.close()

    db = await newDb(file)
    migrate(db)
    let first = ledger(db)
    assert.equal(first.length, MIGRATIONS.length)
    assert.equal(first[0].id, 'initial-schema')
    assert.equal(first[0].fingerprint, null)
    assert.equal(first[1].id, 'denormalise-current-version')
    assert.match(first[1].fingerprint ?? '', /^[0-9a-f]{64}$/)
    assert.match(first[first.length - 1].fingerprint ?? '', /^[0-9a-f]{64}$/)
    assert.equal(userVersion(db), LATEST_VERSION)

    migrate(db)
    assert.deepEqual(
      ledger(db).map(row => [row.seq, row.id, row.fingerprint, row.applied_at]),
      first.map(row => [row.seq, row.id, row.fingerprint, row.applied_at]),
    )
    assert.equal(userVersion(db), LATEST_VERSION)
    db.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a schema altered by hand is refused with the fingerprint', async () => {
  let db = await newDb()
  try {
    migrate(db)
    db.exec('DROP INDEX file_active')
    assert.throws(() => migrate(db), /fingerprint/)
  } finally {
    db.close()
  }
})

test('a different slug at the same position is refused', async () => {
  let db = await newDb()
  try {
    migrate(db)
    db.exec(
      /* sql */ `UPDATE schema_migration SET id = 'renamed-schema' WHERE seq = 1`,
    )
    assert.throws(
      () => migrate(db),
      /renamed-schema[\s\S]*version 1/,
    )
  } finally {
    db.close()
  }
})

test('a pending migration writes its row with a fingerprint', async () => {
  let db = await newDb()
  try {
    MIGRATIONS[0].up(db)
    db.exec('PRAGMA user_version = 1')

    migrate(db)

    let rows = ledger(db)
    assert.equal(rows.length, MIGRATIONS.length)
    assert.equal(rows[1].seq, 2)
    assert.equal(rows[1].id, 'denormalise-current-version')
    assert.match(rows[1].fingerprint ?? '', /^[0-9a-f]{64}$/)
    assert.equal(rows[rows.length - 1].seq, MIGRATIONS.length)
    assert.equal(rows[rows.length - 1].id, 'add-recent-opened')
    assert.match(rows[rows.length - 1].fingerprint ?? '', /^[0-9a-f]{64}$/)
    assert.equal(userVersion(db), LATEST_VERSION)
  } finally {
    db.close()
  }
})

test('a v5 database upgrades to v6 with zeroed view tracking', async () => {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdv-migrations-'))
  let file = path.join(dir, 'store.db')
  try {
    let db = await newDb(file)
    for (let migration of MIGRATIONS.slice(0, 5)) {
      migration.up(db)
      db.exec(`PRAGMA user_version = ${migration.version}`)
    }
    db.exec(/* sql */ `
      CREATE TABLE schema_migration (
        seq         INTEGER PRIMARY KEY,
        id          TEXT NOT NULL UNIQUE,
        fingerprint TEXT,
        applied_at  TEXT NOT NULL
      );
    `)
    let appliedAt = '2026-12-01T00:00:00.000Z'
    let v5Fingerprint = schemaFingerprint(db)
    let insert = db.prepare(
      /* sql */ `INSERT INTO schema_migration (seq, id, fingerprint, applied_at)
         VALUES (?, ?, ?, ?)`,
    )
    for (let index = 0; index < 5; index++) {
      let migration = MIGRATIONS[index]
      insert.run(
        migration.version,
        migration.id,
        migration.version === 5 ? v5Fingerprint : null,
        appliedAt,
      )
    }
    db.exec(/* sql */ `
      INSERT INTO directory (slug, title, view_key, edit_key, created_at, updated_at)
      VALUES ('docs', 'Docs', 'v_docs', 'e_docs', '2026-12-01', '2026-12-01');
      INSERT INTO file (
        slug, directory_id, view_key, edit_key, created_at, updated_at, current_version
      ) VALUES ('notes', NULL, 'v_notes', 'e_notes', '2026-12-01', '2026-12-01', 1);
      INSERT INTO file_version (
        file_id, version, filename, size, title, mime_type, created_at, updated_at
      ) VALUES (1, 1, 'notes.md', 5, 'Notes', 'text/markdown', '2026-12-01', '2026-12-01');
    `)
    db.close()

    db = await newDb(file)
    migrate(db)
    let rows = ledger(db)
    assert.equal(rows.length, MIGRATIONS.length)
    assert.equal(rows[4].id, 'add-api-keys')
    assert.equal(rows[4].fingerprint, v5Fingerprint)
    assert.equal(rows[5].seq, 6)
    assert.equal(rows[5].id, 'add-view-tracking')
    assert.match(rows[5].fingerprint ?? '', /^[0-9a-f]{64}$/)
    assert.equal(rows[6].seq, 7)
    assert.equal(rows[6].id, 'add-recent-opened')
    assert.equal(rows[6].fingerprint, schemaFingerprint(db))
    assert.equal(userVersion(db), LATEST_VERSION)

    let storedFile = db
      .prepare('SELECT last_viewed_at, view_count FROM file WHERE id = 1')
      .get() as { last_viewed_at: string | null; view_count: number }
    assert.equal(storedFile.last_viewed_at, null)
    assert.equal(storedFile.view_count, 0)
    let storedDirectory = db
      .prepare('SELECT last_viewed_at, view_count FROM directory WHERE id = 1')
      .get() as { last_viewed_at: string | null; view_count: number }
    assert.equal(storedDirectory.last_viewed_at, null)
    assert.equal(storedDirectory.view_count, 0)
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
    db.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a v4 database upgrades to v5 with existing rows owned by the master', async () => {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdv-migrations-'))
  let file = path.join(dir, 'store.db')
  try {
    let db = await newDb(file)
    for (let migration of MIGRATIONS.slice(0, 4)) {
      migration.up(db)
      db.exec(`PRAGMA user_version = ${migration.version}`)
    }
    db.exec(/* sql */ `
      CREATE TABLE schema_migration (
        seq         INTEGER PRIMARY KEY,
        id          TEXT NOT NULL UNIQUE,
        fingerprint TEXT,
        applied_at  TEXT NOT NULL
      );
    `)
    let appliedAt = '2026-12-01T00:00:00.000Z'
    let v4Fingerprint = schemaFingerprint(db)
    let insert = db.prepare(
      /* sql */ `INSERT INTO schema_migration (seq, id, fingerprint, applied_at)
         VALUES (?, ?, ?, ?)`,
    )
    for (let index = 0; index < 4; index++) {
      let migration = MIGRATIONS[index]
      insert.run(
        migration.version,
        migration.id,
        migration.version === 4 ? v4Fingerprint : null,
        appliedAt,
      )
    }
    db.exec(/* sql */ `
      INSERT INTO directory (slug, title, view_key, edit_key, created_at, updated_at)
      VALUES ('docs', 'Docs', 'v_docs', 'e_docs', '2026-12-01', '2026-12-01');
      INSERT INTO file (
        slug, directory_id, view_key, edit_key, created_at, updated_at, current_version
      ) VALUES ('notes', NULL, 'v_notes', 'e_notes', '2026-12-01', '2026-12-01', 1);
      INSERT INTO file_version (
        file_id, version, filename, size, title, mime_type, created_at, updated_at
      ) VALUES (1, 1, 'notes.md', 5, 'Notes', 'text/markdown', '2026-12-01', '2026-12-01');
    `)
    db.close()

    db = await newDb(file)
    migrate(db)
    let rows = ledger(db)
    assert.equal(rows.length, MIGRATIONS.length)
    assert.equal(rows[3].id, 'create-directory')
    assert.equal(rows[3].fingerprint, v4Fingerprint)
    assert.equal(rows[4].seq, 5)
    assert.equal(rows[4].id, 'add-api-keys')
    assert.match(rows[4].fingerprint ?? '', /^[0-9a-f]{64}$/)
    assert.equal(userVersion(db), LATEST_VERSION)
    assert.equal(rows[rows.length - 1].fingerprint, schemaFingerprint(db))

    let directory = db
      .prepare('SELECT owner_id FROM directory WHERE id = 1')
      .get() as { owner_id: number | null }
    assert.equal(directory.owner_id, null)
    let storedFile = db
      .prepare('SELECT owner_id, slug FROM file WHERE id = 1')
      .get() as { owner_id: number | null; slug: string }
    assert.equal(storedFile.slug, 'notes')
    assert.equal(storedFile.owner_id, null)
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS count FROM api_key').get() as {
        count: number
      }).count,
      0,
    )
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
    db.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a v6 database upgrades to v7 with an empty recent_opened table', async () => {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdv-migrations-'))
  let file = path.join(dir, 'store.db')
  try {
    let db = await newDb(file)
    for (let migration of MIGRATIONS.slice(0, 6)) {
      migration.up(db)
      db.exec(`PRAGMA user_version = ${migration.version}`)
    }
    db.exec(/* sql */ `
      CREATE TABLE schema_migration (
        seq         INTEGER PRIMARY KEY,
        id          TEXT NOT NULL UNIQUE,
        fingerprint TEXT,
        applied_at  TEXT NOT NULL
      );
    `)
    let appliedAt = '2026-12-01T00:00:00.000Z'
    let v6Fingerprint = schemaFingerprint(db)
    let insert = db.prepare(
      /* sql */ `INSERT INTO schema_migration (seq, id, fingerprint, applied_at)
         VALUES (?, ?, ?, ?)`,
    )
    for (let index = 0; index < 6; index++) {
      let migration = MIGRATIONS[index]
      insert.run(
        migration.version,
        migration.id,
        migration.version === 6 ? v6Fingerprint : null,
        appliedAt,
      )
    }
    db.exec(/* sql */ `
      INSERT INTO api_key (name, key, created_at)
      VALUES ('alice', 'a_alice_migration_key', '2026-12-01');
      INSERT INTO file (
        slug, view_key, edit_key, created_at, updated_at, current_version
      ) VALUES ('notes', 'v_notes', 'e_notes', '2026-12-01', '2026-12-01', 1);
      INSERT INTO file_version (
        file_id, version, filename, size, title, mime_type, created_at, updated_at
      ) VALUES (1, 1, 'notes.md', 5, 'Notes', 'text/markdown', '2026-12-01', '2026-12-01');
    `)
    db.close()

    db = await newDb(file)
    migrate(db)
    let rows = ledger(db)
    assert.equal(rows.length, MIGRATIONS.length)
    assert.equal(rows[5].id, 'add-view-tracking')
    assert.equal(rows[5].fingerprint, v6Fingerprint)
    assert.equal(rows[6].seq, 7)
    assert.equal(rows[6].id, 'add-recent-opened')
    assert.equal(rows[6].fingerprint, schemaFingerprint(db))
    assert.equal(userVersion(db), LATEST_VERSION)

    assert.equal(
      (db.prepare('SELECT COUNT(*) AS count FROM recent_opened').get() as {
        count: number
      }).count,
      0,
    )
    db.prepare(
      /* sql */ `INSERT INTO recent_opened (
         api_key_id, kind, slug, directory, name, url, opened_at
       ) VALUES (1, 'file', 'notes', '', 'Notes', '/f/notes', '2026-12-02')`,
    ).run()
    db.prepare('DELETE FROM api_key WHERE id = 1').run()
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS count FROM recent_opened').get() as {
        count: number
      }).count,
      0,
    )
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
    db.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('the canonical schema ignores reformatting of the stored SQL text', async () => {
  let first = await newDb()
  let second = await newDb()
  try {
    first.exec(/* sql */ `
      CREATE TABLE note (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
      CREATE INDEX note_body ON note(body);
    `)
    second.exec(/* sql */ `
      create table   note(
        id    INTEGER primary key,
        body  TEXT not null
      );
      create index note_body on note ( body );
    `)

    assert.notEqual(storedSql(first, 'note'), storedSql(second, 'note'))
    assert.equal(canonicalSchema(first), canonicalSchema(second))
    assert.equal(schemaFingerprint(first), schemaFingerprint(second))
  } finally {
    first.close()
    second.close()
  }
})
