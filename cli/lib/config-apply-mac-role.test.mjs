import test from 'node:test'
import assert from 'node:assert/strict'
import { validateHostedRoleAddition, transitionMacRoleConfig } from './config-apply-mac-role.mjs'

const binding = (id, session) => ({ recipientId: id, hostedThreadId: session, tokenEnv: 'OWNER_TOKEN', claudeCloud: { mode: 'cli', accountContext: '/srv/claude/owner' }, fleetChat: { mode: 'local' }, documentRead: true, fleetRead: true })
const before = { tokenGating: true, hostedEvents: { namespace: 'role', callbackOrigins: [], bindings: [binding('fleet:old', 'session_old')] } }
const desired = () => ({ ...structuredClone(before), hostedEvents: { ...structuredClone(before.hostedEvents), bindings: [...structuredClone(before.hostedEvents.bindings), binding('fleet:new', 'session_new')] } })

test('role apply admits an addition for the existing Claude owner without changing the old seat', () => {
  assert.deepEqual(validateHostedRoleAddition(before, desired()).map(b => b.recipientId), ['fleet:new'])
  assert.deepEqual(validateHostedRoleAddition(before, structuredClone(before)), [])
})

test('role apply refuses changes outside the approved owner binding addition', () => {
  const cases = [
    d => { d.tokenGating = false },
    d => { d.hostedEvents.namespace = 'other' },
    d => { d.hostedEvents.bindings.shift() },
    d => { d.hostedEvents.bindings[0].fleetRead = false },
    d => { d.hostedEvents.bindings[1].tokenEnv = 'NEW_TOKEN' },
    d => { d.hostedEvents.bindings[1].claudeCloud.accountContext = '/srv/claude/other' },
    d => { delete d.hostedEvents.bindings[1].claudeCloud },
  ]
  for (const change of cases) { const d = desired(); change(d); assert.throws(() => validateHostedRoleAddition(before, d)) }
})

test('role apply verifies the requested state before claiming success', async () => {
  const calls = []
  const record = name => async () => { calls.push(name) }
  await transitionMacRoleConfig({ install: record('install'), stop: record('stop'), start: record('start'), verify: async rollback => calls.push('verify:' + rollback), restore: record('restore') })
  assert.deepEqual(calls, ['install', 'stop', 'start', 'verify:false'])
})

test('role apply restores exact previous authority before recovery startup and verifies recovery', async () => {
  const calls = []
  const record = name => async () => { calls.push(name) }
  await assert.rejects(transitionMacRoleConfig({ install: record('install'), stop: record('stop'), start: record('start'), restore: record('restore'), verify: async rollback => { calls.push('verify:' + rollback); if (!rollback) throw new Error('new binding refused') } }), /new binding refused; previous role configuration restored and verified/)
  assert.deepEqual(calls, ['install', 'stop', 'start', 'verify:false', 'stop', 'restore', 'start', 'verify:true'])
})

test('role apply reports failed recovery and does not claim restored service', async () => {
  await assert.rejects(transitionMacRoleConfig({ install: async () => {}, stop: async () => {}, start: async () => { throw new Error('start failed') }, restore: async () => {}, verify: async () => {} }), /start failed; role configuration rollback failed: start failed/)
})

test('a failed install precondition neither stops services nor overwrites a changed authority', async () => {
  const unexpected = async () => { assert.fail('no role operation may run') }
  await assert.rejects(transitionMacRoleConfig({ install: async () => { throw new Error('authority changed') }, stop: unexpected, start: unexpected, restore: unexpected, verify: unexpected }), /authority changed/)
})
