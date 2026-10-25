import assert from 'node:assert/strict'
import test from 'node:test'
import { createRecoveryRefresher } from '../src/fleet/recovery-refresh.mjs'

// The real refresher, with a fake lookup whose responses resolve when the test
// says, so recovery cycles can overlap and answer out of order.
function harness(initial: any[]) {
  let agents = [...initial]
  const calls: Array<{ ids: string[], resolve: (rows: any[]) => void, reject: (e: Error) => void }> = []
  const conditions: Array<string | null> = []
  const refresh = createRecoveryRefresher({
    getAgents: () => agents,
    fetchChunk: (ids: string[]) => new Promise((resolve, reject) => { calls.push({ ids, resolve, reject }) }),
    apply: (rows: any[]) => { agents = agents.map(a => rows.find(r => r.id === a.id) || a) },
    setCondition: (text: string) => conditions.push(text),
    clearCondition: () => conditions.push(null),
  })
  return { refresh, calls, conditions, agents: () => agents, replace: (row: any) => { agents = agents.map(a => (a.id === row.id ? row : a)) } }
}
const row = (id: string, boundary: string, daemon = 'mini:testing') => ({ id, route_daemon_key: daemon, metadata: { activityHealth: { state: boundary === 'watch-attached' ? 'ok' : 'unavailable', boundary } } })
const settle = () => new Promise(r => setTimeout(r, 0))

test('an older recovery answering after a newer one does not overwrite it', async () => {
  const h = harness([row('fleet:a', 'transport-disconnected'), row('fleet:b', 'watch-attached', 'air:testing')])
  const first = h.refresh(['mini:testing']) // up
  const second = h.refresh(['mini:testing']) // down, then up again
  assert.deepEqual(h.calls.map(c => c.ids), [['fleet:a'], ['fleet:a']], 'only the recovered daemon\'s held agent is fetched')
  h.calls[1].resolve([row('fleet:a', 'watch-stat-failed')]) // the newer answer, first
  await second
  h.calls[0].resolve([row('fleet:a', 'transport-disconnected')]) // the older one, projected during the second outage
  await first
  assert.equal(h.agents()[0].metadata.activityHealth.boundary, 'watch-stat-failed')
  assert.deepEqual(h.conditions, [null], 'the newer cycle cleared the condition; the older one did not touch it')
})

test('an older recovery answering first is replaced by the newer one', async () => {
  const h = harness([row('fleet:a', 'transport-disconnected')])
  const first = h.refresh(['mini:testing'])
  const second = h.refresh(['mini:testing'])
  h.calls[0].resolve([row('fleet:a', 'transport-disconnected')])
  await first
  assert.equal(h.agents()[0].metadata.activityHealth.boundary, 'transport-disconnected', 'the overtaken answer is not applied')
  h.calls[1].resolve([row('fleet:a', 'watch-stat-failed')])
  await second
  assert.equal(h.agents()[0].metadata.activityHealth.boundary, 'watch-stat-failed')
})

test('a row a delta replaced while the request was out is kept', async () => {
  const h = harness([row('fleet:a', 'transport-disconnected')])
  const done = h.refresh(['mini:testing'])
  const delta = { ...row('fleet:a', 'watch-attached'), fromDelta: true }
  h.replace(delta)
  h.calls[0].resolve([row('fleet:a', 'watch-stat-failed')])
  await done
  assert.equal(h.agents()[0], delta)
})

test('a requested agent the lookup does not return is reported, as is a failed chunk', async () => {
  const h = harness([row('fleet:a', 'transport-disconnected'), row('fleet:c', 'transport-disconnected')])
  const done = h.refresh(['mini:testing'])
  h.calls[0].resolve([row('fleet:a', 'watch-attached')])
  await done
  assert.equal(h.conditions.length, 1)
  assert.match(String(h.conditions[0]), /mini:testing: 1 agent \(not returned by the refetch\)/)

  const again = h.refresh(['mini:testing'])
  h.calls[1].reject(new Error('agents-lookup http-502'))
  await again
  assert.match(String(h.conditions[1]), /mini:testing: 2 agents \(refetch failed: agents-lookup http-502\)/)
  await settle()
})

test("one daemon's successful recovery does not clear another daemon's unverified agents", async () => {
  const h = harness([row('fleet:a', 'transport-disconnected', 'air:testing'), row('fleet:m', 'transport-disconnected', 'mini:testing')])
  const airFirst = h.refresh(['air:testing'])
  h.calls[0].resolve([]) // the lookup omits air's agent
  await airFirst
  assert.match(String(h.conditions.at(-1)), /air:testing: 1 agent/)

  const mini = h.refresh(['mini:testing'])
  h.calls[1].resolve([row('fleet:m', 'watch-attached', 'mini:testing')])
  await mini
  const afterMini = String(h.conditions.at(-1))
  assert.match(afterMini, /air:testing: 1 agent/, 'still shown, naming air')
  assert.doesNotMatch(afterMini, /mini:testing/)

  const airAgain = h.refresh(['air:testing'])
  h.calls[2].resolve([row('fleet:a', 'watch-attached', 'air:testing')])
  await airAgain
  assert.equal(h.conditions.at(-1), null, "air's own next successful cycle clears it")
})
