import assert from 'node:assert/strict'
import test from 'node:test'
import { labelsForAgent } from '../shared/fleet-labels.mjs'
import { fleetParticipantResolver } from '../src/fleet/participant-resolver'

// The scan the inbox used before the resolver, kept as the oracle: the resolver
// must answer exactly what it answered, only without rescanning per event.
function scanResolve(value: unknown, agents: any[], myId: string | null, myName: string): string | null {
  if (typeof value !== 'string' || !value) return null
  if (myId && (value === myId || value === myName)) return myId
  const direct = agents.find((agent: any) => agent.id === value || agent.friendly_name === value)
  if (direct?.id) return direct.id
  const labelMatches = agents.filter((agent: any) => labelsForAgent(agent).includes(value))
  return labelMatches.length === 1 && labelMatches[0]?.id ? labelMatches[0].id : value
}

const agents = [
  { id: 'fleet:a1', friendly_name: 'ada', labels: ['writers', 'solo'] },
  // A friendly name that equals a later agent's id: the earlier agent wins.
  { id: 'fleet:a2', friendly_name: 'fleet:a3', labels: ['writers'] },
  { id: 'fleet:a3', friendly_name: 'cy', labels: [] },
  // No id: a direct match on its name falls through to the labels.
  { friendly_name: 'ghost', labels: ['solo-ghost'] },
  { id: 'fleet:a5', friendly_name: 'eve', labels: ['solo-ghost'] },
]

test('the resolver answers what the per-event scan answered', () => {
  const resolve = fleetParticipantResolver(agents, 'fleet:skip', 'skip')
  const values = [
    'fleet:skip', 'skip', 'fleet:a1', 'ada', 'fleet:a3', 'cy', 'ghost',
    'writers', 'solo', 'solo-ghost', 'nobody-knows', '', null, 42,
  ]
  for (const value of values) {
    assert.equal(resolve(value), scanResolve(value, agents, 'fleet:skip', 'skip'), `value ${String(value)}`)
  }
})

test('ambiguous labels stay unresolved and unique labels resolve', () => {
  const resolve = fleetParticipantResolver(agents, 'fleet:skip', 'skip')
  assert.equal(resolve('writers'), 'writers')
  assert.equal(resolve('solo'), 'fleet:a1')
  assert.equal(resolve('fleet:a3'), 'fleet:a2')
})

test('a repeated value resolves the same way', () => {
  const resolve = fleetParticipantResolver(agents, 'fleet:skip', 'skip')
  assert.equal(resolve('solo'), resolve('solo'))
  assert.equal(resolve('unknown'), 'unknown')
  assert.equal(resolve('unknown'), 'unknown')
})
