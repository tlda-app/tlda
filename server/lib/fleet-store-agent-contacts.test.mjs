import test from 'node:test'
import assert from 'node:assert/strict'
import { FleetStore } from './fleet-store.mjs'

test('contact order uses recent addressed chats beyond the loaded page, independently of activity and read state', async () => {
  const store = new FleetStore(':memory:', { taskDoc: false })
  const day = offset => new Date(Date.now() - offset * 86400000).toISOString()
  const older = day(3), recent = day(2), latest = day(1)
  try {
    for (const name of ['reader', 'older', 'recent', 'other']) {
      await store.upsertAgent({ id: `fleet:${name}`, friendly_name: name, labels: [], registered_at: '2026-01-01T00:00:00Z' })
    }
    await store.chat('fleet:older', ['fleet:reader'], 'old contact', {}, older)
    for (let i = 0; i < 205; i++) {
      await store.chat('fleet:recent', ['fleet:reader'], 'recent contact', {}, recent)
    }
    await store.chat('fleet:other', ['fleet:recent'], 'not to reader', {}, latest)
    await store.chat('fleet:other', ['fleet:reader'], 'outside recent window', {}, day(31))
    await store.chat('fleet:reader', ['fleet:reader'], 'self', {}, latest)
    await store.share({ type: 'activity', from: 'fleet:older', to: ['fleet:reader'], text: 'new activity', timestamp: latest })
    store.db.prepare('UPDATE recipients SET read = 1 WHERE agent_id = ?').run('fleet:reader')
    assert.deepEqual(store.getLatestContactsTo('fleet:reader'), [
      { agentId: 'fleet:recent', timestamp: recent },
      { agentId: 'fleet:older', timestamp: older },
    ])
    assert.deepEqual(store.getLatestContactsTo('fleet:other'), [])
  } finally { store.close() }
})

test('contact lookup bounds recipient rows before filtering chats and grouping correspondents', async () => {
  const store = new FleetStore(':memory:', { taskDoc: false })
  try {
    const now = Date.now()
    const event = store.db.prepare('INSERT INTO events (type, timestamp, from_id, text) VALUES (?, ?, ?, ?)')
    const recipient = store.db.prepare('INSERT INTO recipients (event_id, agent_id, timestamp) VALUES (?, ?, ?)')
    store.db.transaction(() => {
      for (let i = 0; i < 10002; i++) {
        const timestamp = new Date(now - i * 1000).toISOString()
        const from = i === 0 ? 'fleet:recent' : i === 10001 ? 'fleet:outside-cap' : 'fleet:activity'
        const id = event.run(i === 0 || i === 10001 ? 'chat' : 'activity', timestamp, from, '').lastInsertRowid
        recipient.run(id, 'fleet:reader', timestamp)
      }
    })()
    assert.deepEqual(store.getLatestContactsTo('fleet:reader'), [
      { agentId: 'fleet:recent', timestamp: new Date(now).toISOString() },
    ])
  } finally { store.close() }
})
