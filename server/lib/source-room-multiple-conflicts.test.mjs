import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createSourceRoomDaemon } from './source-room-daemon.mjs'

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
  const revisions = { [r1]: base, [r2]: theirs }, held = []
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
      bindSource() {}, sync: async () => {}, queuePaths() {},
      headChanged: async () => ({ ok: true }),
      standOnWorkBranch: async () => ({ ok: true }),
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
})
