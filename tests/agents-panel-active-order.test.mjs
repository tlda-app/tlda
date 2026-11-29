// The Agents panel's Active order is the timestamp its recency label shows, so
// an update that changes no agent's activity moves no row.
//
// Runs the panel's own `sortedAgents` computation, sliced from the component
// source (the way thread-task.test.mjs runs the server's search dispatch), so the
// same test reads the previous computation too. That one keyed rows on when they
// entered their displayed bucket, stamped with the client clock at recompute, and
// rebucketed everyone on whatever update came next.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import test from 'node:test'

registerHooks({ load(url, context, next) {
  return url.endsWith('.css') ? { format: 'module', shortCircuit: true, source: '' } : next(url, context)
} })

const { orderFleetAgentDirectory } = await import('../src/shapes/FleetAgentDirectoryModel.ts')
const { fleetAgentCategory, formatFleetAgentRelativeTime } = await import('../src/shapes/FleetAgentDirectoryModel.ts')
const { sortableAgent } = await import('../src/shapes/fleet-agent-list-item.ts')

const SOURCE = process.env.AGENTS_PANEL_SOURCE || new URL('../src/shapes/FleetAgentsShape.tsx', import.meta.url)

function panelOrder() {
  const source = readFileSync(SOURCE, 'utf8')
  const start = source.indexOf('const sortedAgents = useMemo(() => {')
  const end = source.indexOf('\n  }, [directoryContext, view', start)
  assert.ok(start > 0 && end > start, 'the panel computes its sorted rows in one memo')
  const params = ['directoryContext', 'view', 'orderKeys', 'tasks', 'contextPercent', 'getTasksForAgent',
    'sortableRef', 'bandStateRef', 'formatFleetAgentRelativeTime', 'sortableAgent', 'orderFleetAgentDirectory', 'fleetAgentCategory']
  // Type-stripped as a whole function, since a bare body's return is not a program.
  const fn = stripTypeScriptTypes(`function sortedAgents(${params.join(', ')}) {${source.slice(source.indexOf('{', start) + 1, end)}\n}`)
  const compute = new Function(`${fn}\nreturn sortedAgents`)()
  // The refs persist across recomputes, as the component's do.
  const sortableRef = { current: new WeakMap() }
  const bandStateRef = { current: new Map() }
  const orderKeys = { names: new Map(), models: new Map(), modelCatalog: new Map(), projects: new Map() }
  return agents => compute({ agents }, { sort: 'active', asc: false }, orderKeys, [], new Map(), () => [],
    sortableRef, bandStateRef, formatFleetAgentRelativeTime, sortableAgent, orderFleetAgentDirectory, fleetAgentCategory).map(a => a.id)
}

test('rows sort by the activity their recency label shows, and a background-only update moves none', () => {
  const realNow = Date.now
  const T = Date.parse('2026-11-29T12:00:00Z')
  let clock = T
  Date.now = () => clock
  try {
    const order = panelOrder()
    const iso = ms => new Date(ms).toISOString()
    const c = { id: 'fleet:c', friendly_name: 'c', last_active: iso(T - 10_000) }
    const dOld = { id: 'fleet:d', friendly_name: 'd', last_active: iso(T - 600_000) }
    assert.deepEqual(order([c, dOld]), ['fleet:c', 'fleet:d'])

    // D's real activity arrives: 30 s ago, older than C's. Both labels read "now",
    // and the row with the later activity is above.
    const d = { ...dOld, last_active: iso(T - 30_000) }
    const afterActivity = order([c, d])

    // 55 s later an update arrives that changes neither agent (a third agent's
    // context, say): the agents array is new, C and D are not.
    clock = T + 55_000
    const other = { id: 'fleet:e', friendly_name: 'e', last_active: iso(T - 3_600_000 * 5) }
    assert.deepEqual(order([c, d, other]).filter(id => id !== 'fleet:e'), afterActivity, 'a background-only update moves no row')
    assert.deepEqual(afterActivity, ['fleet:c', 'fleet:d'], 'the label\'s timestamp decides, not when the row was recomputed')
  } finally {
    Date.now = realNow
  }
})

test('equal activity times fall to the id, so the order is total', () => {
  const order = panelOrder()
  const at = new Date(Date.now() - 5_000).toISOString()
  const rows = ['fleet:b', 'fleet:a', 'fleet:c'].map(id => ({ id, friendly_name: id, last_active: at }))
  assert.deepEqual(order(rows), ['fleet:a', 'fleet:b', 'fleet:c'])
  assert.deepEqual(order([...rows].reverse()), ['fleet:a', 'fleet:b', 'fleet:c'])
})
