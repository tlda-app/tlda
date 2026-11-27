// Two writers on the same lines: a live editor holding unpublished text, and a
// peer write through the revision-checked accept carrier. The room keeps the
// editor's text over the peer's write ("unsaved"). Measured on testing
// 2026-11-14: the editor's next save was then submitted while the peer's
// proposal was still unaccepted, chained on it by the daemon's localRef without
// containing it, and published over it once it was accepted -- the peer's lines
// were gone and the conflict the editor had shown cleared itself.
//
// These run the real room daemon on a real git-project-sync manager.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGitSyncManager } from '../../daemon/git-sync-manager.mjs'
import { createSourceRoomDaemon } from './source-room-daemon.mjs'
import { buildTreeMessageBody } from '../../shared/build-tree-trailers.mjs'

const execFile = promisify(execFileCb)
const quiet = { info() {}, warn() {}, error() {} }
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

const ORIGINAL = '# Paper\n\nFirst sentence.\n\nMiddle.\n\nLast sentence.\n'
const DRAFT = ORIGINAL.replace('First sentence.', 'First sentence, as the editor typed it.')
const PEER = ORIGINAL.replace('First sentence.', 'First sentence, as the peer wrote it.')

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-room-awaits-'))
  const working = join(root, 'paper', '.source-room', 'working')
  const remote = join(root, 'remote.git')
  mkdirSync(working, { recursive: true })
  const git = async (...args) => (await execFile('git', args, { cwd: working, encoding: 'utf8' })).stdout.trimEnd()
  const remoteGit = async (...args) => (await execFile('git', ['--git-dir', remote, ...args], { encoding: 'utf8' })).stdout.trimEnd()
  await git('init', '--bare', remote)
  await git('init', '-b', 'tlda/paper')
  await git('config', 'user.name', 'test author')
  await git('config', 'user.email', 'author@example.test')
  writeFileSync(join(working, 'doc.qmd'), ORIGINAL)
  await git('add', '.')
  await git('commit', '-qm', 'Initial inputs')
  const full = await git('rev-parse', 'HEAD')
  const base = await git('commit-tree', 'HEAD^{tree}', '-p', full, '-m', `Initial source\n\n${buildTreeMessageBody(full)}`)
  await git('push', remote, `${base}:refs/tlda/source/paper`)
  await git('reset', '--hard', base)
  const ctx = { root, git, accepted: base, proposals: [], acceptProposals: true, lifecycleRows: [] }
  ctx.accept = async revision => {
    await remoteGit('update-ref', 'refs/tlda/source/paper', revision)
    ctx.accepted = revision
    await ctx.daemon.headChanged('paper', revision)
  }
  const manager = createGitSyncManager({
    bindingsFile: join(root, 'bindings.json'), daemonId: 'source-room:paper', server: 'http://unused.test',
    remoteUrlFor: () => remote, preserveAcceptedBuildTree: true, automaticEdits: false,
    recoveryOperation: 'edit', log: quiet,
    onProposalSubmitted: async event => {
      ctx.proposals.push(event.revision)
      if (ctx.acceptProposals) {
        await remoteGit('update-ref', 'refs/tlda/source/paper', event.revision)
        ctx.accepted = event.revision
      }
    },
  })
  const repository = {
    head: async () => ctx.accepted,
    isAncestor: async (ancestor, descendant) => {
      try { await git('merge-base', '--is-ancestor', ancestor, descendant); return true } catch { return false }
    },
    readManifest: async revision => (await git('ls-tree', '-r', revision)).split('\n').map(line => {
      const [header, path] = line.split('\t')
      const [mode, , sha256] = header.split(' ')
      return { path, mode, sha256 }
    }),
    readBlobBytes: async sha => (await execFile('git', ['cat-file', '-p', sha], { cwd: working, encoding: 'buffer' })).stdout,
  }
  let publication = Promise.resolve()
  const roomOptions = {
    projectDir: project => join(root, project),
    readProject: async name => ({ name, mainFile: 'doc.qmd', documentRoots: [{ path: 'doc.qmd', format: 'qmd' }] }),
    sourceLifecycleStore: async () => ({ gitRepository: async () => repository, listRevisionLifecycles: () => ctx.lifecycleRows }),
    serializedPublication: (_project, operation) => {
      const result = publication.then(operation)
      publication = result.catch(() => {})
      return result
    },
    readClientSourceManifest: async () => ['doc.qmd'],
    gitSyncManagerForProject: () => manager, pushDelayMs: 60_000, log: quiet,
  }
  ctx.daemon = createSourceRoomDaemon(roomOptions)
  t.after(async () => { ctx.daemon.closeAll(); await manager.closeAll(); rmSync(root, { recursive: true, force: true }) })
  ctx.room = await ctx.daemon.getRoom('paper', 'doc.qmd')
  // A connected editor: the room holds live text only for someone looking at it.
  ctx.frames = []
  const socket = Object.assign(new EventEmitter(), { readyState: 1, send: value => ctx.frames.push(JSON.parse(value)) })
  await ctx.daemon.handleSocket('paper', 'doc.qmd', socket)
  ctx.type = text => ctx.room.ydoc.transact(() => { ctx.room.ytext.delete(0, ctx.room.ytext.length); ctx.room.ytext.insert(0, text) })
  ctx.headText = async () => (await git('show', `${ctx.accepted}:doc.qmd`)) + '\n'
  ctx.flush = async () => { ctx.room.flushWanted = true; await ctx.daemon.flushRoom(ctx.room) }
  ctx.reopen = async () => {
    ctx.daemon.closeAll()
    ctx.daemon = createSourceRoomDaemon(roomOptions)
    ctx.room = await ctx.daemon.getRoom('paper', 'doc.qmd')
  }
  ctx.nativeWrite = async text => {
    const file = join(root, 'native.qmd')
    writeFileSync(file, text)
    const blob = await git('hash-object', '-w', file)
    const env = { ...process.env, GIT_INDEX_FILE: join(root, 'native.index') }
    const indexed = async (...args) => (await execFile('git', args, { cwd: working, env, encoding: 'utf8' })).stdout.trim()
    await indexed('read-tree', ctx.accepted)
    await indexed('update-index', '--cacheinfo', `100644,${blob},doc.qmd`)
    const tree = await indexed('write-tree')
    const inputs = await git('commit-tree', tree, '-p', ctx.accepted, '-m', 'Native inputs')
    const revision = await git('commit-tree', tree, '-p', ctx.accepted, '-p', inputs, '-m', `Native source\n\n${buildTreeMessageBody(inputs)}`)
    await git('push', remote, `${revision}:refs/tlda/source/paper`)
    await ctx.accept(revision)
    return revision
  }
  return ctx
}

