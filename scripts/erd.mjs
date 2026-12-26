#!/usr/bin/env node
/**
 * Regenerate erd.txt from the v1 migration, so the diagram cannot drift from
 * the schema that actually runs.
 *
 * Dev-only: needs Node 22+ (`node:sqlite`) and the quick-erd devDependency.
 * The shipped services keep their own engine requirements.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { migrate } from '../src/share/migrations.ts'

let rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
let tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-erd-'))
let dbFile = path.join(tempDir, 'schema.sqlite3')

try {
  let { DatabaseSync } = await import('node:sqlite')
  let db = new DatabaseSync(dbFile)
  migrate(db)
  db.close()

  let binary = path.join(rootDir, 'node_modules', '.bin', 'sqlite-to-erd')
  let result = spawnSync(binary, [dbFile], { encoding: 'utf8' })
  if (result.status !== 0) {
    process.stderr.write(
      result.stderr || `sqlite-to-erd exited with ${result.status}\n`,
    )
    process.exit(result.status ?? 1)
  }

  let output = path.join(rootDir, 'erd.txt')
  fs.writeFileSync(output, result.stdout)
  console.log(`wrote ${path.relative(process.cwd(), output)}`)
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true })
}
