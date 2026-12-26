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

test('a fresh database records both migrations and reaches v2', async () => {
  let db = await newDb()
  try {
    assert.equal(hasLedger(db), false)
    migrate(db)

    assert.equal(hasLedger(db), true)
    let rows = ledger(db)
    assert.equal(rows.length, 2)
    assert.deepEqual(
      rows.map(row => row.id),
      ['initial-schema', 'denormalise-current-version'],
    )
    assert.deepEqual(
      rows.map(row => row.seq),
      [1, 2],
    )
    assert.equal(userVersion(db), LATEST_VERSION)
    assert.equal(LATEST_VERSION, 2)
    for (let row of rows) {
      assert.match(row.fingerprint ?? '', /^[0-9a-f]{64}$/)
    }
  } finally {
    db.close()
  }
})

test('a v2 database without a ledger is adopted, then opening again is a no-op', async () => {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdv-migrations-'))
  let file = path.join(dir, 'store.db')
  try {
    // The old path: run every migration and track only `user_version`.
    let db = await newDb(file)
    for (let migration of MIGRATIONS) {
      migration.up(db)
      db.exec(`PRAGMA user_version = ${migration.version}`)
    }
    assert.equal(hasLedger(db), false)
    assert.equal(userVersion(db), 2)
    db.close()

    db = await newDb(file)
    migrate(db)
    let first = ledger(db)
    assert.equal(first.length, 2)
    assert.equal(first[0].id, 'initial-schema')
    assert.equal(first[0].fingerprint, null)
    assert.equal(first[1].id, 'denormalise-current-version')
    assert.match(first[1].fingerprint ?? '', /^[0-9a-f]{64}$/)
    assert.equal(userVersion(db), 2)

    migrate(db)
    assert.deepEqual(
      ledger(db).map(row => [row.seq, row.id, row.fingerprint, row.applied_at]),
      first.map(row => [row.seq, row.id, row.fingerprint, row.applied_at]),
    )
    assert.equal(userVersion(db), 2)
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
    assert.equal(rows.length, 2)
    assert.equal(rows[1].seq, 2)
    assert.equal(rows[1].id, 'denormalise-current-version')
    assert.match(rows[1].fingerprint ?? '', /^[0-9a-f]{64}$/)
    assert.equal(userVersion(db), 2)
  } finally {
    db.close()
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