for (const draft of [false, true]) test(`a native restoration of earlier browser bytes reaches the room${draft ? ' while preserving an unsent title' : ''}`, async t => {
  const ctx = await setup(t)
  const first = ORIGINAL.replace('# Paper', '# Browser title')
  ctx.type(first)
  await ctx.flush()
  await ctx.accept(ctx.accepted)
  const second = first.replace('Middle.', 'Middle, changed from the checkout.')
  await ctx.nativeWrite(second)
  assert.equal(ctx.room.ytext.toString(), second)
  if (draft) ctx.type(second.replace('# Browser title', '# Unsent title'))

  await ctx.nativeWrite(first)
  const expected = draft ? first.replace('# Browser title', '# Unsent title') : first
  assert.equal(ctx.room.ytext.toString(), expected, 'the restore is not mistaken for an earlier save returning')
  assert.equal(ctx.room.blocked, false)
  ctx.type(expected.replace('Last sentence.', 'Last sentence, edited afterward.'))
  await ctx.flush()
  assert.equal(await ctx.headText(), expected.replace('Last sentence.', 'Last sentence, edited afterward.'), 'the next browser save preserves the restoration')
})

for (const reopen of [false, true]) test(`a returning browser save preserves later typing on the same line${reopen ? ' across a room restart' : ''}`, async t => {
  const ctx = await setup(t)
  ctx.acceptProposals = false
  const sent = ORIGINAL.replace('# Paper', '# Browser title')
  ctx.type(sent)
  await ctx.flush()
  const revision = ctx.proposals.at(-1)
  const continued = sent.replace('# Browser title', '# Browser title, still typing')
  ctx.type(continued)
  if (reopen) await ctx.reopen()
  await ctx.accept(revision)
  assert.equal(ctx.room.ytext.toString(), continued)
  assert.equal(ctx.room.blocked, false, 'its own save does not become a same-line conflict')
  assert.equal(ctx.proposals.length, 1, 'later typing is not sent without another flush')
})

