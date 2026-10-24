import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { createCloudJoin } from './cloud-join.mjs'
import { cloudSessionFleetId } from '../../shared/cloud-session-identity.mjs'

const root = mkdtempSync(join(tmpdir(), 'tlda-cloud-join-'))
process.env.TLDA_CONFIG_DIR = root
after(() => rmSync(root, { recursive: true, force: true }))
const { FleetStore } = await import('./fleet-store.mjs')
const machines = { 'claude-cloud-a': { provider: 'claude', accountContext: '/accounts/a' }, 'claude-cloud-b': { provider: 'claude', accountContext: '/accounts/b' } }

function fixture(t) {
  const store = new FleetStore(join(root, randomBytes(5).toString('hex') + '.db'), { taskDoc: false })
  t.after(() => store.close())
  return { store, join: createCloudJoin({ machines, fleetStore: store }) }
}

// Two real session ids whose 32-bit derived ids collide (birthday search).
function collidingSessions() {
  const seen = new Map()
  for (let i = 0; ; i++) {
    const session = `session_collide${i.toString(36)}`
    const id = cloudSessionFleetId(session)
    if (seen.has(id)) return [seen.get(id), session, id]
    seen.set(id, session)
  }
}

test('a join names a configured machine; anything else is refused before any row is read', async t => {
  const { join: cloud } = fixture(t)
  await assert.rejects(cloud.identity('session_x', 'claude-cloud-typo'), /"claude-cloud-typo" is not a configured cloud machine \(server.yaml cloudMachines: claude-cloud-a, claude-cloud-b\)/)
  await assert.rejects(cloud.identity('session_x', undefined), /null is not a configured cloud machine/)
  await assert.rejects(cloud.identity('not-a-session', 'claude-cloud-a'), /cloud session id/)
})

test('the first claim records session and machine; the row is then joined, and only under that machine', async t => {
  const { store, join: cloud } = fixture(t)
  const id = cloudSessionFleetId('session_first')
  assert.deepEqual(await cloud.identity('session_first', 'claude-cloud-a'), { agent_id: id, joined: false })
  await cloud.claim(id, 'session_first', 'claude-cloud-a')
  const row = await store.getAgent(id)
  assert.equal(row.metadata.cloud_session_id, 'session_first')
  assert.equal(row.metadata.cloud_machine, 'claude-cloud-a')
  assert.equal(row.metadata.shell, true)
  assert.deepEqual(await cloud.identity('cse_first', 'claude-cloud-a'), { agent_id: id, joined: true })
  await assert.rejects(cloud.identity('session_first', 'claude-cloud-b'), /joined under cloud machine claude-cloud-a, not claude-cloud-b/)
  await assert.rejects(cloud.claim(id, 'session_first', 'claude-cloud-b'), /joined under cloud machine claude-cloud-a/)
  await assert.rejects(cloud.claim(cloudSessionFleetId('session_other'), 'session_first', 'claude-cloud-a'), /joins as/)
})

test('a row that recorded the session keeps its own id, and one session recorded twice is refused', async t => {
  const { store, join: cloud } = fixture(t)
  await store.upsertAgent({ id: 'fleet:migrated', friendly_name: 'migrated', human: false, dead: false, metadata: { cloud_session_id: 'session_migrated', cloud_machine: 'claude-cloud-a' } })
  assert.deepEqual(await cloud.identity('session_migrated', 'claude-cloud-a'), { agent_id: 'fleet:migrated', joined: true })
  await cloud.claim('fleet:migrated', 'session_migrated', 'claude-cloud-a')
  await assert.rejects(cloud.claim(cloudSessionFleetId('session_migrated'), 'session_migrated', 'claude-cloud-a'), /joins as fleet:migrated/)
  await store.upsertAgent({ id: 'fleet:twice', friendly_name: 'twice', human: false, dead: false, metadata: { cloud_session_id: 'session_migrated', cloud_machine: 'claude-cloud-a' } })
  await assert.rejects(cloud.identity('session_migrated', 'claude-cloud-a'), /recorded on 2 agents/)
})

test('a derived id never lands on an unrelated or retired row', async t => {
  const { store, join: cloud } = fixture(t)
  await store.upsertAgent({ id: cloudSessionFleetId('session_taken'), friendly_name: 'unrelated', human: false, dead: false })
  await store.upsertAgent({ id: cloudSessionFleetId('session_retired'), friendly_name: 'retired', human: false, dead: true, metadata: { cloud_session_id: 'session_retired', cloud_machine: 'claude-cloud-a' } })
  await assert.rejects(cloud.identity('session_taken', 'claude-cloud-a'), /did not join from cloud session/)
  await assert.rejects(cloud.claim(cloudSessionFleetId('session_taken'), 'session_taken', 'claude-cloud-a'), /did not join from cloud session/)
  await assert.rejects(cloud.identity('session_retired', 'claude-cloud-a'), /was retired/)
})

test('two sessions whose derived ids collide cannot both claim the row, even concurrently', async t => {
  const { store, join: cloud } = fixture(t)
  const [first, second, id] = collidingSessions()
  const results = await Promise.allSettled([cloud.claim(id, first, 'claude-cloud-a'), cloud.claim(id, second, 'claude-cloud-a')])
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1, JSON.stringify(results.map(result => result.reason?.message || 'ok')))
  assert.match(results.find(result => result.status === 'rejected').reason.message, /did not join from cloud session/)
  assert.equal((await store.getAgent(id)).metadata.cloud_session_id, first)
})

test('the one-time migration records each Claude binding on its own row, and changes nothing without --apply', async t => {
  const { store, join: cloud } = fixture(t)
  const { migrateHostedBindings } = await import('../../scripts/claude-cloud-worker/migrate-hosted-bindings.mjs')
  await store.upsertAgent({ id: 'fleet:pm', friendly_name: 'pm', human: false, dead: false })
  await store.upsertAgent({ id: 'fleet:other', friendly_name: 'other', human: false, dead: false })
  const serverConfig = { cloudMachines: machines, hostedEvents: { namespace: 'n', callbackOrigins: [], bindings: [
    { recipientId: 'fleet:pm', hostedThreadId: 'cse_pmsession', tokenEnv: 'T', claudeCloud: { mode: 'cli', accountContext: '/accounts/a' } },
    { recipientId: 'fleet:other', hostedThreadId: 'session_other', tokenEnv: 'U', claudeCloud: { mode: 'cli', accountContext: '/accounts/unconfigured' } },
    { recipientId: 'fleet:chatgpt', hostedThreadId: 'thread', tokenEnv: 'V' },
  ] } }
  const lines = []
  const dry = await migrateHostedBindings({ serverConfig, fleetStore: store, log: line => lines.push(line) })
  assert.deepEqual(dry.map(row => [row.recipientId, row.problem]), [['fleet:pm', null], ['fleet:other', '0 cloudMachines entries use account context /accounts/unconfigured']])
  assert.equal((await store.getAgent('fleet:pm')).metadata?.cloud_session_id, undefined)
  assert.match(lines.at(-1), /Dry run: nothing changed/)
  await migrateHostedBindings({ serverConfig, fleetStore: store, apply: true, log: () => {} })
  const pm = await store.getAgent('fleet:pm')
  assert.equal(pm.metadata.cloud_session_id, 'session_pmsession')
  assert.equal(pm.metadata.cloud_machine, 'claude-cloud-a')
  assert.equal((await store.getAgent('fleet:other')).metadata?.cloud_session_id, undefined)
  assert.deepEqual(await cloud.identity('session_pmsession', 'claude-cloud-a'), { agent_id: 'fleet:pm', joined: true })
})
