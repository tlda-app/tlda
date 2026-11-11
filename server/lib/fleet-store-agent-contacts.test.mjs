import test from 'node:test'
import assert from 'node:assert/strict'
import { FleetStore } from './fleet-store.mjs'

test('contact order uses addressed chats across the whole history, independently of activity and read state', async () => {
  const store = new FleetStore(':memory:', { taskDoc: false })
  try {
    for (const name of ['reader', 'older', 'recent', 'other']) {
      await store.upsertAgent({ id: `fleet:${name}`, friendly_name: name, labels: [], registered_at: '2026-01-01T00:00:00Z' })
    }
    await store.chat('fleet:older', ['fleet:reader'], 'old contact', {}, '2026-01-01T00:00:00Z')
    for (let i = 0; i < 205; i++) {
      await store.chat('fleet:recent', ['fleet:reader'], 'recent contact', {}, '2026-01-02T00:00:00Z')
    }
    await store.chat('fleet:other', ['fleet:recent'], 'not to reader', {}, '2026-01-03T00:00:00Z')
    await store.share({ type: 'activity', from: 'fleet:older', to: ['fleet:reader'], text: 'new activity', timestamp: '2026-01-04T00:00:00Z' })
    store.db.prepare('UPDATE recipients SET read = 1 WHERE agent_id = ?').run('fleet:reader')
    assert.deepEqual(store.getLatestContactsTo('fleet:reader'), [
      { agentId: 'fleet:recent', timestamp: '2026-01-02T00:00:00Z' },
      { agentId: 'fleet:older', timestamp: '2026-01-01T00:00:00Z' },
    ])
    assert.deepEqual(store.getLatestContactsTo('fleet:other'), [])
  } finally { store.close() }
})