test('successive browser saves are recognized separately while later typing stays unsent', async t => {
  const ctx = await setup(t)
  ctx.acceptProposals = false
  const first = ORIGINAL.replace('# Paper', '# First title')
  ctx.type(first)
  await ctx.flush()
  const firstRevision = ctx.proposals.at(-1)
  const second = first.replace('# First title', '# Second title')
  ctx.type(second)
  await ctx.flush()
  const secondRevision = ctx.proposals.at(-1)
  assert.notEqual(secondRevision, firstRevision)
  const third = second.replace('# Second title', '# Unsent third title')
  ctx.type(third)
  await ctx.reopen()
  for (const revision of [firstRevision, secondRevision]) {
    await ctx.accept(revision)
    assert.equal(ctx.room.ytext.toString(), third)
    assert.equal(ctx.room.blocked, false)
  }
  assert.equal(ctx.proposals.length, 2)
})

for (const guarded of [true, false]) test(`a ${guarded ? 'guarded' : 'legacy unguarded'} restoration through the same daemon is not an old browser save returning`, async t => {
  const ctx = await setup(t)
  const first = ORIGINAL.replace('# Paper', '# Browser title')
  ctx.type(first)
  await ctx.flush()
  await ctx.accept(ctx.accepted)
  const second = first.replace('Middle.', 'Middle, changed from the checkout.')
  await ctx.nativeWrite(second)
  ctx.type(second.replace('# Browser title', '# Unsent title'))
  const restored = await ctx.daemon.submitFiles('paper', { ...(guarded ? { expectedRevision: ctx.accepted } : {}), files: [{ path: 'doc.qmd', content: first }] })
  assert.equal(restored.status, 202, JSON.stringify(restored.body))
  await ctx.accept(restored.body.revision)
  assert.equal(ctx.room.ytext.toString(), first.replace('# Browser title', '# Unsent title'))
  assert.equal(ctx.room.blocked, false)
})

// The editor types; the peer writes the same line; the peer's proposal is not
// yet accepted when the editor's save arrives.
async function collide(ctx) {
  ctx.type(DRAFT)
  ctx.acceptProposals = false
  const peer = await ctx.daemon.submitFiles('paper', { expectedRevision: ctx.accepted, files: [{ path: 'doc.qmd', content: PEER }], editedBy: 'peer-writer' })
  assert.equal(peer.status, 202, JSON.stringify(peer.body))
  assert.equal(ctx.room.ytext.toString(), DRAFT, 'the peer write does not replace live typing')
  const peerRevision = peer.body.revision
  await ctx.flush()
  return peerRevision
}

