import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { FleetStoreClient } from './fleet-store-client.mjs'
import { createHostedEvents } from './hosted-events.mjs'
import { validateHostedEventsConfig } from '../../shared/hosted-events-config.mjs'
import { FleetStore } from './fleet-store.mjs'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const worker = 'fleet:hosted', peer = 'fleet:peer', other = 'fleet:other', token = 'x'.repeat(64)
async function setup(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-hosted-messaging-'))
  const store = new FleetStoreClient(join(root, 'fleet.db'), { taskDoc: false })
  await store.ready()
  t.after(async () => { await store.close(); rmSync(root, { recursive: true, force: true }) })
  for (const id of [worker, peer, other]) await store.upsertAgent({ id, friendly_name: id.slice(6), labels: id === peer ? ['approved'] : [], last_seen: '2026-01-01T00:00:00Z' })
  const bindingConfig = { recipientId: worker, hostedThreadId: 'existing-thread', tokenEnv: 'HOSTED_TOKEN', ...options.binding }
  const config = { namespace: 'messaging-test', callbackOrigins: [], bindings: [bindingConfig] }
  const sends = [], environment = { HOSTED_TOKEN: token }
  const sendChat = options.sendChat || (async (payload, guards) => { await guards?.authorizeRecipients?.([peer]); sends.push(payload); return { ok: true, event_ids: [42], recipients: [peer] } })
  const service = createHostedEvents(config, { fleetStore: store, environment, sendChat })
  const binding = await service.authenticate('Bearer ' + token)
  return { store, sends, service, binding, config, environment,
    call: (name, args = {}) => service.tool(binding, name, args),
    event: args => store.insertEventRecord({ type: 'chat', from: peer, to: worker, text: 'input', ...args }, { notify: false }),
  }
}

test('existing bindings keep reply catalog; reads do not grant chat; scope config is strict', async t => {
  const f = await setup(t, { binding: { fleetRead: true } })
  const names = f.service.tools(f.binding).map(tool => tool.name)
  assert.ok(names.includes('reply')); assert.equal(names.includes('roster'), false); assert.equal(names.includes('chat'), false)
  await assert.rejects(f.call('roster'), /Discovery scope is not configured/)
  await assert.rejects(f.call('chat', { to: peer, message: 'no send scope' }), /not configured/)
  const disabled = await setup(t, { binding: { fleetRead: true, fleetChat: false } })
  assert.equal(disabled.service.tools(disabled.binding).some(tool => ['chat', 'roster'].includes(tool.name)), false)
  for (const fleetChat of [true, {}, { mode: 'all' }, { mode: 'scoped' }, { mode: 'scoped', to: '(' }, { mode: 'local', to: peer }, { mode: 'local', from: other }]) {
    assert.throws(() => validateHostedEventsConfig({ ...f.config, bindings: [{ ...f.config.bindings[0], fleetChat }] }))
  }
})

test('scoped chat uses binding sender, local recipient expressions and bounded fanout', async t => {
  const f = await setup(t, { binding: { fleetChat: { mode: 'scoped', to: 'approved' } } })
  const names = f.service.tools(f.binding).map(tool => tool.name)
  assert.ok(names.includes('chat')); assert.equal(names.includes('reply'), false)
  const args = { to: 'approved & !other', message: 'hello', request_id: 'same' }
  await f.call('chat', args); await f.call('chat', args)
  assert.deepEqual(f.sends[0], f.sends[1]); assert.equal(f.sends[0].from, worker)
  assert.equal(f.sends[0].to, args.to); assert.equal(f.sends[0].max_recipients, 5)
  assert.match(f.sends[0]._tempId, /^hosted-chat-/)
  for (const extra of [{ from: other }, { hosted_thread_id: 'other-thread' }, { fleetChat: { mode: 'local' } }, { max_recipients: 0 }, { request_id: '' }, { reply_to: 0 }]) {
    await assert.rejects(f.call('chat', { ...args, ...extra }))
  }
  for (const to of [other, 'approved | other', 'missing']) await assert.rejects(f.call('chat', { ...args, to }))
  await assert.rejects(f.call('chat', { ...args, message: 'é'.repeat(33000) }), /64000/)
  const local = await setup(t, { binding: { fleetChat: { mode: 'local' } } })
  await local.call('chat', { to: `${peer} | ${other}`, message: 'two' })
  await assert.rejects(local.call('chat', { to: `${peer} | ${other}`, message: 'two', max_recipients: 1 }), /max_recipients/)
})

test('authorization is checked against actual dispatcher recipients, not just preview resolution', async t => {
  const f = await setup(t, { binding: { fleetChat: { mode: 'scoped', to: peer } },
    sendChat: async (_payload, guards) => { await guards.authorizeRecipients([other]); throw new Error('must never dispatch') } })
  await assert.rejects(f.call('chat', { to: peer, message: 'preview allowed' }), /outside the approved/)
})

