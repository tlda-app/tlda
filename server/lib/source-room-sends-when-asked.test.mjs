// The browser editor decides when its text goes for a build: after a typing
// pause, on leaving the editor, or only on Cmd-S. The room used to publish
// 250 ms after every change as well, which made that choice inert: on testing,
// "Only when I say" built about 3 s after a keystroke nobody sent.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as Y from 'yjs'
import { createSourceRoomDaemon } from './source-room-daemon.mjs'

const settle = ms => new Promise(resolve => setTimeout(resolve, ms))

test('a typed edit waits in the room until an editor sends flush', async () => {
  const root = mkdtempSync(join(tmpdir(), 'source-room-asked-'))
  const path = 'chapter.qmd'
  const working = join(root, 'paper', '.source-room', 'working')
  mkdirSync(working, { recursive: true })
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: working })
  const submitted = []
  const manager = {
    bindSource() {}, sync: async () => {},
    standOnWorkBranch: async () => ({ ok: true }),
    submitRoomFiles: async (_project, operation) => {
      submitted.push(operation.files[0]?.content.toString())
      writeFileSync(join(working, path), operation.files[0].content)
      return { ok: true, revision: 'a'.repeat(40) }
    },
  }
  const daemon = createSourceRoomDaemon({
    projectDir: project => join(root, project),
    readProject: async name => ({ name, mainFile: path }),
    sourceLifecycleStore: async () => ({ gitRepository: async () => ({ head: async () => null }) }),
    readClientSourceManifest: async () => [path],
    gitSyncManagerForProject: () => manager,
    serializedPublication: async (_project, operation) => operation(),
    pushDelayMs: 5,
    log: { info() {}, warn() {}, error() {} },
  })
  const ws = new EventEmitter()
  ws.readyState = 1
  const sent = []
  ws.send = data => { sent.push(String(data)) }
  ws.close = () => {}
  const client = new Y.Doc()
  try {
    await daemon.handleSocket('paper', path, ws)
    const type = text => {
      const before = Y.encodeStateVector(client)
      client.getText('source').insert(client.getText('source').length, text)
      ws.emit('message', JSON.stringify({ type: 'update', update: Buffer.from(Y.encodeStateAsUpdate(client, before)).toString('base64') }))
    }
    type('# Chapter\n')
    await settle(1500)
    assert.deepEqual(submitted, [], 'nothing is published while no editor has asked')

    ws.emit('message', JSON.stringify({ type: 'flush' }))
    await settle(1500)
    assert.deepEqual(submitted, ['# Chapter\n'], `a flush publishes the text as it is; room said ${sent.filter(m => !m.includes('"update"') && !m.includes('"sync"')).join(' ')}`)

    type('More.\n')
    await settle(1500)
    assert.equal(submitted.length, 1, 'typing after a flush waits for the next one')
  } finally {
    daemon.closeAll()
    client.destroy()
    rmSync(root, { recursive: true, force: true })
  }
})

// A change accepted from elsewhere (another editor, an agent's commit) merges
// into the room's held text. That merge is not a request to build: the held
// text, merged, stays held until an editor sends flush.
test('held text merged with an accepted change stays held until an editor sends flush', async () => {
  const root = mkdtempSync(join(tmpdir(), 'source-room-resume-'))
  const path = 'chapter.qmd'
  const working = join(root, 'paper', '.source-room', 'working')
  mkdirSync(working, { recursive: true })
  const git = (...args) => execFileSync('git', args, { cwd: working, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@example.invalid')
  git('config', 'user.name', 'test')
  writeFileSync(join(working, path), 'one\ntwo\nthree\nfour\nfive\n')
  git('add', path)
  git('commit', '-q', '-m', 'base')
  let head = git('rev-parse', 'HEAD')
  // The accepted repository: the same objects, its head moved by the test.
  const repository = {
    head: async () => head,
    readManifest: async revision => git('ls-tree', '-r', revision).split('\n').filter(Boolean).map(line => {
      const [meta, file] = line.split('\t')
      const [mode, , sha256] = meta.split(' ')
      return { path: file, mode, sha256 }
    }),
    readBlobBytes: async sha => execFileSync('git', ['cat-file', 'blob', sha], { cwd: working }),
  }
  const submitted = []
  const manager = {
    bindSource() {}, sync: async () => {}, headChanged: async () => ({ ok: true }),
    standOnWorkBranch: async () => ({ ok: true }),
    submitRoomFiles: async (_project, operation) => {
      submitted.push(operation.files[0]?.content.toString())
      return { ok: true, revision: head }
    },
  }
  const daemon = createSourceRoomDaemon({
    projectDir: project => join(root, project),
    readProject: async name => ({ name, mainFile: path }),
    sourceLifecycleStore: async () => ({ gitRepository: async () => repository }),
    readClientSourceManifest: async () => [path],
    gitSyncManagerForProject: () => manager,
    serializedPublication: async (_project, operation) => operation(),
    pushDelayMs: 5,
    log: { info() {}, warn() {}, error() {} },
  })
  const ws = new EventEmitter()
  ws.readyState = 1
  const sent = []
  ws.close = () => {}
  const client = new Y.Doc()
  // The editor's copy follows the room, as a connected browser's does.
  ws.send = data => {
    sent.push(String(data))
    const message = JSON.parse(String(data))
    if (message.update) Y.applyUpdate(client, Buffer.from(message.update, 'base64'), 'room')
  }
  try {
    await daemon.handleSocket('paper', path, ws)
    await settle(200)
    const text = client.getText('source')
    assert.equal(text.toString(), 'one\ntwo\nthree\nfour\nfive\n', `the room opened on the committed text; room said ${sent.map(m => m.slice(0, 80)).join(' ')}`)
    const before = Y.encodeStateVector(client)
    text.insert(0, 'ONE ')
    ws.emit('message', JSON.stringify({ type: 'update', update: Buffer.from(Y.encodeStateAsUpdate(client, before)).toString('base64') }))
    await settle(300)

    // Someone else's change to the last line is accepted.
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: working, input: 'one\ntwo\nthree\nfour\nFIVE\n', encoding: 'utf8' }).trim()
    const tree = execFileSync('git', ['mktree'], { cwd: working, input: `100644 blob ${blob}\t${path}\n`, encoding: 'utf8' }).trim()
    head = git('commit-tree', tree, '-p', head, '-m', 'accepted elsewhere')
    const result = await daemon.applyAcceptedSourceMutation({ project: 'paper', files: [{ path }] })
    assert.ok(result.ok, JSON.stringify(result))
    await settle(1500)
    assert.equal(text.toString(), 'ONE one\ntwo\nthree\nfour\nFIVE\n', 'the accepted change merged into the held text')
    assert.deepEqual(submitted, [], 'the merge sent nothing for a build')

    ws.emit('message', JSON.stringify({ type: 'flush' }))
    await settle(1500)
    assert.deepEqual(submitted, ['ONE one\ntwo\nthree\nfour\nFIVE\n'], 'a flush sends the merged text')
  } finally {
    daemon.closeAll()
    client.destroy()
    rmSync(root, { recursive: true, force: true })
  }
})