test('a save made while a peer write is pending waits for it, and the conflict then stays held', async t => {
  const ctx = await setup(t)
  const peerRevision = await collide(ctx)
  assert.equal(ctx.proposals.length, 1, 'the editor\'s save is not submitted while the peer write is unaccepted')
  // The editor is told it waits on the peer write, once, naming it; and no
  // frame claims a queued build while nothing of the editor's is submitted.
  const waiting = ctx.frames.filter(frame => frame.status === 'waiting' && new RegExp(peerRevision.slice(0, 12)).test(frame.error))
  assert.equal(waiting.length, 1, JSON.stringify(ctx.frames))
  assert.ok(!ctx.frames.some(frame => frame.status === 'queued' || frame.building === true), JSON.stringify(ctx.frames))

  ctx.acceptProposals = true
  await ctx.accept(peerRevision)
  assert.equal(ctx.room.blocked, true, 'the peer write accepted, the same-line edit is a held conflict')
  assert.equal(ctx.frames.at(-1).status, 'conflict')
  await ctx.flush()
  await pause(500)
  assert.equal(ctx.proposals.length, 1, 'nothing publishes the editor\'s text over the peer\'s')
  assert.equal(ctx.accepted, peerRevision)
  assert.equal(await ctx.headText(), PEER)
  assert.equal(ctx.room.ytext.toString(), DRAFT, 'the editor\'s text is still held')
})

test('a peer write that is never published does not wedge the room', async t => {
  const ctx = await setup(t)
  const peerRevision = await collide(ctx)
  assert.equal(ctx.proposals.length, 1)
  ctx.lifecycleRows = [{ project: 'paper', sourceRevision: peerRevision, build: { state: 'build_failed', result: { ok: false } } }]
  ctx.acceptProposals = true
  await ctx.flush()
  assert.equal(ctx.proposals.length, 2, 'the editor\'s save goes ahead once the awaited write has ended unpublished')
  assert.equal(await ctx.headText(), DRAFT)
})

test('"take the accepted version" replaces the held text with the peer\'s; an ordinary write of the same bytes does not', async t => {
  const ctx = await setup(t)
  const peerRevision = await collide(ctx)
  ctx.acceptProposals = true
  await ctx.accept(peerRevision)
  assert.equal(ctx.room.blocked, true)

  const ordinary = await ctx.daemon.submitFiles('paper', { expectedRevision: peerRevision, files: [{ path: 'doc.qmd', content: PEER }] })
  assert.notEqual(ordinary.status, 202, 'an ordinary write of the accepted bytes is not a resolution')
  assert.equal(ctx.room.ytext.toString(), DRAFT, 'and it does not overwrite held text')
  assert.equal(ctx.room.blocked, true)

  const chosen = await ctx.daemon.submitFiles('paper', { expectedRevision: peerRevision, files: [{ path: 'doc.qmd', content: PEER }], resolveHeld: 'accepted' })
  assert.equal(chosen.status, 202, JSON.stringify(chosen.body))
  assert.equal(ctx.room.ytext.toString(), PEER, 'the editor now shows the accepted version')
  assert.equal(ctx.room.blocked, false)
  assert.equal(ctx.frames.at(-1).status, 'synced')
  assert.equal(ctx.accepted, peerRevision, 'the accepted head is the peer\'s write')
  assert.equal(ctx.room.flushWanted, false, 'the save asked for while holding is answered by the choice, not left to fire on the next keystroke')
  await ctx.flush()
  await pause(500)
  assert.equal(ctx.accepted, peerRevision)
  assert.equal(await ctx.headText(), PEER)

  const refused = await ctx.daemon.submitFiles('paper', { expectedRevision: peerRevision, files: [{ path: 'doc.qmd', content: PEER }], resolveHeld: 'mine' })
  assert.equal(refused.status, 400)
})

test('"keep your edit" publishes the editor\'s text once, against the peer\'s head', async t => {
  const ctx = await setup(t)
  const peerRevision = await collide(ctx)
  ctx.acceptProposals = true
  await ctx.accept(peerRevision)
  assert.equal(ctx.room.blocked, true)
  const kept = await ctx.daemon.submitFiles('paper', { expectedRevision: peerRevision, files: [{ path: 'doc.qmd', content: DRAFT }] })
  assert.equal(kept.status, 202, JSON.stringify(kept.body))
  assert.equal(ctx.proposals.length, 2)
  await ctx.daemon.headChanged('paper', ctx.accepted)
  assert.equal(ctx.room.blocked, false)
  assert.equal(ctx.room.flushWanted, false)
  assert.equal(await ctx.headText(), DRAFT)
  await ctx.git('merge-base', '--is-ancestor', peerRevision, ctx.accepted)
  await ctx.flush()
  await pause(500)
  assert.equal(ctx.proposals.length, 2, 'no second publication of the same text')
})

