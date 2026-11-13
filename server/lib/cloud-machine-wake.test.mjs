import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { createCloudMachineWake } from './cloud-machine-wake.mjs'
import { cloudSessionFleetId, validateCloudMachinesConfig } from '../../shared/cloud-session-identity.mjs'
import { validateServerConfigTopLevel } from '../../shared/daemon-config-schema.mjs'

const root = mkdtempSync(join(tmpdir(), 'tlda-cloud-machine-wake-'))
process.env.TLDA_CONFIG_DIR = root
after(() => rmSync(root, { recursive: true, force: true }))
const { FleetStore } = await import('./fleet-store.mjs')
const machines = { 'claude-cloud-test': { provider: 'claude', accountContext: '/accounts/test' } }

async function fixture(t) {
  const store = new FleetStore(join(root, randomBytes(5).toString('hex') + '.db'), { taskDoc: false })
  t.after(() => store.close())
  const calls = []
  const queueCli = async request => { calls.push(request); return { exitCode: 0, stdout: JSON.stringify({ ok: true, session_id: request.argv[2] }) } }
  return { store, calls, wake: createCloudMachineWake({ machines, fleetStore: store, queueCli }) }
}

test('a session derives one stable fleet id; cse_ and session_ forms agree', () => {
  const id = cloudSessionFleetId('session_01ABCdef')
  assert.match(id, /^fleet:[0-9a-f]{8}$/)
  assert.equal(cloudSessionFleetId('cse_01ABCdef'), id)
  assert.notEqual(cloudSessionFleetId('session_01ABCdeg'), id)
  assert.throws(() => cloudSessionFleetId('fleet:abc'), /Not a cloud session id/)
})

test('cloudMachines is a closed, validated server.yaml key', () => {
  assert.deepEqual(validateServerConfigTopLevel({ cloudMachines: machines }).cloudMachines, machines)
  assert.deepEqual(
    validateCloudMachinesConfig({ 'muse-cloud-dev': { provider: 'muse', appSurfaceDaemon: 'mini:testing' } }),
    { 'muse-cloud-dev': { provider: 'muse', appSurfaceDaemon: 'mini:testing' } },
  )
  assert.throws(() => validateCloudMachinesConfig({ 'Bad Name': machines['claude-cloud-test'] }), /machine name/)
  assert.throws(() => validateCloudMachinesConfig({ x: { provider: 'codex', accountContext: '/a' } }), /provider must be "claude"/)
  assert.throws(() => validateCloudMachinesConfig({ x: { provider: 'claude', accountContext: 'relative' } }), /absolute path/)
  assert.throws(() => validateCloudMachinesConfig({ x: { provider: 'claude', accountContext: '/a', token: 't' } }), /supports only/)
  assert.throws(
    () => validateCloudMachinesConfig({ x: { provider: 'muse', launch: { routineId: 'trig_a', tokenEnv: 'TLDA_LAUNCH_TOKEN' } } }),
    /launch is only supported for provider "claude"/,
  )
})

test('only an agent routed to a configured cloud machine is a cloud agent', async t => {
  const { store, wake } = await fixture(t)
  await store.upsertAgent({ id: 'fleet:local', friendly_name: 'local', human: false, dead: false })
  await store.setAgentDaemonRoute('fleet:local', 'mini:testing')
  assert.equal(await wake.route('fleet:local'), null)
  assert.equal(await wake.route('fleet:nobody'), null)
  const id = cloudSessionFleetId('session_route')
  await store.upsertAgent({ id, friendly_name: 'cloud', human: false, dead: false, metadata: { kind: 'claude', cloud_session_id: 'session_route', cloud_machine: 'claude-cloud-test' } })
  await store.setAgentDaemonRoute(id, 'claude-cloud-test:cloud')
  assert.deepEqual(await wake.route(id), { machine: 'claude-cloud-test', accountContext: '/accounts/test', sessionId: 'session_route', problem: null })
})

test('waking a cloud agent queues one notice into its own session under its account', async t => {
  const { store, calls, wake } = await fixture(t)
  const id = cloudSessionFleetId('session_wake')
  await store.upsertAgent({ id, friendly_name: 'cloud', human: false, dead: false, metadata: { kind: 'claude', cloud_session_id: 'session_wake', cloud_machine: 'claude-cloud-test' } })
  await store.setAgentDaemonRoute(id, 'claude-cloud-test:cloud')
  await store.upsertAgent({ id: 'fleet:sender', friendly_name: 'sender', human: true })
  const row = await store.insertEventRecord({ type: 'chat', from: 'fleet:sender', to: id, text: 'hello', timestamp: '2026-10-24T00:00:00.000Z', unread: true }, { notify: false })
  const eventId = Number(row.id ?? row)
  const result = await wake.notify(id, { sourceEventId: eventId })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.channel, 'claude-cloud-cli')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].argv, ['-p', '--cloud', 'session_wake', '--output-format', 'json'])
  assert.equal(calls[0].accountContext, '/accounts/test')
  assert.match(calls[0].stdin, new RegExp(`#${eventId}\\. Check inbox`))
  // The store's claim makes a repeated notification for the same event a replay.
  const again = await wake.notify(id, { sourceEventId: eventId })
  assert.equal(again.dispatch?.duplicate, true)
  assert.equal(calls.length, 1)
})

test('a cloud route without a joined session fails by name, never silently', async t => {
  const { store, calls, wake } = await fixture(t)
  await store.upsertAgent({ id: 'fleet:nosession', friendly_name: 'nosession', human: false, dead: false })
  await store.setAgentDaemonRoute('fleet:nosession', 'claude-cloud-test:cloud')
  const result = await wake.notify('fleet:nosession', { sourceEventId: 1 })
  assert.equal(result.ok, false)
  assert.match(result.reason, /carries no joined cloud session/)
  assert.equal(calls.length, 0)
})

test('a route under a machine other than the one the row joined under is reported, not followed', async t => {
  const { store, calls, wake } = await fixture(t)
  await store.upsertAgent({ id: 'fleet:moved', friendly_name: 'moved', human: false, dead: false, metadata: { cloud_session_id: 'session_moved', cloud_machine: 'claude-cloud-elsewhere' } })
  await store.setAgentDaemonRoute('fleet:moved', 'claude-cloud-test:cloud')
  const result = await wake.notify('fleet:moved', { sourceEventId: 1 })
  assert.equal(result.ok, false)
  assert.match(result.reason, /routed to cloud machine claude-cloud-test joined under "claude-cloud-elsewhere"/)
  assert.equal(calls.length, 0)
})

test('a Muse cloud machine route is not claimed by Claude CLI wake so broker delivery handles it', async t => {
  const store = new FleetStore(join(root, randomBytes(5).toString('hex') + '.db'), { taskDoc: false })
  t.after(() => store.close())
  const wake = createCloudMachineWake({
    machines: { ...machines, 'muse-cloud-test': { provider: 'muse' } },
    fleetStore: store,
    queueCli: async () => assert.fail('Muse cloud worker must not invoke Claude CLI wake'),
  })
  const id = cloudSessionFleetId('019a0000-0000-7000-8000-000000000099', 'muse')
  await store.upsertAgent({ id, friendly_name: 'muse-cloud', human: false, dead: false, metadata: { kind: 'muse', cloud_session_id: '019a0000-0000-7000-8000-000000000099', cloud_machine: 'muse-cloud-test' } })
  await store.setAgentDaemonRoute(id, 'muse-cloud-test:cloud')
  assert.equal(await wake.route(id), null)
})
