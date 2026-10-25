import assert from 'node:assert/strict'
import test from 'node:test'
import { agentDeltaRowsToHold } from '../src/fleet/agent-delta-held.mjs'

const ai = (id, status, extra = {}) => ({ id, runtime_status: { kind: 'ai', status }, ...extra })
const held = new Set(['fleet:held-hib', 'fleet:held-awake'])
const isHeld = id => held.has(id)

test('a delta updates held agents, adds awake ones and humans, and skips unheld hibernating or dead ones', () => {
  const changed = [
    ai('fleet:unheld-hib', 'hibernating'),
    ai('fleet:unheld-dead', 'dead', { dead: true }),
    ai('fleet:held-hib', 'hibernating', { last_seen: 'now' }),
    ai('fleet:held-awake', 'dead', { dead: true }),        // a held agent's death still lands
    ai('fleet:new-awake', 'awake'),
    { id: 'fleet:someone', human: true, runtime_status: { kind: 'human', status: 'here' } },
  ]
  const ids = agentDeltaRowsToHold(changed, isHeld).map(a => a.id)
  assert.deepEqual(ids, ['fleet:held-hib', 'fleet:held-awake', 'fleet:new-awake', 'fleet:someone'])
})

test('the restart flood: a full table of unheld hibernating agents adds none of them', () => {
  const flood = Array.from({ length: 3300 }, (_, i) => ai(`fleet:h${i}`, i % 10 ? 'hibernating' : 'dead', { dead: i % 10 === 0 }))
  assert.equal(agentDeltaRowsToHold(flood, isHeld).length, 0)
})
