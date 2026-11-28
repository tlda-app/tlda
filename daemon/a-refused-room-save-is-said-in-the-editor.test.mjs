/**
 * A save the server refuses is said where the person is: in the editor.
 *
 * Measured 2026-10-21 on the test copy of the multivariate chapter: typing
 * in the in-app editor and clicking out left the status line at "Syncing..."
 * for good, while the server's log said three times in a minute "accepted
 * source d9af941c names no build tree; native edits cannot preserve its build
 * inputs". That refusal was a THROWN settle, and the manager's catch only
 * logged it; the returned-refusal path reported, the thrown one did not.
 *
 * Two pieces, tested apart:
 *  1. the sync manager reports a thrown settle through `onSyncRefused`, once,
 *     with the message, like a returned refusal;
 *  2. the room daemon's `noteSyncRefused` tells every open room of the project
 *     with the status message the editor renders as "Not published — your
 *     text is saved here. <reason>", and leaves the room unblocked.
 * The server wires 1 to 2 in three lines (sourceRoomGitManager's
 * onSyncRefused), checked on the real editor after deploy.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGitSyncManager } from './git-sync-manager.mjs'
import { createSourceRoomDaemon } from '../server/lib/source-room-daemon.mjs'

const quiet = { info() {}, warn() {}, error() {} }

test('a settle that throws is reported through onSyncRefused with its message, once', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-thrown-refusal-')))
  const sourceDir = join(root, 'checkout')
  mkdirSync(sourceDir, { recursive: true })
  writeFileSync(join(sourceDir, 'paper.md'), '# paper\n')
  const refusals = []
  const watcher = new EventEmitter()
  watcher.add = () => {}
  watcher.unwatch = async () => {}
  watcher.close = async () => {}
  const manager = createGitSyncManager({
    bindingsFile: join(root, 'bindings.json'),
    daemonId: 'daemon-t',
    server: 'http://unused.test',
    remoteUrlFor: () => join(root, 'unused.git'),
    quietMs: 10,
    watch: () => watcher,
    log: quiet,
    onSyncRefused: async refusal => { refusals.push(refusal) },
    createProjectSync: () => ({
      editClusterSettled: async () => { throw new Error('accepted source d9af941c names no build tree; native edits cannot preserve its build inputs') },
      recover: async () => ({ ok: true, status: 'current' }),
      members: async () => ['paper.md'],
      watchedMembers: async () => ['paper.md'],
      dirtyTrackedMembers: async () => [],
      setDocumentRoots: () => {},
      headChanged: async () => ({ ok: true, status: 'observed' }),
      fetchHead: async () => null,
      pushRevision: async () => ({ ok: true }),
      standOnWorkBranch: async () => ({ ok: true }),
      submitCurrent: async () => ({ ok: true }),
      submitRoomFiles: async () => ({ ok: true }),
      projectRevision: async () => ({ commit: null }),
    }),
  })
  try {
    await manager.bindSource('paper', sourceDir, { documentRoots: ['paper.md'] })
    await manager.sync([{ name: 'paper' }])
    manager.queuePaths('paper', ['paper.md'])
    const deadline = Date.now() + 5000
    while (refusals.length === 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 20))
    assert.equal(refusals.length, 1, `one refusal was reported: ${JSON.stringify(refusals)}`)
    assert.equal(refusals[0].project, 'paper')
    assert.equal(refusals[0].status, 'failed')
    assert.match(refusals[0].reason, /names no build tree/)
    assert.match(refusals[0].reason, /not published/)
    // The same failure again, inside the reminder window, is not repeated.
    manager.queuePaths('paper', ['paper.md'])
    await new Promise(r => setTimeout(r, 200))
    assert.equal(refusals.length, 1, 'the identical refusal is said once')
  } finally {
    await manager.closeAll()
  }
})

test('with a zero reminder interval, as the source room runs it, every refused save is reported', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-room-every-refusal-')))
  const sourceDir = join(root, 'checkout')
  mkdirSync(sourceDir, { recursive: true })
  writeFileSync(join(sourceDir, 'paper.md'), '# paper\n')
  const refusals = []
  const watcher = new EventEmitter()
  watcher.add = () => {}
  watcher.unwatch = async () => {}
  watcher.close = async () => {}
  const manager = createGitSyncManager({
    bindingsFile: join(root, 'bindings.json'),
    daemonId: 'source-room',
    server: 'http://unused.test',
    remoteUrlFor: () => join(root, 'unused.git'),
    quietMs: 10,
    watch: () => watcher,
    log: quiet,
    syncRefusalReminderMs: 0,
    onSyncRefused: async refusal => { refusals.push(refusal) },
    createProjectSync: () => ({
      editClusterSettled: async () => { throw new Error('accepted source d9af941c names no build tree; native edits cannot preserve its build inputs') },
      recover: async () => ({ ok: true, status: 'current' }),
      members: async () => ['paper.md'],
      watchedMembers: async () => ['paper.md'],
      dirtyTrackedMembers: async () => [],
      setDocumentRoots: () => {},
      headChanged: async () => ({ ok: true, status: 'observed' }),
      fetchHead: async () => null,
      pushRevision: async () => ({ ok: true }),
      standOnWorkBranch: async () => ({ ok: true }),
      submitCurrent: async () => ({ ok: true }),
      submitRoomFiles: async () => ({ ok: true }),
      projectRevision: async () => ({ commit: null }),
    }),
  })
  try {
    await manager.bindSource('paper', sourceDir, { documentRoots: ['paper.md'] })
    await manager.sync([{ name: 'paper' }])
    for (let i = 0; i < 3; i++) {
      manager.queuePaths('paper', ['paper.md'])
      const deadline = Date.now() + 5000
      while (refusals.length < i + 1 && Date.now() < deadline) await new Promise(r => setTimeout(r, 20))
      assert.equal(refusals.length, i + 1, `save ${i + 1} was answered: ${JSON.stringify(refusals.map(r => r.status))}`)
    }
  } finally {
    await manager.closeAll()
  }
})

test('noteSyncRefused tells every open room of the project, in the status the editor renders, without holding the room', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-room-refused-')))
  const projectsDir = join(root, 'projects')
  mkdirSync(join(projectsDir, 'paper', 'source'), { recursive: true })
  const BASE = '# paper\n'
  writeFileSync(join(projectsDir, 'paper', 'source', 'paper.md'), BASE)
  const daemon = createSourceRoomDaemon({
    projectDir: project => join(projectsDir, project),
    readProject: async name => ({ name, mainFile: 'paper.md' }),
    sourceLifecycleStore: async () => ({
      gitRepository: async () => ({ head: async () => null }),
      readCurrentFile: async () => ({ content: Buffer.from(BASE) }),
      readRevisionFile: async () => Buffer.from(BASE),
    }),
    readClientSourceManifest: async () => ['paper.md'],
    gitSyncManagerForProject: () => ({
      bindSource: async () => ({}),
      sync: async () => ({ ok: true }),
      standOnWorkBranch: async () => ({ ok: true }),
      queuePaths() { return { queued: 1 } },
      headChanged: async () => ({ ok: true }),
      submitRoomFiles: async () => ({ ok: true }),
    }),
    pushDelayMs: 5,
    log: quiet,
    serializedPublication: (project, fn) => fn(),
  })
  try {
    const room = await daemon.getRoom('paper', 'paper.md')
    const other = await daemon.getRoom('other', 'paper.md').catch(() => null)
    const received = []
    const client = { readyState: 1, send: data => received.push(JSON.parse(data)) }
    room.clients.add(client)
    const told = daemon.noteSyncRefused('paper', 'paper: your save was not published: accepted source d9af941c names no build tree')
    assert.equal(told, 1)
    const status = received.find(m => m.type === 'status' && m.status === 'error')
    assert.ok(status, `the room's client got a status error: ${JSON.stringify(received)}`)
    assert.match(status.error, /names no build tree/)
    assert.equal(status.file, 'paper.md')
    assert.equal(room.blocked, false, 'the room is not held; the next edit tries again')
    assert.equal(room.writeError, null)
    if (other) assert.equal(other.clients.size, 0)
  } finally {
    daemon.closeAll()
  }
})
