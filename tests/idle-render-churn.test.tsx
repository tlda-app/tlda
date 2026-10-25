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
  const base = { agent: { id: 'fleet:a' }, spawnModels: {}, tasks: [task], contextPct: 40, expanded: false, childCount: 0, childrenFolded: false, knownProjects: [], clock: 1, onCycle, startDrag }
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