// Someone with the file open only to watch it: a connected editor, no typing.
// Every accepted write must reach the open editor, one after another; the
// first used to be mistaken for held text and every later one for a pending
// guarded proposal, so the editor stopped updating.
test('an open editor nobody types in shows every accepted write, one after another', async t => {
  const ctx = await setup(t)
  for (const n of [1, 2, 3]) {
    const text = ORIGINAL.replace('Middle.', `Middle, revision ${n}.`)
    const written = await ctx.daemon.submitFiles('paper', { expectedRevision: ctx.accepted, files: [{ path: 'doc.qmd', content: text }], editedBy: 'peer-writer' })
    assert.equal(written.status, 202, JSON.stringify(written.body))
    await ctx.accept(written.body.revision)
    assert.equal(await ctx.headText(), text)
    assert.equal(ctx.room.ytext.toString(), text, `write ${n} reaches the open editor`)
    assert.equal(ctx.room.blocked, false, `write ${n} does not hold the room`)
    assert.equal(ctx.room.guardedPending, false, `write ${n} leaves no pending guarded proposal`)
  }
  assert.equal(ctx.proposals.length, 3, 'only the three writes were published')
})

// A write through the room leaves the room checkout standing on its guarded
// commit after that write is accepted. A later revision from another writer --
// a checkout's push, arriving only as a head change -- must still reach an
// open editor nobody types in, not be held as if the accepted write were a
// pending guarded proposal.
test('after an accepted write through the room, a native revision still reaches the untouched editor', async t => {
  const ctx = await setup(t)
  const first = ORIGINAL.replace('Middle.', 'Middle, written through the room.')
  const written = await ctx.daemon.submitFiles('paper', { expectedRevision: ctx.accepted, files: [{ path: 'doc.qmd', content: first }, { path: 'notes.qmd', content: 'Notes.\n' }] })
  assert.equal(written.status, 202, JSON.stringify(written.body))
  await ctx.accept(written.body.revision)
  assert.equal(ctx.room.ytext.toString(), first)
  // Another file in the room checkout holds text not yet published, so the
  // checkout cannot fast-forward off the guarded commit when the next
  // revision arrives.
  writeFileSync(join(ctx.root, 'paper', '.source-room', 'working', 'notes.qmd'), 'Notes, held in the checkout.\n')

  for (const n of [1, 2]) {
    const text = first.replace('Last sentence.', `Last sentence, native revision ${n}.`)
    const file = join(ctx.root, `native-${n}.qmd`)
    writeFileSync(file, text)
    const blob = await ctx.git('hash-object', '-w', file)
    const env = { ...process.env, GIT_INDEX_FILE: join(ctx.root, `native-${n}.index`) }
    const indexed = async (...args) => (await execFile('git', args, { cwd: join(ctx.root, 'paper', '.source-room', 'working'), env, encoding: 'utf8' })).stdout.trim()
    await indexed('read-tree', ctx.accepted)
    await indexed('update-index', '--cacheinfo', `100644,${blob},doc.qmd`)
    const tree = await indexed('write-tree')
    const inputs = await ctx.git('commit-tree', tree, '-p', ctx.accepted, '-m', `Native inputs ${n}`)
    const revision = await ctx.git('commit-tree', tree, '-p', ctx.accepted, '-p', inputs, '-m', `Native source ${n}\n\n${buildTreeMessageBody(inputs)}`)
    await ctx.git('push', join(ctx.root, 'remote.git'), `${revision}:refs/tlda/source/paper`)
    await ctx.accept(revision)
    assert.equal(ctx.room.ytext.toString(), text, `native revision ${n} reaches the open editor`)
    assert.equal(ctx.room.blocked, false, `native revision ${n} does not hold the room`)
    assert.equal(ctx.room.guardedPending, false, `native revision ${n} is not mistaken for a pending guarded proposal`)
  }
})
