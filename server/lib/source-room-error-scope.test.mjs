import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSourceRoomDaemon } from './source-room-daemon.mjs'
import * as Y from 'yjs'

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'source-room-error-scope-'))
  const working = join(root, 'paper', '.source-room', 'working')
  mkdirSync(working, { recursive: true })
  const git = (...args) => execFileSync('git', args, { cwd: working, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'tlda/paper')
  git('config', 'user.name', 'test')
  git('config', 'user.email', 'test@example.test')
  const content = { 'good.md': 'good source\n', 'bad.md': 'bad source\n', 'next.md': 'next source\n',
    'article.tex': '\\section{Café}\nSome source.\n' }
  for (const [file, text] of Object.entries(content)) writeFileSync(join(working, file), text)
  git('add', '.')
  git('commit', '-qm', 'source base')
  let revision = git('rev-parse', 'HEAD')
  const queued = []
  let syncError = null
  let syncCalls = 0
  const options = {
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
      sync: async () => { syncCalls += 1; if (syncError) throw new Error(syncError) },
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
  }
  let daemon = createSourceRoomDaemon(options)
  t.after(() => { daemon.closeAll(); rmSync(root, { recursive: true, force: true }) })
  return {
    get daemon() { return daemon }, working, revision, queued,
    advance(file, text) {
      const held = readFileSync(join(working, file))
      writeFileSync(join(working, file), text)
      git('add', file)
      git('commit', '-qm', 'Accepted peer edit')
      revision = git('rev-parse', 'HEAD')
      content[file] = text
      writeFileSync(join(working, file), held)
    },
    get syncCalls() { return syncCalls },
    failSync: error => { syncError = error },
    restart() { daemon.closeAll(); daemon = createSourceRoomDaemon(options) },
    snapshot: () => JSON.parse(readFileSync(join(root, 'paper', '.source-room', 'rooms', 'good.md.json'), 'utf8')),
    legacySnapshot() {
      const path = join(root, 'paper', '.source-room', 'rooms', 'good.md.json')
      const state = JSON.parse(readFileSync(path, 'utf8'))
      delete state.writeErrorKind
      writeFileSync(path, JSON.stringify(state))
    },
  }
}

for (const retained of ['clean', 'previous lookup failure', 'other integrity hold', 'draft', 'divergent disk', 'missing Git commit']) {
  test(`opening a retained TeX room with a ${retained} base`, async t => {
    const ctx = setup(t)
    const file = 'article.tex'
    const path = join(ctx.working, file)
    const accepted = readFileSync(path, 'utf8')
    const text = retained === 'draft' ? accepted + 'Unsubmitted α.\n' : accepted
    const fingerprint = 'sha256:' + '1'.repeat(64)
    const heldRevision = retained === 'missing Git commit' ? '2'.repeat(40) : fingerprint
    const state = { heldRevision, working: text, ...(retained === 'draft' ? { workingRevision: fingerprint } : {}) }
    if (retained === 'previous lookup failure' || retained === 'other integrity hold') {
      state.blocked = true
      state.writeErrorKind = 'integrity'
      state.writeError = retained === 'previous lookup failure'
        ? `Command failed: git ls-tree -z ${fingerprint} -- ${file}\nfatal: Not a valid object name ${fingerprint}\n`
        : 'Retained file could not be saved'
    }
    const stateDir = join(ctx.working, '..', 'state')
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(stateDir, file + '.json'), JSON.stringify(state))
    const disk = retained === 'divergent disk' ? 'Independent disk edits.\n' : text
    writeFileSync(path, disk)

    const ws = new EventEmitter()
    const frames = []
    ws.readyState = 1
    ws.send = frame => frames.push(JSON.parse(frame))
    ws.close = () => ws.emit('close')
    const open = () => ctx.daemon.handleSocket('paper', file, ws)
    if (retained === 'missing Git commit') await assert.rejects(open, /not a tree object|not a valid object name/i)
    else if (retained === 'other integrity hold') await assert.rejects(open, /Retained file could not be saved/)
    else if (retained === 'divergent disk') await assert.rejects(open, /no verified common base/)
    else {
      await open()
      const [sync] = frames
      assert.equal(sync.type, 'sync')
      assert.equal(sync.sourceRevision, ctx.revision)
      assert.equal(sync.blocked, retained === 'draft')
      const doc = new Y.Doc()
      Y.applyUpdate(doc, Buffer.from(sync.update, 'base64'))
      assert.equal(doc.getText('source').toString(), text)
      doc.destroy()
      ctx.restart()
      const reopened = await ctx.daemon.getRoom('paper', file)
      assert.equal(reopened.ytext.toString(), text)
      assert.equal(reopened.blocked, retained === 'draft')
      assert.equal(reopened.workingRevision, ctx.revision)
    }
    assert.equal(readFileSync(path, 'utf8'), disk)
    assert.deepEqual(ctx.queued, [])
  })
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

