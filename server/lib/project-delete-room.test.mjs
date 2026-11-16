import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import express from 'express'
import projectRoutes from '../routes/projects.mjs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { initProjectStore, closeProjectStore, createProject, deleteProject, readProject } from './project-store.mjs'
import { createSourceRoomDaemon } from './source-room-daemon.mjs'
import { deleteProjectAndBuildSubmissions, serializedPublication } from './build-dispatch.mjs'
import { initSyncRooms, getOrCreateRoom, putShape, flushAllRooms, closeAllRooms, listActiveRooms, evictIdleRooms } from './sync-rooms.mjs'

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-delete-room-'))
  await initProjectStore(root)
  initSyncRooms(root, { evictIdleRooms: false })
  t.after(async () => { closeAllRooms(); await closeProjectStore(); rmSync(root, { recursive: true, force: true }) })
  createProject({ name: 'paper' })
  const room = await getOrCreateRoom('doc-paper')
  await putShape('doc-paper', { id: 'shape:test', typeName: 'shape', type: 'geo', x: 1, y: 2, rotation: 0,
    index: 'a1', parentId: 'page:page', isLocked: false, opacity: 1, props: {}, meta: {} })
  await delay(30) // sync-core emits its data-change callback on a timer.
  return { root, room, directory: join(root, 'paper') }
}

test('delete closes an open canvas room before shutdown flush can recreate its directory', async t => {
  const { root, room, directory } = await setup(t)
  createProject({ name: 'kept' })
  const kept = await getOrCreateRoom('doc-kept')
  await deleteProject('paper')
  flushAllRooms()
  await evictIdleRooms({ idleMs: 0 })
  assert.equal(existsSync(directory), false)
  assert.equal(room.isClosed(), true)
  assert.equal(listActiveRooms().includes('doc-paper'), false)
  await assert.rejects(getOrCreateRoom('doc-paper'), /was deleted/)
  assert.equal(existsSync(join(root, 'kept', 'sync-snapshot.json')), true, 'positive control: remaining rooms still save')
  assert.equal(kept.isClosed(), true, 'the kept room was normally evicted')
})

test('an unregistered room that this process did not delete still opens', async t => {
  const { root } = await setup(t)
  assert.equal(existsSync(join(root, 'unregistered', 'project.json')), false)
  const room = await getOrCreateRoom('doc-unregistered')
  assert.equal(room.isClosed(), false)
})

test('normal delete removes a snapshot residue whose metadata is already absent', async t => {
  const { directory } = await setup(t)
  flushAllRooms()
  unlinkSync(join(directory, 'project.json'))
  assert.equal(existsSync(join(directory, 'sync-snapshot.json')), true)
  await deleteProject('paper')
  flushAllRooms()
  assert.equal(existsSync(directory), false)
})

test('delete waits for a snapshot write already in flight', async t => {
  const { directory } = await setup(t)
  const original = fsp.default.mkdir
  const entered = Promise.withResolvers()
  const released = Promise.withResolvers()
  t.mock.method(fsp.default, 'mkdir', async (...args) => {
    if (args[0] === directory) { entered.resolve(); await released.promise }
    return original(...args)
  })
  syncBuiltinESMExports()
  t.after(() => { released.resolve(); t.mock.restoreAll(); syncBuiltinESMExports() })
  const saving = evictIdleRooms({ idleMs: 0 })
  await entered.promise
  let deleted = false
  const deletion = deleteProject('paper').then(() => { deleted = true })
  await delay(30)
  assert.equal(deleted, false, 'deletion waits before removing the directory')
  released.resolve()
  await Promise.all([saving, deletion])
  flushAllRooms()
  assert.equal(existsSync(directory), false)
})

test('a concurrent room load cannot survive deletion', async t => {
  const { root } = await setup(t)
  createProject({ name: 'loading' })
  const original = fsp.default.readFile
  const entered = Promise.withResolvers()
  const released = Promise.withResolvers()
  t.mock.method(fsp.default, 'readFile', async (...args) => {
    if (args[0] === join(root, 'loading', 'sync-snapshot.json')) { entered.resolve(); await released.promise }
    return original(...args)
  })
  syncBuiltinESMExports()
  t.after(() => { released.resolve(); t.mock.restoreAll(); syncBuiltinESMExports() })
  const loading = getOrCreateRoom('doc-loading')
  await entered.promise
  const rejected = assert.rejects(loading, /being deleted/)
  const deletion = deleteProject('loading').then(() => undefined)
  await assert.rejects(getOrCreateRoom('doc-loading'), /being deleted/)
  released.resolve()
  await Promise.all([rejected, deletion])
  flushAllRooms()
  assert.equal(existsSync(join(root, 'loading')), false)
  assert.equal(listActiveRooms().includes('doc-loading'), false)
  createProject({ name: 'loading' })
  assert.equal((await getOrCreateRoom('doc-loading')).isClosed(), false, 'legitimate recreation is supported')
})

test('project deletion waits for publication, closes source editors and their manager, and rejects late flushes', async t => {
  const { root, directory } = await setup(t)
  const working = join(directory, '.source-room', 'working')
  mkdirSync(working, { recursive: true })
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: working })
  let managerClosed = false
  let clientClosed = false
  const daemon = createSourceRoomDaemon({
    projectDir: project => join(root, project), readProject,
    sourceLifecycleStore: async () => ({ gitRepository: async () => ({ head: async () => null }) }),
    readClientSourceManifest: async () => ['main.md'],
    gitSyncManagerForProject: () => ({ bindSource() {}, sync: async () => {}, standOnWorkBranch: async () => ({ ok: true }) }),
    closeGitSyncManager: async () => { assert.equal(existsSync(directory), true); managerClosed = true },
    serializedPublication,
  })
  t.after(() => daemon.closeAll())
  const source = await daemon.getRoom('paper', 'main.md')
  source.clients.add({ close: () => { clientClosed = true } })
  const entered = Promise.withResolvers()
  const released = Promise.withResolvers()
  t.after(() => released.resolve())
  const active = serializedPublication('paper', async () => { entered.resolve(); await released.promise })
  await entered.promise
  const queue = { removeProject: async () => { assert.equal(managerClosed, true) } }
  const deletion = deleteProjectAndBuildSubmissions('paper', queue, daemon)
  const lateFlush = daemon.flushRoom(source)
  await delay(30)
  assert.equal(managerClosed, false, 'disposal waits for the active publication')
  released.resolve()
  await Promise.all([active, deletion, lateFlush])
  assert.equal(clientClosed, true)
  assert.equal(source.ydoc.isDestroyed, true)
  await daemon.flushRoom(source)
  await assert.rejects(daemon.getRoom('paper', 'main.md'), /not found/)
  assert.equal((await daemon.submitFiles('paper', { files: [] })).status, 404)
  flushAllRooms()
  assert.equal(existsSync(directory), false)
})

test('the normal DELETE route disposes rooms and removes metadata-free snapshot residue', async t => {
  const { directory, room } = await setup(t)
  flushAllRooms()
  unlinkSync(join(directory, 'project.json'))
  const app = express()
  let sourceClosed = false
  app.locals.sourceRoomDaemon = { closeProject: async name => {
    assert.equal(name, 'paper')
    assert.equal(existsSync(directory), true)
    sourceClosed = true
  } }
  app.use('/api/projects', projectRoutes)
  const server = createServer(app)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/projects/paper`, { method: 'DELETE' })
  assert.equal(response.status, 200, await response.text())
  assert.equal(sourceClosed, true)
  assert.equal(room.isClosed(), true)
  flushAllRooms()
  assert.equal(existsSync(directory), false)
})