test('message references require existing read access and cannot grant a destination', async t => {
  const f = await setup(t, { binding: { fleetChat: { mode: 'scoped', to: peer } } })
  const addressed = await f.event({}), foreign = await f.event({ to: other })
  await f.call('chat', { to: peer, message: 'context', reply_to: addressed.id })
  assert.equal(f.sends[0].metadata.reply_to, addressed.id)
  await assert.rejects(f.call('chat', { to: peer, message: 'foreign', reply_to: foreign.id }), /not readable/)
  await assert.rejects(f.call('chat', { message: 'context alone', reply_to: addressed.id }), /requires to/)
  await assert.rejects(f.call('chat', { to: other, message: 'reference is not permission', reply_to: addressed.id }), /outside the approved/)
  const wide = await setup(t, { binding: { fleetRead: true, fleetChat: { mode: 'local' } } })
  const readable = await wide.event({ to: other })
  await wide.call('chat', { to: peer, message: 'already authorized history', reply_to: readable.id })
})

test('old reply and migrated chat preserve the same durable key and stable request identity', async t => {
  const f = await setup(t, { binding: { fleetChat: { mode: 'scoped', to: peer } } })
  const input = await f.event({})
  const args = { event_id: input.id, message: 'result', request_id: 'probe-17' }
  await f.call('reply', args)
  await f.call('chat', { to: peer, message: args.message, request_id: args.request_id, reply_to: input.id, max_recipients: 1 })
  assert.equal(f.sends[0]._tempId, f.sends[1]._tempId)
  await f.call('chat', { to: peer, message: 'different result', request_id: args.request_id, reply_to: input.id, max_recipients: 1 })
  assert.notEqual(f.sends[1]._tempId, f.sends[2]._tempId)
  assert.equal(f.sends[1].metadata.client_request_key, f.sends[2].metadata.client_request_key)
  assert.notEqual(f.sends[1].metadata.client_request_hash, f.sends[2].metadata.client_request_hash)
})

test('addressed delegation input migrates from legacy reply without new read or destination authority', async t => {
  const f = await setup(t, { binding: { fleetChat: { mode: 'scoped', to: peer } } })
  const delegated = await f.event({ type: 'delegate' })
  const args = { event_id: delegated.id, message: 'delegated result', request_id: 'delegated-result' }
  await f.call('reply', args)
  await f.call('chat', { to: peer, reply_to: delegated.id, message: args.message, request_id: args.request_id, max_recipients: 1 })
  assert.equal(f.sends[0]._tempId, f.sends[1]._tempId)
  const foreign = await f.event({ type: 'delegate', to: other })
  await assert.rejects(f.call('chat', { to: peer, reply_to: foreign.id, message: 'not readable' }), /not readable/)
  await assert.rejects(f.call('chat', { to: other, reply_to: delegated.id, message: 'no authority' }), /outside the approved/)
})

test('canonical request identity survives store restart and refuses conflicting content', async t => {
  const f = await setup(t)
  const chat = await f.event({ metadata: { client_request_key: 'stable-chat', client_request_hash: 'first' } })
  const amend = await f.event({ type: 'amend', metadata: { amends: chat.id, client_request_key: 'stable-amend', client_request_hash: 'second' } })
  assert.equal((await f.store.getChatRequestResult('stable-chat', 'first')).result.event_ids[0], chat.id)
  assert.equal((await f.store.getChatRequestResult('stable-amend', 'second')).result.amend_id, amend.id)
  assert.equal((await f.store.getChatRequestResult('stable-chat', 'changed')).conflict, true)
  const path = f.store.dbPath
  await f.store.close()
  const reopened = new FleetStoreClient(path, { taskDoc: false }); await reopened.ready()
  t.after(() => reopened.close())
  assert.equal((await reopened.getChatRequestResult('stable-chat', 'first')).result.event_ids[0], chat.id)
  assert.equal((await reopened.getChatRequestResult('stable-amend', 'changed')).conflict, true)
})

