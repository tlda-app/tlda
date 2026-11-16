import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSourceRoomDaemon, sourceRoomDaemonKey } from './source-room-daemon.mjs'

test('source-room edits and published heads use its canonical Git manager', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-source-room-git-'))
  const working = join(root, 'paper', '.source-room', 'working')
  mkdirSync(working, { recursive: true })
  const git = (...args) => execFileSync('git', args, { cwd: working, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'tlda/paper')
  git('config', 'user.email', 'test@example.invalid')
  git('config', 'user.name', 'test')
  let accepted = null, submittedRevision
  const calls = []
  const manager = {
    bindSource: (...args) => calls.push(['bind', ...args]),
    sync: async (...args) => calls.push(['sync', ...args]),
    // The room stands on its project branch like any other checkout.
    standOnWorkBranch: async (...args) => { calls.push(['stand', ...args]); return { ok: true, status: 'moved' } },
    submitRoomFiles: async (project, operation) => {
      calls.push(['submit', project, operation.files.map(file => file.path)])
      git('add', 'main.md')
      git('commit', '-qm', 'room edit')
      submittedRevision = git('rev-parse', 'HEAD')
      return { ok: true, revision: submittedRevision }
    },
    headChanged: async (...args) => { calls.push(['head', ...args]); return { ok: true } },
  }
  const lifecycle = {
    gitRepository: async () => ({ head: async () => accepted,
      readManifest: async revision => [{ path: 'main.md', mode: '100644', sha256: git('rev-parse', `${revision}:main.md`) }],
      readBlobBytes: async blob => execFileSync('git', ['cat-file', 'blob', blob], { cwd: working }),
    }),
    readCurrentFile: async () => ({ content: Buffer.from('start') }),
  }
  const daemon = createSourceRoomDaemon({
    serializedPublication: async (_project, operation) => operation(),
    projectDir: project => join(root, project),
    readProject: async name => ({ name, mainFile: 'main.md' }),
    sourceLifecycleStore: async () => lifecycle,
    readClientSourceManifest: async () => ['main.md'],
    gitSyncManagerForProject: project => {
      assert.equal(project, 'paper')
      return manager
    },
    pushDelayMs: 5,
  })
  try {
    const room = await daemon.getRoom('paper', 'main.md')
    room.ytext.insert(room.ytext.length, ' edit')
    assert.equal(calls.some(call => call[0] === 'submit'), false, 'typing waits for an explicit flush')
    await daemon.flushRoom(room)
    assert.deepEqual(calls.find(call => call[0] === 'submit'), ['submit', 'paper', ['main.md']])
    assert.equal(calls.find(call => call[0] === 'bind')[3].mainFile, 'main.md')
    accepted = submittedRevision
    await daemon.headChanged('paper', accepted)
    assert.deepEqual(calls.at(-1), ['head', 'paper', accepted])
    assert.equal(room.heldRevision, accepted)
    assert.equal(sourceRoomDaemonKey('paper'), 'source-room:paper')
  } finally {
    daemon.closeAll()
    rmSync(root, { recursive: true, force: true })
  }
})

test('whole-file source-room submissions wait for the Git proposal', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-source-room-submit-'))
  const calls = []
  const manager = {
    bindSource: (...args) => calls.push(['bind', ...args]),
    sync: async (...args) => calls.push(['sync', ...args]),
    standOnWorkBranch: async () => ({ ok: true }),
    submitRoomFiles: async (project, operation) => {
      calls.push(['submit', project, operation.files.map(file => [file.path, file.content.toString()])])
      return { ok: true, revision: 'abc123' }
    },
  }
  const daemon = createSourceRoomDaemon({
    serializedPublication: async (_project, operation) => operation(),
    projectDir: project => join(root, project),
    readProject: async name => ({
      name,
      mainFile: 'deck.html',
      documentRoots: [{ path: 'deck.html', format: 'slides' }],
    }),
    sourceLifecycleStore: async () => ({ gitRepository: async () => ({ head: async () => null }) }),
    readClientSourceManifest: async () => ['deck.html'],
    gitSyncManagerForProject: () => manager,
  })
  try {
    const result = await daemon.submitFiles('slides', {
      files: [{ path: 'deck.html', content: '<h1>Deck</h1>' }],
    })
    assert.deepEqual(result, {
      status: 202,
      body: { ok: true, status: 'submitted', revision: 'abc123' },
    })
    assert.deepEqual(calls.find(call => call[0] === 'bind')[3].documentRoots, [], 'the project branch determines roots')
    assert.deepEqual(calls.find(call => call[0] === 'submit'), ['submit', 'slides', [['deck.html', '<h1>Deck</h1>']]])
  } finally {
    daemon.closeAll()
    rmSync(root, { recursive: true, force: true })
  }
})
