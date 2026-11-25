import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { createFleetOperationEnvelope } from '../shared/fleet-operation-transport.mjs'

// Exercise the browser transport itself, with only its UI/config boundaries
// replaced. No deck DOM or preference writer is substituted for UI proof.
const module = source => ({ format: 'module', source, shortCircuit: true })
registerHooks({ load(url, context, next) {
  if (url.endsWith('/src/activeConfig.ts')) return module("export const DATABASE_HTTP='https://example.test', DATABASE_WS='wss://example.test'")
  if (url.endsWith('/src/logger.ts')) return module('export const log = { error: (...args) => globalThis.__depthReplayErrors?.push(args), metric() {} }')
  if (url.endsWith('/src/perf-probe.ts')) return module('export const probe = () => {}')
  if (url.endsWith('/src/appShellFreshness.ts')) return module('export const checkAppShellFreshness = async () => {}')
  if (url.endsWith('/src/chrome/conditions.ts')) return module('export const clearChromeCondition = () => {}, setChromeCondition = () => {}')
  if (url.endsWith('/src/fleet/fleet-data.ts')) return module(`export const ${[
    'oldestBufferedEventCursor', 'requestEarlierBufferedChatHistory', 'noteRenameFilterRewrite', 'removeFleetEvent', 'removeFleetAgents',
    'replaceFleetAgents', 'replaceFleetEvents', 'setFleetEventBufferPinned', 'upsertFleetAgents',
    'upsertFleetEvent', 'upsertFleetEvents', 'upsertFleetEventsForBuffer', 'upsertLocalEventIntoBuffer',
    'applyFilterEvents', 'patchFleetEventInStores',
  ].map(name => `${name} = () => {}`).join(', ')}`)
  return next(url, context)
} })

const user = 'fleet:depth-test'
const key = 'tlda:fleet-transport:https://example.test'
const value = { 'real-deck.qmd': { global: { depth: 2 }, slides: {} } }
const turn = () => new Promise(resolve => setImmediate(resolve))

function pendingDepth(id, owner = user) {
  const envelope = createFleetOperationEnvelope({ operation: 'prefs-set', mode: 'durable', operationId: id, sender: owner })
  return { operationId: id, operation: 'prefs-set', payload: { user: owner, key: 'deck-display-depths', value }, envelope }
}

async function setup(t, { storedName = 'depth-test', rows = [pendingDepth('retained-human-choice')] } = {}) {
  const storage = new Map([[key, JSON.stringify(rows)]])
  if (storedName) storage.set('tlda-identity', storedName)
  const localStorage = { getItem: name => storage.get(name) ?? null, setItem: (name, value) => storage.set(name, value) }
  const timers = new Set()
  const nativeInterval = globalThis.setInterval
  const nativeTimeout = globalThis.setTimeout
  const intervals = (...args) => { const timer = nativeInterval(...args); timers.add(timer); return timer }
  const timeouts = (...args) => { const timer = nativeTimeout(...args); timers.add(timer); return timer }
  const sockets = []
  class Socket {
    readyState = 0
    sent = []
    constructor() { sockets.push(this) }
    send(raw) {
      const frame = JSON.parse(raw)
      this.sent.push(frame)
      if (frame.type === this.failType) throw new Error('socket closed during send')
    }
    open() { this.readyState = 1; this.onopen() }
    reply(frame, result) { this.onmessage({ data: JSON.stringify({ id: frame.id, result }) }) }
    reject(frame, error) { this.onmessage({ data: JSON.stringify({ id: frame.id, error }) }) }
  }
  const originals = new Map()
  const errors = []
  for (const [name, replacement] of Object.entries({
    __depthReplayErrors: errors,
    localStorage, sessionStorage: { removeItem() {}, setItem() {} },
    window: Object.assign(new EventTarget(), { location: { search: '' }, clearTimeout, setTimeout: timeouts }),
    location: { search: '' },
    WebSocket: Socket, setInterval: intervals, setTimeout: timeouts,
  })) {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, { value: replacement, writable: true, configurable: true })
  }
  const fleet = await import(`../src/fleet/fleet-data.mjs?depth-replay=${crypto.randomUUID()}`)
  // The real identity subscriber hydrates preferences at this boundary. Retain
  // that ordering here rather than just asserting that a frame was sent.
  fleet.subscribe('identity', null, event => {
    if (event.id) void fleet.fleetEphemeral('prefs-get-all', { user: event.id })
  })
  t.after(async () => {
    // Settle request timers even when the red counterfactual aborts early.
    const settled = new Set()
    for (let i = 0; i < 4; i++) {
      for (const socket of sockets) for (const frame of socket.sent) {
        if (settled.has(frame)) continue
        settled.add(frame)
        socket.reply(frame, frame.type === 'login' ? { id: user, name: 'depth-test' } : {})
      }
      await turn()
    }
    for (const timer of timers) { clearInterval(timer); clearTimeout(timer) }
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else delete globalThis[name]
    }
  })
  fleet.connect()
  const socket = sockets[0]
  socket.open()
  await turn()
  return { fleet, socket, sockets, storage, errors }
}