const connectionFailure = "Command failed: git fetch --no-tags http://127.0.0.1:5176/git/paper\nfatal: unable to access 'http://127.0.0.1:5176/git/paper/': Failed to connect to 127.0.0.1 port 5176 after 0 ms: Couldn't connect to server\n"

for (const error of [connectionFailure, 'fetch failed', 'connect ETIMEDOUT 127.0.0.1:5176', 'spawn EBADF']) {
  for (const restart of [false, true]) test(`reopening after ${error.split('\n')[0]} preserves unsent text${restart ? ' across restart' : ' in the same process'}`, async t => {
    const ctx = setup(t)
    const room = await ctx.daemon.getRoom('paper', 'good.md')
    room.ytext.insert(room.ytext.length, 'unsent browser draft\n')
    const expected = room.ytext.toString()
    ctx.failSync(error)
    await assert.rejects(ctx.daemon.getRoom('paper', 'next.md'))
    assert.equal(ctx.snapshot().writeErrorKind, 'transport')
    if (restart) ctx.restart()
    ctx.failSync(null)

    const reopened = await ctx.daemon.getRoom('paper', 'good.md')
    assert.equal(reopened.ytext.toString(), expected)
    assert.equal(readFileSync(join(ctx.working, 'good.md'), 'utf8'), expected)
    assert.equal(reopened.writeError, null)
    assert.equal(reopened.blocked, false)
    assert.equal(ctx.snapshot().writeError, null)
    assert.equal(ctx.snapshot().writeErrorKind, null)
    assert.deepEqual(ctx.queued, [], 'reopening does not publish an unsent draft')
    if (!restart) assert.equal(reopened, room, 'connected clients keep their existing Y.Doc')
  })
}

test('an unclassified retained connection failure recovers through guarded hydration', async t => {
  const ctx = setup(t)
  const room = await ctx.daemon.getRoom('paper', 'good.md')
  room.ytext.insert(room.ytext.length, 'retained draft\n')
  ctx.failSync(connectionFailure)
  await assert.rejects(ctx.daemon.getRoom('paper', 'next.md'))
  ctx.restart()
  ctx.legacySnapshot()
  ctx.failSync(null)
  const reopened = await ctx.daemon.getRoom('paper', 'good.md')
  assert.equal(reopened.ytext.toString(), 'good source\nretained draft\n')
  assert.equal(reopened.blocked, false)
})

