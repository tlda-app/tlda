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
