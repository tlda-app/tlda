import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { FleetStore } from './fleet-store.mjs'
import { sanitizeNativeSubagentNamePart } from './native-subagent-notifications.mjs'
import { convertChatEvent } from '../../src/fleet/convert-chat-event.mjs'
import { daemonRoute } from '../../daemon/delivery-policy.mjs'

test('native exchanges commit ordinary chat and task events once, including return before spawn, without mail', async t => {
  const store = new FleetStore(':memory:', { taskDoc: false })
  t.after(() => store.close())
  const timestamp = '2026-10-01T12:00:00Z'
  const parent = 'fleet:parent', child = 'fleet:child', daemon = 'test:testing'
  await store.upsertAgent({ id: parent, friendly_name: 'parent', registered_at: timestamp, metadata: { spawn_daemon_key: daemon } })
  await store.upsertAgent({ id: child, friendly_name: 'child', registered_at: timestamp, parent_agent_id: parent, metadata: { native_subagent: true } })
  const wire = { type: 'native-subagent-event', parent_agent_id: parent, child_agent_id: child,
    harness: 'claude', source_session_id: 'session', timestamp, record_id: 'first', direction: 'to_child' }
  assert.equal(daemonRoute(wire).kind, 'durable')
  const live = []
  store.onEvent(e => live.push(convertChatEvent(e)))
  const write = (kind, fields) => store.recordNativeSubagentEvent({ ...wire, kind, ...fields }, daemon)
  const reply = { direction: 'to_parent', text: 'Child returned this full reply.', record_id: 'last' }
  const spawn = { subject: 'Organize', text: 'Organize the introduction.\nPreserve each sentence.' }
  assert.throws(() => store.recordNativeSubagentEvent({ ...wire, kind: 'spawn', ...spawn }, 'other:testing'), /recorded daemon/)
  write('return', reply)
  write('spawn', spawn)
  write('message', { record_id: 'send', text: 'Start at paragraph two.' })
  write('return', reply)
  write('spawn', spawn)
  const task = store.getTask(`native:subagent:${child}`)
  assert.deepEqual([task.agent, task.delegated_by, task.status, task.message], [child, parent, 'done', spawn.text])
  assert.deepEqual(live.map(e => [e.type, e.from, e.recipients]), [
    ['chat', child, [parent]], ['delegate', parent, [child]], ['chat', parent, [child]],
  ])
  assert.equal(live[1]._message, spawn.text)
  assert.equal(live[0].text, reply.text)
  for (const e of live) assert.equal(store.isUnreadPending(e._dbId, e.recipients[0]), false)
  assert.deepEqual(store.getPendingNativeSubagentNotifications(parent), [])
  const actualMail = await store.chat(parent, child, 'A new fleet message')
  assert.equal(store.isUnreadPending(actualMail.id, child), true)
})

