// The server is the authority for an agent's interaction mode; the daemon
// mirrors it into a local file and the hook only ever reads that file.
//
// These pin the three properties the mirror depends on: the mode survives on a
// row that outlives a restart, the revision is monotonic so a mirrored file can
// be known to be stale (which is what lets the UI say "pending" instead of
// claiming a mode the machine has not applied), and the per-daemon query
// returns only the agents that daemon is responsible for.

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FleetStore } from './fleet-store.mjs'

async function withStore(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'tlda-interaction-mode-'))
  const store = new FleetStore(join(dir, 'fleet.db'))
  try {
    await fn(store)
  } finally {
    try { store.close?.() } catch { /* a closed store is the desired state */ }
    await rm(dir, { recursive: true, force: true })
  }
}

function seedAgent(store, id, { daemonKey = 'mini:testing', human = 0 } = {}) {
  store.upsertAgent({ id, friendly_name: id.replace('fleet:', ''), registered_at: new Date().toISOString(), dead: 0, human })
  if (daemonKey) store.setAgentDaemonRoute(id, daemonKey)
}

test('a mode written to the row reads back, and an unset mode reads as null', async () => {
  await withStore(async (store) => {
    seedAgent(store, 'fleet:a')
    assert.equal(store.getAgentInteractionMode('fleet:a'), null, 'an agent with no mode set must not report one')
    const written = store.setAgentInteractionMode('fleet:a', 'talk', { setBy: 'skip' })
    assert.equal(written.mode, 'talk')
    assert.equal(store.getAgentInteractionMode('fleet:a').mode, 'talk')
    assert.equal(store.getAgentInteractionMode('fleet:a').setBy, 'skip')
  })
})

test('the revision is monotonic per agent, so a mirrored file can be told to be stale', async () => {
  await withStore(async (store) => {
    seedAgent(store, 'fleet:a')
    assert.equal(store.setAgentInteractionMode('fleet:a', 'talk').revision, 1)
    assert.equal(store.setAgentInteractionMode('fleet:a', 'look').revision, 2)
    assert.equal(store.setAgentInteractionMode('fleet:a', 'write').revision, 3)
    // Same mode again still advances: the UI needs to know a change was issued
    // even when the value is unchanged, or a re-apply looks like a no-op.
    assert.equal(store.setAgentInteractionMode('fleet:a', 'write').revision, 4)
  })
})

test('an unrecognised mode is refused at the write rather than stored for the hook to reject later', async () => {
  await withStore(async (store) => {
    seedAgent(store, 'fleet:a')
    assert.throws(() => store.setAgentInteractionMode('fleet:a', 'superuser'), /interaction mode must be one of/)
    assert.equal(store.getAgentInteractionMode('fleet:a'), null)
  })
})

test('a mode change refuses to invent an agent row', async () => {
  await withStore(async (store) => {
    assert.throws(() => store.setAgentInteractionMode('fleet:nobody', 'talk'), /no agent row/)
  })
})

test('setting a mode does not disturb other metadata on the row', async () => {
  await withStore(async (store) => {
    seedAgent(store, 'fleet:a')
    store.upsertAgent({ id: 'fleet:a', metadata: { model: 'opus', keepMe: 'yes' } })
    store.setAgentInteractionMode('fleet:a', 'look')
    const agent = store.getAgent?.('fleet:a') || store.agents?.().find(a => a.id === 'fleet:a')
    const meta = agent?.metadata || {}
    assert.equal(meta.model, 'opus', 'a mode write must not clobber the rest of metadata')
    assert.equal(meta.keepMe, 'yes')
    assert.equal(meta.interactionMode?.mode, 'look')
  })
})

test('the per-daemon query returns only that daemon\'s live non-human agents', async () => {
  await withStore(async (store) => {
    seedAgent(store, 'fleet:mine', { daemonKey: 'mini:testing' })
    seedAgent(store, 'fleet:theirs', { daemonKey: 'air:testing' })
    seedAgent(store, 'fleet:aperson', { daemonKey: 'mini:testing', human: 1 })
    seedAgent(store, 'fleet:unrouted', { daemonKey: null })
    for (const id of ['fleet:mine', 'fleet:theirs', 'fleet:aperson', 'fleet:unrouted']) {
      store.setAgentInteractionMode(id, 'look')
    }
    const rows = store.interactionModesForDaemon('mini:testing')
    assert.deepEqual(rows.map(r => r.fleetId), ['fleet:mine'], 'each daemon mirrors only its own agents')
    assert.equal(rows[0].mode, 'look')
    assert.equal(rows[0].revision, 1)
  })
})

test('a dead agent is left out of the rebuild set', async () => {
  await withStore(async (store) => {
    seedAgent(store, 'fleet:a')
    store.setAgentInteractionMode('fleet:a', 'talk')
    assert.equal(store.interactionModesForDaemon('mini:testing').length, 1, 'control: the live agent is in the set')
    store.upsertAgent({ id: 'fleet:a', dead: 1 })
    assert.deepEqual(store.interactionModesForDaemon('mini:testing'), [], 'a dead agent would grow the mode directory forever')
  })
})

test('an agent with no mode set is absent from the rebuild set rather than defaulted there', async () => {
  await withStore(async (store) => {
    seedAgent(store, 'fleet:a')
    assert.deepEqual(store.interactionModesForDaemon('mini:testing'), [])
    // The mint-time default is written by the daemon at launch, not inferred
    // here: the server having no opinion must not read as "write".
  })
})
