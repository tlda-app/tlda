// One `source-edit` event per accepted source transaction.
//
// The grammar bot's source-edit lint reads this event. Its emission was
// deleted with the route that called it, and nothing on the revision-checked
// transaction emitted it again, so the lint never ran. The accept point every
// source route reaches is the queue's first admission of a proposal
// (`admitBuild`): a browser save through the source room and a checkout edit
// from a machine daemon both arrive there as a proposal ref.
//
// Each "emits none" case first admits an accepted edit and requires its event,
// so a build that never emits cannot pass it.
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFile as execFileCb } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import * as Y from 'yjs'

import { BuildQueueStore } from './build-queue-store.mjs'
import { createDispatcherWithOptions } from './build-dispatch.mjs'
import { listProposalRefs } from './git-proposals.mjs'
import { closeProjectStore, createProject, initProjectStore, sourceLifecycleStore } from './project-store.mjs'
import { createGitSyncManager } from '../../daemon/git-sync-manager.mjs'
import { createSourceRoomDaemon } from './source-room-daemon.mjs'
import { formatActorTrailers } from '../../shared/revision-actor-trailers.mjs'
import { proposalRef } from '../../shared/history-seed-ref.mjs'

const execFile = promisify(execFileCb)
const runGit = (gitDir, args) => execFile('git', ['--git-dir', gitDir, ...args], { encoding: 'utf8', timeout: 30_000 })
const quiet = { info() {}, warn() {}, error() {} }
const fakeTransport = { start() { return { cancel() {} } } }

async function harness(t, name, mainFile) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-source-edit-emission-')))
  await initProjectStore(root)
  const queueStore = new BuildQueueStore(':memory:')
  const events = []
  const waiters = []
  const dispatcher = createDispatcherWithOptions(fakeTransport, {
    store: queueStore,
    sinks: {
      emitGlobalEvent: (type, event) => {
        if (type !== 'source-edit') return
        events.push(event)
        for (const wake of waiters.splice(0)) wake()
      },
    },
  })
  t.after(async () => {
    await closeProjectStore()
    queueStore.close()
    rmSync(root, { recursive: true, force: true })
  })
  createProject({ name, documentRoots: [mainFile] })
  const git = await (await sourceLifecycleStore(name)).gitRepository()
  // The emission is detached from the admission's acknowledgement; wait for
  // the count, bounded, then let any extra emission arrive before counting.
  const eventsReach = async (count, waitMs = 5_000) => {
    const deadline = Date.now() + waitMs
    while (events.length < count && Date.now() < deadline) {
      await new Promise(resolve => { waiters.push(resolve); setTimeout(resolve, 100) })
    }
    await new Promise(resolve => setTimeout(resolve, 300))
    return events.length
  }
  return { root, git, dispatcher, events, eventsReach }
}

const trailers = actor => formatActorTrailers({ actor, daemon: 'mini:testing' })

// What a machine daemon's push leaves on the server: an immutable revision
// carrying its actor, named by a proposal ref under the daemon's namespace.
async function propose(git, project, { parent, files, actor = 'fleet:writer', daemonId = 'mini:testing' }) {
  const revision = await git.acceptRevision({ project, parent, files, message: `tlda settled edit cluster\n\n${trailers(actor)}` })
  await runGit(git.gitDir, ['update-ref', proposalRef({ daemonId, branch: 'main', revision }), revision])
  const proposal = (await listProposalRefs(git.gitDir)).find(item => item.revision === revision)
  assert.ok(proposal, 'the proposal ref is listed')
  return { revision, proposal }
}

async function seedHead(git, project, files) {
  const head = await git.acceptRevision({ project, files, message: `seed\n\n${trailers('fleet:seed')}` })
  await git.advanceHead(project, head, null)
  return head
}

