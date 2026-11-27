// A flush the room will not publish is still answered.
//
// The editor sets its status line to "Syncing..." when it sends `flush`, and
// only a room status message changes it. `flushCurrentRoom` returned without
// one whenever the room was holding — a conflict, a write error, a failed
// reconcile, a pending guarded write — so pressing Cmd-S on a held editor
// replaced "Held — someone else changed the same lines" with "Syncing..." for
// good (measured in the real app: 90 of 90 samples over 90 s). Nothing was
// published, correctly; the editor said something false about it.
//
// Each case below puts a live room in one holding state through the room's own
// paths, sends `flush`, and requires a status message after it that says that
// state with a kind the editor already renders, and that nothing was submitted.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import * as Y from 'yjs'
import { createSourceRoomDaemon } from './source-room-daemon.mjs'
import { formatGuardedSourcePinTrailer } from '../../shared/guarded-source-pin-trailers.mjs'

const settle = ms => new Promise(resolve => setTimeout(resolve, ms))
const BASE = 'first line\nmiddle\nlast line\n'
const OURS = 'first line, ours\nmiddle\nlast line\n'
const THEIRS = 'first line, theirs\nmiddle\nlast line\n'

async function harness(t, { guardedWorkingText = null, guardedPin } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-flush-answers-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const working = join(root, 'paper', '.source-room', 'working')
  mkdirSync(working, { recursive: true })
  const git = (...args) => execFileSync('git', args, { cwd: working, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'tlda/paper')
  git('config', 'user.email', 'test@example.test')
  git('config', 'user.name', 'test')
  writeFileSync(join(working, 'doc.md'), BASE)
  git('add', '.')
  git('commit', '-qm', 'base')
  const r1 = git('rev-parse', 'HEAD')
  // An accepted revision from elsewhere: same tree in this checkout, its text
  // served by the accepted repository below.
  const r2 = git('commit-tree', 'HEAD^{tree}', '-p', r1, '-m', 'Incoming source')
  const unreadable = git('commit-tree', 'HEAD^{tree}', '-p', r1, '-m', 'Unreadable source')
  const revisions = { [r1]: BASE, [r2]: THEIRS }
  if (guardedWorkingText !== null) {
    // The checkout stands on a guarded write whose proposal is not yet in the
    // accepted history.
    writeFileSync(join(working, 'doc.md'), guardedWorkingText)
    git('add', 'doc.md')
    git('commit', '-qm', `Explicit source transaction\n\n${formatGuardedSourcePinTrailer(guardedPin ?? r1)}`)
  }
  const state = { accepted: r1, submitted: [] }
  const daemon = createSourceRoomDaemon({
    projectDir: project => join(root, project),
    readProject: async name => ({ name, mainFile: 'doc.md' }),
    sourceLifecycleStore: async () => ({
      gitRepository: async () => ({
        head: async () => state.accepted,
        isAncestor: async () => false,
        readManifest: async revision => [{ path: 'doc.md', mode: '100644', sha256: revision }],
        readBlobBytes: async revision => {
          if (!(revision in revisions)) throw new Error(`blob for ${revision.slice(0, 12)} is unavailable`)
          return Buffer.from(revisions[revision])
        },
      }),
    }),
    serializedPublication: async (_project, operation) => operation(),
    readClientSourceManifest: async () => ['doc.md'],
    gitSyncManagerForProject: () => ({
      bindSource() {}, sync: async () => {},
      headChanged: async () => ({ ok: true }),
      standOnWorkBranch: async () => ({ ok: true }),
      submitRoomFiles: async (_project, operation) => {
        state.submitted.push(operation.files[0]?.content.toString())
        return { ok: true, revision: 'f'.repeat(40) }
      },
    }),
    recordHeldEdit: async () => {},
    clearHeldEdit: async () => {},
    pushDelayMs: 60_000,
    log: { info() {}, warn() {}, error() {} },
  })
  t.after(() => daemon.closeAll())
  const ws = new EventEmitter()
  ws.readyState = 1
  ws.close = () => {}
  const client = new Y.Doc()
  t.after(() => client.destroy())
  const statuses = []
  ws.send = data => {
    const message = JSON.parse(String(data))
    if (message.update) Y.applyUpdate(client, Buffer.from(message.update, 'base64'), 'room')
    if (message.type === 'status') statuses.push(message)
  }
  await daemon.handleSocket('paper', 'doc.md', ws)
  await settle(100)
  const text = client.getText('source')
  const replaceFirstLine = line => {
    const before = Y.encodeStateVector(client)
    const end = text.toString().indexOf('\n')
    client.transact(() => { text.delete(0, end); text.insert(0, line) })
    ws.emit('message', JSON.stringify({ type: 'update', update: Buffer.from(Y.encodeStateAsUpdate(client, before)).toString('base64') }))
  }
  // The statuses the room sends in answer to one flush.
  const flush = async () => {
    const from = statuses.length
    ws.emit('message', JSON.stringify({ type: 'flush' }))
    await settle(500)
    return statuses.slice(from)
  }
  return { daemon, state, r1, r2, unreadable, text, replaceFirstLine, flush, statuses }
}

test('a flush on a room held by a conflict is answered with the conflict', async t => {
  const h = await harness(t)
  h.replaceFirstLine('first line, ours')
  await settle(100)
  h.state.accepted = h.r2
  await h.daemon.headChanged('paper', h.r2)
  assert.equal(h.statuses.at(-1)?.status, 'conflict', 'the accepted change to the same line holds the room')
  const answer = await h.flush()
  assert.deepEqual(answer.map(m => m.status), ['conflict'], `the flush is answered; room said ${JSON.stringify(answer)}`)
  assert.deepEqual(h.state.submitted, [], 'nothing is published')
  assert.equal(h.text.toString(), OURS, 'the person\'s text stays in the room')
})

test('a flush that itself finds the conflict is answered with it', async t => {
  const h = await harness(t)
  h.replaceFirstLine('first line, ours')
  await settle(100)
  // Accepted without a head notice reaching the room: the flush's own
  // reconcile is what finds the conflict.
  h.state.accepted = h.r2
  const answer = await h.flush()
  assert.deepEqual(answer.map(m => m.status), ['conflict'], `room said ${JSON.stringify(answer)}`)
  assert.deepEqual(h.state.submitted, [])
  assert.equal(h.text.toString(), OURS)
})

test('a flush on a room held by a write error is answered with the error', async t => {
  const h = await harness(t)
  h.replaceFirstLine('first line, ours')
  await settle(100)
  // A failed reconcile is held as the room's write error (holdRoomError).
  h.state.accepted = h.unreadable
  const first = await h.flush()
  assert.ok(first.some(m => m.status === 'error' && m.error.includes('unavailable')), `the failure is reported; room said ${JSON.stringify(first)}`)
  const answer = await h.flush()
  assert.deepEqual(answer.map(m => m.status), ['error'], `the next flush is answered; room said ${JSON.stringify(answer)}`)
  assert.match(answer[0].error, /unavailable/)
  assert.deepEqual(h.state.submitted, [])
  assert.equal(h.text.toString(), OURS)
})

test('a flush whose reconcile fails is answered with the failure', async t => {
  const h = await harness(t)
  h.replaceFirstLine('first line, ours')
  await settle(100)
  h.state.accepted = h.unreadable
  const answer = await h.flush()
  assert.ok(answer.length > 0 && answer.every(m => m.status === 'error'), `room said ${JSON.stringify(answer)}`)
  assert.match(answer.at(-1).error, /unavailable/)
  assert.deepEqual(h.state.submitted, [])
  assert.equal(h.text.toString(), OURS)
})

test('a flush on a room standing on a pending guarded write is answered with that pending state', async t => {
  const h = await harness(t, { guardedWorkingText: OURS })
  assert.equal(h.text.toString(), OURS, 'the room opened on the guarded write')
  // A connecting editor is told the write is waiting, not that a build is queued.
  assert.equal(h.statuses.at(-1)?.status, 'waiting', `on connect the room said ${JSON.stringify(h.statuses)}`)
  assert.equal(h.statuses.at(-1)?.building, false)
  const answer = await h.flush()
  // The same message the room sends a connecting editor in this state: the
  // guarded write is not accepted and nothing was submitted, so nothing is
  // queued -- 'queued' would read "Synced; build queued" in the editor.
  assert.deepEqual(answer.map(m => [m.status, m.building]), [['waiting', false]], `room said ${JSON.stringify(answer)}`)
  assert.match(answer[0].error, /unpublished changes/)
  assert.deepEqual(h.state.submitted, [])
  assert.equal(h.text.toString(), OURS)
})

test('a flush on a room whose guarded write pins a superseded head is answered with the guard error', async t => {
  const h = await harness(t, { guardedWorkingText: OURS, guardedPin: '0'.repeat(40) })
  const answer = await h.flush()
  assert.deepEqual(answer.map(m => m.status), ['error'], `room said ${JSON.stringify(answer)}`)
  assert.match(answer[0].error, /guarded working revision/)
  assert.deepEqual(h.state.submitted, [])
  assert.equal(h.text.toString(), OURS)
})
