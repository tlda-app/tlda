/**
 * **A project rename rewrites the rows that name it, and leaves history.**
 *
 * Phase 1, part two (S4): the stores outside the project directory, on their
 * real schemas: project_files, build_submissions (and a book item's work
 * branch), doc_versions and doc_presence, classroom assignments' doc keys,
 * and in fleet.db the current project labels, `doc:` subscriptions, shared
 * documents and the project-keyed preferences; and the other records that
 * point at the project (sourceOwner, pickerParent, completedBook.branch, the
 * server's binding registry). Rows of other projects, including one whose
 * name extends this one's, are untouched; label_history and events are
 * byte-identical. A second run changes nothing.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FleetStore } from './fleet-store.mjs'
import { BuildQueueStore } from './build-queue-store.mjs'
import { ClassroomStore } from './classroom-store.mjs'
import { DOC_HISTORY_SCHEMA, recordDocVersion } from './doc-history-index.mjs'
import { closeProjectStore, createProject, initProjectStore, renameProjectFiles } from './project-store.mjs'
import {
  renameBuildSubmissions, renameClassroomDocKeys, renameDocHistory, renameFleetReferences,
  renamePrefValue, renameProjectCrossReferences, renameServerBindings,
} from './project-rename-references.mjs'

const seen = '2026-11-27T00:00:00.000Z'

function root(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-rename-refs-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('fleet.db: current labels, subscriptions, shared docs and preferences move; history stays', t => {
  const store = new FleetStore(join(root(t), 'fleet.db'), { taskDoc: false })
  t.after(() => store.close?.())
  store.upsertAgent({ id: 'fleet:a1', friendly_name: 'a1', human: false, registered_at: seen, last_seen: seen, labels: ['project:deck-a', 'reviewers'] })
  store.upsertAgent({ id: 'fleet:a2', friendly_name: 'a2', human: false, registered_at: seen, last_seen: seen, labels: ['project:deck-a-two'] })
  store.addSubscription({ owner: 'fleet:a1', query: 'doc:deck-a', notificationPolicy: 'notify', createdBy: 'fleet:a1', adapter: 'test' })
  store.addSubscription({ owner: 'fleet:a1', query: 'doc:deck-a-two', notificationPolicy: 'notify', createdBy: 'fleet:a1', adapter: 'test' })
  store.upsertSharedDoc({ doc: 'deck-a', path: 'main.md', title: 'Deck', agent: 'fleet:a1' })
  store.setFleetPref('u1', 'reading-positions', { 'deck-a\0main.md': 3, 'deck-a-two\0main.md': 4 })
  store.setFleetPref('u1', 'layout-permanent-guides', { 'deck-a|u1|d1': [1], 'other|u1|d1': [2] })
  store.setFleetPref('u1', 'deck-display-depths', { 'deck-a': { depth: 2 }, other: { depth: 1 } })
  store.setFleetPref('u1', 'unrelated', { 'deck-a': 1 })
  store.insertEventRecord({ type: 'chat', from: 'fleet:a1', text: 'see /docs/deck-a/app/main.html', ts: seen, metadata: { context: { doc: 'deck-a' } } })
  const db = store.db
  const history = () => ({
    labels: db.prepare('SELECT * FROM label_history ORDER BY id').all(),
    events: db.prepare('SELECT * FROM events ORDER BY id').all(),
  })
  const before = history()
  assert.ok(before.labels.length > 0 && before.events.length > 0, 'positive control: there is history to keep')
  const changes = renameFleetReferences(db, 'deck-a', 'deck-b')
  assert.equal(changes, 6)
  const labels = id => JSON.parse(db.prepare('SELECT labels FROM agents WHERE id = ?').get(id).labels)
  assert.deepEqual(labels('fleet:a1'), ['project:deck-b', 'reviewers'])
  assert.deepEqual(labels('fleet:a2'), ['project:deck-a-two'], 'a longer name is another project')
  assert.deepEqual(db.prepare('SELECT query FROM subscriptions ORDER BY subscription_id').all().map(row => row.query), ['doc:deck-b', 'doc:deck-a-two'])
  assert.deepEqual(db.prepare('SELECT doc FROM shared_docs').all().map(row => row.doc), ['deck-b'])
  const pref = key => JSON.parse(db.prepare('SELECT value FROM fleet_prefs WHERE user_id = ? AND key = ?').get('u1', key).value)
  assert.deepEqual(pref('reading-positions'), { 'deck-b\0main.md': 3, 'deck-a-two\0main.md': 4 })
  assert.deepEqual(pref('layout-permanent-guides'), { 'deck-b|u1|d1': [1], 'other|u1|d1': [2] })
  assert.deepEqual(pref('deck-display-depths'), { 'deck-b': { depth: 2 }, other: { depth: 1 } })
  assert.deepEqual(pref('unrelated'), { 'deck-a': 1 }, 'a preference not keyed by project is left')
  assert.deepEqual(history(), before, 'label_history and events are byte-identical')
  assert.equal(renameFleetReferences(db, 'deck-a', 'deck-b'), 0, 'a second run finds nothing left')
})

test('a preference key the new name already holds keeps its own value', () => {
  assert.equal(renamePrefValue('deck-display-depths', JSON.stringify({ 'deck-a': 1, 'deck-b': 2 }), 'deck-a', 'deck-b'), JSON.stringify({ 'deck-b': 2 }))
  assert.equal(renamePrefValue('deck-display-depths', 'not json', 'deck-a', 'deck-b'), 'not json')
})

test('the build queue, doc history and classroom move their rows, and only theirs', t => {
  const dir = root(t)
  const queue = new BuildQueueStore(join(dir, 'queue.sqlite'))
  queue.admit({ project: 'deck-a', revision: 'a'.repeat(40), daemonId: 'd', branch: 'tlda/deck-a', fractionalPriority: 0.5 })
  queue.admit({ project: 'deck-a', revision: 'b'.repeat(40), daemonId: 'd', branch: 'main', fractionalPriority: 0.5 })
  queue.admit({ project: 'deck-a-two', revision: 'c'.repeat(40), daemonId: 'd', branch: 'tlda/deck-a-two', fractionalPriority: 0.5 })
  assert.equal(renameBuildSubmissions(queue.db, 'deck-a', 'deck-b'), 2)
  assert.deepEqual(queue.db.prepare('SELECT project, branch FROM build_submissions ORDER BY id').all(),
    [{ project: 'deck-b', branch: 'tlda/deck-b' }, { project: 'deck-b', branch: 'main' }, { project: 'deck-a-two', branch: 'tlda/deck-a-two' }])
  assert.equal(renameBuildSubmissions(queue.db, 'deck-a', 'deck-b'), 0)

  const history = new Database(join(dir, 'doc-history.db'))
  t.after(() => history.close())
  history.exec(DOC_HISTORY_SCHEMA)
  for (const project of ['deck-a', 'deck-a-two']) {
    recordDocVersion(history, { project, seq: 1, hash: 'h1', ts: seen, mode: 'tree', tree: [{ file: 'main.md', blob: 'blob1' }], blobs: [{ blob: 'blob1', text: '# one' }] })
  }
  const rows = table => history.prepare(`SELECT project FROM ${table} ORDER BY rowid`).all().map(row => row.project)
  assert.ok(rows('doc_versions').includes('deck-a'), 'positive control')
  assert.ok(renameDocHistory(history, 'deck-a', 'deck-b') >= 1)
  assert.deepEqual(rows('doc_versions'), ['deck-b', 'deck-a-two'])
  assert.ok(!rows('doc_presence').includes('deck-a'))

  const classroom = new ClassroomStore(join(dir, 'classroom.db'))
  t.after(() => classroom.db.close())
  classroom.upsertCourse({ id: 'course', title: 'Course', preferredName: 'I' })
  classroom.upsertAssignment({ id: 'hw1', courseId: 'course', title: 'HW', dueAt: '2030-01-01', solutionsDocKey: 'deck-a', templateDocKey: 'deck-a-two', sourceDocKey: 'deck-a', handoutDocKey: 'other' })
  assert.equal(renameClassroomDocKeys(classroom.db, 'deck-a', 'deck-b'), 2)
  const row = classroom.db.prepare('SELECT solutions_doc_key, template_doc_key, source_doc_key, handout_doc_key FROM assignments').get()
  assert.deepEqual(row, { solutions_doc_key: 'deck-b', template_doc_key: 'deck-a-two', source_doc_key: 'deck-b', handout_doc_key: 'other' })
})

test('project_files rows move through the project-files worker', async t => {
  const dir = join(root(t), 'projects')
  await initProjectStore(dir)
  t.after(() => closeProjectStore())
  createProject({ name: 'deck-a', title: 'Deck', documentRoots: ['main.md'] })
  // The worker's own database, beside the projects directory.
  const db = new Database(join(dir, '..', 'data', 'project-files.sqlite'))
  t.after(() => db.close())
  const insert = db.prepare('INSERT INTO project_files (project, path) VALUES (?, ?)')
  for (const [project, path] of [['deck-a', 'main.md'], ['deck-a', 'figure.png'], ['deck-a-two', 'main.md']]) insert.run(project, path)
  assert.equal(await renameProjectFiles('deck-a', 'deck-b'), 2)
  assert.deepEqual(db.prepare('SELECT project, path FROM project_files ORDER BY project, path').all(),
    [{ project: 'deck-a-two', path: 'main.md' }, { project: 'deck-b', path: 'figure.png' }, { project: 'deck-b', path: 'main.md' }])
  assert.equal(await renameProjectFiles('deck-a', 'deck-b'), 0)
})

test('other projects\' pointers and the binding registry follow the name', () => {
  const projects = [
    { name: 'projection', sourceOwner: 'deck-a' },
    { name: 'child', pickerParent: 'deck-a' },
    { name: 'book', completedBook: { branch: 'tlda/deck-a', at: 'x' } },
    { name: 'unrelated', sourceOwner: 'deck-a-two', completedBook: { branch: 'tlda/deck-a-two' } },
  ]
  assert.deepEqual(renameProjectCrossReferences(projects, 'deck-a', 'deck-b'), [
    { name: 'projection', sourceOwner: 'deck-b' },
    { name: 'child', pickerParent: 'deck-b' },
    { name: 'book', completedBook: { branch: 'tlda/deck-b', at: 'x' } },
  ])
  const registry = { version: 1, bindings: { b1: { bindingId: 'b1', project: 'deck-a' }, b2: { bindingId: 'b2', project: 'x', pickerParent: 'deck-a' }, b3: { bindingId: 'b3', project: 'deck-a-two' } } }
  assert.deepEqual(renameServerBindings(registry, 'deck-a', 'deck-b').bindings,
    { b1: { bindingId: 'b1', project: 'deck-b' }, b2: { bindingId: 'b2', project: 'x', pickerParent: 'deck-b' }, b3: { bindingId: 'b3', project: 'deck-a-two' } })
  assert.equal(renameServerBindings(renameServerBindings(registry, 'deck-a', 'deck-b'), 'deck-a', 'deck-b').bindings.b1.project, 'deck-b')
  const unchanged = { version: 1, bindings: {} }
  assert.equal(renameServerBindings(unchanged, 'deck-a', 'deck-b'), unchanged)
})
