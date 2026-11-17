import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'
import { JSDOM } from 'jsdom'

// Execute the component's actual source-room socket, status handlers and
// chrome-condition effect against tldraw's real ReconnectManager and a fake
// WebSocket. This verifies what the editor publishes across a lost and
// regained connection, not the server's room or the rendered badge.
const dom = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual: true })
Object.assign(globalThis, { window: dom.window, document: dom.window.document })

class FakeSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  static all = []
  readyState = FakeSocket.CONNECTING
  listeners = {}
  sent = []
  constructor(url) { this.url = url; FakeSocket.all.push(this) }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) }
  removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter(l => l !== fn) }
  emit(type, event = {}) { for (const fn of this.listeners[type] || []) fn(event) }
  send(data) { this.sent.push(JSON.parse(data)) }
  close() { this.readyState = FakeSocket.CLOSED }
  open() { this.readyState = FakeSocket.OPEN; this.emit('open') }
  receive(message) { this.emit('message', { data: JSON.stringify(message) }) }
  drop(code) { this.readyState = FakeSocket.CLOSED; this.emit('close', { code, reason: '' }) }
}
globalThis.WebSocket = FakeSocket

const Y = await import('yjs')
const { ReconnectManager } = await import('@tldraw/sync-core')

const source = readFileSync(new URL('../src/shapes/FleetSourceEditorShape.tsx', import.meta.url), 'utf8')
function between(start, end) {
  const from = source.indexOf(start)
  const to = source.indexOf(end, from)
  assert.ok(from >= 0 && to > from, `excerpt ${start}`)
  return source.slice(from, to)
}
const js = code => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
const handlers = between('  const showSourceRoomDisconnected =', '  const queueSecondaryWrite =')
const room = between('        const ydoc = new Y.Doc()', '        roomSocket = socket')
const conditionEffect = between("    if (status !== 'error'", '  }, [sourceErrorConditionId, status, statusText')
const toBase64 = update => Buffer.from(update).toString('base64')

function editor() {
  const shown = { status: 'ready', text: '', connection: '', condition: null }
  const statusRef = { current: 'loading' }
  const bindings = {
    Y, ReconnectManager, WebSocket: FakeSocket, window: dom.window, requestAnimationFrame: fn => fn(),
    file: 'slides.qmd', sourcePath: 'slides.qmd', doc: { projectName: 'copy' }, shape: { props: {} }, cancelled: false,
    sourceSyncPath: () => 'ws://room.invalid/source-sync/copy/slides.qmd',
    base64ToUint8: value => Uint8Array.from(Buffer.from(value, 'base64')), uint8ToBase64: toBase64,
    normalizeFile: name => name, setHeldConflictFile: () => {}, setServerConflictFiles: () => {},
    setConflictHeldTick: () => {},
    loadedSourceRevisionRef: { current: null }, savedTextRef: { current: '' },
    sourceRoomApplyingRemoteRef: { current: false }, sourceRoomRemoteUpdateRef: { current: false },
    sourceRoomDisconnectReasonRef: { current: '' }, sourceRoomReconnectRef: { current: '' },
    sourceRoomSocketRef: { current: null }, sourceWindowRef: { current: { targetLine: 1 } },
    trackedAnchorStatusText: () => 'L1',
    statusRef, writeTimerRef: { current: null }, saveTriggerRef: { current: 'pause' }, saveSeqRef: { current: 0 },
    HELD_WRITE: -1, idleWriteMs: () => 10000, fullSourceRef: { current: '' },
    queueWriteRef: { current: null }, flushWriteRef: { current: null },
    setStatus: value => { shown.status = value; statusRef.current = value },
    setStatusText: value => { shown.text = value },
    setSourceConnectionNotice: value => { shown.connection = value },
  }
  const body = `let roomDoc, roomSocket; ${js(handlers)}; ${js(room)}; roomSocket = socket; sourceRoomSocketRef.current = socket; return { socket, reconnect, initialSync }`
  const api = new Function(...Object.keys(bindings), body)(...Object.values(bindings))
  const effect = new Function('status', 'statusText', 'sourceConnectionNotice', 'sourceErrorConditionId', 'setChromeCondition', 'clearChromeCondition', js(conditionEffect))
  // The component's effect runs after every status change.
  const published = () => {
    shown.condition = null
    effect(shown.status, shown.text, shown.connection, 'source-editor', value => { shown.condition = value }, () => { shown.condition = null })
    return shown
  }
  return { ...api, published }
}

