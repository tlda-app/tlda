import test from 'node:test'
import assert from 'node:assert/strict'
import { trustedIdleMs } from './trusted-idle.mjs'
import { createAgentRuntimeStatusStore } from './agent-runtime-status.mjs'

// Testing restarted every 9-17 minutes on 2026-11-10. The server keeps alive
// and activity times in memory, so each restart started every agent's idle
// clock again and none reached Todd's 20-minute threshold. The daemon's idle
// edge now says when idle began, from the transcript's completed turn.
const minute = 60_000
const now = Date.parse('2026-11-11T02:00:00Z')

test('an agent the daemon reports idle since a completed turn is idle from then, across a server restart', () => {
  // The server restarted 5 minutes ago: alive since then, no activity heard.
  assert.equal(trustedIdleMs({ nowMs: now, aliveSinceMs: now - 5 * minute, lastActivityAtMs: null, idleSinceMs: now - 45 * minute }), 45 * minute)
  // Work heard after the reported idle start wins.
  assert.equal(trustedIdleMs({ nowMs: now, aliveSinceMs: now - 5 * minute, lastActivityAtMs: now - 2 * minute, idleSinceMs: now - 45 * minute }), 2 * minute)
})

test('without a reported idle start the clock is capped by the alive run, as before', () => {
  assert.equal(trustedIdleMs({ nowMs: now, aliveSinceMs: now - 5 * minute, lastActivityAtMs: null, idleSinceMs: null }), 5 * minute)
  assert.equal(trustedIdleMs({ nowMs: now, aliveSinceMs: now - 50 * minute, lastActivityAtMs: now - 30 * minute, idleSinceMs: null }), 30 * minute)
})

test('the runtime store keeps the idle start only while the agent reads idle', () => {
  const store = createAgentRuntimeStatusStore({ now: () => now, onChange: () => {} })
  store.updateActivity('fleet:a', 'idle', { atMs: now, idleSinceMs: now - 45 * minute })
  assert.equal(store.evidenceFor('fleet:a').idle_since_ms, now - 45 * minute)
  store.updateActivity('fleet:a', 'thinking', { atMs: now + 1000 })
  assert.equal(store.evidenceFor('fleet:a').idle_since_ms, null)
})