test('an accepted browser save emits exactly one source-edit with files, regions, revision and actor', async t => {
  const { root, git, dispatcher, events, eventsReach } = await harness(t, 'notes', 'notes/topic.md')
  const working = join(root, 'notes', '.source-room', 'working')
  mkdirSync(join(working, 'notes'), { recursive: true })
  await execFile('git', ['init', '-b', 'main'], { cwd: working })
  await execFile('git', ['config', 'user.name', 'source-room'], { cwd: working })
  await execFile('git', ['config', 'user.email', 'room@tlda'], { cwd: working })

  const watcher = new EventEmitter()
  watcher.add = () => {}
  watcher.unwatch = async () => {}
  watcher.close = async () => {}
  let daemon = null
  const manager = createGitSyncManager({
    bindingsFile: join(root, 'bindings.json'),
    daemonId: 'source-room:deck',
    server: 'http://unused.test',
    // The room pushes straight into the server's own source repository, so the
    // proposal it leaves is the one the server admits.
    remoteUrlFor: () => git.gitDir,
    quietMs: 10,
    watch: () => watcher,
    log: quiet,
    resolveProposalActor: ({ project, members }) => {
      const actor = daemon.editorFor(project, members)
      return actor ? { actor } : { unknown: 'browser-actor-unwired' }
    },
  })
  daemon = createSourceRoomDaemon({
    projectDir: project => join(root, project),
    readProject: async name => ({ name, mainFile: 'notes/topic.md' }),
    sourceLifecycleStore: async () => ({
      gitRepository: async () => ({ head: async () => null }),
      readCurrentFile: async () => null,
      readRevisionFile: async () => Buffer.from(''),
    }),
    readClientSourceManifest: async () => ['notes/topic.md'],
    gitSyncManagerForProject: () => manager,
    serializedPublication: async (_project, operation) => operation(),
    pushDelayMs: 5,
    log: quiet,
  })
  t.after(async () => { await manager.closeAll(); daemon.closeAll() })

  const ws = new EventEmitter()
  const outbound = []
  ws.readyState = 1
  ws.send = raw => outbound.push(JSON.parse(String(raw)))
  ws.close = () => { ws.readyState = 3 }
  await daemon.handleSocket('notes', 'notes/topic.md', ws, { editedBy: null })
  const syncMsg = outbound.find(m => m.type === 'sync')
  assert.ok(syncMsg, 'room emitted initial sync')
  const clientDoc = new Y.Doc()
  Y.applyUpdate(clientDoc, Buffer.from(syncMsg.update, 'base64'))
  clientDoc.getText('source').insert(0, '## Slide\n\nBody, it runs on.\n')
  ws.emit('message', JSON.stringify({ type: 'update', update: Buffer.from(Y.encodeStateAsUpdate(clientDoc)).toString('base64') }))
  ws.emit('message', JSON.stringify({ type: 'flush', editedBy: 'fleet:browser-writer' }))

  let proposals = []
  const deadline = Date.now() + 15_000
  while (!proposals.length && Date.now() < deadline) {
    proposals = await listProposalRefs(git.gitDir)
    if (!proposals.length) await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.equal(proposals.length, 1, 'the browser save reached the server as one proposal')
  const [proposal] = proposals
  // The receive-pack path and the daemon's explicit admission message both
  // name the same proposal; the second is a duplicate acknowledgement.
  await dispatcher.admitBuild('notes', proposal)
  await dispatcher.admitBuild('notes', proposal)

  assert.equal(await eventsReach(1), 1, 'exactly one source-edit for one accepted save')
  const [event] = events
  assert.equal(event.type, 'source-edit')
  assert.equal(event.to, 'fleet:browser-writer', 'addressed to the editor the revision records')
  assert.equal(event.metadata.project, 'notes')
  assert.equal(event.metadata.sourceRevision, proposal.revision)
  assert.deepEqual(event.metadata.files, [
    // `changedTextRegions` against an absent file: its one empty line matches
    // the blank line, so the new text arrives as two regions.
    { path: 'notes/topic.md', regions: [{ startLine: 1, content: '## Slide' }, { startLine: 3, content: 'Body, it runs on.\n' }] },
  ])
})

test('an accepted daemon proposal emits exactly one source-edit with the changed regions against the head', async t => {
  const { git, dispatcher, events, eventsReach } = await harness(t, 'paper', 'main.tex')
  const head = await seedHead(git, 'paper', [
    { path: 'main.tex', content: '\\input{body}\nunchanged\n' },
    { path: 'body.tex', content: 'one\ntwo\nthree\n' },
  ])
  const { revision, proposal } = await propose(git, 'paper', {
    parent: head,
    files: [
      { path: 'main.tex', content: '\\input{body}\nunchanged\n' },
      { path: 'body.tex', content: 'one\nTWO, it is changed\nthree\nfour\n' },
      { path: 'figure.png', content: 'not text' },
    ],
  })
  await dispatcher.admitBuild('paper', proposal)
  await dispatcher.admitBuild('paper', proposal)

  assert.equal(await eventsReach(1), 1, 'exactly one source-edit for one accepted proposal')
  const [event] = events
  assert.equal(event.to, 'fleet:writer')
  assert.equal(event.metadata.sourceRevision, revision)
  assert.deepEqual(event.metadata.files, [
    { path: 'body.tex', regions: [{ startLine: 2, content: 'TWO, it is changed' }, { startLine: 4, content: 'four' }] },
  ])
})

test('an unchanged save (equal tree) emits no source-edit', async t => {
  const { git, dispatcher, eventsReach } = await harness(t, 'same', 'main.tex')
  const head = await seedHead(git, 'same', [{ path: 'main.tex', content: 'a\n' }])
  // Positive control: an accepted edit on the same harness emits.
  const edit = await propose(git, 'same', { parent: head, files: [{ path: 'main.tex', content: 'a\nb\n' }] })
  await dispatcher.admitBuild('same', edit.proposal)
  assert.equal(await eventsReach(1), 1, 'the control edit emitted')
  await git.advanceHead('same', edit.revision, head)

  const unchanged = await propose(git, 'same', { parent: edit.revision, files: [{ path: 'main.tex', content: 'a\nb\n' }] })
  const row = await dispatcher.admitBuild('same', unchanged.proposal)
  assert.equal(row.state, 'pending', 'the unchanged revision was admitted')
  assert.equal(await eventsReach(2, 1_000), 1, 'an equal tree emits nothing')
})

test('a refused save (revision conflict) emits no source-edit', async t => {
  const { git, dispatcher, eventsReach } = await harness(t, 'race', 'main.tex')
  const base = await seedHead(git, 'race', [{ path: 'main.tex', content: 'base\n' }])
  const winner = await propose(git, 'race', { parent: base, files: [{ path: 'main.tex', content: 'base\nwinner\n' }] })
  await dispatcher.admitBuild('race', winner.proposal)
  assert.equal(await eventsReach(1), 1, 'the control edit emitted')
  await git.advanceHead('race', winner.revision, base)

  // Formed against the superseded base: the accepted head is not its ancestor.
  const loser = await propose(git, 'race', { parent: base, files: [{ path: 'main.tex', content: 'base\nloser\n' }] })
  const row = await dispatcher.admitBuild('race', loser.proposal)
  assert.equal(row.state, 'killed')
  assert.equal(row.terminal_reason || row.reason, 'needs-rebase')
  assert.equal(await eventsReach(2, 1_000), 1, 'a refused revision emits nothing')
})

test('an accepted edit touching only a .qmd file emits no source-edit', async t => {
  const { git, dispatcher, eventsReach } = await harness(t, 'quarto', 'main.tex')
  const head = await seedHead(git, 'quarto', [
    { path: 'main.tex', content: 'a\n' },
    { path: 'decks/topic.qmd', content: '## Slide\n' },
  ])
  // Positive control: an accepted .tex edit on the same harness emits.
  const edit = await propose(git, 'quarto', { parent: head, files: [
    { path: 'main.tex', content: 'a\nb\n' },
    { path: 'decks/topic.qmd', content: '## Slide\n' },
  ] })
  await dispatcher.admitBuild('quarto', edit.proposal)
  assert.equal(await eventsReach(1), 1, 'the control edit emitted')
  await git.advanceHead('quarto', edit.revision, head)

  const quarto = await propose(git, 'quarto', { parent: edit.revision, files: [
    { path: 'main.tex', content: 'a\nb\n' },
    { path: 'decks/topic.qmd', content: '## Slide\n\nBody, it runs on.\n' },
  ] })
  const row = await dispatcher.admitBuild('quarto', quarto.proposal)
  assert.equal(row.state, 'pending', 'the .qmd revision was admitted')
  assert.equal(await eventsReach(2, 1_000), 1, 'a .qmd-only edit emits nothing')
})
