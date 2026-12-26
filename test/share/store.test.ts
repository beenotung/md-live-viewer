import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  LATEST_VERSION,
  MIGRATIONS,
  migrate,
  userVersion,
} from '../../src/share/migrations.ts'
import { openStore } from '../../src/share/store.ts'

test('migrate is idempotent and reaches the latest version', async () => {
  let { DatabaseSync } = await import('node:sqlite')
  let db = new DatabaseSync(':memory:')
  try {
    migrate(db)
    migrate(db)
    assert.equal(userVersion(db), LATEST_VERSION)
  } finally {
    db.close()
  }
})

test('migration 3 adds line counts, leaving old versions null', async () => {
  let { DatabaseSync } = await import('node:sqlite')
  let dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-migrate-'))
  let dbFile = path.join(dataDir, 'db.sqlite3')
  let now = '2026-12-06T00:00:00.000Z'
  try {
    // Build the v2 schema by hand, with one version that predates the counts.
    let db = new DatabaseSync(dbFile)
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('BEGIN')
    for (let migration of MIGRATIONS) {
      if (migration.version > 2) break
      migration.up(db)
      db.exec(`PRAGMA user_version = ${migration.version}`)
    }
    let file = db
      .prepare(
        /* sql */ `INSERT INTO file (
           slug, view_key, edit_key, created_at, updated_at, current_version
         ) VALUES ('old', 'v_old', 'e_old', ?, ?, 1)`,
      )
      .run(now, now)
    db.prepare(
      /* sql */ `INSERT INTO file_version (
         file_id, version, filename, size, title, mime_type, created_at, updated_at
       ) VALUES (?, 1, 'old.md', 5, 'Old', 'text/markdown', ?, ?)`,
    ).run(Number(file.lastInsertRowid), now, now)
    db.exec('COMMIT')
    db.close()

    let store = await openStore({ dbFile })
    try {
      let check = new DatabaseSync(dbFile)
      try {
        assert.equal(userVersion(check), LATEST_VERSION)
      } finally {
        check.close()
      }
      let versions = store.listVersions(Number(file.lastInsertRowid))
      assert.equal(versions.length, 1)
      assert.equal(versions[0].lines_added, null)
      assert.equal(versions[0].lines_removed, null)

      let added = store.insertVersion({
        file_id: Number(file.lastInsertRowid),
        expectedVersion: 1,
        version: {
          filename: 'old.md',
          size: 6,
          title: 'Old 2',
          mime_type: 'text/markdown',
          lines_added: 2,
          lines_removed: 1,
          now,
        },
      })
      assert.equal(added.ok, true)
      if (added.ok) {
        assert.equal(added.version.lines_added, 2)
        assert.equal(added.version.lines_removed, 1)
      }
    } finally {
      store.close()
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('create, version, delete/fallback and purge', async () => {
  let store = await openStore({ dbFile: ':memory:' })
  let now = '2026-12-06T00:00:00.000Z'
  try {
    let created = store.createFileWithVersion(
      { slug: 's1', view_key: 'view-hash', edit_key: 'edit-hash', now },
      {
        filename: 'a.md',
        size: 3,
        title: 'A',
        mime_type: 'text/markdown',
        now,
      },
    )
    assert.equal(created.version?.version, 1)
    assert.equal(store.getFileBySlug('s1')?.id, created.file.id)
    assert.equal(store.findFileByViewKey('view-hash')?.id, created.file.id)
    assert.equal(store.findFileByEditKey('edit-hash')?.id, created.file.id)

    let second = store.insertVersion({
      file_id: created.file.id,
      expectedVersion: 1,
      version: {
        filename: 'a.md',
        size: 4,
        title: 'A2',
        mime_type: 'text/markdown',
        now,
      },
    })
    assert.equal(second.ok, true)
    if (second.ok) assert.equal(second.version.version, 2)

    let stale = store.insertVersion({
      file_id: created.file.id,
      expectedVersion: 1,
      version: {
        filename: 'a.md',
        size: 5,
        title: 'A3',
        mime_type: 'text/markdown',
        now,
      },
    })
    assert.deepEqual(stale, { ok: false, current_version: 2 })

    assert.deepEqual(store.deleteVersion(created.file.id, 2, now), {
      version_id: second.ok ? second.version.id : -1,
      filename: 'a.md',
    })
    assert.equal(store.getCurrentVersion(created.file.id)?.version, 1)

    let third = store.insertVersion({
      file_id: created.file.id,
      expectedVersion: 1,
      version: {
        filename: 'a.md',
        size: 6,
        title: 'A4',
        mime_type: 'text/markdown',
        now,
      },
    })
    assert.equal(third.ok, true)
    // version numbers are monotonic, including deleted rows
    if (third.ok) assert.equal(third.version.version, 3)

    assert.equal(store.softDeleteFile(created.file.id, now), true)
    assert.equal(store.getFileBySlug('s1')?.deleted_at, now)
    assert.deepEqual(store.listFiles(), [])
    assert.deepEqual(
      store.listFiles({ includeDeleted: true }).map(item => item.file.id),
      [created.file.id],
    )

    assert.deepEqual(
      store
        .purgeFile(created.file.id)
        .map(blob => blob.version_id)
        .sort((a, b) => a - b),
      [
        created.version!.id,
        second.ok ? second.version.id : -1,
        third.ok ? third.version.id : -1,
      ].sort((a, b) => a - b),
    )
    assert.equal(store.getFile(created.file.id), null)
  } finally {
    store.close()
  }
})

test('directories own keys and group member files', async () => {
  let store = await openStore({ dbFile: ':memory:' })
  let now = '2026-12-06T00:00:00.000Z'
  let version = (filename: string, title: string) => ({
    filename,
    size: 3,
    title,
    mime_type: 'text/markdown',
    now,
  })
  try {
    let directory = store.createDirectory({
      slug: 'handbook',
      title: 'Handbook',
      view_key: 'v_dir_view',
      edit_key: 'e_dir_edit',
      now,
    })
    assert.equal(directory.slug, 'handbook')
    assert.equal(store.getDirectoryBySlug('handbook')?.id, directory.id)
    assert.equal(store.findDirectoryByViewKey('v_dir_view')?.id, directory.id)
    assert.equal(store.findDirectoryByEditKey('e_dir_edit')?.id, directory.id)
    assert.deepEqual(
      store.listDirectories().map(item => item.slug),
      ['handbook'],
    )

    // A member has no keys of its own and is not reachable as a loose slug.
    let guide = store.createFileWithVersion(
      {
        slug: 'guide',
        directory_id: directory.id,
        view_key: null,
        edit_key: null,
        now,
      },
      version('guide.md', 'Guide'),
    )
    assert.equal(guide.file.directory_id, directory.id)
    assert.equal(guide.file.view_key, null)
    assert.equal(guide.file.edit_key, null)
    assert.equal(store.getFileBySlug('guide'), null)
    assert.equal(
      store.getMemberFile(directory.id, 'guide')?.id,
      guide.file.id,
    )
    assert.deepEqual(
      store.listDirectoryFiles(directory.id).map(item => item.file.id),
      [guide.file.id],
    )
    assert.deepEqual(store.listFiles({ directory_id: null }), [])

    // A loose file can still own the same slug as a directory member.
    let loose = store.createFileWithVersion(
      {
        slug: 'guide',
        view_key: 'v_loose_view',
        edit_key: 'e_loose_edit',
        now,
      },
      version('guide.md', 'Loose Guide'),
    )
    assert.equal(loose.file.directory_id, null)
    assert.equal(store.getFileBySlug('guide')?.id, loose.file.id)
    assert.equal(
      store.getMemberFile(directory.id, 'guide')?.id,
      guide.file.id,
    )
    assert.equal(store.findFileByViewKey('v_loose_view')?.id, loose.file.id)

    // The same slug cannot repeat inside one directory.
    assert.throws(() =>
      store.createFileWithVersion(
        {
          slug: 'guide',
          directory_id: directory.id,
          view_key: null,
          edit_key: null,
          now,
        },
        version('guide-2.md', 'Duplicate Guide'),
      ),
    )

    // Another directory can reuse the slug.
    let other = store.createDirectory({
      slug: 'other',
      title: 'Other',
      view_key: 'v_other_view',
      edit_key: 'e_other_edit',
      now,
    })
    let otherGuide = store.createFileWithVersion(
      {
        slug: 'guide',
        directory_id: other.id,
        view_key: null,
        edit_key: null,
        now,
      },
      version('guide.md', 'Other Guide'),
    )
    assert.equal(
      store.getMemberFile(other.id, 'guide')?.id,
      otherGuide.file.id,
    )

    // Rotation, rename and soft delete only touch the directory.
    let later = '2026-12-07T00:00:00.000Z'
    assert.equal(
      store.updateDirectoryTitle(directory.id, 'Team Handbook', later),
      true,
    )
    assert.equal(store.getDirectory(directory.id)?.title, 'Team Handbook')
    assert.equal(
      store.rotateDirectoryViewKey(directory.id, 'v_dir_view_2', later),
      true,
    )
    assert.equal(store.findDirectoryByViewKey('v_dir_view'), null)
    assert.equal(store.findDirectoryByViewKey('v_dir_view_2')?.id, directory.id)
    assert.equal(
      store.rotateDirectoryEditKey(directory.id, 'e_dir_edit_2', later),
      true,
    )
    assert.equal(store.findDirectoryByEditKey('e_dir_edit'), null)
    assert.equal(store.findDirectoryByEditKey('e_dir_edit_2')?.id, directory.id)

    assert.equal(store.softDeleteDirectory(directory.id, later), true)
    assert.equal(store.getDirectoryBySlug('handbook')?.deleted_at, later)
    assert.equal(store.findDirectoryByViewKey('v_dir_view_2'), null)
    assert.deepEqual(
      store.listDirectories().map(item => item.slug),
      ['other'],
    )
    assert.deepEqual(
      store
        .listDirectories({ includeDeleted: true })
        .map(item => item.slug)
        .sort(),
      ['handbook', 'other'],
    )
  } finally {
    store.close()
  }
})

test('view and edit keys are unique', async () => {
  let store = await openStore({ dbFile: ':memory:' })
  let now = '2026-12-06T00:00:00.000Z'
  let version = {
    filename: 'a.md',
    size: 1,
    title: 'A',
    mime_type: 'text/markdown',
    now,
  }
  try {
    store.createFileWithVersion(
      { slug: 's1', view_key: 'view-1', edit_key: 'edit-1', now },
      version,
    )
    assert.throws(() =>
      store.createFileWithVersion(
        { slug: 's2', view_key: 'view-1', edit_key: 'edit-2', now },
        version,
      ),
    )
    assert.throws(() =>
      store.createFileWithVersion(
        { slug: 's3', view_key: 'view-3', edit_key: 'edit-1', now },
        version,
      ),
    )
    assert.equal(store.getFileBySlug('s2'), null)
    assert.equal(store.getFileBySlug('s3'), null)
  } finally {
    store.close()
  }
})

test('directory slugs and keys are unique', async () => {
  let store = await openStore({ dbFile: ':memory:' })
  let now = '2026-12-06T00:00:00.000Z'
  try {
    store.createDirectory({
      slug: 'docs',
      title: 'Docs',
      view_key: 'v_docs_1',
      edit_key: 'e_docs_1',
      now,
    })
    assert.throws(() =>
      store.createDirectory({
        slug: 'docs',
        title: 'Docs 2',
        view_key: 'v_docs_2',
        edit_key: 'e_docs_2',
        now,
      }),
    )
    assert.throws(() =>
      store.createDirectory({
        slug: 'docs-2',
        title: 'Docs 2',
        view_key: 'v_docs_1',
        edit_key: 'e_docs_2',
        now,
      }),
    )
    assert.throws(() =>
      store.createDirectory({
        slug: 'docs-3',
        title: 'Docs 3',
        view_key: 'v_docs_3',
        edit_key: 'e_docs_1',
        now,
      }),
    )
    assert.deepEqual(
      store.listDirectories().map(item => item.slug),
      ['docs'],
    )
  } finally {
    store.close()
  }
})
