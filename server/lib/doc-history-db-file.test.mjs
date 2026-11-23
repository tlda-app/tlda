// The historical document index lives in its own file beside fleet.db,
// `doc-history.db`. Fed the way the server feeds it (through the fleet search
// child), fleet.db gains no doc_* table and the separate file holds them.
// Deleting the file and feeding or backfilling again recreates it, and
// fleet.db is not touched by any of it.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import Database from 'better-sqlite3'

import { backfillShadowRepo, feedVersionCommitted } from './doc-history-index.mjs'
import { DocHistoryStore } from './doc-history-store.mjs'
import { FleetSearchClient } from './fleet-search-client.mjs'
import { FleetStore } from './fleet-store.mjs'

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' }

function commitBuild(repo, text) {
  writeFileSync(join(repo, 'deck.qmd'), text)
  execFileSync('git', ['add', '-A'], { cwd: repo })
  execFileSync('git', ['commit', '-q', '-m', 'Build at now'], { cwd: repo, env: GIT_ENV })
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
}

function docTables(path) {
  const db = new Database(path, { readonly: true, fileMustExist: true })
  try {
    return db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'doc\\_%' ESCAPE '\\' ORDER BY name").all().map(row => row.name)
  } finally {
    db.close()
  }
}

function versions(path) {
  const db = new Database(path, { readonly: true, fileMustExist: true })
  try {
    return db.prepare('SELECT seq, hash FROM doc_versions ORDER BY seq').all()
  } finally {
    db.close()
  }
}

// fleet.db and its WAL, by content and mtime.
function fingerprint(dbPath) {
  return ['', '-wal'].map(suffix => {
    const path = `${dbPath}${suffix}`
    if (!existsSync(path)) return `${suffix} absent`
    return `${suffix} ${statSync(path).mtimeMs} ${createHash('sha1').update(readFileSync(path)).digest('hex')}`
  })
}

test('the index is its own file: fleet.db gains no doc_* table, and deleting the file is recovered by the next feed or backfill', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-doc-history-file-'))
  let client
  try {
    const dbPath = join(dir, 'fleet.db')
    const docPath = join(dir, 'doc-history.db')
    await new FleetStore(dbPath, { taskDoc: false }).close()
    const repo = join(dir, 'projects', 'nsw', 'shadow-repo')
    mkdirSync(repo, { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: repo })
    const c1 = commitBuild(repo, 'The potential outcome distributions overlap.\n')

    client = new FleetSearchClient(dbPath, { workers: 1 })
    await client.ready()
    const fleetBefore = fingerprint(dbPath)
    const feed = hash => feedVersionCommitted({ project: 'nsw', hash, repoDir: repo }, version => client.indexDocVersion(version))

    assert.equal((await feed(c1)).status, 'indexed')
    assert.deepEqual(docTables(dbPath), [], 'fleet.db holds no doc_* table')
    assert.deepEqual(docTables(docPath), ['doc_blob_blocks', 'doc_blobs', 'doc_blocks', 'doc_blocks_ad', 'doc_blocks_ai', 'doc_blocks_fts',
      'doc_blocks_fts_config', 'doc_blocks_fts_data', 'doc_blocks_fts_docsize', 'doc_blocks_fts_idx', 'doc_presence', 'doc_versions'])
    assert.deepEqual(versions(docPath), [{ seq: 1, hash: c1 }])
    assert.equal((await client.searchDocHistory('outcome distributions')).rows.length, 1)

    // Deleted while the search child holds it open: the next feed recreates
    // the file rather than writing into the unlinked one.
    rmSync(docPath)
    assert.deepEqual((await client.searchDocHistory('outcome distributions')).rows, [], 'a search on a missing index answers nothing')
    assert.equal(existsSync(docPath), false, 'and creates nothing')
    const c2 = commitBuild(repo, 'The potential outcome distributions overlap, so the effect is small.\n')
    const second = await feed(c2)
    assert.equal(second.mode, 'tree', 'nothing indexed in the new file: the whole tree')
    assert.deepEqual(versions(docPath), [{ seq: 2, hash: c2 }])

    // Deleted again and rebuilt by the backfill.
    rmSync(docPath)
    const store = new DocHistoryStore(docPath)
    assert.deepEqual(await backfillShadowRepo({ project: 'nsw', repoDir: repo, store }), { project: 'nsw', versions: 2 })
    store.close()
    assert.deepEqual(versions(docPath), [{ seq: 1, hash: c1 }, { seq: 2, hash: c2 }])
    assert.equal((await client.searchDocHistory('effect is small')).rows.length, 1, 'the search child reads the rebuilt file')

    assert.deepEqual(docTables(dbPath), [], 'fleet.db still holds no doc_* table')
    assert.deepEqual(fingerprint(dbPath), fleetBefore, 'feeding, deleting and rebuilding the index did not touch fleet.db')
  } finally {
    await client?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
