import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createSourceLifecycleStore } from './source-lifecycle.mjs'

// Every lifecycle read used to read and parse operations.json synchronously on
// the server's main thread. On testing (2026-12-01) one 8.1 MB journal made a
// 2.2 s stall, 1.6 s of it that read. A journal nobody has written since the
// last read is parsed once; any write, here or by another process, is seen.
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-lifecycle-journal-cache-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  let reads = 0
  const countingRead = (...args) => { reads += 1; return readFileSync(...args) }
  const store = createSourceLifecycleStore({ root, project: 'paper', readFileSync: countingRead })
  store.recordRevisionAdmission('paper', 'rev-1', 1)
  return { root, store, reads: () => reads }
}

test('an unchanged journal is parsed once across reads', t => {
  const { store, reads } = fixture(t)
  const before = reads()
  for (let i = 0; i < 5; i++) assert.equal(store.listRevisionLifecycles('paper')[0].sourceRevision, 'rev-1')
  assert.equal(reads() - before, 1)
})

test('this store\'s own write is read back', t => {
  const { store } = fixture(t)
  store.listRevisionLifecycles('paper')
  store.recordRevisionPhase('paper', 'rev-1', 'build', 'built', { artifact: 'out' })
  assert.equal(store.listRevisionLifecycles('paper')[0].build.state, 'built')
})

test('a write by another store or process is read back', t => {
  const { root, store } = fixture(t)
  store.listRevisionLifecycles('paper')
  // Another process's atomic replacement, as atomicJson writes it.
  const path = join(root, 'operations.json')
  const value = JSON.parse(readFileSync(path, 'utf8'))
  value.revisionLifecycle['rev-2'] = { ...value.revisionLifecycle['rev-1'], sourceRevision: 'rev-2', acceptSeq: 2 }
  writeFileSync(`${path}.other`, JSON.stringify(value))
  renameSync(`${path}.other`, path)
  assert.deepEqual(store.listRevisionLifecycles('paper').map(row => row.sourceRevision), ['rev-1', 'rev-2'])
  // A second store over the same root agrees.
  const other = createSourceLifecycleStore({ root, project: 'paper' })
  other.recordRevisionPhase('paper', 'rev-2', 'build', 'failed')
  assert.equal(store.listRevisionLifecycles('paper')[1].build.state, 'failed')
})

test('a caller cannot change what the next reader reads', t => {
  const { store } = fixture(t)
  const [row] = store.listRevisionLifecycles('paper')
  // Rows are shared between readers, so they refuse changes outright.
  assert.throws(() => { row.build.state = 'mangled' }, TypeError)
  assert.throws(() => { row.acceptSeq = 99 }, TypeError)
  // The list itself is the caller's own to sort.
  store.listRevisionLifecycles('paper').reverse()
  const written = store.recordRevisionPhase('paper', 'rev-1', 'version', 'versioned')
  written.version.state = 'mangled'
  const [again] = store.listRevisionLifecycles('paper')
  assert.equal(again.build.state, 'pending')
  assert.equal(again.acceptSeq, 1)
  assert.equal(again.version.state, 'versioned')
})
