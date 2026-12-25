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

test('a v2 database without a ledger is adopted, then opening again is a no-op', async () => {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mdv-migrations-'))
  let file = path.join(dir, 'store.db')
  try {
    // The old path: run the first two migrations and track only
    // `user_version`. Both are named by slug, so this premise does not move
    // when another migration is appended.
    let initial = MIGRATIONS.find(
      migration => migration.id === 'initial-schema',
    )
    let denormalised = MIGRATIONS.find(
      migration => migration.id === 'denormalise-current-version',
    )
    assert.ok(initial)
    assert.ok(denormalised)
    assert.equal(denormalised.version, initial.version + 1)

    let db = await newDb(file)
    initial.up(db)
    denormalised.up(db)
    db.exec(`PRAGMA user_version = ${denormalised.version}`)
    assert.equal(hasLedger(db), false)
    assert.equal(userVersion(db), denormalised.version)
    db.close()

    db = await newDb(file)
    migrate(db)
    let first = ledger(db)
    // Backfill: the two migrations user_version says ran are adopted, and
    // only the second can be checked against the schema it left behind.
    // Anything newer than v2 is applied for real on this same open, which is
    // what a real upgrade does.
    assert.equal(first.length, MIGRATIONS.length)
    assert.deepEqual(
      first.slice(0, 2).map(row => row.id),
      [initial.id, denormalised.id],
    )
    assert.equal(first[0].fingerprint, null)
    assert.match(first[1].fingerprint ?? '', /^[0-9a-f]{64}$/)
    assert.deepEqual(
      first.slice(2).map(row => row.id),
      MIGRATIONS.slice(2).map(migration => migration.id),
    )
    for (let row of first.slice(2)) {
      assert.match(row.fingerprint ?? '', /^[0-9a-f]{64}$/)
    }
    assert.equal(userVersion(db), LATEST_VERSION)

    // A second open must neither re-apply nor rewrite the adopted rows.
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
    let latest = MIGRATIONS[MIGRATIONS.length - 1]
    let applied = MIGRATIONS.slice(0, -1)
    for (let migration of applied) {
      migration.up(db)
    }
    let previousVersion =
      applied.length > 0 ? applied[applied.length - 1].version : 0
    db.exec(`PRAGMA user_version = ${previousVersion}`)

    migrate(db)

    let rows = ledger(db)
    assert.equal(rows.length, MIGRATIONS.length)
    let top = rows[rows.length - 1]
    assert.equal(top.seq, MIGRATIONS.length)
    assert.equal(top.id, latest.id)
    assert.match(top.fingerprint ?? '', /^[0-9a-f]{64}$/)
    assert.equal(userVersion(db), LATEST_VERSION)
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