test('reload replays the retained depth choice after human login, before preference hydration', async t => {
  const { socket, storage } = await setup(t)
  const login = socket.sent.find(frame => frame.type === 'login')
  assert.ok(login, 'the normal stored-identity login is sent')
  assert.equal(socket.sent.some(frame => frame.type === 'prefs-set'), false, 'pending depth must not reach the human-only guard before login')
  socket.reply(login, { id: user, name: 'depth-test' })
  await turn()
  const save = socket.sent.find(frame => frame.type === 'prefs-set')
  assert.ok(save, 'the pending human choice is replayed after login completes')
  assert.equal(save.operation_id, 'retained-human-choice', 'replay retains the durable operation identity')
  assert.deepEqual(save.value, value)
  assert.equal(socket.sent.some(frame => frame.type === 'prefs-get-all'), false, 'hydration waits for the save response')
  assert.equal(JSON.parse(storage.get(key)).some(row => row.operationId === save.operation_id), true, 'sending alone does not discard the intent')
  socket.reply(save, { ok: true })
  await turn()
  assert.equal(socket.sent.some(frame => frame.type === 'prefs-get-all'), true)
  assert.deepEqual(JSON.parse(storage.get(key)), [])
})

test('a new human registration also replays only that human’s pending depth', async t => {
  const own = pendingDepth('own-choice')
  const other = pendingDepth('another-human-choice', 'fleet:someone-else')
  const { fleet, socket, storage } = await setup(t, { storedName: null, rows: [other, own] })
  assert.equal(socket.sent.some(frame => frame.type === 'prefs-set'), false)
  const registration = fleet.registerHuman('depth-test')
  const register = socket.sent.find(frame => frame.type === 'register')
  socket.reply(register, { agent: { id: user } })
  await turn()
  const saves = socket.sent.filter(frame => frame.type === 'prefs-set')
  assert.equal(saves.length, 1)
  assert.equal(saves[0].operation_id, own.operationId)
  socket.reply(saves[0], { ok: true })
  await registration
  assert.deepEqual(JSON.parse(storage.get(key)).map(row => row.operationId), [other.operationId], 'another human’s choice remains pending')
})

test('a rejected login preserves pending depth without sending or hydrating it', async t => {
  const { socket, storage } = await setup(t)
  const login = socket.sent.find(frame => frame.type === 'login')
  socket.reject(login, 'identity temporarily unavailable')
  await turn()
  assert.equal(socket.sent.some(frame => frame.type === 'prefs-set'), false)
  assert.equal(socket.sent.some(frame => frame.type === 'prefs-get-all'), false)
  assert.deepEqual(JSON.parse(storage.get(key)).map(row => row.operationId), ['retained-human-choice'])
})

test('an old terminal rejection is reported without blocking a later explicit choice', async t => {
  const { socket, storage, errors } = await setup(t, { rows: [pendingDepth('rejected-choice'), pendingDepth('later-choice')] })
  socket.reply(socket.sent.find(frame => frame.type === 'login'), { id: user, name: 'depth-test' })
  await turn()
  const rejected = socket.sent.find(frame => frame.type === 'prefs-set')
  assert.equal(rejected.operation_id, 'rejected-choice')
  socket.reject(rejected, 'Deck display depth can only be changed by that human in the app')
  await turn()
  const later = socket.sent.filter(frame => frame.type === 'prefs-set')[1]
  assert.ok(later, 'a terminal error must not poison all later pending choices')
  assert.equal(later.operation_id, 'later-choice')
  assert.deepEqual(JSON.parse(storage.get(key)).map(row => row.operationId), ['later-choice'])
  assert.ok(errors.some(([, message, detail]) => message === 'pending deck depth save rejected'
    && detail.operation_id === 'rejected-choice' && detail.error.includes('only be changed by that human')))
  assert.equal(socket.sent.some(frame => frame.type === 'prefs-get-all'), false)
  socket.reply(later, { ok: true })
  await turn()
  assert.deepEqual(JSON.parse(storage.get(key)), [])
})

