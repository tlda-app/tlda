/**
 * **A project rename runs in phases, refuses before any change, and a re-run
 * finishes one that stopped.**
 *
 * The operation behind `POST /api/projects/:name/rename` on real stores (the
 * project store, its project-files worker, the build queue, classroom and
 * fleet databases, the binding registry); only the checkout's daemon is a
 * stand-in that answers as D2 does, or as an older daemon, or not at all.
 *
 * - Phase 0 refuses, changing nothing: an offline daemon, a daemon without
 *   the rename RPC (named with its version), a build queued, the primary book.
 * - Phases 1-3: the server moves, the daemon is asked to follow with the
 *   checkout's own guard, and `project-renamed` is emitted.
 * - A stop between phase 1 and phase 2 leaves the old name a former name and
 *   the daemon not followed; the same request run again finishes it.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeProjectStore, createProject, initProjectStore, listProjects, renameProjectFiles, resolveProjectName, serializeProjectStoreOperation } from './project-store.mjs'
import { BuildQueueStore } from './build-queue-store.mjs'
import { ClassroomStore } from './classroom-store.mjs'
import { FleetStore } from './fleet-store.mjs'
import { createProjectRenameOperation, RENAME_PHASES } from './project-rename-operation.mjs'

async function world(t, { daemon = 'current', primaryBook = null, stopAt = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-rename-phases-'))
  const projectsDir = join(root, 'projects')
  await initProjectStore(projectsDir)
  const queue = new BuildQueueStore(join(root, 'queue.sqlite'))
  const classroom = new ClassroomStore(join(root, 'classroom.db'))
  const fleet = new FleetStore(join(root, 'fleet.db'), { taskDoc: false })
  t.after(async () => { await closeProjectStore(); queue.db.close(); classroom.db.close(); fleet.close?.(); rmSync(root, { recursive: true, force: true }) })
  createProject({ name: 'deck-a', title: 'Deck', documentRoots: ['main.md'] })
  createProject({ name: 'projection', title: 'Projection', documentRoots: ['main.md'] })
  const projection = join(projectsDir, 'projection', 'project.json')
  writeFileSync(projection, JSON.stringify({ ...JSON.parse(readFileSync(projection, 'utf8')), sourceOwner: 'deck-a' }))
  fleet.upsertAgent({ id: 'fleet:a1', friendly_name: 'a1', human: false, registered_at: 'x', last_seen: 'x', labels: ['project:deck-a'] })
  classroom.upsertCourse({ id: 'course', title: 'Course', preferredName: 'I' })
  classroom.upsertAssignment({ id: 'hw', courseId: 'course', title: 'HW', dueAt: '2030-01-01', solutionsDocKey: 'deck-a' })
  const registryPath = join(root, 'server-source-bindings.json')
  writeFileSync(registryPath, JSON.stringify({ version: 1, bindings: { b1: { bindingId: 'b1', project: 'deck-a', daemonKey: 'mini:testing' } } }))
  const readRegistry = () => JSON.parse(readFileSync(registryPath, 'utf8'))
  const checkout = '/work/deck-a'
  const calls = []
  const events = []
  const state = { connected: daemon !== 'offline', followed: false, failFollow: null }
  const operation = createProjectRenameOperation({
    projectsDir,
    bindingsFor: name => Object.values(readRegistry().bindings).filter(binding => binding.project === name),
    daemonVersion: () => state.connected ? '2026.11.27' : null,
    sendDaemon: async (daemonKey, op, params) => {
      calls.push({ daemonKey, op, params })
      if (op === 'project-source-rename-name') {
        if (daemon === 'old') throw new Error('unknown op: project-source-rename-name')
        if (!params.project) throw new Error('project, newName, expectedSourceDir and bindingId are required')
        if (state.failFollow) throw new Error(state.failFollow)
        assert.equal(params.expectedSourceDir, checkout, 'the daemon is asked with its own checkout guard')
        assert.equal(params.bindingId, 'b1')
        state.followed = true
        return { renamed: true, sourceDir: checkout }
      }
      if (op === 'project-source-directory') {
        const bound = state.followed ? 'deck-b' : 'deck-a'
        if (params.project !== bound) throw new Error(`${params.project}: no linked checkout on this machine`)
        return { sourceDir: checkout, directoryName: 'deck-a', bindingId: 'b1' }
      }
      throw new Error(`unexpected ${op}`)
    },
    readRegistry,
    writeRegistry: value => writeFileSync(registryPath, JSON.stringify(value)),
    primaryBook: () => primaryBook,
    activeBuilds: name => queue.db.prepare("SELECT revision, state FROM build_submissions WHERE project = ? AND state IN ('pending','running')").all(name),
    withLocks: (from, to, fn) => { const [a, b] = [from, to].sort(); return serializeProjectStoreOperation(a, () => serializeProjectStoreOperation(b, fn)) },
    databases: () => ({ queue: queue.db, classroom: classroom.db }),
    renameFleet: async (from, to) => fleet.renameProjectReferences(from, to),
    renameProjectFiles,
    renameSourceRoom: async () => null,
    listProjects,
    emit: (event, payload) => events.push({ event, payload }),
    // Stops once, after the named phase, as a killed server would.
    afterStep: phase => { if (phase === stopAt && !state.stopped) { state.stopped = true; throw new Error(`stopped after ${phase}`) } },
  })
  const snapshot = () => ({
    dirs: execFileSync('find', [projectsDir, '-maxdepth', '1', '-not', '-name', '.*'], { encoding: 'utf8' }).split('\n').sort(),
    registry: readFileSync(registryPath, 'utf8'),
    labels: fleet.db.prepare('SELECT labels FROM agents').all(),
    classroom: classroom.db.prepare('SELECT solutions_doc_key FROM assignments').all(),
    projection: readFileSync(join(projectsDir, 'projection', 'project.json'), 'utf8'),
  })
  return { projectsDir, operation, calls, events, state, queue, fleet, classroom, readRegistry, snapshot }
}

test('a rename runs all four phases: the server moves, the daemon follows, clients are told', async t => {
  const w = await world(t)
  const report = await w.operation({ from: 'deck-a', to: 'deck-b' })
  assert.deepEqual(report.phases.map(phase => phase.phase), RENAME_PHASES)
  assert.ok(existsSync(join(w.projectsDir, 'deck-b', 'project.json')) && !existsSync(join(w.projectsDir, 'deck-a')))
  assert.deepEqual(await resolveProjectName('deck-a'), { current: 'deck-b', former: true })
  assert.equal(w.readRegistry().bindings.b1.project, 'deck-b')
  assert.equal(JSON.parse(readFileSync(join(w.projectsDir, 'projection', 'project.json'), 'utf8')).sourceOwner, 'deck-b')
  assert.deepEqual(JSON.parse(w.fleet.db.prepare("SELECT labels FROM agents WHERE id = 'fleet:a1'").get().labels), ['project:deck-b'])
  assert.equal(w.classroom.db.prepare('SELECT solutions_doc_key FROM assignments').get().solutions_doc_key, 'deck-b')
  assert.equal(w.state.followed, true)
  assert.deepEqual(w.events, [{ event: 'project-renamed', payload: { from: 'deck-a', to: 'deck-b' } }])
})

test('phase 0 refuses, changing nothing: offline daemon, daemon without the RPC, queued build, primary book', async t => {
  const offline = await world(t, { daemon: 'offline' })
  let before = offline.snapshot()
  await assert.rejects(offline.operation({ from: 'deck-a', to: 'deck-b' }), error => {
    assert.match(error.message, /deck-a → deck-b refused, nothing changed: the checkout b1 is linked on mini:testing, which is not connected/)
    assert.equal(error.resumable, false, 'nothing changed; a re-run is not what finishes it')
    return true
  })
  await assert.rejects(offline.operation({ from: 'deck-a', to: 'Deck B' }), error => error.resumable === false && /is not a project name/.test(error.message))
  assert.deepEqual(offline.snapshot(), before)
  assert.deepEqual(offline.events, [])
  await closeProjectStore()

  const old = await world(t, { daemon: 'old' })
  before = old.snapshot()
  await assert.rejects(old.operation({ from: 'deck-a', to: 'deck-b' }), /refused, nothing changed: the daemon mini:testing \(version 2026\.11\.27\) has no project rename; it is linked to checkout b1/)
  assert.deepEqual(old.snapshot(), before)
  assert.ok(!old.calls.some(call => call.params.project), 'the daemon was only probed')
  await closeProjectStore()

  const queued = await world(t)
  queued.queue.admit({ project: 'deck-a', revision: 'a'.repeat(40), daemonId: 'd', branch: 'main', fractionalPriority: 0.5 })
  before = queued.snapshot()
  await assert.rejects(queued.operation({ from: 'deck-a', to: 'deck-b' }), /refused, nothing changed: 1 build is queued or running for deck-a \(aaaaaaaaa pending\)/)
  assert.deepEqual(queued.snapshot(), before)
  await closeProjectStore()

  const primary = await world(t, { primaryBook: 'deck-a' })
  before = primary.snapshot()
  await assert.rejects(primary.operation({ from: 'deck-a', to: 'deck-b' }), /refused, nothing changed: deck-a is the server's primaryBook \(server\.yaml primaryBook\)/)
  assert.deepEqual(primary.snapshot(), before)
})

test('a stop between phase 1 and phase 2 leaves the daemon not followed; the same request finishes it', async t => {
  const w = await world(t)
  w.state.failFollow = 'connection lost'
  await assert.rejects(w.operation({ from: 'deck-a', to: 'deck-b' }), error => {
    assert.match(error.message, /deck-a → deck-b: the server has renamed deck-a to deck-b, but the daemon mini:testing has not followed for checkout b1 at \/work\/deck-a: connection lost\. The same rename, run again, finishes it\./)
    assert.equal(error.phase, 'phase-2')
    assert.equal(error.resumable, true, 'the same request finishes it')
    return true
  })
  assert.deepEqual(await resolveProjectName('deck-a'), { current: 'deck-b', former: true }, 'old-name requests resolve to the new name meanwhile (S2)')
  assert.equal(w.state.followed, false)
  assert.deepEqual(w.events, [], 'clients are not told before the daemon follows')
  const afterStop = w.snapshot()
  w.state.failFollow = null
  const report = await w.operation({ from: 'deck-a', to: 'deck-b' })
  assert.equal(report.phases[0].state, 'moved', 'the re-run recognises phase 1 as done')
  assert.deepEqual(report.phases[1].steps.map(step => step.action), ['already', 'already', 'none', 'already', 'none', 'none'])
  assert.equal(w.state.followed, true)
  assert.deepEqual(w.events, [{ event: 'project-renamed', payload: { from: 'deck-a', to: 'deck-b' } }])
  assert.deepEqual(w.snapshot(), afterStop, 'the re-run rewrote nothing twice')
})

test('a stop after each phase finishes on a re-run, in the same end state', async t => {
  const reference = await world(t)
  await reference.operation({ from: 'deck-a', to: 'deck-b' })
  const shape = w => JSON.stringify(w.snapshot()).replaceAll(w.projectsDir, '<p>').replace(/createdAt[^,]*,/g, '')
  const want = shape(reference)
  await closeProjectStore()
  for (const stopAt of RENAME_PHASES) {
    const w = await world(t, { stopAt })
    await assert.rejects(w.operation({ from: 'deck-a', to: 'deck-b' }), new RegExp(`stopped after ${stopAt}`))
    await w.operation({ from: 'deck-a', to: 'deck-b' })
    assert.equal(shape(w), want, `end state after a stop at ${stopAt}`)
    assert.equal(w.state.followed, true)
    assert.ok(w.events.length >= 1 && w.events.every(e => e.event === 'project-renamed'), `clients are told after a stop at ${stopAt}`)
    await closeProjectStore()
  }
})
