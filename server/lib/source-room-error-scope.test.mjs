import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSourceRoomDaemon } from './source-room-daemon.mjs'

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'source-room-error-scope-'))
  const working = join(root, 'paper', '.source-room', 'working')
  mkdirSync(working, { recursive: true })
  const git = (...args) => execFileSync('git', args, { cwd: working, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'tlda/paper')
  git('config', 'user.name', 'test')
  git('config', 'user.email', 'test@example.test')
  const content = { 'good.md': 'good source\n', 'bad.md': 'bad source\n', 'next.md': 'next source\n' }
  for (const [file, text] of Object.entries(content)) writeFileSync(join(working, file), text)
  git('add', '.')
  git('commit', '-qm', 'source base')
  const revision = git('rev-parse', 'HEAD')
  const queued = []
  let syncError = null
  const daemon = createSourceRoomDaemon({
    projectDir: project => join(root, project),
    readProject: async name => ({ name, mainFile: 'good.md' }),
    sourceLifecycleStore: async () => ({
      gitRepository: async () => ({
        head: async () => revision,
        readManifest: async () => Object.keys(content).map(path => ({ path, mode: '100644', sha256: path })),
        readBlobBytes: async path => Buffer.from(content[path]),
      }),
    }),
    readClientSourceManifest: async () => Object.keys(content),
    gitSyncManagerForProject: () => ({
      bindSource() {},
      sync: async () => { if (syncError) throw new Error(syncError) },
      standOnWorkBranch: async () => ({ ok: true }),
      headChanged: async () => ({ ok: true }),
      submitRoomFiles: async (_project, { files, deletedFiles }) => {
        queued.push(...files.map(file => file.path), ...deletedFiles)
        return { ok: true, revision }
      },
    }),
    serializedPublication: async (_project, operation) => operation(),
    pushDelayMs: 60000,
    log: { info() {}, warn() {}, error() {} },
  })
  t.after(() => { daemon.closeAll(); rmSync(root, { recursive: true, force: true }) })
  return { daemon, working, revision, queued, failSync: error => { syncError = error } }
}

test('opening an unverified include reports that file without blocking another editor save', async t => {
  const { daemon, working, queued } = setup(t)
  const good = await daemon.getRoom('paper', 'good.md')
  good.ytext.insert(good.ytext.length, 'browser edit\n')
  mkdirSync(join(working, 'nested'), { recursive: true })
  writeFileSync(join(working, 'nested', 'include.md'), 'unrecorded include bytes\n')

  await assert.rejects(daemon.getRoom('paper', 'nested/include.md'), /nested\/include.md: unrecorded local text/)
  assert.equal(readFileSync(join(working, 'nested', 'include.md'), 'utf8'), 'unrecorded include bytes\n')
  assert.equal(good.ytext.toString(), 'good source\nbrowser edit\n')
  assert.equal(good.writeError, null)
  assert.equal(good.blocked, false)
  await daemon.flushRoom(good)
  assert.deepEqual(queued, ['good.md'])
})

test('one held file stays reported without poisoning other rooms on head reconciliation or opening', async t => {
  const { daemon, revision, queued } = setup(t)
  const bad = await daemon.getRoom('paper', 'bad.md')
  const good = await daemon.getRoom('paper', 'good.md')
  bad.writeError = 'paper:bad.md: retained file write failed'
  bad.blocked = true

  await assert.rejects(daemon.headChanged('paper', revision), /bad.md: retained file write failed/)
  assert.equal(bad.blocked, true)
  assert.equal(good.writeError, null)
  assert.equal(good.blocked, false)
  const next = await daemon.getRoom('paper', 'next.md')
  assert.equal(next.ytext.toString(), 'next source\n')
  next.ytext.insert(next.ytext.length, 'another browser edit\n')
  await daemon.flushRoom(next)
  assert.deepEqual(queued, ['next.md'])
  assert.equal(bad.ytext.toString(), 'bad source\n')
})

test('failure of shared Git preparation still holds every existing room and retains their text', async t => {
  const { daemon, failSync } = setup(t)
  const good = await daemon.getRoom('paper', 'good.md')
  good.ytext.insert(good.ytext.length, 'retained browser edit\n')
  failSync('shared Git preparation failed')
  await assert.rejects(daemon.getRoom('paper', 'next.md'), /shared Git preparation failed/)
  assert.equal(good.blocked, true)
  assert.match(good.writeError, /shared Git preparation failed/)
  assert.equal(good.ytext.toString(), 'good source\nretained browser edit\n')
})
