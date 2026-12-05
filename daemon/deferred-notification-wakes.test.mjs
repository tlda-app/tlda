import assert from 'node:assert/strict'
import test from 'node:test'

import { createAgentCapGate } from './agent-cap.mjs'
import { createDeferredNotificationWakes, DEFERRED_WAKE_CAUSE } from './deferred-notification-wakes.mjs'

// A box with a cap of 2, the real cap gate over a fake tmux census, and the
// daemon's handling of one notification wake: skip it while deferred, else
// wake, and defer a cap refusal.
function box({ cap = 2, running = ['fleet-a', 'fleet-b'], maxAgeMs = 20 * 60_000 } = {}) {
  let clock = Date.parse('2026-12-05T04:53:00Z')
  const sessions = { names: [...running] }
  const sessionOf = id => `fleet-${id.replace(/^fleet:/, '')}`
  const gate = createAgentCapGate({ readCap: () => cap, probe: async () => ({ probed: true, names: sessions.names }), daemonKey: 'example:testing', now: () => clock })
  const log = []
  const woken = []
  const wake = async (agentId, cause) => {
    const slot = await gate.reserve('wake', { name: agentId })
    slot.release()
    sessions.names.push(sessionOf(agentId))
    woken.push(`${agentId} (${cause})`)
    deferred.noteWoken(agentId, cause)
    return { fleet_id: agentId }
  }
  const deferred = createDeferredNotificationWakes({
    census: () => gate.census(),
    wake: agentId => wake(agentId, DEFERRED_WAKE_CAUSE),
    sessionOf,
    maxAgeMs: () => maxAgeMs,
    now: () => clock,
    log: line => log.push(line),
  })
  const wakeAttempts = []
  async function notify(agentId, observedAt = new Date(clock).toISOString()) {
    if (deferred.has(agentId)) return 'deferred-already'
    wakeAttempts.push(agentId)
    try {
      await wake(agentId, 'notification with no reader (no-channel)')
      return 'woken'
    } catch (error) {
      if (error?.code !== 'cap-refused') throw error
      deferred.defer(agentId, { observedAt })
      return 'deferred'
    }
  }
  return {
    gate, deferred, notify, wake, log, woken, wakeAttempts, sessions,
    tick: ms => { clock += ms },
    free: session => { sessions.names = sessions.names.filter(name => name !== session) },
  }
}

test('a notification wake refused at the cap is served when a slot frees, and its burst makes one wake attempt', async () => {
  const b = box()
  assert.equal(await b.notify('fleet:sol'), 'deferred')
  // The burst: every further notification is held, with no census of the box.
  for (let i = 0; i < 10; i++) { b.tick(5_000); assert.equal(await b.notify('fleet:sol'), 'deferred-already') }
  assert.deepEqual(b.wakeAttempts, ['fleet:sol'])
  // A census at a full cap serves nothing.
  assert.deepEqual(await b.deferred.serve(), { served: 0 })
  assert.equal(b.deferred.has('fleet:sol'), true)
  // A slot frees: the next census serves it.
  b.free('fleet-a')
  assert.deepEqual(await b.deferred.serve(), { served: 1 })
  assert.deepEqual(b.woken, [`fleet:sol (${DEFERRED_WAKE_CAUSE})`])
  assert.equal(b.deferred.size(), 0)
  assert.ok(b.log.some(line => /created: agent=fleet:sol/.test(line)))
  assert.ok(b.log.some(line => /served: agent=fleet:sol waited=\d+s/.test(line)))
})

test('deferred wakes are served oldest first, one per free slot', async () => {
  const b = box()
  for (const agent of ['fleet:first', 'fleet:second', 'fleet:third']) {
    assert.equal(await b.notify(agent), 'deferred')
    b.tick(1_000)
  }
  b.free('fleet-a')
  assert.deepEqual(await b.deferred.serve(), { served: 1 })
  assert.deepEqual(b.woken, [`fleet:first (${DEFERRED_WAKE_CAUSE})`])
  b.free('fleet-b')
  b.free('fleet-first')
  assert.deepEqual(await b.deferred.serve(), { served: 2 })
  assert.deepEqual(b.woken.slice(1), [`fleet:second (${DEFERRED_WAKE_CAUSE})`, `fleet:third (${DEFERRED_WAKE_CAUSE})`])
})

test('a deferred wake is dropped when the agent runs another way, when its notice goes stale, and when its wake fails', async () => {
  const b = box()
  await b.notify('fleet:explicit')
  await b.notify('fleet:seen')
  await b.notify('fleet:old')
  // Woken by someone else: an explicit wake when a slot is free.
  b.free('fleet-a')
  await b.wake('fleet:explicit', 'explicit wake')
  assert.equal(b.deferred.has('fleet:explicit'), false)
  assert.ok(b.log.some(line => /dropped: agent=fleet:explicit reason=woken another way \(explicit wake\)/.test(line)))
  // Seen running at a census (it woke, read its mail): dropped, not woken again.
  b.sessions.names.push('fleet-seen')
  b.tick(21 * 60_000)
  assert.deepEqual(await b.deferred.serve(), { served: 0 })
  assert.equal(b.deferred.has('fleet:seen'), false)
  assert.ok(b.log.some(line => /dropped: agent=fleet:seen reason=running \(session fleet-seen alive\)/.test(line)))
  // Older than the wake age limit: dropped.
  assert.equal(b.deferred.has('fleet:old'), false)
  assert.ok(b.log.some(line => /dropped: agent=fleet:old reason=stale/.test(line)))

  // A wake that fails for another reason (a retired agent) is dropped, not retried.
  const failing = createDeferredNotificationWakes({
    census: async () => ({ probed: true, names: [], awake: 0, cap: 2 }),
    wake: async () => { throw new Error('wake refused: retired') },
    log: () => {},
  })
  failing.defer('fleet:retired')
  assert.deepEqual(await failing.serve(), { served: 0 })
  assert.equal(failing.size(), 0)
})

test('a freed slot taken by another launch first keeps the deferred wake at the front', async () => {
  let refuse = true
  const deferred = createDeferredNotificationWakes({
    census: async () => ({ probed: true, names: [], awake: 1, cap: 2 }),
    wake: async () => { if (refuse) throw Object.assign(new Error('wake refused: 2 slots occupied'), { code: 'cap-refused' }); return {} },
    log: () => {},
  })
  deferred.defer('fleet:first')
  deferred.defer('fleet:second')
  assert.deepEqual(await deferred.serve(), { served: 0 })
  assert.deepEqual(deferred.entries().map(e => e.agentId), ['fleet:first', 'fleet:second'])
  refuse = false
  assert.deepEqual(await deferred.serve(), { served: 1 })
  assert.deepEqual(deferred.entries().map(e => e.agentId), ['fleet:second'])
})

test('nothing is deferred twice, and an unprobed census serves nothing', async () => {
  const deferred = createDeferredNotificationWakes({ census: async () => ({ probed: false }), wake: async () => { throw new Error('not reached') } })
  assert.equal(deferred.defer('fleet:x'), true)
  assert.equal(deferred.defer('fleet:x'), false)
  assert.deepEqual(await deferred.serve(), { served: 0 })
  assert.equal(deferred.size(), 1)
})
