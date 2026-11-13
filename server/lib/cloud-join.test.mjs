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
  // The claim alone is not a finished join: a reservation interrupted here is
  // made again on the next start rather than skipped forever.
  assert.deepEqual(await cloud.identity('cse_first', 'claude-cloud-a'), { agent_id: id, joined: false })
  await cloud.claim(id, 'session_first', 'claude-cloud-a')
  await store.updateAgentMeta(id, { mintSubscriptionsWrittenAt: '2026-10-24T00:00:00.000Z' })
  assert.deepEqual(await cloud.identity('cse_first', 'claude-cloud-a'), { agent_id: id, joined: true })
  await assert.rejects(cloud.identity('session_first', 'claude-cloud-b'), /joined under cloud machine claude-cloud-a, not claude-cloud-b/)
  await assert.rejects(cloud.claim(id, 'session_first', 'claude-cloud-b'), /joined under cloud machine claude-cloud-a/)
  await assert.rejects(cloud.claim(cloudSessionFleetId('session_other'), 'session_first', 'claude-cloud-a'), /joins as/)
})

test('a row that recorded the session keeps its own id, and one session recorded twice is refused', async t => {
  const { store, join: cloud } = fixture(t)
  await store.upsertAgent({ id: 'fleet:migrated', friendly_name: 'migrated', human: false, dead: false, metadata: { cloud_session_id: 'session_migrated', cloud_machine: 'claude-cloud-a', mintSubscriptionsWrittenAt: '2026-10-23T00:00:00.000Z' } })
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

async function correctionFixture(t, readSession) {
  const { store, join: cloud } = fixture(t)
  const sessionId = 'session_correct'
  const agentId = cloudSessionFleetId(sessionId)
  await cloud.claim(agentId, sessionId, 'claude-cloud-a')
  await store.updateAgentMeta(agentId, { mintSubscriptionsWrittenAt: '2026-10-24T00:00:00Z', retained: 'keep' })
  await store.setAgentDaemonRoute(agentId, 'claude-cloud-a:cloud')
  return { store, sessionId, agentId, args: { agentId, sessionId, fromMachine: 'claude-cloud-a', toMachine: 'claude-cloud-b' },
    cloud: createCloudJoin({ machines, fleetStore: store, readSession }) }
}

const ownership = async (account, sessionId) => account === '/accounts/b' ? { status: 200, sessionId } : { status: 404, sessionId: null }

test('account correction dry run writes nothing; apply preserves the row and atomically moves its route', async t => {
  const { store, cloud, args, agentId } = await correctionFixture(t, ownership)
  const before = await store.getAgent(agentId)
  assert.equal((await cloud.reassociate(args)).applied, false)
  assert.deepEqual(await store.getAgent(agentId), before)
  assert.equal((await cloud.reassociate({ ...args, apply: true })).applied, true)
  const after = await store.getAgent(agentId)
  assert.deepEqual(after.metadata, { ...before.metadata, cloud_machine: 'claude-cloud-b' })
  assert.equal(after.id, before.id)
  assert.equal(after.friendly_name, before.friendly_name)
  assert.deepEqual(after.labels, before.labels)
  assert.equal((await store.getAgentDaemonRoute(agentId)).daemon_key, 'claude-cloud-b:cloud')
  assert.deepEqual(await cloud.identity(args.sessionId, 'claude-cloud-b'), { agent_id: agentId, joined: true })
  assert.deepEqual(await cloud.identity(args.sessionId, 'claude-cloud-a'), { agent_id: agentId, joined: true })
  await assert.rejects(cloud.claim(agentId, args.sessionId, 'claude-cloud-a'), /joined under cloud machine/)
})

test('a retained worker resolves its corrected identity only with fresh ownership proof and writes nothing', async t => {
  const reads = []
  const { store, cloud, args, agentId } = await correctionFixture(t, async (account, session) => {
    reads.push([account, session]); return ownership(account, session)
  })
  await cloud.reassociate({ ...args, apply: true })
  const before = await store.getAgent(agentId)
  reads.length = 0
  assert.deepEqual(await cloud.identity('cse_correct', 'claude-cloud-a'), { agent_id: agentId, joined: true })
  assert.deepEqual(reads, [['/accounts/b', 'session_correct'], ['/accounts/a', 'session_correct']])
  assert.deepEqual(await store.getAgent(agentId), before)
  assert.equal((await store.getAgentDaemonRoute(agentId)).daemon_key, 'claude-cloud-b:cloud')
  await assert.rejects(cloud.claim(agentId, args.sessionId, 'claude-cloud-a'), /joined under cloud machine/)
})

test('a mismatched identity lookup cannot use missing, ambiguous, wrong-session or expired ownership proof', async t => {
  for (const [currentStatus, targetStatus, returned] of [[200, 200, 'session_correct'], [401, 200, 'session_correct'], [404, 401, null], [404, 200, 'session_other']]) {
    const { store, agentId, sessionId } = await correctionFixture(t, ownership)
    await store.updateAgentMeta(agentId, { cloud_machine: 'claude-cloud-b' })
    await store.setAgentDaemonRoute(agentId, 'claude-cloud-b:cloud')
    const cloud = createCloudJoin({ machines, fleetStore: store, readSession: async account => ({ status: account === '/accounts/a' ? currentStatus : targetStatus, sessionId: returned }) })
    const before = await store.getAgent(agentId)
    await assert.rejects(cloud.identity(sessionId, 'claude-cloud-a'), /ownership not verified/)
    assert.deepEqual(await store.getAgent(agentId), before)
  }
})

test('unfinished reservations cannot use owner lookup, and a changed identity during proof is refused', async t => {
  const state = await correctionFixture(t, ownership)
  await state.store.updateAgentMeta(state.agentId, { cloud_machine: 'claude-cloud-b', mintSubscriptionsWrittenAt: null })
  await assert.rejects(state.cloud.identity(state.sessionId, 'claude-cloud-a'), /joined under cloud machine/)
  await state.store.updateAgentMeta(state.agentId, { mintSubscriptionsWrittenAt: '2026-10-30T00:00:00Z' })
  const cloud = createCloudJoin({ machines, fleetStore: state.store, readSession: async (account, session) => {
    if (account === '/accounts/b') await state.store.updateAgentMeta(state.agentId, { cloud_session_id: 'session_replaced' })
    return ownership(account, session)
  } })
  await assert.rejects(cloud.identity(state.sessionId, 'claude-cloud-a'), /did not join from cloud session|identity changed during owner verification/)
})

test('account correction refuses authentication errors, ambiguous ownership and a different returned session', async t => {
  for (const [currentStatus, targetStatus, returnedSession] of [[200, 200, 'session_correct'], [401, 200, 'session_correct'], [404, 401, null], [404, 200, 'session_other'], [404, 200, null]]) {
    const { store, cloud, args, agentId } = await correctionFixture(t, async account => ({ status: account === '/accounts/a' ? currentStatus : targetStatus, sessionId: returnedSession }))
    const before = await store.getAgent(agentId)
    await assert.rejects(cloud.reassociate({ ...args, apply: true }), /ownership not verified/)
    assert.deepEqual(await store.getAgent(agentId), before)
    assert.equal((await store.getAgentDaemonRoute(agentId)).daemon_key, 'claude-cloud-a:cloud')
  }
})

test('a route changed during the provider checks is never overwritten', async t => {
  let state
  state = await correctionFixture(t, async (account, sessionId) => {
    if (account === '/accounts/b') await state.store.setAgentDaemonRoute(state.agentId, 'claude-cloud-a:newer')
    return ownership(account, sessionId)
  })
  await assert.rejects(state.cloud.reassociate({ ...state.args, apply: true }), /changed during ownership verification/)
  assert.equal((await state.store.getAgent(state.agentId)).metadata.cloud_machine, 'claude-cloud-a')
  assert.equal((await state.store.getAgentDaemonRoute(state.agentId)).daemon_key, 'claude-cloud-a:newer')
})

test('a login snapshot taken before correction cannot restore the old account or route', async t => {
  const { store, cloud, args, agentId } = await correctionFixture(t, ownership)
  const stale = await store.getAgent(agentId)
  await cloud.reassociate({ ...args, apply: true })
  const corrected = await store.getAgent(agentId)
  assert.throws(() => store.commitCloudAgentLogin({ agent: stale, expectedMachine: 'claude-cloud-a',
    expectedSession: args.sessionId, daemonKey: 'claude-cloud-a:cloud' }), /association changed during login/)
  assert.deepEqual(await store.getAgent(agentId), corrected)
  assert.equal((await store.getAgentDaemonRoute(agentId)).daemon_key, 'claude-cloud-b:cloud')
  const loggedIn = store.commitCloudAgentLogin({ agent: { ...corrected, last_seen: '2026-10-30T00:00:00Z' },
    expectedMachine: 'claude-cloud-b', expectedSession: args.sessionId, daemonKey: 'claude-cloud-b:cloud' })
  assert.equal(loggedIn.metadata.cloud_machine, 'claude-cloud-b')
  assert.equal(loggedIn.last_seen, '2026-10-30T00:00:00Z')
})

test('a cloud login failure rolls the route back with its row', async t => {
  const { store, agentId, sessionId } = await correctionFixture(t, ownership)
  const before = await store.getAgent(agentId)
  const upsert = store.upsertAgent
  store.upsertAgent = agent => { upsert.call(store, agent); throw new Error('forced row failure') }
  assert.throws(() => store.commitCloudAgentLogin({ agent: { ...before, metadata: { ...before.metadata, retained: 'attempted' } },
    expectedMachine: 'claude-cloud-a', expectedSession: sessionId, daemonKey: 'claude-cloud-a:newer' }), /forced row failure/)
  assert.deepEqual(await store.getAgent(agentId), before)
  assert.equal((await store.getAgentDaemonRoute(agentId)).daemon_key, 'claude-cloud-a:cloud')
})

test('an association or session changed during checks, or a duplicated session, prevents correction', async t => {
  for (const change of [{ cloud_session_id: 'session_newer' }, { cloud_machine: 'claude-cloud-b' }]) {
    let state
    state = await correctionFixture(t, async (account, sessionId) => {
      if (account === '/accounts/b') await state.store.updateAgentMeta(state.agentId, change)
      return ownership(account, sessionId)
    })
    await assert.rejects(state.cloud.reassociate({ ...state.args, apply: true }), /changed during ownership verification/)
    assert.equal((await state.store.getAgentDaemonRoute(state.agentId)).daemon_key, 'claude-cloud-a:cloud')
  }
  const { store, cloud, args } = await correctionFixture(t, ownership)
  await store.upsertAgent({ id: 'fleet:duplicate', dead: false, metadata: { cloud_session_id: args.sessionId, cloud_machine: 'claude-cloud-a' } })
  await assert.rejects(cloud.reassociate({ ...args, apply: true }), /recorded on 2 agents/)
})

test('the one-time migration records each Claude binding on its own row, and changes nothing without --apply', async t => {
  const { store, join: cloud } = fixture(t)
  const { migrateHostedBindings } = await import('../../scripts/claude-cloud-worker/migrate-hosted-bindings.mjs')
  await store.upsertAgent({ id: 'fleet:pm', friendly_name: 'pm', human: false, dead: false, metadata: { mintSubscriptionsWrittenAt: '2026-10-23T00:00:00.000Z' } })
  await store.upsertAgent({ id: 'fleet:elsewhere', friendly_name: 'elsewhere', human: false, dead: false, metadata: { cloud_session_id: 'session_previous', cloud_machine: 'claude-cloud-a' } })
  await store.upsertAgent({ id: 'fleet:other', friendly_name: 'other', human: false, dead: false })
  const serverConfig = { cloudMachines: machines, hostedEvents: { namespace: 'n', callbackOrigins: [], bindings: [
    { recipientId: 'fleet:pm', hostedThreadId: 'cse_pmsession', tokenEnv: 'T', claudeCloud: { mode: 'cli', accountContext: '/accounts/a' } },
    { recipientId: 'fleet:other', hostedThreadId: 'session_other', tokenEnv: 'U', claudeCloud: { mode: 'cli', accountContext: '/accounts/unconfigured' } },
    { recipientId: 'fleet:elsewhere', hostedThreadId: 'session_new', tokenEnv: 'W', claudeCloud: { mode: 'cli', accountContext: '/accounts/a' } },
    { recipientId: 'fleet:chatgpt', hostedThreadId: 'thread', tokenEnv: 'V' },
  ] } }
  const lines = []
  const dry = await migrateHostedBindings({ serverConfig, fleetStore: store, log: line => lines.push(line) })
  assert.deepEqual(dry.map(row => [row.recipientId, row.problem]), [['fleet:pm', null], ['fleet:other', '0 cloudMachines entries use account context /accounts/unconfigured'],
    ['fleet:elsewhere', 'row already records cloud_session_id=session_previous cloud_machine=claude-cloud-a']])
  assert.equal((await store.getAgent('fleet:pm')).metadata?.cloud_session_id, undefined)
  assert.match(lines.at(-1), /Dry run: nothing changed/)
  await migrateHostedBindings({ serverConfig, fleetStore: store, apply: true, log: () => {} })
  const pm = await store.getAgent('fleet:pm')
  assert.equal(pm.metadata.cloud_session_id, 'session_pmsession')
  assert.equal(pm.metadata.cloud_machine, 'claude-cloud-a')
  assert.equal((await store.getAgent('fleet:other')).metadata?.cloud_session_id, undefined)
  assert.equal((await store.getAgent('fleet:elsewhere')).metadata.cloud_session_id, 'session_previous', 'an existing record is never overwritten')
  assert.deepEqual(await cloud.identity('session_pmsession', 'claude-cloud-a'), { agent_id: 'fleet:pm', joined: true })
  const again = []
  await migrateHostedBindings({ serverConfig, fleetStore: store, apply: true, log: line => again.push(line) })
  assert.match(again[0], /fleet:pm session_pmsession: already recorded/)
})

test('the migration command needs an explicit existing database and its dry run writes nothing', async () => {
  const { execFileSync, spawnSync } = await import('node:child_process')
  const { createHash } = await import('node:crypto')
  const { existsSync, mkdirSync, readFileSync, writeFileSync } = await import('node:fs')
  const script = new URL('../../scripts/claude-cloud-worker/migrate-hosted-bindings.mjs', import.meta.url).pathname
  const dir = join(root, 'migrate-cli'); mkdirSync(dir)
  writeFileSync(join(dir, 'daemon.yaml'), JSON.stringify({ environments: { default: 'm', values: { m: { database: 'http://127.0.0.1:1', store: 'http://127.0.0.1:1', licenseKey: '' } } } }))
  writeFileSync(join(dir, 'server.yaml'), JSON.stringify({ cloudMachines: machines, hostedEvents: { namespace: 'n', callbackOrigins: [], bindings: [{ recipientId: 'fleet:pm', hostedThreadId: 'session_cli', tokenEnv: 'T', claudeCloud: { mode: 'cli', accountContext: '/accounts/a' } }] } }))
  const db = join(dir, 'fleet.db')
  const env = { PATH: process.env.PATH, HOME: dir, TLDA_CONFIG_DIR: dir, TLDA_ENV: 'm', T: 'x'.repeat(40) }
  const missing = spawnSync(process.execPath, [script], { env, encoding: 'utf8' })
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /TLDA_FLEET_DB must name the server's existing fleet database/)
  assert.equal(spawnSync(process.execPath, [script], { env: { ...env, TLDA_FLEET_DB: db }, encoding: 'utf8' }).status, 1, 'an absent database is not created')
  assert.equal(existsSync(db), false)
  const seed = new FleetStore(db, { taskDoc: false })
  await seed.upsertAgent({ id: 'fleet:pm', friendly_name: 'pm', human: false, dead: false })
  seed.close()
  const digest = () => createHash('sha256').update(readFileSync(db)).digest('hex')
  const before = digest()
  const out = execFileSync(process.execPath, [script], { env: { ...env, TLDA_FLEET_DB: db }, encoding: 'utf8' })
  assert.match(out, /fleet:pm session_cli: would record/)
  assert.equal(digest(), before, 'the dry run leaves the database byte-identical')
  // A WAL-mode reader may create the -wal/-shm pair; it must hold no frames.
  assert.ok(!existsSync(db + '-wal') || readFileSync(db + '-wal').length === 0, 'and writes nothing to the write-ahead log')
})

test('a Muse cloud machine joins with a Muse session id, records kind: muse, and refuses cross-machine claims or reassociation', async t => {
  const store = new FleetStore(join(root, randomBytes(5).toString('hex') + '.db'), { taskDoc: false })
  t.after(() => store.close())
  const museMachines = {
    ...machines,
    'muse-cloud-a': { provider: 'muse' },
    'muse-cloud-b': { provider: 'muse' },
  }
  const cloud = createCloudJoin({ machines: museMachines, fleetStore: store, readSession: ownership })
  const sessionId = '019a0000-0000-7000-8000-000000000042'
  const id = cloudSessionFleetId(sessionId, 'muse')
  assert.notEqual(id, 'fleet:019a0000')
  assert.deepEqual(await cloud.identity(sessionId, 'muse-cloud-a'), { agent_id: id, joined: false })
  await cloud.claim(id, sessionId, 'muse-cloud-a')
  const row = await store.getAgent(id)
  assert.equal(row.metadata.kind, 'muse')
  assert.equal(row.metadata.cloud_session_id, sessionId)
  assert.equal(row.metadata.cloud_machine, 'muse-cloud-a')
  assert.equal(row.metadata.shell, true)
  await store.updateAgentMeta(id, { mintSubscriptionsWrittenAt: '2026-11-12T00:00:00.000Z' })
  assert.deepEqual(await cloud.identity(sessionId, 'muse-cloud-a'), { agent_id: id, joined: true })
  await assert.rejects(cloud.identity(sessionId, 'muse-cloud-b'), /joined under cloud machine muse-cloud-a, not muse-cloud-b/)
  await assert.rejects(cloud.claim(id, sessionId, 'muse-cloud-b'), /joined under cloud machine muse-cloud-a, not muse-cloud-b/)
  await assert.rejects(cloud.identity('bad session with spaces', 'muse-cloud-a'), /Muse cloud session id/)
  await assert.rejects(cloud.reassociate({ agentId: id, sessionId, fromMachine: 'muse-cloud-a', toMachine: 'muse-cloud-b', apply: true }), /only supported for Claude cloud machines/)
})
