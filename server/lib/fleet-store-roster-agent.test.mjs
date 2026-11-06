import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { FleetStore } from './fleet-store.mjs'
import { FLEET_STORE_METHODS } from './fleet-store-methods.mjs'

function insertAgent(store, row) {
  store.db.prepare(`
    INSERT INTO agents (id, parent_agent_id, friendly_name, labels, registered_at, last_seen, last_active, dead, human, metadata)
    VALUES (@id, @parentAgentId, @friendlyName, '[]', @registeredAt, @lastSeen, @lastActive, 0, 0, @metadata)
  `).run({
    id: row.id,
    parentAgentId: row.parentAgentId || null,
    friendlyName: row.friendlyName,
    registeredAt: row.registeredAt,
    lastSeen: row.lastSeen,
    lastActive: row.lastActive || row.lastSeen,
    metadata: JSON.stringify(row.metadata || {}),
  })
}

test('shell reservations are not roster agents', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-fleet-roster-agent-'))
  const dbPath = join(dir, 'fleet.db')
  const store = new FleetStore(dbPath, { taskDoc: false })
  try {
    insertAgent(store, {
      id: 'fleet:real',
      friendlyName: 'real-agent',
      registeredAt: '2026-07-27T10:00:00.000Z',
      lastSeen: '2026-07-27T10:10:00.000Z',
    })
    insertAgent(store, {
      id: 'fleet:shell',
      friendlyName: 'reserved-shell',
      registeredAt: '2026-07-27T10:01:00.000Z',
      lastSeen: '2026-07-27T10:11:00.000Z',
      metadata: { shell: true },
    })

    assert.deepEqual((await store.getAliveAgents()).map(agent => agent.id), ['fleet:real'])
    assert.deepEqual((await store.getAliveAgentsPage({ limit: 10 })).agents.map(agent => agent.id), ['fleet:real'])
    assert.equal((await store.getAliveAgentCounts()).total, 1)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('alive-agent pages keep native families whole and sort by descendant activity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-fleet-roster-family-'))
  const dbPath = join(dir, 'fleet.db')
  const store = new FleetStore(dbPath, { taskDoc: false })
  try {
    insertAgent(store, {
      id: 'fleet:parent-a',
      friendlyName: 'parent-a',
      registeredAt: '2026-07-27T10:00:00.000Z',
      lastSeen: '2026-07-27T10:10:00.000Z',
      lastActive: '2026-07-27T10:10:00.000Z',
    })
    insertAgent(store, {
      id: 'fleet:child-a',
      parentAgentId: 'fleet:parent-a',
      friendlyName: 'parent-a:child',
      registeredAt: '2026-07-27T10:01:00.000Z',
      lastSeen: '2026-07-27T10:12:00.000Z',
      lastActive: '2026-07-27T10:12:00.000Z',
    })
    insertAgent(store, {
      id: 'fleet:parent-b',
      friendlyName: 'parent-b',
      registeredAt: '2026-07-27T10:02:00.000Z',
      lastSeen: '2026-07-27T10:11:00.000Z',
      lastActive: '2026-07-27T10:11:00.000Z',
    })
    insertAgent(store, {
      id: 'fleet:parent-c',
      friendlyName: 'parent-c',
      registeredAt: '2026-07-27T10:03:00.000Z',
      lastSeen: '2026-07-27T10:09:00.000Z',
      lastActive: '2026-07-27T10:09:00.000Z',
    })
    insertAgent(store, {
      id: 'fleet:child-c',
      parentAgentId: 'fleet:parent-c',
      friendlyName: 'parent-c:child',
      registeredAt: '2026-07-27T10:04:00.000Z',
      lastSeen: '2026-07-27T10:08:00.000Z',
      lastActive: '2026-07-27T10:08:00.000Z',
    })

    const first = await store.getAliveAgentsPage({ limit: 2 })
    const second = await store.getAliveAgentsPage({ limit: 2, cursor: first.nextCursor })
    const third = await store.getAliveAgentsPage({ limit: 2, cursor: second.nextCursor })

    assert.deepEqual(first.agents.map(agent => agent.id), ['fleet:parent-a', 'fleet:child-a'])
    assert.deepEqual(second.agents.map(agent => agent.id), ['fleet:parent-b'])
    assert.deepEqual(third.agents.map(agent => agent.id), ['fleet:parent-c', 'fleet:child-c'])
    assert.equal(third.nextCursor, null)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// Dead discovery (tail-11): the dead-table read behind the roster union.
// Rows come back hydrated and projected like the alive reads, stamped dead.
test('getDeadAgents returns exactly the dead rows, stamped dead', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-fleet-roster-dead-'))
  const dbPath = join(dir, 'fleet.db')
  const store = new FleetStore(dbPath, { taskDoc: false })
  try {
    insertAgent(store, {
      id: 'fleet:real',
      friendlyName: 'real-agent',
      registeredAt: '2026-07-27T10:00:00.000Z',
      lastSeen: '2026-07-27T10:10:00.000Z',
    })
    insertAgent(store, {
      id: 'fleet:gone',
      friendlyName: 'gone-agent',
      registeredAt: '2026-07-27T10:01:00.000Z',
      lastSeen: '2026-07-27T10:11:00.000Z',
    })
    store.markDead('fleet:gone')

    const dead = await store.getDeadAgents()
    assert.deepEqual(dead.map(agent => agent.id), ['fleet:gone'])
    assert.equal(dead[0].dead, true)
    assert.equal(dead[0].runtime_status?.status, 'dead')
    assert.deepEqual((await store.getAliveAgents()).map(agent => agent.id), ['fleet:real'])
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('getDeadAgents is proxied to the worker', () => {
  // A method absent from this list is simply missing on the client, and the
  // route calls it with `?.()` — so the failure would be an empty dead union
  // and a 200, not an error.
  assert.ok(FLEET_STORE_METHODS.includes('getDeadAgents'))
})

test('receiving an event does not bump last_active; sending does', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-fleet-last-active-'))
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false })
  try {
    for (const [id, name] of [['fleet:sender', 'sender'], ['fleet:idle', 'idle']]) {
      insertAgent(store, {
        id, friendlyName: name,
        registeredAt: '2026-07-27T10:00:00.000Z',
        lastSeen: '2026-07-27T10:00:00.000Z',
        lastActive: '2026-07-27T10:00:00.000Z',
      })
    }
    await store.share({
      type: 'chat', from: 'fleet:sender', to: ['fleet:idle'], text: 'ping',
      timestamp: '2026-07-27T11:00:00.000Z',
    })
    await store.share({
      type: 'lifecycle', agentId: 'fleet:idle', text: 'wake: x',
      timestamp: '2026-07-27T12:00:00.000Z',
    })
    const active = id => store.db.prepare('SELECT last_active FROM agents WHERE id = ?').get(id).last_active
    assert.equal(active('fleet:sender'), '2026-07-27T11:00:00.000Z')
    assert.equal(active('fleet:idle'), '2026-07-27T10:00:00.000Z')
  } finally {
    store.close?.()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a login or synthetic event from an agent does not bump last_active; its own activity does', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-fleet-last-active-login-'))
  const store = new FleetStore(join(dir, 'fleet.db'), { taskDoc: false })
  try {
    insertAgent(store, {
      id: 'fleet:a', friendlyName: 'a',
      registeredAt: '2026-07-27T10:00:00.000Z',
      lastSeen: '2026-07-27T10:00:00.000Z',
      lastActive: '2026-07-27T10:00:00.000Z',
    })
    const active = () => store.db.prepare('SELECT last_active FROM agents WHERE id = ?').get('fleet:a').last_active
    await store.share({
      type: 'login', agentId: 'fleet:a', from: 'fleet:a', to: 'fleet:a', text: 'a logged in',
      timestamp: '2026-07-27T11:00:00.000Z',
    })
    await store.share({
      type: 'activity', from: 'fleet:a', to: 'fleet:a', text: 'spawn',
      metadata: { tool: 'spawn', synthetic: true }, unread: false,
      timestamp: '2026-07-27T11:30:00.000Z',
    })
    await store.share({
      type: 'activity', from: 'fleet:a', to: 'fleet:a',
      text: "You've hit your session limit · resets 10pm (America/New_York)",
      metadata: { tool: '_text', arg: "You've hit your session limit · resets 10pm (America/New_York)" },
      unread: false,
      timestamp: '2026-07-27T11:45:00.000Z',
    })
    assert.equal(active(), '2026-07-27T10:00:00.000Z')
    await store.share({
      type: 'activity', from: 'fleet:a', to: 'fleet:a', text: 'Edit',
      metadata: { tool: 'Edit' }, unread: false,
      timestamp: '2026-07-27T12:00:00.000Z',
    })
    assert.equal(active(), '2026-07-27T12:00:00.000Z')
  } finally {
    store.close?.()
    rmSync(dir, { recursive: true, force: true })
  }
})
