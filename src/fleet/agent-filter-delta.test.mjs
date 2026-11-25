import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

// Exercise the actual WS intake and subscriber payload. Replace only browser
// config/UI stores, as the existing deck-depth transport test does.
const module = source => ({ format: 'module', source, shortCircuit: true })
registerHooks({ load(url, context, next) {
  if (url.endsWith('/src/activeConfig.ts')) return module("export const DATABASE_HTTP='https://example.test', DATABASE_WS='wss://example.test'")
  if (url.endsWith('/src/logger.ts')) return module('export const log = { error() {}, metric() {} }')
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

test('actual WS delta exposes unheld hibernating rows; lookup hydration remains distinct and removals propagate', async t => {
  const timers = []
  const realTimeout = globalThis.setTimeout
  const realInterval = globalThis.setInterval
  const sockets = []
  const row = { id: 'fleet:hibernating-match', friendly_name: 'hibernating-match', metadata: { model: 'gpt-6' },
    runtime_status: { kind: 'ai', status: 'hibernating' }, last_active: '2026-11-15T12:00:00Z' }
  class Socket {
    readyState = 0
    constructor() { sockets.push(this) }
    send() {}
    emit(data) { this.onmessage({ data: JSON.stringify({ event: 'agents-delta', data }) }) }
  }
  const storage = { getItem: () => null, setItem() {}, removeItem() {} }
  const originals = new Map()
  for (const [name, value] of Object.entries({
    localStorage: storage, sessionStorage: storage,
    window: { location: { search: '' }, clearTimeout, setTimeout: realTimeout, addEventListener() {}, removeEventListener() {} }, location: { search: '' }, WebSocket: Socket,
    setTimeout: (...args) => { const timer = realTimeout(...args); timers.push(timer); return timer },
    setInterval: (...args) => { const timer = realInterval(...args); timers.push(timer); return timer },
    fetch: async () => ({ ok: true, json: async () => ({ agents: [row] }) }),
  })) {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
  }
  t.after(() => {
    for (const timer of timers) { clearTimeout(timer); clearInterval(timer) }
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else delete globalThis[name]
    }
  })
  const fleet = await import(`./fleet-data.mjs?agent-filter-delta=${crypto.randomUUID()}`)
  const notifications = []
  fleet.subscribe('agents', null, event => notifications.push(event))
  fleet.connect()
  sockets[0].emit({ changed: [row], removed: [] })
  assert.equal(fleet.getAgents().some(agent => agent.id === row.id), false, 'normal holding policy still excludes unheld hibernating rows')
  assert.deepEqual(notifications.at(-1).changed, [row], 'filter sees raw delta before holding discards it')
  assert.deepEqual(notifications.at(-1).removed, [])
  assert.ok(Array.isArray(notifications.at(-1).agents), 'old subscriber contract remains')
  fleet.ensureFleetAgentsHeld([row.id])
  await new Promise(resolve => realTimeout(resolve, 100))
  assert.equal(fleet.getAgents().some(agent => agent.id === row.id), true)
  assert.equal(Object.hasOwn(notifications.at(-1), 'changed'), false, 'lookup hydration is not a membership invalidation')
  sockets[0].emit({ changed: [], removed: [row.id] })
  assert.deepEqual(notifications.at(-1).removed, [row.id])
  assert.equal(fleet.getAgents().some(agent => agent.id === row.id), false)
})