test('agent parent relationship is stored and returned as ordinary roster data', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-fleet-subagent-'))
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false })
  try {
    const now = new Date().toISOString()
    await store.upsertAgent({
      id: 'fleet:parent',
      friendly_name: 'parent',
      labels: [],
      registered_at: now,
      last_seen: now,
    })
    await store.upsertAgent({
      id: 'fleet:child',
      parent_agent_id: 'fleet:parent',
      friendly_name: 'parent:child',
      labels: [],
      registered_at: now,
      last_seen: now,
    })

    assert.equal((await store.getAgent('fleet:child')).parent_agent_id, 'fleet:parent')
    assert.equal(
      (await store.getAliveAgents()).find(agent => agent.id === 'fleet:child')?.parent_agent_id,
      'fleet:parent',
    )

    await store.upsertAgent({
      id: 'fleet:child',
      friendly_name: 'parent:child',
      labels: [],
      last_seen: new Date().toISOString(),
    })
    assert.equal((await store.getAgent('fleet:child')).parent_agent_id, 'fleet:parent')
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('native notices clear only for fetched, read event IDs; later unread notices survive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-fleet-subagent-notification-'))
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false })
  try {
    const now = '2026-07-29T10:00:00.000Z'
    await store.upsertAgent({ id: 'fleet:parent', friendly_name: 'parent', labels: [], registered_at: now, last_seen: now })
    await store.upsertAgent({
      id: 'fleet:child',
      parent_agent_id: 'fleet:parent',
      friendly_name: 'parent:child',
      labels: [],
      registered_at: now,
      last_seen: now,
    })
    await store.upsertAgent({ id: 'fleet:sender', friendly_name: 'sender', labels: [], registered_at: now, last_seen: now })

    const event = await store.insertEventRecord({ type: 'chat', from: 'fleet:sender', to: 'fleet:child', text: 'first', timestamp: now, unread: true }, { notify: false })
    const id = Number(event.id)
    await store.createNativeSubagentNotification({
      eventId: id,
      parentAgentId: 'fleet:parent',
      childAgentId: 'fleet:child',
      senderAgentId: 'fleet:sender',
      createdAt: now,
    })
    const rows = await store.getPendingNativeSubagentNotifications('fleet:parent')
    assert.deepEqual(rows, [{
      event_id: id,
      parent_agent_id: 'fleet:parent',
      child_agent_id: 'fleet:child',
      sender_agent_id: 'fleet:sender',
      created_at: now,
      child_name: 'parent:child',
      sender_name: 'sender',
    }])
    assert.equal(Object.hasOwn(rows[0], 'text'), false)
    const later = await store.insertEventRecord({ type: 'chat', from: 'fleet:sender', to: 'fleet:child', text: 'arrived after fetch', timestamp: now, unread: true }, { notify: false })
    await store.createNativeSubagentNotification({ eventId: Number(later.id), parentAgentId: 'fleet:parent', childAgentId: 'fleet:child', senderAgentId: 'fleet:sender', createdAt: now })
    assert.deepEqual(await store.acknowledgeNativeSubagentNotifications('fleet:parent', 'fleet:child'), { acknowledged: 0 })
    assert.deepEqual(await store.acknowledgeNativeSubagentNotifications('fleet:parent', 'fleet:child', [id]), { acknowledged: 0 })
    await store.markEventsRead('fleet:child', [id])
    assert.deepEqual(
      await store.acknowledgeNativeSubagentNotifications('fleet:parent', 'fleet:child', [id, Number(later.id)]),
      { acknowledged: 1 },
    )
    assert.deepEqual((await store.getPendingNativeSubagentNotifications('fleet:parent')).map(row => row.event_id), [Number(later.id)])
    assert.deepEqual(await store.acknowledgeNativeSubagentNotifications('fleet:parent', 'fleet:child', [id]), { acknowledged: 0 })
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sanitizeNativeSubagentNamePart turns multi-word AGY roles into filter-valid friendly names', async t => {
  const store = new FleetStore(':memory:', { taskDoc: false })
  t.after(() => store.close())
  const now = '2026-12-02T22:16:01.000Z'
  await store.upsertAgent({ id: 'fleet:parent', friendly_name: 'app-pm-vii', labels: [], registered_at: now, last_seen: now })

  // Counterfactual: unsanitized AGY Role with spaces is rejected by FleetStore's filter-grammar check.
  assert.throws(
    () => store.upsertAgent({
      id: 'fleet:rawchild',
      parent_agent_id: 'fleet:parent',
      friendly_name: 'app-pm-vii:Native Vis Verifier',
      labels: [],
      registered_at: now,
      last_seen: now,
      metadata: { native_subagent: true },
    }),
    /Label rejected:.*filter grammar/,
  )

  const cases = [
    ['Native Vis Verifier', 'Native-Vis-Verifier'],
    ['Codebase Researcher (read-only) & QA', 'Codebase-Researcher-read-only-QA'],
    ['Explore', 'Explore'],
    ['   & | ! ()  ', 'subagent'],
    ['', 'subagent'],
    [null, 'subagent'],
  ]
  for (const [idx, [raw, expectedPart]] of cases.entries()) {
    const part = sanitizeNativeSubagentNamePart(raw)
    assert.equal(part, expectedPart)
    const id = `fleet:child-${idx}`
    const requested = `app-pm-vii:${part}`
    const assigned = store.allocateFreshFriendlyName(requested, { excludeId: id })
    await store.upsertAgent({
      id,
      parent_agent_id: 'fleet:parent',
      friendly_name: assigned,
      labels: [],
      registered_at: now,
      last_seen: now,
      metadata: { native_subagent: true },
    })
    assert.equal(store.getAgent(id).friendly_name, assigned)
  }
})
