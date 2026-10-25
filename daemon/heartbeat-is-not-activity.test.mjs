// A heartbeat is not activity, and the delivery tier has to know the difference.
//
// Skip, 2026-08-18: "a heartbeat is not activity", and on the rest of the queue
// "we dont drop activity dude" -- a lost activity event is data loss, "mostly
// ignorable but if its the wrong event not good", and nothing at write time
// knows which one will matter. So activity is durable and only the heartbeat is
// not.
//
// The two are named as if they were the same thing. `activity-health` is a
// periodic liveness claim the server assigns to one overwritten field;
// `activity-event` is a tool call, which is one of Skip's cards. A
// classification built from the names put them in the same tier three times in
// twenty minutes. This file is the guard against the fourth.
//
// Measured the same night: 4,940 queued heartbeats carrying 18 agents' state,
// produced at ~70/min -- back to 119 within 90 seconds of wiping 5,339. The
// backlog was never the problem, so this is a rate fix and not a cleanup.
import test from 'node:test'
import assert from 'node:assert/strict'

import { daemonRoute } from './delivery-policy.mjs'

// On the broker, a heartbeat is a state: the broker keeps only the newest per
// agent. Activity is a durable record: every one is kept until handled.
test('the heartbeat is a state, kept newest-only, not a durable record', () => {
  assert.deepEqual(daemonRoute({ type: 'activity-health', agent_id: 'fleet:a' }), { kind: 'state', key: 'fleet:a' })
})

test('everything Skip called activity stays durable', () => {
  assert.equal(daemonRoute({ type: 'activity-event', agent_id: 'fleet:a' }).kind, 'durable')
})

test('the two unresolved types are untouched', () => {
  // agent-context and jsonl-index were never classified -- jsonl-index feeds
  // search, and guessing at it is how an index quietly stops being written.
  // They stay durable until someone reads their consumers.
  for (const type of ['agent-context', 'jsonl-index']) {
    assert.equal(daemonRoute({ type, agent_id: 'fleet:a' }).kind, 'durable', type)
  }
})

test('the rest of the durable set is unchanged', () => {
  for (const type of ['agent-route', 'daemon-warning']) {
    assert.equal(daemonRoute({ type }).kind, 'durable', type)
  }
  assert.deepEqual(daemonRoute({ type: 'rpc-reply', id: 'r1' }), { kind: 'durable', cls: 'control' })
})

test('heartbeats supersede per agent rather than accumulating', () => {
  // The newest-only key is the agent. If it were the type alone, one agent's
  // heartbeat would evict every other agent's -- 18 agents' liveness
  // collapsing to whichever reported last, which would be a worse lie than the
  // queue was.
  const a = daemonRoute({ type: 'activity-health', agent_id: 'fleet:a' })
  const b = daemonRoute({ type: 'activity-health', agent_id: 'fleet:b' })
  assert.equal(a.kind, 'state')
  assert.notEqual(a.key, b.key)
})
