import test from 'node:test'
import assert from 'node:assert/strict'

// Minimal browser surface the tldraw reconnect manager reads.
class Target {
  constructor() { this.listeners = {} }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) }
  removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter(f => f !== fn) }
  dispatch(type, event = {}) {
    this[`on${type}`]?.(event)
    for (const fn of this.listeners[type] || []) fn(event)
  }
}
globalThis.window ??= Object.assign(new Target(), { location: { search: '', origin: 'https://h.example' } })
globalThis.location ??= globalThis.window.location
globalThis.localStorage ??= { getItem() { return null }, setItem() {}, removeItem() {} }
globalThis.document ??= Object.assign(new Target(), { hidden: false, visibilityState: 'visible' })
const sockets = []
class FakeWS extends Target {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3
  constructor(url) { super(); this.url = url; this.readyState = 0; this.sent = []; sockets.push(this) }
  send(data) {
    if (this.readyState !== FakeWS.OPEN) {
      throw new Error('WebSocket is already in CLOSING or CLOSED state.')
    }
    this.sent.push(data)
  }
  open() { this.readyState = 1; this.dispatch('open') }
  serverClose(code, reason) { this.readyState = 3; this.dispatch('close', { code, reason, wasClean: false }) }
  close(code = 1000, reason = '') { if (this.readyState === 3) return; this.readyState = 3; this.dispatch('close', { code, reason, wasClean: true }) }
}
globalThis.WebSocket = FakeWS

const { canvasSyncUrl, observedSyncConnect } = await import('./canvasSyncSocket.mjs')
const { createSocketTransitionTracker } = await import('./socketTransitions.mjs')

test('the URL is the one useSync builds for `uri`: params appended, reserved names refused', async () => {
  assert.equal(await canvasSyncUrl('wss://h.example/sync/doc-x?token=abc', { sessionId: 'TAB', storeId: 'S1' }),
    'wss://h.example/sync/doc-x?token=abc&sessionId=TAB&storeId=S1')
  assert.equal(await canvasSyncUrl(() => 'https://h.example/sync/r', { sessionId: 'T', storeId: 'S' }), 'https://h.example/sync/r?sessionId=T&storeId=S')
  await assert.rejects(canvasSyncUrl('wss://h/sync?sessionId=x', { sessionId: 'T', storeId: 'S' }), /"sessionId" is a reserved query param name/)
  await assert.rejects(canvasSyncUrl('wss://h/sync?storeId=x', { sessionId: 'T', storeId: 'S' }), /"storeId" is a reserved query param name/)
})

test('native socket transitions are recorded with code and reason; tldraw still handles them and reconnects', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  const rows = []
  const connect = observedSyncConnect('https://h.example/sync/doc-x?token=abc', {
    room: 'doc-x', createTracker: (kind, o) => createSocketTransitionTracker(kind, { ...o, emit: r => rows.push(r) }),
  })
  const adapter = connect({ sessionId: 'TAB', storeId: 'S1' })
  t.after(() => { if (!adapter.isDisposed) adapter.close() })
  await Promise.resolve(); await Promise.resolve(); t.mock.timers.tick(0); await Promise.resolve()
  assert.equal(sockets.length, 1)
  assert.equal(sockets[0].url, 'wss://h.example/sync/doc-x?token=abc&sessionId=TAB&storeId=S1', 'same URL, http->ws as tldraw does')
  sockets[0].open()
  assert.equal(adapter.connectionStatus, 'online', "tldraw's own onopen still ran")
  t.mock.timers.tick(5000)
  sockets[0].serverClose(1012, 'server restart')
  assert.notEqual(adapter.connectionStatus, 'online', "tldraw's own onclose still ran")
  assert.deepEqual(rows.map(r => [r.kind, r.transition, r.room]), [['canvas', 'open', 'doc-x'], ['canvas', 'close', 'doc-x']])
  assert.deepEqual([rows[1].code, rows[1].reason, rows[1].wasClean, rows[1].intentional, rows[1].openForMs, rows[1].codeAvailable],
    [1012, 'server restart', false, false, 5000, true])
  // The reconnect manager is unchanged: it opens a replacement socket on its own schedule.
  for (let i = 0; i < 20 && sockets.length < 2; i++) { t.mock.timers.tick(1000); await Promise.resolve(); await Promise.resolve() }
  assert.equal(sockets.length, 2, 'tldraw reconnected')
  sockets[1].open()
  assert.equal(rows.at(-1).transition, 'open')
  assert.ok(rows.at(-1).closeToNextOpenMs > 0)
  // Disposing the adapter (document unmount) is recorded as intentional.
  adapter.close()
  const last = rows.at(-1)
  assert.deepEqual([last.transition, last.intentional, last.cause], ['close', true, 'adapter-closed'])
})

