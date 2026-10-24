import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { createCloudJoin } from './cloud-join.mjs'
import { createCloudLaunch } from './cloud-launch.mjs'
import { cloudSessionFleetId } from '../../shared/cloud-session-identity.mjs'

const root = mkdtempSync(join(tmpdir(), 'tlda-cloud-launch-'))
process.env.TLDA_CONFIG_DIR = root
after(() => rmSync(root, { recursive: true, force: true }))
const { FleetStore } = await import('./fleet-store.mjs')
const machines = { 'claude-cloud-a': { provider: 'claude', accountContext: '/accounts/a' } }

function fixture(t, queueCli) {
  const store = new FleetStore(join(root, randomBytes(5).toString('hex') + '.db'), { taskDoc: false })
  t.after(() => store.close())
  const calls = []
  const launch = createCloudLaunch({ machines, fleetStore: store, cloudJoin: createCloudJoin({ machines, fleetStore: store }),
    queueCli: async request => { calls.push(request); return queueCli(request, calls.length) } })
  return { store, calls, launch }
}
const created = session => async () => ({ stdout: JSON.stringify({ ok: true, session_id: session }), stderr: '', exitCode: 0 })

test('two launches under one name start one session', async t => {
  let release
  const gate = new Promise(done => { release = done })
  const { calls, launch } = fixture(t, async () => { await gate; return created('session_once')() })
  const first = launch({ machine: 'claude-cloud-a', name: 'twin', prompt: 'go' })
  await assert.rejects(launch({ machine: 'claude-cloud-a', name: 'twin', prompt: 'go' }), /name "twin" is unavailable: another launch under it is in progress/)
  release()
  assert.equal((await first).agent_id, cloudSessionFleetId('session_once'))
  assert.equal(calls.length, 1)
  await assert.rejects(launch({ machine: 'claude-cloud-a', name: 'twin', prompt: 'go' }), /name "twin" is unavailable: .*"kind":"friendly_name"/)
  assert.equal(calls.length, 1, 'a held name never reaches the CLI')
})

test('a CLI that gives no answer is an unknown outcome, not retried', async t => {
  const { calls, launch } = fixture(t, async () => { throw Object.assign(new Error('killed'), { signal: 'SIGTERM' }) })
  await assert.rejects(launch({ machine: 'claude-cloud-a', name: 'lost', prompt: 'go' }), /launch outcome unknown: .* gave no answer \(SIGTERM\); a session may have been created and was not retried/)
  assert.equal(calls.length, 1)
})

test('a CLI answer without a session is reported by its own fields, one bounded line', async t => {
  const { store, launch } = fixture(t, async (request, n) => n === 1
    ? { stdout: JSON.stringify({ ok: false, error: 'quota\u001b[31m exceeded\n' + 'x'.repeat(400) }), stderr: 'ignored', exitCode: 1 }
    : { stdout: 'not json\u0007', stderr: 'boom\nline two', exitCode: 2 })
  const json = await launch({ machine: 'claude-cloud-a', name: 'refused', prompt: 'go' }).catch(error => error.message)
  assert.match(json, /did not report a new session \(exit 1; ok=false error="quota \[31m exceeded x+"\)$/)
  assert.ok(!/[\u0000-\u001f]/.test(json) && json.length < 500, json)
  await assert.rejects(launch({ machine: 'claude-cloud-a', name: 'refused', prompt: 'go' }), /\(exit 2; stdout "not json"; stderr "boom line two"\)$/)
  assert.deepEqual(await store.getLiveAgentsByFriendlyName('refused'), [])
})

test('a created session whose registration fails is reported with its session and agent', async t => {
  const { store, launch } = fixture(t, created('session_taken'))
  await store.upsertAgent({ id: cloudSessionFleetId('session_taken'), friendly_name: 'unrelated', human: false, dead: false })
  await assert.rejects(launch({ machine: 'claude-cloud-a', name: 'orphan', prompt: 'go' }),
    new RegExp(`^Error: launched https://claude.ai/code/session_taken, but its registration as ${cloudSessionFleetId('session_taken')} named "orphan" is incomplete: .*did not join from cloud session`))
  // The name is free again once the failed launch has ended.
  assert.deepEqual(await store.getLiveAgentsByFriendlyName('orphan'), [])
})