test('reconnect requires a fresh completed login even when the client remembers its human', async t => {
  const { fleet, socket, sockets, storage } = await setup(t, { rows: [] })
  socket.reply(socket.sent.find(frame => frame.type === 'login'), { id: user, name: 'depth-test' })
  await turn()
  assert.equal(fleet.getHumanId(), user)
  void fleet.fleetDurable('prefs-set', { user, key: 'deck-display-depths', value })
  const original = socket.sent.find(frame => frame.type === 'prefs-set')
  assert.ok(original)
  socket.readyState = 3
  socket.onclose({ code: 1006 })
  fleet.connect()
  const replacement = sockets[1]
  replacement.open()
  await turn()
  assert.equal(replacement.sent.some(frame => frame.type === 'prefs-set'), false)
  replacement.reply(replacement.sent.find(frame => frame.type === 'login'), { id: user, name: 'depth-test' })
  await turn()
  const replay = replacement.sent.find(frame => frame.type === 'prefs-set')
  assert.equal(replay.operation_id, original.operation_id)
  assert.deepEqual(replay.value, value)
  replacement.reply(replay, { ok: true })
  await turn()
  assert.deepEqual(JSON.parse(storage.get(key)), [])
})

test('transport loss retains an unacknowledged depth choice for another connection', async t => {
  const { socket, storage, errors } = await setup(t)
  socket.failType = 'prefs-set'
  socket.reply(socket.sent.find(frame => frame.type === 'login'), { id: user, name: 'depth-test' })
  await turn()
  assert.equal(socket.sent.filter(frame => frame.type === 'prefs-set').length, 1)
  assert.deepEqual(JSON.parse(storage.get(key)).map(row => row.operationId), ['retained-human-choice'])
  assert.equal(errors.some(([, message]) => message === 'pending deck depth save rejected'), false, 'transport loss is not a terminal server rejection')
})

test('an unrelated pending preference does not delay a completed human login', async t => {
  const envelope = createFleetOperationEnvelope({ operation: 'prefs-set', mode: 'durable', operationId: 'pending-unrelated-preference', sender: user })
  const row = { operationId: envelope.operation_id, operation: 'prefs-set', envelope, payload: { user, key: 'voice-backend', value: '' } }
  const { fleet, socket, storage } = await setup(t, { rows: [row] })
  assert.ok(socket.sent.find(frame => frame.operation_id === row.operationId), 'non-depth replay retains its socket-open timing')
  socket.reply(socket.sent.find(frame => frame.type === 'login'), { id: user, name: 'depth-test' })
  await turn()
  assert.equal(fleet.getHumanId(), user, 'login must not wait for an unrelated pending operation')
  assert.equal(socket.sent.some(frame => frame.type === 'prefs-get-all'), true)
  assert.equal(JSON.parse(storage.get(key)).some(item => item.operationId === row.operationId), true, 'the unrelated intent remains pending until acknowledged')
})

for (const timing of ['during-disconnect', 'before-replacement-login-response']) {
  test(`a new depth choice ${timing} waits for the matching human login`, async t => {
    const { fleet, socket, sockets, storage } = await setup(t, { rows: [] })
    socket.reply(socket.sent.find(frame => frame.type === 'login'), { id: user, name: 'depth-test' })
    await turn()
    socket.readyState = 3
    socket.onclose({ code: 1006 })
    let save
    if (timing === 'during-disconnect') save = fleet.fleetDurable('prefs-set', { user, key: 'deck-display-depths', value })
    fleet.connect()
    const replacement = sockets[1]
    replacement.open()
    if (timing === 'before-replacement-login-response') save = fleet.fleetDurable('prefs-set', { user, key: 'deck-display-depths', value })
    await turn()
    const retained = JSON.parse(storage.get(key)).find(row => row.operation === 'prefs-set')
    assert.ok(retained, 'the new explicit choice is durably retained')
    assert.equal(replacement.sent.some(frame => frame.type === 'prefs-set'), false, 'socket open alone must not release the direct depth send')
    assert.equal((await save).queued, true, 'the caller receives a queue receipt, not an acknowledgement of a completed save')
    replacement.reply(replacement.sent.find(frame => frame.type === 'login'), { id: user, name: 'depth-test' })
    await turn()
    const replay = replacement.sent.find(frame => frame.type === 'prefs-set')
    assert.ok(replay, 'the choice is replayed after the replacement login response')
    assert.equal(replay.operation_id, retained.operationId)
    assert.deepEqual(replay.value, value)
    replacement.reply(replay, { ok: true })
    await turn()
    assert.deepEqual(JSON.parse(storage.get(key)), [])
    assert.equal(replacement.sent.some(frame => frame.type === 'prefs-get-all'), true)
  })
}