test('regression: a replaced socket closing late, after its replacement opened, is not a close and starts no outage', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  const rows = []
  const start = sockets.length
  const connect = observedSyncConnect('https://h.example/sync/doc-y', {
    room: 'doc-y', createTracker: (kind, o) => createSocketTransitionTracker(kind, { ...o, emit: r => rows.push(r) }),
  })
  const adapter = connect({ sessionId: 'TAB', storeId: 'S2' })
  t.after(() => { if (!adapter.isDisposed) adapter.close() })
  for (let i = 0; i < 5 && sockets.length === start; i++) { await Promise.resolve(); t.mock.timers.tick(0) }
  const old = sockets[start]
  old.open()
  // tldraw may hand the adapter a new socket while the old one is still CLOSING.
  old.readyState = 2
  const replacement = new FakeWS(old.url)
  adapter._setNewSocket(replacement)
  t.mock.timers.tick(1000)
  replacement.open()
  t.mock.timers.tick(1000)
  // The old socket's close event arrives only now.
  old.readyState = 3
  old.dispatch('close', { code: 1006, reason: '', wasClean: false })
  const afterReplacementOpen = rows.slice(rows.findLastIndex(r => r.transition === 'open'))
  assert.deepEqual(afterReplacementOpen.map(r => r.transition), ['open'],
    `a superseded socket's late close must not be recorded as this connection closing: ${JSON.stringify(rows.map(r => [r.transition, r.code]))}`)
  // The live connection is still measured correctly when IT closes.
  t.mock.timers.tick(3000)
  replacement.serverClose(1001, 'going away')
  const close = rows.at(-1)
  assert.deepEqual([close.transition, close.code, close.openForMs, close.closesInOutage], ['close', 1001, 4000, 1])
})

test('regression: sendMessage does not call _ws.send while socket is CLOSING or CLOSED before onclose fires', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  const start = sockets.length
  const connect = observedSyncConnect('https://h.example/sync/doc-z', {
    room: 'doc-z', createTracker: (kind, o) => createSocketTransitionTracker(kind, { ...o, emit() {} }),
  })
  const adapter = connect({ sessionId: 'TAB', storeId: 'S3' })
  t.after(() => { if (!adapter.isDisposed) adapter.close() })
  for (let i = 0; i < 5 && sockets.length === start; i++) { await Promise.resolve(); t.mock.timers.tick(0) }
  const ws = sockets[start]
  ws.open()
  assert.equal(adapter.connectionStatus, 'online')

  adapter.sendMessage({ type: 'ping' })
  assert.equal(ws.sent.length, 1, 'OPEN socket sends messages normally')

  // Browser transitions native WebSocket to CLOSING (2) or CLOSED (3) before
  // dispatching the close event that updates adapter.connectionStatus.
  ws.readyState = FakeWS.CLOSING
  assert.equal(adapter.connectionStatus, 'online')
  assert.doesNotThrow(() => adapter.sendMessage({ type: 'ping' }))
  assert.equal(ws.sent.length, 1, 'CLOSING socket does not call _ws.send')

  ws.readyState = FakeWS.CLOSED
  assert.doesNotThrow(() => adapter.sendMessage({ type: 'ping' }))
  assert.equal(ws.sent.length, 1, 'CLOSED socket does not call _ws.send')
})