async function until(check, ms = 5000) {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

async function connected() {
  FakeSocket.all.length = 0
  const e = editor()
  await until(() => FakeSocket.all.length === 1)
  const ws = FakeSocket.all[0]
  const ydoc = new Y.Doc()
  ydoc.getText('source').insert(0, 'one\n')
  ws.open()
  ws.receive({ type: 'sync', update: toBase64(Y.encodeStateAsUpdate(ydoc)), sourceRevision: 'r1' })
  await e.initialSync
  return { e, ws, update: toBase64(Y.encodeStateAsUpdate(ydoc)) }
}

test('a closed source socket is a warning that says edits are unsent and when it reconnects', async t => {
  const { e, ws } = await connected()
  t.after(() => e.socket.close())
  ws.drop(1006)
  const shown = e.published()
  assert.equal(shown.condition?.severity, 'warning')
  assert.match(shown.condition.text, /new edits remain in this editor until it reconnects/)
  assert.match(shown.condition.text, /Source socket closed \(1006\) at /)
  assert.match(shown.condition.text, /Next attempt at \d{1,2}:\d{2}:\d{2}/)
  assert.doesNotMatch(shown.condition.text, /Reconnecting\./)
  // The attempt itself is reported as it starts.
  await until(() => FakeSocket.all.length === 2)
  assert.match(e.published().condition?.text, /Attempting now\.$/)
})

test('reconnecting and syncing clears the disconnected status without an edit', async t => {
  const { e, ws, update } = await connected()
  t.after(() => e.socket.close())
  ws.drop(1006)
  await until(() => FakeSocket.all.length === 2)
  const again = FakeSocket.all[1]
  again.open()
  again.receive({ type: 'sync', update, sourceRevision: 'r1' })
  const shown = e.published()
  assert.equal(shown.condition, null, 'no condition once connected again')
  assert.equal(shown.status, 'ready')
})

test('a publish the server refused is still an error', async t => {
  const { e, ws } = await connected()
  t.after(() => e.socket.close())
  ws.receive({ type: 'status', status: 'error', error: 'refused' })
  const shown = e.published()
  assert.equal(shown.condition?.severity, 'error')
  assert.match(shown.condition.text, /Not published — your text is saved here\. refused/)
})

test('reconnection does not erase an existing refused save', async t => {
  const { e, ws, update } = await connected()
  t.after(() => e.socket.close())
  ws.receive({ type: 'status', status: 'error', error: 'refused' })
  ws.drop(1006)
  assert.equal(e.published().condition?.severity, 'error')
  await until(() => FakeSocket.all.length === 2)
  const again = FakeSocket.all[1]
  again.open()
  again.receive({ type: 'sync', update, sourceRevision: 'r1' })
  const shown = e.published()
  assert.equal(shown.connection, '')
  assert.equal(shown.condition?.severity, 'error')
  assert.match(shown.condition.text, /refused/)
})

test('reconnection leaves a held conflict visible', async t => {
  const { e, ws, update } = await connected()
  t.after(() => e.socket.close())
  ws.receive({ type: 'status', status: 'conflict', file: 'slides.qmd' })
  ws.drop(1006)
  assert.equal(e.published().condition?.severity, 'warning')
  await until(() => FakeSocket.all.length === 2)
  const again = FakeSocket.all[1]
  again.open()
  again.receive({ type: 'sync', update, sourceRevision: 'r1', blocked: true })
  const shown = e.published()
  assert.equal(shown.connection, '')
  assert.equal(shown.status, 'dirty')
  assert.match(shown.text, /Held — someone else changed the same lines/)
})
