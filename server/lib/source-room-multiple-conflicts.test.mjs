import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createSourceRoomDaemon } from './source-room-daemon.mjs'
import { formatGuardedSourcePinTrailer } from '../../shared/guarded-source-pin-trailers.mjs'

test('multiple conflicting sections preserve the draft and expose a held choice', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-multiple-conflicts-'))
  const working = join(root, 'paper', '.source-room', 'working')
  mkdirSync(working, { recursive: true })
  const git = (...args) => execFileSync('git', args, { cwd: working, encoding: 'utf8' })
  const base = ['first', ...Array.from({ length: 20 }, (_, i) => `unchanged ${i}`), 'last', ''].join('\n')
  const ours = base.replace('first', 'our first').replace('last', 'our last')
  const theirs = base.replace('first', 'their first').replace('last', 'their last')
  git('init', '-q', '-b', 'tlda/paper')
  git('config', 'user.email', 'test@example.test')
  git('config', 'user.name', 'test')
  writeFileSync(join(working, 'doc.md'), base)
  git('add', '.')
  git('commit', '-qm', 'base')
  const r1 = git('rev-parse', 'HEAD').trim()
  const r2 = git('commit-tree', 'HEAD^{tree}', '-p', r1, '-m', 'Incoming source').trim()
  let accepted = null
  const revisions = { [r1]: base, [r2]: theirs }, held = [], queued = []
  const daemon = createSourceRoomDaemon({
    projectDir: project => join(root, project),
    readProject: async name => ({ name, mainFile: 'doc.md' }),
    sourceLifecycleStore: async () => ({
      gitRepository: async () => ({
        head: async () => accepted,
        readManifest: async revision => [{ path: 'doc.md', mode: '100644', sha256: revision }],
        readBlobBytes: async revision => Buffer.from(revisions[revision]),
      }),
      readCurrentFile: async () => ({ content: Buffer.from(base) }),
      readRevisionFile: async revision => Buffer.from(revisions[revision]),
    }),
    serializedPublication: async (_project, operation) => operation(),
    readClientSourceManifest: async () => ['doc.md'],
    gitSyncManagerForProject: () => ({
      bindSource() {}, sync: async () => {}, queuePaths: (...args) => queued.push(args),
      headChanged: async () => ({ ok: true }),
      standOnWorkBranch: async () => ({ ok: true }),
      submitRoomFiles: async (_project, operation) => {
        const file = operation.files[0]
        writeFileSync(join(working, file.path), file.content)
        git('add', file.path)
        git('commit', '-qm', `Explicit source transaction\n\n${formatGuardedSourcePinTrailer(operation.expectedRevision)}`)
        const revision = git('rev-parse', 'HEAD').trim()
        revisions[revision] = file.content.toString('utf8')
        await operation.onMaterialized({ path: file.path, present: true, revision, acceptedRevision: accepted })
        return { ok: true, revision }
      },
    }),
    recordHeldEdit: async (_project, record) => held.push(record),
    pushDelayMs: 60000,
    log: { info() {}, warn() {}, error() {} },
  })
  t.after(() => { daemon.closeAll(); rmSync(root, { recursive: true, force: true }) })
  const room = await daemon.getRoom('paper', 'doc.md')
  room.heldRevision = r1
  room.ydoc.transact(() => { room.ytext.delete(0, room.ytext.length); room.ytext.insert(0, ours) })
  accepted = r2
  await daemon.applyAcceptedSourceMutation({ project: 'paper', files: [{ path: 'doc.md' }] })
  assert.equal(room.ytext.toString(), ours)
  assert.equal(room.blocked, true)
  assert.equal(room.writeError, null)
  assert.equal(held.length, 1)
  assert.equal(held[0].file, 'doc.md')

  const frames = []
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1, send: value => frames.push(JSON.parse(value)),
  })
  await daemon.handleSocket('paper', 'doc.md', socket)
  const continued = `${ours}More typing after the conflict.\n`
  room.ydoc.transact(() => room.ytext.insert(room.ytext.length, 'More typing after the conflict.\n'))
  assert.equal(room.ytext.toString(), continued)
  assert.equal(room.blocked, true, 'typing cannot choose the browser side of a genuine marker-free conflict')
  assert.equal(accepted, r2, 'the other writer remains accepted until a resolution action')
  assert.equal(frames.filter(frame => frame.type === 'status').at(-1)?.status, 'conflict')
  socket.emit('message', JSON.stringify({ type: 'flush' }))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(queued, [], 'even a blur/idle flush cannot submit an unresolved draft')

  // The existing explicit resolution carrier materializes its chosen text
  // and calls adoptMaterialized. It must still clear the hold normally.
  const resolution = await daemon.submitFiles('paper', { files: [{ path: 'doc.md', content: continued }], expectedRevision: r2 })
  assert.equal(resolution.status, 202)
  const resolved = resolution.body.revision
  accepted = resolved
  await daemon.headChanged('paper', resolved)
  assert.equal(room.blocked, false)
  assert.equal(room.submission, null)
  assert.equal(room.ytext.toString(), continued)

  // A genuinely new ordinary edit still supersedes a guarded-pending write.
  // Create that state through a real guarded commit and normal reconciliation.
  socket.emit('close')
  const guardedText = `${continued}Guarded candidate.\n`
  const guarded = await daemon.submitFiles('paper', { files: [{ path: 'doc.md', content: guardedText }], expectedRevision: resolved })
  assert.equal(guarded.status, 202)
  const later = git('commit-tree', `${resolved}^{tree}`, '-p', resolved, '-m', 'Another accepted revision').trim()
  revisions[later] = continued
  accepted = later
  await daemon.headChanged('paper', later)
  assert.equal(room.guardedPending, true)
  assert.equal(room.blocked, true)
  room.ydoc.transact(() => room.ytext.insert(room.ytext.length, 'New ordinary edit.\n'))
  assert.equal(room.guardedPending, false)
  assert.equal(room.blocked, false, 'a new ordinary edit keeps the existing guarded-pending transition')
  assert.equal(room.submission?.state, 'dirty')
})
