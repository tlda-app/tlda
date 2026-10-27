import assert from 'node:assert/strict'
import test from 'node:test'

// What kept React committing about twice a second with nothing happening:
// an overlay's clock that never stopped, agents notifications for unchanged
// totals, and agent rows re-rendering on every agents update.

test('the sync overlay clock runs only while the sync is unresolved', async () => {
  const { syncBlockClockRuns, syncBlockView } = await import('../src/syncBlockState')
  for (const status of ['synced-remote', 'error']) {
    assert.equal(syncBlockClockRuns(status), false, `no clock when ${status}`)
    assert.equal(syncBlockView(status, 600_000), null, `${status} shows nothing at any elapsed time, so the clock is not needed`)
  }
  for (const status of ['loading', 'synced-local', 'offline']) assert.equal(syncBlockClockRuns(status), true, `the clock runs while ${status}`)
})

test('unchanged agent totals are the same totals', async () => {
  const { sameAgentTotals } = await import('../src/fleet/agent-totals.mjs')
  assert.equal(sameAgentTotals({ awake: 3, hibernating: 9, total: 12 }, { awake: 3, hibernating: 9, total: 12 }), true)
  assert.equal(sameAgentTotals({ awake: 3, hibernating: 9, total: 12 }, { awake: 4, hibernating: 8, total: 12 }), false)
  assert.equal(sameAgentTotals({ awake: 3, total: 3 }, { awake: 3, hibernating: 0, total: 3 }), false, 'a key appearing is a change')
})

test('an agent row re-renders only when its own inputs change', async () => {
  const { sameListItemProps } = await import('../src/shapes/fleet-agent-list-item')
  const task = { id: 't1' }
  const onCycle = () => {}
  const startDrag = () => {}
  const base = { agent: { id: 'fleet:a' }, capability: null, spawnModels: {}, tasks: [task], contextPct: 40, expanded: false, childCount: 0, childrenFolded: false, knownProjects: [], clock: 1, onCycle, startDrag }
  assert.equal(sameListItemProps(base, { ...base, tasks: [task] }), true, 'a fresh task array of the same tasks is the same')
  assert.equal(sameListItemProps(base, { ...base, agent: { id: 'fleet:a' } }), false, 'a new agent object is a change')
  assert.equal(sameListItemProps(base, { ...base, clock: 2 }), false, 'the row clock ticking is a change')
  assert.equal(sameListItemProps(base, { ...base, tasks: [] }), false)
  assert.equal(sameListItemProps(base, { ...base, expanded: true }), false)
})

test('lists are the same when they hold the same objects in order', async () => {
  const { sameEntries } = await import('../src/fleet/same-entries')
  const a = { id: 'fleet:a' }, b = { id: 'fleet:b' }
  assert.equal(sameEntries([a, b], [a, b]), true, 'a fresh array of the same objects')
  assert.equal(sameEntries([a, b], [b, a]), false, 'order matters')
  assert.equal(sameEntries([a, b], [a, { id: 'fleet:b' }]), false, 'a replaced object is a change')
  assert.equal(sameEntries([], []), true)
  assert.equal(sameEntries(null, []), false)
})

test("a daemon going down re-renders its agents' rows at once, showing the outage", async () => {
  const { applyDaemonCapabilities, clearDaemonCapabilities, daemonCapabilityFor } = await import('../src/fleet/daemon-capabilities.mjs')
  const { toFleetAgentDirectoryRow } = await import('../src/shapes/FleetAgentDirectoryModel')
  const { sameListItemProps } = await import('../src/shapes/fleet-agent-list-item')
  clearDaemonCapabilities()
  // The agent row is not replaced when its daemon drops; only the map changes.
  const agent = { id: 'fleet:a', friendly_name: 'a', route_daemon_key: 'mini:testing', last_seen: new Date().toISOString(), metadata: { activityHealth: { state: 'ok', boundary: 'watch-attached', ts: new Date().toISOString() } } }
  // Everything but the daemon entry is the same, as it is across a daemon flip.
  const same = { spawnModels: {}, tasks: [], knownProjects: [] as string[] }
  const props = (capability: unknown) => ({ agent, capability, ...same, contextPct: undefined, expanded: false, childCount: 0, childrenFolded: false, clock: 1, onCycle: null, startDrag: null })
  assert.equal(sameListItemProps(props(null), props(null)), true, 'control: with the same entry the row is skipped')
  applyDaemonCapabilities({ snapshot: true, entries: { 'mini:testing': { terminalInputAllowed: true, transport: { state: 'ok', boundary: 'transport-connected', ts: new Date().toISOString() } } } })
  const up = daemonCapabilityFor(agent)
  assert.equal(toFleetAgentDirectoryRow(agent).activityHealth, '')
  applyDaemonCapabilities({ snapshot: false, entries: { 'mini:testing': { terminalInputAllowed: false, transport: { state: 'unavailable', boundary: 'transport-disconnected', ts: new Date().toISOString(), lastConnectedAt: new Date(Date.now() - 30_000).toISOString() } } } })
  const down = daemonCapabilityFor(agent)
  assert.equal(sameListItemProps(props(up), props(down)), false, 'the row re-renders though its agent object did not change')
  assert.match(toFleetAgentDirectoryRow(agent).activityHealth, /activity unavailable/, 'and the re-rendered row shows the outage')
  clearDaemonCapabilities()
})

test("an agents update elsewhere in the fleet leaves a row's agent the same object", async () => {
  const { sortableAgent } = await import('../src/shapes/fleet-agent-list-item')
  const cache = new WeakMap()
  const row = { id: 'fleet:a', last_active: '2026-10-26T19:00:00Z' }
  const first = sortableAgent(cache, row, 1, 'now', 100)
  assert.equal(sortableAgent(cache, row, 1, 'now', 100), first, 'same row object, same bucket: the same copy, so the row memo holds')
  assert.notEqual(sortableAgent(cache, row, 1, '1m', 200), first, 'its bucket ticking over is a change')
  const replaced = { ...row }
  assert.notEqual(sortableAgent(cache, replaced, 1, '1m', 200), sortableAgent(cache, row, 1, '1m', 200), 'a replaced row object is a change')
})
