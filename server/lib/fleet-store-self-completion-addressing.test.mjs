import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FleetStore } from './fleet-store.mjs'
import { parseFilter } from '../../shared/fleet-labels.mjs'

// Mailbox completions are addressed owner→owner (self): the screenshot caller
// is the only one waiting on the pixels. The sender exclusion that keeps
// group sends echo-free would resolve that address to nobody, so resolution
// takes an includeSelf escape hatch that admits exactly the solo sender —
// group fan-out never changes, with or without the flag.

async function withStore(testFn) {
  const dir = await mkdtemp(join(tmpdir(), 'tlda-self-completion-'))
  try {
    await testFn(join(dir, 'fleet.db'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const NOW = '2026-09-30T06:00:00.000Z'

function seed(store) {
  store.upsertAgent({ id: 'fleet:caller', friendly_name: 'caller', labels: ['crew'], registered_at: NOW, last_seen: NOW })
  store.upsertAgent({ id: 'fleet:mate', friendly_name: 'mate', labels: ['crew'], registered_at: NOW, last_seen: NOW })
}

function recipients(store, expression, opts = {}) {
  return store.resolveChatRecipients(parseFilter(expression), {
    from: 'fleet:caller',
    filter: expression,
    ...opts,
  })
}

test('self literal resolves empty by default (sender exclusion holds)', async () => {
  await withStore(async dbPath => {
    const store = new FleetStore(dbPath)
    seed(store)
    assert.deepEqual(recipients(store, 'fleet:caller'), [])
    assert.deepEqual(recipients(store, 'caller'), [])
    store.close?.()
  })
})

test('self literal resolves with includeSelf (the completion case)', async () => {
  await withStore(async dbPath => {
    const store = new FleetStore(dbPath)
    seed(store)
    assert.deepEqual(recipients(store, 'fleet:caller', { includeSelf: true }), ['fleet:caller'])
    assert.deepEqual(recipients(store, 'caller', { includeSelf: true }), ['fleet:caller'])
    store.close?.()
  })
})

test('includeSelf never adds the sender to a group fan-out', async () => {
  await withStore(async dbPath => {
    const store = new FleetStore(dbPath)
    seed(store)
    assert.deepEqual(recipients(store, 'crew', { includeSelf: true }), ['fleet:mate'])
    store.close?.()
  })
})

test('unknown names still resolve empty with includeSelf', async () => {
  await withStore(async dbPath => {
    const store = new FleetStore(dbPath)
    seed(store)
    assert.deepEqual(recipients(store, 'no-such-agent', { includeSelf: true }), [])
    store.close?.()
  })
})
