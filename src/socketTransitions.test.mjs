import test from 'node:test'
import assert from 'node:assert/strict'
import { createSocketTransitionTracker, setSocketTransitionContext } from './socketTransitions.mjs'

function clock(start = 1_000_000) {
  let t = start
  return { now: () => t, advance: ms => { t += ms } }
}

function tracker(kind, c, rows = []) {
  return { rows, t: createSocketTransitionTracker(kind, { now: c.now, emit: r => rows.push(r) }) }
}

test('repeated closes: the outage is measured from its FIRST close to the next open', () => {
  const c = clock()
  const { t, rows } = tracker('fleet', c)
  t.opened(); c.advance(5000)
  t.closed({ code: 1006, wasClean: false }); c.advance(2000)
  t.closed({ code: 1006, wasClean: false }); c.advance(6000) // a failed reconnect attempt
  const open = t.opened()
  assert.equal(rows[1].openForMs, 5000)
  assert.equal(rows[2].openForMs, null, 'a close with no open in between has no open duration')
  assert.equal(rows[2].closesInOutage, 2)
  assert.equal(open.closeToNextOpenMs, 8000, 'not 6000: the second close does not restart the clock')
  assert.equal(open.closesInOutage, 2)
  assert.deepEqual(rows.map(r => r.seq), [1, 2, 3, 4])
  assert.equal(rows[0].firstOpen, true)
  assert.equal(open.firstOpen, false)
})

test('intentional closure is recorded as such and marks the outage it begins', () => {
  const c = clock()
  const { t } = tracker('voice-bridge', c)
  t.opened(); c.advance(1000)
  const stop = t.closed({ intentional: true, cause: 'voice-stopped', codeAvailable: false })
  assert.deepEqual([stop.intentional, stop.cause, stop.codeAvailable, stop.code], [true, 'voice-stopped', false, null])
  c.advance(30_000)
  assert.equal(t.opened().afterIntentional, true)
  c.advance(1000)
  t.closed({ code: 1011 }); c.advance(500)
  assert.equal(t.opened().afterIntentional, false, 'a later server close is not inherited as intentional')
})

test('socket kinds are tracked independently', () => {
  const c = clock()
  const fleet = tracker('fleet', c)
  const voice = tracker('voice-bridge', c)
  fleet.t.opened(); voice.t.opened(); c.advance(100)
  fleet.t.closed({ code: 1006 }); c.advance(400)
  const voiceClose = voice.t.closed({ code: 1000, wasClean: true })
  assert.equal(voiceClose.seq, 2)
  assert.equal(voiceClose.closesInOutage, 1, 'the fleet outage does not leak into the voice socket')
  c.advance(100)
  assert.equal(fleet.t.opened().closeToNextOpenMs, 500)
  assert.equal(voice.t.opened().closeToNextOpenMs, 100)
  assert.deepEqual([...new Set(fleet.rows.map(r => r.kind))], ['fleet'])
})

test('context is injected and its failures leave nulls; emit failures never reach the socket owner', () => {
  const c = clock()
  setSocketTransitionContext(() => ({ sessionId: 's1', viewer: { id: 'fleet:skip' }, automated: false, loadedSha: 'a'.repeat(40) }))
  const { t } = tracker('fleet', c)
  const r = t.opened()
  assert.deepEqual([r.sessionId, r.viewer.id, r.automated, r.loadedSha.length, typeof r.tabId], ['s1', 'fleet:skip', false, 40, 'string'])
  setSocketTransitionContext(() => { throw new Error('identity not ready') })
  assert.deepEqual([t.closed().sessionId, t.closed().viewer], [null, null])
  setSocketTransitionContext(null)
  const throwing = createSocketTransitionTracker('fleet', { emit: () => { throw new Error('logger down') } })
  assert.doesNotThrow(() => { throwing.opened(); throwing.closed({ code: 1006 }) })
})

test('fleet socket: real connect() records opens and closes with code and watchdog cause, and still reconnects', async t => {
  // A served page has its config injected; this is the minimum the module reads.
  globalThis.__TLDA_CONFIG__ = { name: 'test', database: { http: 'https://example.test', ws: 'wss://example.test' }, store: { http: 'https://example.test', ws: 'wss://example.test' }, licenseKey: '', pages: 'store', basePath: '/' }
  globalThis.location ??= new URL('https://example.test/')
  globalThis.localStorage ??= { getItem() { return null }, setItem() {}, removeItem() {} }
  globalThis.sessionStorage ??= globalThis.localStorage
  globalThis.window ??= globalThis
  globalThis.addEventListener ??= () => {}
  globalThis.removeEventListener ??= () => {}
  globalThis.document ??= { visibilityState: 'visible', addEventListener() {}, removeEventListener() {}, hasFocus: () => true }
  const sockets = []
  class FakeWS {
    constructor(url) { this.url = url; this.readyState = 0; sockets.push(this) }
    send() {}
    // As in a browser: close() on a socket fires its onclose.
    close() { this.readyState = 3; this.onclose?.({ code: 1005, reason: '', wasClean: true }) }
  }
  const previousWebSocket = globalThis.WebSocket
  globalThis.WebSocket = FakeWS
  t.after(() => { globalThis.WebSocket = previousWebSocket })
  const { log } = await import('./logger.ts')
  const rows = []
  const metric = log.metric
  log.metric = (ns, msg, data) => { if (ns === 'socket-transition') rows.push(data) }
  t.after(() => { log.metric = metric })
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  const fleet = await import('./fleet/fleet-data.mjs')

  fleet.connect()
  sockets[0].readyState = 1
  sockets[0].onopen()
  t.mock.timers.tick(2000)
  sockets[0].readyState = 3
  sockets[0].onclose({ code: 1006, reason: 'server restart', wasClean: false })
  assert.deepEqual(rows.map(r => [r.kind, r.transition]), [['fleet', 'open'], ['fleet', 'close']])
  assert.deepEqual([rows[1].code, rows[1].reason, rows[1].wasClean, rows[1].cause, rows[1].openForMs], [1006, 'server restart', false, null, 2000])

  // Reconnection behaviour is unchanged: the existing backoff opens a new socket.
  t.mock.timers.tick(1000)
  assert.equal(sockets.length, 2, 'the reconnect still fires after its existing 1 s backoff')
  // The new socket never opens: the existing connect watchdog closes it, and the
  // close record names that cause.
  t.mock.timers.tick(60_000)
  const watchdog = rows.find(r => r.transition === 'close' && r.cause === 'connect-watchdog')
  assert.ok(watchdog, `expected a connect-watchdog close, got ${JSON.stringify(rows.map(r => [r.transition, r.cause]))}`)
  assert.equal(watchdog.closesInOutage, 2)
  const next = sockets.at(-1)
  t.mock.timers.tick(30_000)
  const reopened = sockets.at(-1)
  reopened.readyState = 1
  reopened.onopen()
  const open = rows.at(-1)
  assert.equal(open.transition, 'open')
  assert.ok(open.closeToNextOpenMs >= 61_000, 'measured from the first close of the outage')
  assert.ok(next)
})