for (const conflict of [false, true]) test(`transport recovery reconciles an accepted peer edit${conflict ? ' and holds a real conflict' : ' without losing the unsent draft'}`, async t => {
  const ctx = setup(t)
  const room = await ctx.daemon.getRoom('paper', 'good.md')
  room.ytext.insert(room.ytext.length, 'unsent ending\n')
  ctx.failSync(connectionFailure)
  await assert.rejects(ctx.daemon.getRoom('paper', 'next.md'))
  ctx.restart()
  ctx.advance('good.md', conflict ? 'good source\ncompeting ending\n' : 'accepted opening\ngood source\n')
  ctx.failSync(null)
  const reopened = await ctx.daemon.getRoom('paper', 'good.md')
  const expected = conflict ? 'good source\nunsent ending\n' : 'accepted opening\ngood source\nunsent ending\n'
  assert.equal(reopened.ytext.toString(), expected)
  assert.equal(readFileSync(join(ctx.working, 'good.md'), 'utf8'), expected)
  assert.equal(reopened.blocked, conflict)
  assert.equal(reopened.writeError, null)
  assert.deepEqual(ctx.queued, [])
})

test('a retry with genuinely divergent working bytes remains held and preserves both values', async t => {
  const ctx = setup(t)
  const room = await ctx.daemon.getRoom('paper', 'good.md')
  room.ytext.insert(room.ytext.length, 'retained draft\n')
  ctx.failSync(connectionFailure)
  await assert.rejects(ctx.daemon.getRoom('paper', 'next.md'))
  ctx.restart()
  writeFileSync(join(ctx.working, 'good.md'), 'unrelated disk writing\n')
  ctx.failSync(null)
  const calls = ctx.syncCalls
  await assert.rejects(ctx.daemon.getRoom('paper', 'good.md'), /no verified common base/)
  assert.equal(ctx.syncCalls, calls, 'divergence is refused before Git preparation')
  assert.equal(ctx.snapshot().working, 'good source\nretained draft\n')
  assert.equal(readFileSync(join(ctx.working, 'good.md'), 'utf8'), 'unrelated disk writing\n')
  assert.equal(ctx.snapshot().blocked, true)
  assert.equal(ctx.snapshot().writeErrorKind, 'integrity')
})

test('a transport failure during reopen remains held without scheduling a retry loop', async t => {
  const ctx = setup(t)
  const room = await ctx.daemon.getRoom('paper', 'good.md')
  room.ytext.insert(room.ytext.length, 'retained draft\n')
  ctx.failSync(connectionFailure)
  await assert.rejects(ctx.daemon.getRoom('paper', 'next.md'))
  ctx.restart()
  const calls = ctx.syncCalls
  await assert.rejects(ctx.daemon.getRoom('paper', 'good.md'), /Failed to connect/)
  assert.equal(ctx.syncCalls, calls + 1, 'one Git preparation attempt per reopen')
  assert.equal(ctx.snapshot().writeErrorKind, 'transport')
  assert.equal(ctx.snapshot().blocked, true)
  assert.equal(ctx.snapshot().working, 'good source\nretained draft\n')
  assert.deepEqual(ctx.queued, [])
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(ctx.syncCalls, calls + 1)
})

for (const error of ['write EBADF', 'fatal: Not a valid commit name missing']) test(`${error} remains an integrity hold`, async t => {
  const ctx = setup(t)
  await ctx.daemon.getRoom('paper', 'good.md')
  ctx.failSync(error)
  await assert.rejects(ctx.daemon.getRoom('paper', 'next.md'))
  ctx.restart()
  ctx.failSync(null)
  const calls = ctx.syncCalls
  await assert.rejects(ctx.daemon.getRoom('paper', 'good.md'), /retained room could not save/)
  assert.equal(ctx.syncCalls, calls)
  assert.equal(ctx.snapshot().writeErrorKind, 'integrity')
})

test('a later transport failure does not reclassify an existing conflict as recoverable', async t => {
  const ctx = setup(t)
  const room = await ctx.daemon.getRoom('paper', 'good.md')
  room.ytext.insert(room.ytext.length, 'retained writing\n')
  room.blocked = true
  ctx.failSync(connectionFailure)
  await assert.rejects(ctx.daemon.getRoom('paper', 'next.md'))
  assert.equal(ctx.snapshot().writeErrorKind, 'integrity')
  assert.equal(ctx.snapshot().working, 'good source\nretained writing\n')
})