test('legacy materialization copies keep their metadata without claiming the authored request', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-legacy-request-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const path = join(root, 'fleet.db')
  const legacy = new FleetStore(path, { taskDoc: false })
  legacy.db.exec('DROP INDEX IF EXISTS idx_events_authored_request_key; DROP INDEX IF EXISTS idx_events_chat_request_key')
  const metadata = { client_request_key: 'legacy-send', client_request_hash: 'authored-hash', client_temp_id: 'legacy-send' }
  const chat = await legacy.insertEventRecord({ type: 'chat', from: worker, to: peer, text: 'body', metadata }, { notify: false })
  const copy = await legacy.insertEventRecord({ type: 'amend', from: worker, to: peer, text: 'body', metadata: { ...metadata, amends: chat.id } }, { notify: false })
  const before = legacy.db.prepare('SELECT id,type,text,metadata FROM events ORDER BY id').all()
  legacy.close()
  const store = new FleetStore(path, { taskDoc: false })
  t.after(() => store.close())
  assert.deepEqual(store.db.prepare('SELECT id,type,text,metadata FROM events ORDER BY id').all(), before)
  assert.equal(store.getChatRequestResult('legacy-send', 'authored-hash').result.event_ids[0], chat.id)
  assert.equal(store.getChatRequestResult('legacy-send', 'different').conflict, true)
  assert.equal(store.getEventById(copy.id).metadata.client_request_key, 'legacy-send')
  await assert.rejects(store.insertEventRecord({ type: 'chat', text: 'duplicate', metadata }, { notify: false }), /UNIQUE/)
  await assert.rejects(store.insertEventRecord({ type: 'amend', text: 'different authored request', metadata: { client_request_key: 'legacy-send', client_request_hash: 'different' } }, { notify: false }), /UNIQUE/)
  const source = readFileSync(new URL('../unified-server.mjs', import.meta.url), 'utf8')
  const start = source.indexOf('async function insertMaterializationAmend(')
  const end = source.indexOf('\nasync function replaceMaterializedPlaceholder(', start)
  assert.ok(start >= 0 && end > start)
  const materialize = vm.runInNewContext('(' + source.slice(start, end).trim() + ')', {
    fleetStore: store, measureHotOp: (_name, _detail, run) => run(), broadcastEvent() {},
  })
  const newCopy = await materialize({ eventId: chat.id, metadata })
  assert.equal(store.getEventById(newCopy).metadata.client_request_key, undefined)
  assert.equal(store.getEventById(newCopy).metadata.client_request_hash, undefined)
  assert.equal(store.getEventById(chat.id).metadata.client_request_key, 'legacy-send')
})

test('amend is limited to own messages and all original recipients within current scope', async t => {
  const calls = []
  const f = await setup(t, { binding: { fleetChat: { mode: 'scoped', to: peer } }, sendChat: async (payload, guard) => { await guard.authorizeRecipients([peer]); calls.push({ payload, type: guard.type }); return { ok: true } } })
  const own = await f.event({ from: worker, to: peer }), forbidden = await f.event({ from: worker, to: [peer, other] }), foreign = await f.event({})
  const args = { amend_id: own.id, message: 'corrected', request_id: 'amend-1' }
  await f.call('chat', args); await f.call('chat', args)
  assert.equal(calls[0].type, 'amend'); assert.deepEqual(calls[0], calls[1])
  assert.equal(calls[0].payload.operation_id, calls[0].payload.metadata.client_request_key)
  for (const bad of [{ ...args, amend_id: forbidden.id }, { ...args, amend_id: foreign.id }, { ...args, to: other }, { ...args, reply_to: own.id }]) await assert.rejects(f.call('chat', bad))
})

test('roster applies local filters and scope before rows, totals or name-history disclosure; reads remain passive', async t => {
  const f = await setup(t, { binding: { fleetRead: true, fleetChat: { mode: 'scoped', to: peer } } })
  const before = await f.store.getAgent(worker), input = await f.event({})
  const roster = await f.call('roster')
  assert.deepEqual(roster.agents.map(row => row.id), [peer]); assert.equal(roster.totals.total, 1)
  assert.equal(roster.wholeFleet.total, 1); assert.equal(roster.matched, 1)
  const denied = await f.call('roster', { filter: other })
  assert.equal(denied.agents.length, 0); assert.deepEqual(denied.resolved_elsewhere, [])
  assert.equal((await f.call('roster', { filter: 'PEER & !other', limit: 1 })).agents[0].id, peer)
  assert.equal((await f.call('roster', { filter: 'PEER &amp; !other' })).agents[0].id, peer)
  assert.equal((await f.store.getAgent(worker)).last_seen, before.last_seen)
  assert.equal(await f.store.isUnreadPending(input.id, worker), true)
  for (const args of [{ limit: 501 }, { limit: 0 }, { filter: '(' }, { from: peer }, { cursor: 'not-in-local-schema' }]) await assert.rejects(f.call('roster', args))
  const unreadable = await setup(t, { binding: { fleetChat: { mode: 'local' } } })
  await assert.rejects(unreadable.call('roster'), /read access is not configured/)
  const wide = await setup(t, { binding: { fleetChat: { mode: 'local' }, fleetRead: true } })
  const limited = await wide.call('roster', { limit: 1 })
  assert.equal(limited.has_more, true); assert.equal(limited.matched, 3)
  assert.match(limited.pagination, /roster\(/); assert.doesNotMatch(limited.pagination, /GET \/api/)
  assert.equal(limited.nextCursor, undefined)
  delete f.environment.HOSTED_TOKEN
  await assert.rejects(f.call('chat', { to: peer, message: 'revoked' }), /revoked/)
  await assert.rejects(f.call('roster'), /revoked/)
})
