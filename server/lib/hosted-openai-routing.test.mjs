import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import express from 'express'
import { createHostedEvents, HOSTED_EVENT_NAME, MCP_VERSION } from './hosted-events.mjs'
import { createHostedEventsRouter } from '../routes/hosted-events.mjs'
import { ownerLabelDigest, ownerLabelRecipientId, validateHostedEventsConfig } from '../../shared/hosted-events-config.mjs'
import { moveOwnerLabelAccount } from '../../scripts/hosted-owner-label-account.mjs'

const root = mkdtempSync(join(tmpdir(), 'tlda-openai-routing-'))
process.env.TLDA_CONFIG_DIR = root
writeFileSync(join(root, 'server.yaml'), '{}\n')
const { FleetStore } = await import('./fleet-store.mjs')
const { FleetStoreClient } = await import('./fleet-store-client.mjs')
after(() => rmSync(root, { recursive: true, force: true }))
const hash = value => createHash('sha256').update(value).digest('hex')
const session = { parent: 'opaque-parent-conversation', pm: 'opaque-pm-conversation', foreign: 'opaque-other-owner-conversation' }
const binding = name => ({ recipientId: `fleet:${name}`, hostedThreadId: `task-${name}`, tokenEnv: name === 'foreign' ? 'OTHER_TOKEN' : 'OWNER_TOKEN',
  openaiCloud: { owner: name === 'foreign' ? 'other-owner' : 'test-owner', sessionHash: hash(session[name]) },
  fleetChat: { mode: 'scoped', to: 'fleet:peer' }, fleetRead: true, documentRead: true })
const config = () => ({ namespace: 'openai-test', callbackOrigins: ['https://callback.example'], bindings: [binding('parent'), binding('pm'), binding('foreign')] })
const enableLabels = c => { c.ownerLabelEnrollment = { enabled: true, templateRecipientId: 'fleet:pm', maxMembers: 3 } }
const eventParams = (recipient, path = recipient) => ({ name: HOSTED_EVENT_NAME, arguments: { recipient_id: `fleet:${recipient}` },
  delivery: { mode: 'webhook', url: `https://callback.example/${path}`, secret: 'whsec_' + Buffer.alloc(32, 3).toString('base64') }, ttlMs: 60000 })

// A label enrolled before accounts were recorded, as an older deployment's
// store holds it; no request can make one now. The service restores it.
async function legacyLabel(f, conversation) {
  const selectorHash = hash(conversation)
  const label = await f.store.resolveHostedOwnerLabel({ namespace: f.config.namespace, owner: 'test-owner', selectorHash,
    recipientId: ownerLabelRecipientId(f.config.namespace, 'test-owner', selectorHash),
    template: f.config.bindings.find(row => row.recipientId === f.config.ownerLabelEnrollment.templateRecipientId),
    maxMembers: f.config.ownerLabelEnrollment.maxMembers ?? 50 })
  await f.service.rehydrate()
  return { recipient_id: label.recipientId, hosted_thread_id: `owner-label-${ownerLabelDigest(f.config.namespace, 'test-owner', selectorHash)}` }
}

async function setup(t, customize = () => {}) {
  const store = new FleetStore(join(root, randomBytes(6).toString('hex') + '.db'), { taskDoc: false })
  const environment = { OWNER_TOKEN: randomBytes(32).toString('hex'), OTHER_TOKEN: randomBytes(32).toString('hex') }
  const selected = config(), claims = [], sends = [], posts = [], observations = []
  customize(selected, environment)
  for (const id of [...selected.bindings.map(row => row.recipientId), 'fleet:peer', 'fleet:outside']) {
    await store.upsertAgent({ id, friendly_name: id.slice(6), human: false, dead: false, metadata: { shell: 'reserved' } })
  }
  const post = async (url, request) => {
    const body = JSON.parse(request.body); posts.push({ url, body })
    return { status: 200, body: JSON.stringify(body.type === 'verification' ? { challenge: body.challenge } : {}) }
  }
  const service = createHostedEvents(selected, { fleetStore: store, environment, post, onClaim: id => claims.push(id),
    queueCli: async () => { throw new Error('this source check must not invoke a provider CLI') },
    sendChat: async (payload, guards) => {
      await guards?.authorizeRecipients?.(['fleet:peer']); sends.push(payload)
      const prior = await store.getChatRequestResult(payload.metadata.client_request_key, payload.metadata.client_request_hash)
      if (prior?.conflict) throw Object.assign(new Error('request id conflicts'), { code: 'request-id-conflict' })
      if (prior?.result) return prior.result
      const event = await store.insertEventRecord({ type: 'chat', from: payload.from, to: 'fleet:peer', text: payload.message, metadata: payload.metadata }, { notify: false })
      return { ok: true, event_ids: [Number(event.id)] }
    } })
  const app = express(); app.use(createHostedEventsRouter(service, { observe: value => observations.push(value) }))
  const server = app.listen(0, '127.0.0.1'); await new Promise(done => server.once('listening', done))
  t.after(async () => { server.closeAllConnections(); await new Promise(done => server.close(done)); store.close() })
  const url = `http://127.0.0.1:${server.address().port}/mcp/hosted`
  async function rpc(method, params = {}, { conversation, subject, credential = environment.OWNER_TOKEN, thread, raw } = {}) {
    const response = await fetch(url, { method: 'POST', headers: {
      authorization: 'Bearer ' + credential, 'content-type': 'application/json', 'mcp-protocol-version': MCP_VERSION, 'mcp-method': method,
      ...(method === 'tools/call' ? { 'mcp-name': params.name } : {}), ...(thread ? { 'x-tlda-hosted-thread': thread } : {}),
    }, body: raw ?? JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: {
      'io.modelcontextprotocol/protocolVersion': MCP_VERSION,
      'io.modelcontextprotocol/clientInfo': { name: 'isolated-http-test', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {},
      ...(conversation !== undefined ? { 'openai/session': conversation } : {}),
      // A ChatGPT client sends its account with every call. Unless a test names
      // one (or null, for none), each conversation stands for its own account.
      ...((subject === undefined && typeof conversation === 'string') ? { 'openai/subject': 'account-of-' + conversation }
        : (subject !== undefined && subject !== null) ? { 'openai/subject': subject } : {}),
    } } }) })
    return { status: response.status, headers: response.headers, body: await response.json() }
  }
  const call = (name, args = {}, options = {}) => rpc('tools/call', { name, arguments: args }, options)
  return { store, environment, config: selected, claims, sends, posts, observations, post, service, rpc, call }
}

test('owner-controlled labels enroll once over concurrent HTTP and inherit exact scopes', async t => {
  const f = await setup(t, enableLabels)
  const original = structuredClone(f.config.bindings)
  const replies = await Promise.all(Array.from({ length: 12 }, () => f.call('hosted_binding', {}, { conversation: 'new-unverified-label' })))
  assert.ok(replies.every(r => r.status === 200))
  const values = replies.map(r => r.body.result.structuredContent)
  assert.equal(new Set(values.map(v => v.recipient_id)).size, 1)
  assert.match(values[0].recipient_id, /^fleet:chatgpt-[a-f0-9]{24}$/)
  assert.equal(values[0].identity_trust, 'unverified-owner-controlled-label')
  assert.match(values[0].hosted_thread_id, /^owner-label-[a-f0-9]{64}$/)
  const rows = f.store.db.prepare('SELECT * FROM hosted_owner_labels').all()
  assert.equal(rows.length, 1)
  assert.deepEqual(JSON.parse(rows[0].template_json), original[1])
  assert.equal((await f.store.getAgent(values[0].recipient_id)).metadata.owner_controlled_label.attested, false)
  assert.ok((await f.store.getAliveAgents()).some(agent => agent.id === values[0].recipient_id))
  assert.deepEqual(f.config.bindings, original)
  assert.doesNotMatch(JSON.stringify(rows), /new-unverified-label/)
  assert.ok(!JSON.stringify(rows).includes(f.environment.OWNER_TOKEN))
})

test('new owner label has canonical inbound delivery and receives chat through HTTP inbox', async t => {
  const f = await setup(t, enableLabels)
  const conversation = 'inbound-label'
  const first = (await f.call('hosted_binding', {}, { conversation })).body.result.structuredContent
  // The fixture's ordinary unseeded peer is a control: direct addressing does
  // not invent a subscription in the canonical delivery resolver.
  assert.deepEqual(await f.store.resolveSubscriptionDeliveries('fleet:parent', 'fleet:peer', 'chat'), [])
  const deliveries = await f.store.resolveSubscriptionDeliveries('fleet:peer', first.recipient_id, 'chat')
  assert.ok(deliveries.some(d => d.recipient === first.recipient_id && d.direct && d.query === 'to:me'))
  const recipients = [...new Set(deliveries.map(d => d.recipient))]
  const event = await f.store.chat('fleet:peer', recipients, 'synthetic inbound delivery')
  const inbox = await f.call('inbox', {}, { conversation })
  assert.equal(inbox.status, 200)
  assert.ok(inbox.body.result.structuredContent.messages.some(row => row.id === event.id && row.text === 'synthetic inbound delivery'))
})

test('restart configuration cannot rebind a persisted dynamic ID to explicit owner or scopes', async t => {
  const f = await setup(t, enableLabels)
  const enrolled = (await f.call('hosted_binding', {}, { conversation: 'collision-label' })).body.result.structuredContent
  for (const source of ['pm', 'foreign']) {
    const changed = structuredClone(f.config)
    const explicit = { ...binding(source), recipientId: enrolled.recipient_id, hostedThreadId: 'conflicting-explicit-route',
      openaiCloud: { ...binding(source).openaiCloud, sessionHash: hash('different-selector') }, fleetChat: { mode: 'local' } }
    changed.bindings.push(explicit)
    assert.throws(() => createHostedEvents(changed, { fleetStore: f.store, environment: f.environment }), /reserved owner-label/)
  }
  assert.equal((await f.call('hosted_binding', {}, { conversation: 'collision-label' })).status, 200)
})

test('enrollment refuses foreign owners, invalid credentials, malformed selectors and default-off', async t => {
  const f = await setup(t, enableLabels)
  for (const options of [
    { conversation: 'new', credential: f.environment.OTHER_TOKEN },
    { conversation: 'new', credential: 'invalid' },
    { conversation: '' }, { conversation: 12 }, { conversation: 'x'.repeat(4097) },
    { conversation: 'new', thread: 'task-pm' },
  ]) assert.equal((await f.call('hosted_binding', {}, options)).status, options.credential === 'invalid' ? 401 : 403, JSON.stringify(options))
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM hosted_owner_labels').get().n, 0)
  const disabled = await setup(t, c => { enableLabels(c); c.ownerLabelEnrollment.enabled = false })
  assert.equal((await disabled.call('hosted_binding', {}, { conversation: 'new' })).status, 403)
})

test('cap is durable and concurrent different selectors cannot over-enroll', async t => {
  const f = await setup(t, enableLabels)
  assert.equal((await f.rpc('server/discover', {}, { conversation: 'ephemeral-probe-1' })).status, 200)
  assert.equal((await f.rpc('tools/list', {}, { conversation: 'ephemeral-probe-2' })).status, 200)
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM hosted_owner_labels').get().n, 0, 'discovery probes do not consume owner-label cap')
  const replies = await Promise.all(Array.from({ length: 10 }, (_, i) => f.call('hosted_binding', {}, { conversation: `label-${i}` })))
  assert.equal(replies.filter(r => r.status === 200).length, 3)
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM hosted_owner_labels').get().n, 3)
})

test('restart reuses persisted labels; death tombstone survives revival and consumes cap', async t => {
  const f = await setup(t, c => { enableLabels(c); c.ownerLabelEnrollment.maxMembers = 1 })
  const first = (await f.call('hosted_binding', {}, { conversation: 'restart-label' })).body.result.structuredContent
  // A separate store connection and service reconstruct exclusively from disk.
  const reopened = new FleetStore(f.store.dbPath, { taskDoc: false })
  t.after(() => reopened.close())
  const service = createHostedEvents(f.config, { fleetStore: reopened, environment: f.environment })
  const resolve = async () => service.resolveRequest(await service.authenticateOwner('Bearer ' + f.environment.OWNER_TOKEN), undefined,
    'tools/call', { _meta: { 'openai/session': 'restart-label', 'openai/subject': 'account-of-restart-label' } })
  const selected = await resolve()
  assert.equal(selected.binding.recipientId, first.recipient_id)
  assert.equal(selected.binding.hostedThreadId, first.hosted_thread_id)
  await reopened.markDead(first.recipient_id)
  await reopened.markAlive(first.recipient_id)
  assert.equal(await resolve(), null)
  assert.equal((await f.call('hosted_binding', {}, { conversation: 'fresh-label' })).status, 403)
  assert.ok(reopened.db.prepare('SELECT revoked_at FROM hosted_owner_labels').get().revoked_at)
})

test('owner enrollment policy rejects missing templates, invalid caps and unsupported fields', () => {
  for (const mutate of [
    p => { p.enabled = 'true' }, p => { p.templateRecipientId = 'fleet:absent' },
    p => { p.maxMembers = 0 }, p => { p.maxMembers = 10001 }, p => { p.maxMembers = 1.5 },
    p => { p.token = 'not-allowed' },
  ]) { const c = config(); enableLabels(c); mutate(c.ownerLabelEnrollment); assert.throws(() => validateHostedEventsConfig(c)) }
})

test('persisted labels refuse template scope changes, disabled policy and inactive template', async t => {
  const f = await setup(t, enableLabels)
  assert.equal((await f.call('hosted_binding', {}, { conversation: 'scope-label' })).status, 200)
  for (const mutate of [
    c => { c.bindings[1].fleetChat = { mode: 'local' } },
    c => { c.ownerLabelEnrollment.enabled = false },
  ]) {
    const c = structuredClone(f.config); mutate(c)
    const service = createHostedEvents(c, { fleetStore: f.store, environment: f.environment })
    const selected = await service.resolveRequest(await service.authenticateOwner('Bearer ' + f.environment.OWNER_TOKEN), undefined,
      'tools/call', { _meta: { 'openai/session': 'scope-label' } })
    assert.equal(selected, null)
  }
  await f.store.markDead('fleet:pm')
  assert.equal((await f.call('hosted_binding', {}, { conversation: 'scope-label' })).status, 403)
  assert.equal((await f.call('hosted_binding', {}, { conversation: 'another-label' })).status, 403)
})

test('dead-agent upsert also tombstones the exact selector without blocking a fresh label', async t => {
  const f = await setup(t, enableLabels)
  const first = (await f.call('hosted_binding', {}, { conversation: 'removed-label' })).body.result.structuredContent
  const agent = await f.store.getAgent(first.recipient_id)
  await f.store.upsertAgent({ ...agent, dead: true })
  await f.store.upsertAgent({ ...agent, dead: false })
  assert.equal((await f.call('hosted_binding', {}, { conversation: 'removed-label', subject: null })).status, 403)
  assert.equal((await f.call('hosted_binding', {}, { conversation: 'fresh-after-removal' })).status, 200)
})

test('OpenAI schema confines token sharing and full conversation selectors to one explicit owner', async t => {
  assert.doesNotThrow(() => validateHostedEventsConfig(config()))
  for (const mutate of [
    c => { c.bindings[1].openaiCloud.sessionHash = 'a'.repeat(16) },
    c => { c.bindings[1].openaiCloud.sessionHash = c.bindings[0].openaiCloud.sessionHash },
    c => { c.bindings[1].openaiCloud.owner = '' },
    c => { c.bindings[1].openaiCloud.owner = 'other-owner' },
    c => { c.bindings[1].openaiCloud.extra = true },
    c => { c.bindings[1].claudeCloud = { mode: 'cli', accountContext: '/srv/example' } },
  ]) { const c = config(); mutate(c); assert.throws(() => validateHostedEventsConfig(c)) }
  const f = await setup(t)
  assert.throws(() => createHostedEvents(f.config, { fleetStore: f.store, environment: { ...f.environment, OTHER_TOKEN: f.environment.OWNER_TOKEN } }), /one explicit cloud owner/)
  assert.throws(() => createHostedEvents(f.config, { fleetStore: f.store, environment: { ...f.environment, TLDA_TOKEN_RW: f.environment.OWNER_TOKEN } }), /operator token/)
})

test('native HTTP selects the PM conversation and claims only the selected shell', async t => {
  const f = await setup(t)
  assert.equal((await f.rpc('server/discover')).status, 200)
  assert.deepEqual(f.claims, [], 'owner discovery does not log in an arbitrary member')
  assert.deepEqual((await f.rpc('events/list')).body.result.events[0].inputSchema.properties.recipient_id.enum, ['fleet:parent', 'fleet:pm'])
  const pm = await f.call('hosted_binding', {}, { conversation: session.pm })
  assert.equal(pm.status, 200)
  assert.deepEqual(pm.body.result.structuredContent, { recipient_id: 'fleet:pm', hosted_thread_id: 'task-pm',
    conversation_fingerprint: hash(session.pm), configured_conversation_fingerprint: hash(session.pm) })
  assert.deepEqual(f.claims, ['fleet:pm'])
  assert.equal((await f.store.getAgent('fleet:parent')).metadata.shell, 'reserved')
  assert.equal((await f.call('hosted_binding', {}, { conversation: session.parent })).body.result.structuredContent.recipient_id, 'fleet:parent')
  assert.deepEqual((await f.rpc('events/list', {}, { conversation: session.pm })).body.result.events[0].inputSchema.properties.recipient_id.enum, ['fleet:pm'])
  // This is deliberate: a bearer holder can supply either routing label.
  // The test does not certify provider-signed context or task isolation.
  assert.equal((await f.call('hosted_binding', {}, { conversation: session.pm })).status, 200)
})

test('unknown, foreign-owner, missing and conflicting selectors cannot fall back to parent', async t => {
  const f = await setup(t)
  for (const options of [
    {}, { conversation: 'unknown-conversation' }, { conversation: session.foreign }, { conversation: null }, { conversation: 1 },
    { conversation: '' }, { conversation: 'x'.repeat(4097) },
    { conversation: session.pm, thread: 'task-parent' }, { conversation: session.pm, thread: 'task-foreign' },
    { conversation: session.pm, credential: f.environment.OTHER_TOKEN },
    { conversation: session.pm, thread: 'nonexistent-thread' },
  ]) assert.equal((await f.call('hosted_binding', {}, options)).status, 403, JSON.stringify(options))
  assert.deepEqual(f.claims, [])
  assert.equal((await f.rpc('server/discover', {}, { credential: 'wrong', raw: '{' })).status, 401, 'authentication precedes JSON parsing')
  assert.equal((await f.call('hosted_binding', {}, { conversation: session.pm, thread: 'task-pm' })).status, 200)
  const configured = await f.call('hosted_binding', {}, { thread: 'task-pm' })
  assert.equal(configured.status, 200, 'explicit bearer-owned header supports operator configuration readback')
  assert.equal(configured.body.result.structuredContent.conversation_fingerprint, undefined, 'header readback is not native selection proof')
})

test('private denial categories distinguish owner and selectors without exposing credentials or raw metadata', async t => {
  const f = await setup(t)
  const cases = [
    [{ credential: 'invalid-private-bearer', conversation: 'raw-secret-session' }, 'owner-authentication-failed', null],
    [{ conversation: 'raw-secret-session' }, 'unbound-session', hash('raw-secret-session')],
    [{ conversation: { secret: 'raw-secret-session' } }, 'malformed-session', null],
    [{ conversation: 'x'.repeat(4097) }, 'malformed-session', null],
    [{ conversation: session.pm, thread: 'unknown-private-thread' }, 'unknown-thread', hash(session.pm)],
    [{ conversation: session.pm, thread: 'task-parent' }, 'selector-conflict', hash(session.pm)],
    [{}, 'missing-selector', null],
  ]
  for (const [options, rejection, fingerprint] of cases) {
    const result = await f.call('hosted_binding', {}, options)
    // A bad credential is 401; a refusal after the owner authenticated is 403,
    // so an MCP client does not take it as a credential to re-authenticate.
    const authFailed = rejection === 'owner-authentication-failed'
    assert.equal(result.status, authFailed ? 401 : 403)
    assert.deepEqual(result.body, { error: authFailed ? 'Unauthorized hosted recipient' : 'Forbidden hosted recipient' })
    assert.equal(result.headers.get('www-authenticate'), authFailed ? 'Bearer' : null)
    assert.deepEqual(f.observations.at(-1), { rejection,
      ...(rejection === 'owner-authentication-failed' ? {} : { owner: 'test-owner', holder_recipients: ['fleet:parent', 'fleet:pm'] }),
      ...(options.thread ? { thread_owner_label: false } : {}),
      ...(fingerprint ? { conversation_fingerprint: fingerprint } : {}) })
  }
  assert.equal((await f.rpc('events/subscribe', eventParams('foreign'))).status, 403)
  assert.equal(f.observations.at(-1).rejection, 'unknown-recipient')
  await f.store.upsertAgent({ id: 'fleet:pm', dead: true })
  assert.equal((await f.call('hosted_binding', {}, { conversation: session.pm })).status, 403)
  assert.equal(f.observations.at(-1).rejection, 'recipient-unavailable')
  const recorded = JSON.stringify(f.observations)
  for (const raw of [f.environment.OWNER_TOKEN, f.environment.OTHER_TOKEN, 'invalid-private-bearer', 'raw-secret-session', 'unknown-private-thread', ...Object.values(session)]) assert.equal(recorded.includes(raw), false)
  assert.deepEqual(f.claims, [], 'diagnosing a refusal never claims a shell')
})

test('a failing denial observer cannot change the refusal or claim a member', async t => {
  const f = await setup(t)
  const holders = await f.service.authenticateOwner('Bearer ' + f.environment.OWNER_TOKEN)
  assert.equal(await f.service.resolveRequest(holders, null, 'tools/call', { _meta: { 'openai/session': 'unknown' } }, () => { throw new Error('diagnostics unavailable') }), null)
  assert.deepEqual(f.claims, [])
})

test('HTTP inbox receipts, chat sender and read scopes follow the selected member', async t => {
  const f = await setup(t, c => { c.bindings[1].documentRead = false; c.bindings[1].fleetRead = false })
  const insert = async name => Number((await f.store.insertEventRecord({ type: 'chat', from: 'fleet:peer', to: `fleet:${name}`, text: name }, { notify: false })).id)
  const parentId = await insert('parent'), pmId = await insert('pm')
  const parent = (await f.call('inbox', {}, { conversation: session.parent })).body.result.structuredContent
  const pm = (await f.call('inbox', {}, { conversation: session.pm })).body.result.structuredContent
  assert.deepEqual(pm.messages.map(row => row.id), [pmId]); assert.deepEqual(parent.messages.map(row => row.id), [parentId])
  assert.equal((await f.call('ack_inbox', { fetched_receipt: parent.fetched_receipt, event_ids: [parentId] }, { conversation: session.pm })).status, 400)
  assert.equal((await f.call('ack_inbox', { fetched_receipt: pm.fetched_receipt, event_ids: [pmId] }, { conversation: session.pm })).status, 200)
  assert.equal(await f.store.isUnreadPending(parentId, 'fleet:parent'), true)
  assert.equal((await f.call('thread', { agent_id: 'fleet:parent' }, { conversation: session.pm })).status, 400)
  assert.equal((await f.call('roster', {}, { conversation: session.pm })).status, 400)
  const args = { to: 'fleet:peer', message: 'PM result', request_id: 'stable-pm-result' }
  const sent = await f.call('chat', args, { conversation: session.pm })
  assert.equal(sent.status, 200)
  const event = await f.store.getEventById(sent.body.result.structuredContent.event_ids[0])
  assert.equal(event.from, 'fleet:pm'); assert.equal(event.text, 'PM result')
  const retry = await f.call('chat', args, { conversation: session.pm })
  assert.equal(retry.status, 200); assert.deepEqual(retry.body.result.structuredContent.event_ids, sent.body.result.structuredContent.event_ids)
  assert.equal((await f.call('chat', { ...args, message: 'conflicting result' }, { conversation: session.pm })).status, 400)
  assert.equal(f.sends[0]._tempId, f.sends[1]._tempId, 'selection retains stable request identity')
  assert.equal((await f.call('chat', { ...args, from: 'fleet:parent' }, { conversation: session.pm })).status, 400)
  assert.equal((await f.call('chat', { ...args, to: 'fleet:outside' }, { conversation: session.pm })).status, 400)
})

test('metadata-free event lifecycle stays within the bearer group and preserves parent subscriptions', async t => {
  const f = await setup(t)
  const legacyParent = { ...binding('parent') }; delete legacyParent.openaiCloud
  const old = createHostedEvents({ ...f.config, bindings: [legacyParent] }, { fleetStore: f.store, environment: f.environment, post: f.post })
  const oldBinding = await old.authenticate('Bearer ' + f.environment.OWNER_TOKEN)
  const parentSubscription = await old.subscribe(oldBinding, eventParams('parent'))
  assert.equal(await f.service.hasRoute('fleet:parent'), true, 'enrollment does not invalidate existing callback ownership')
  assert.equal((await f.rpc('events/subscribe', eventParams('foreign'))).status, 403)
  assert.equal((await f.rpc('events/subscribe', eventParams('parent'), { conversation: session.pm })).status, 403)
  assert.equal((await f.rpc('events/subscribe', eventParams('pm'), { thread: 'task-parent' })).status, 403)
  const first = await f.rpc('events/subscribe', eventParams('pm'))
  assert.equal(first.status, 200)
  const renewed = await f.rpc('events/subscribe', eventParams('pm'))
  assert.equal(renewed.body.result.id, first.body.result.id)
  const restart = createHostedEvents(f.config, { fleetStore: f.store, environment: f.environment, post: f.post })
  assert.equal(await restart.hasRoute('fleet:pm'), true)
  const event = await f.store.insertEventRecord({ type: 'chat', from: 'fleet:peer', to: 'fleet:pm', text: 'wake test' }, { notify: false })
  const notified = await f.service.notify('fleet:pm', { sourceEventId: Number(event.id) })
  assert.equal(notified.ok, true); assert.equal(notified.delivered, false)
  assert.equal(f.posts.at(-1).body.data.hosted_thread_id, 'task-pm')
  const stop = eventParams('pm'); delete stop.delivery.secret; delete stop.ttlMs
  assert.equal((await f.rpc('events/unsubscribe', stop)).status, 200)
  assert.equal(await f.service.hasRoute('fleet:pm'), false)
  assert.ok(await f.store.getHostedEventSubscription(parentSubscription.id))
  assert.equal(await f.service.hasRoute('fleet:parent'), true)
})

test('legacy and both Claude sessions preserve existing selection semantics', async t => {
  const f = await setup(t, (c, environment) => {
    environment.CLAUDE_TOKEN = randomBytes(32).toString('hex'); environment.LEGACY_TOKEN = randomBytes(32).toString('hex')
    c.bindings.push({ recipientId: 'fleet:legacy', hostedThreadId: 'legacy-thread', tokenEnv: 'LEGACY_TOKEN' },
      ...['one', 'two'].map(name => ({ recipientId: `fleet:claude-${name}`, hostedThreadId: `session_${name}`, tokenEnv: 'CLAUDE_TOKEN', claudeCloud: { mode: 'cli', accountContext: '/srv/claude/example' } })))
  })
  assert.equal((await f.call('hosted_binding', {}, { credential: f.environment.LEGACY_TOKEN })).body.result.structuredContent.recipient_id, 'fleet:legacy')
  assert.equal((await f.call('hosted_binding', {}, { credential: f.environment.CLAUDE_TOKEN })).status, 403)
  for (const name of ['one', 'two']) {
    const result = await f.call('hosted_binding', {}, { credential: f.environment.CLAUDE_TOKEN, thread: `session_${name}` })
    assert.equal(result.status, 200); assert.equal(result.body.result.structuredContent.recipient_id, `fleet:claude-${name}`)
  }
  assert.equal((await f.call('hosted_binding', {}, { credential: f.environment.CLAUDE_TOKEN, thread: 'task-pm' })).status, 403)
  await f.store.upsertAgent({ id: 'fleet:claude-one', dead: true })
  assert.equal((await f.call('hosted_binding', {}, { credential: f.environment.CLAUDE_TOKEN })).status, 403, 'a retired member does not make a shared Claude token unambiguous')
  assert.equal((await f.call('hosted_binding', {}, { credential: f.environment.CLAUDE_TOKEN, thread: 'session_two' })).status, 200)
})

test('revoked members cannot execute or appear in generic owner discovery', async t => {
  const f = await setup(t)
  await f.store.upsertAgent({ id: 'fleet:parent', dead: true })
  assert.deepEqual((await f.rpc('events/list')).body.result.events[0].inputSchema.properties.recipient_id.enum, ['fleet:pm'])
  assert.equal((await f.call('hosted_binding', {}, { conversation: session.parent })).status, 403)
  assert.equal((await f.call('hosted_binding', {}, { conversation: session.pm })).status, 200)
  f.environment.OWNER_TOKEN = randomBytes(32).toString('hex')
  assert.equal((await f.call('hosted_binding', {}, { conversation: session.pm })).status, 401, 'runtime credential replacement revokes the loaded route')
})

test('pre-enrollment fingerprint is read-only and exposes no raw provider metadata', async t => {
  const f = await setup(t, c => { c.bindings = [binding('parent')]; delete c.bindings[0].openaiCloud })
  const ordinary = await f.call('hosted_binding')
  assert.deepEqual(ordinary.body.result.structuredContent, { recipient_id: 'fleet:parent', hosted_thread_id: 'task-parent' })
  const enrollment = await f.call('hosted_binding', {}, { conversation: session.pm })
  assert.equal(enrollment.status, 200)
  assert.equal(enrollment.body.result.structuredContent.conversation_fingerprint, hash(session.pm))
  for (const value of [session.pm, f.environment.OWNER_TOKEN]) {
    assert.equal(JSON.stringify(enrollment).includes(value), false)
    assert.equal(JSON.stringify(f.observations).includes(value), false)
  }
  assert.equal(f.config.bindings[0].openaiCloud, undefined, 'reading a fingerprint never enrolls a conversation')
})

test('an owner label and its callback survive a server restart', async t => {
  // The subscription was always durable; the in-memory binding that finds it
  // was not. So after a restart an enrolled recipient was not recognized as
  // hosted at all, and only its own conversation coming back could restore it
  // -- which a recipient reachable only through that route cannot do.
  const f = await setup(t, enableLabels)
  const enrolled = (await f.call('hosted_binding', {}, { conversation: 'a-real-conversation' })).body.result.structuredContent
  assert.match(enrolled.recipient_id, /^fleet:chatgpt-[a-f0-9]{24}$/)

  const subscribed = await f.rpc('events/subscribe', eventParams(enrolled.recipient_id.slice(6), 'label'), { conversation: 'a-real-conversation' })
  assert.equal(subscribed.status, 200)
  assert.equal(f.store.listAllHostedEventSubscriptions().length, 1)

  // A fresh service over the same store is what a restart leaves behind.
  const restarted = createHostedEvents(f.config, { fleetStore: f.store, environment: f.environment, post: f.post })
  assert.equal(restarted.configured(enrolled.recipient_id), false, 'the gap this repairs')

  const { restored } = await restarted.rehydrate()
  assert.equal(restored, 1)
  assert.equal(restarted.configured(enrolled.recipient_id), true)
  assert.equal(await restarted.hasRoute(enrolled.recipient_id), true,
    'the rebuilt binding must find the subscription stored under the original key')

  // Rehydrating again is a no-op, and it never touches a configured binding.
  assert.deepEqual(await restarted.rehydrate(), { restored: 0 })
  for (const row of f.config.bindings) assert.equal(restarted.configured(row.recipientId), true)
})

test('a revoked or dead owner label is not restored', async t => {
  const f = await setup(t, enableLabels)
  const enrolled = (await f.call('hosted_binding', {}, { conversation: 'a-conversation-that-ends' })).body.result.structuredContent
  f.store.db.prepare('UPDATE hosted_owner_labels SET revoked_at = ? WHERE recipient_id = ?').run(new Date().toISOString(), enrolled.recipient_id)
  const restarted = createHostedEvents(f.config, { fleetStore: f.store, environment: f.environment, post: f.post })
  assert.deepEqual(await restarted.rehydrate(), { restored: 0 })
  assert.equal(restarted.configured(enrolled.recipient_id), false)
})

test('a label enrolled under a different template is not restored', async t => {
  // pic-route-reviewer, 9991968. resolveHostedOwnerLabel refuses a prior label
  // whose stored template no longer matches the configured one. Restoring it
  // here would hand that conversation today's scope instead, so a restart
  // would silently readmit the member enrollment refuses.
  const f = await setup(t, enableLabels)
  const enrolled = (await f.call('hosted_binding', {}, { conversation: 'enrolled-under-the-old-template' })).body.result.structuredContent
  assert.match(enrolled.recipient_id, /^fleet:chatgpt-[a-f0-9]{24}$/)

  // The template's chat scope changes after enrollment.
  const changed = structuredClone(f.config)
  const template = changed.bindings.find(row => row.recipientId === 'fleet:pm')
  template.fleetChat = { mode: 'local' }
  const restarted = createHostedEvents(changed, { fleetStore: f.store, environment: f.environment, post: f.post })
  assert.deepEqual(await restarted.rehydrate(), { restored: 0 })
  assert.equal(restarted.configured(enrolled.recipient_id), false)

  // Unchanged, the same label restores, so the refusal is the template and not the test.
  const unchanged = createHostedEvents(f.config, { fleetStore: f.store, environment: f.environment, post: f.post })
  assert.deepEqual(await unchanged.rehydrate(), { restored: 1 })
})

// A conversation can only be woken through an event subscription, and only the
// conversation can create one; until it does, each tool result says how.
test('a ChatGPT conversation without an event subscription is told how to set one up, and stops being told once it has one', async t => {
  const f = await setup(t)
  const before = await f.call('hosted_binding', {}, { conversation: session.parent })
  assert.equal(before.status, 200)
  const notice = before.body.result.content.at(-1).text
  assert.match(notice, /no event subscription/)
  assert.match(notice, /list_event_sources.*discover_webhook_schema/)
  assert.match(notice, /`fleet:parent`/)
  assert.equal(before.body.result.structuredContent.recipient_id, 'fleet:parent', 'the tool result itself is unchanged')
  assert.equal((await f.rpc('events/subscribe', eventParams('parent'), { conversation: session.parent })).status, 200)
  const after = await f.call('hosted_binding', {}, { conversation: session.parent })
  assert.equal(after.body.result.content.some(item => /no event subscription/.test(item.text)), false)
})

test('the hosted route serves an owner-label thread only after the startup restore', async t => {
  const f = await setup(t, enableLabels)
  const enrolled = (await f.call('hosted_binding', {}, { conversation: 'a-label-conversation' })).body.result.structuredContent
  const restarted = createHostedEvents(f.config, { fleetStore: f.store, environment: f.environment, post: f.post })
  const owner = () => restarted.authenticateOwner('Bearer ' + f.environment.OWNER_TOKEN)
  const denied = []
  // A request never rebuilds the store: before the restore its route key is unknown.
  assert.equal(await restarted.resolveRequest(await owner(), enrolled.hosted_thread_id, 'tools/call', { _meta: {} }, value => denied.push(value)), null)
  assert.deepEqual(denied, [{ rejection: 'unknown-thread', owner: 'test-owner', holder_recipients: ['fleet:parent', 'fleet:pm'], thread_owner_label: true }])
  assert.equal(restarted.configured(enrolled.recipient_id), false, 'a refused request restored nothing')

  // The route waits on the restore, so a request arriving during startup is served after it.
  let release
  const ready = new Promise(resolve => { release = resolve }).then(() => restarted.rehydrate())
  const app = express(); app.use(createHostedEventsRouter(restarted, { ready }))
  const server = app.listen(0, '127.0.0.1'); await new Promise(done => server.once('listening', done))
  t.after(async () => { server.closeAllConnections(); await new Promise(done => server.close(done)) })
  const pending = fetch(`http://127.0.0.1:${server.address().port}/mcp/hosted`, { method: 'POST', headers: {
    authorization: 'Bearer ' + f.environment.OWNER_TOKEN, 'content-type': 'application/json', 'mcp-protocol-version': MCP_VERSION,
    'mcp-method': 'tools/call', 'mcp-name': 'hosted_binding', 'x-tlda-hosted-thread': enrolled.hosted_thread_id,
  }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hosted_binding', arguments: {}, _meta: {
    'io.modelcontextprotocol/protocolVersion': MCP_VERSION, 'io.modelcontextprotocol/clientInfo': { name: 'isolated-http-test', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} } } }) })
  await new Promise(done => setTimeout(done, 50))
  assert.equal(restarted.configured(enrolled.recipient_id), false, 'still waiting on the restore')
  release()
  const response = await pending
  assert.equal(response.status, 200)
  assert.equal((await response.json()).result.structuredContent.recipient_id, enrolled.recipient_id)

  // A route key the store never issued, and another owner's bearer, stay refused.
  denied.length = 0
  assert.equal(await restarted.resolveRequest(await owner(), 'owner-label-' + '0'.repeat(64), 'tools/call', { _meta: {} }, value => denied.push(value)), null)
  assert.equal(await restarted.resolveRequest(await restarted.authenticateOwner('Bearer ' + f.environment.OTHER_TOKEN),
    enrolled.hosted_thread_id, 'tools/call', { _meta: {} }, value => denied.push(value)), null)
  assert.deepEqual(denied.map(value => [value.rejection, value.holder_recipients]), [['unknown-thread', ['fleet:parent', 'fleet:pm']], ['unknown-thread', ['fleet:foreign']]])
})

test('a claude cloud bearer with another session as its thread names its binding in the denial', async t => {
  // The shape testing recorded: no owner and no fingerprint, so the bearer
  // matched a Claude cloud binding, and the thread was a session it is not bound to.
  const f = await setup(t, (c, env) => {
    c.bindings.push({ recipientId: 'fleet:cloud', hostedThreadId: 'session_bound', tokenEnv: 'CLOUD_TOKEN',
      claudeCloud: { mode: 'cli', accountContext: '/accounts/example' } })
    env.CLOUD_TOKEN = randomBytes(32).toString('hex')
  })
  const result = await f.call('hosted_binding', {}, { credential: f.environment.CLOUD_TOKEN, thread: 'session_other' })
  assert.equal(result.status, 403)
  assert.deepEqual(f.observations.at(-1), { rejection: 'unknown-thread', holder_recipients: ['fleet:cloud'], thread_owner_label: false })
  assert.equal(JSON.stringify(f.observations).includes('/accounts/example'), false, 'no account path is recorded')
  const bound = await f.call('hosted_binding', {}, { credential: f.environment.CLOUD_TOKEN })
  assert.equal(bound.body.result.structuredContent.hosted_thread_id, 'session_bound')
})

test('two conversations of one ChatGPT account reach one owner label', async t => {
  const f = await setup(t, c => { enableLabels(c); c.ownerLabelEnrollment.maxMembers = 10 })
  const bind = async (conversation, subject) => {
    const result = await f.call('hosted_binding', {}, { conversation, subject })
    assert.equal(result.status, 200, JSON.stringify(result.body))
    return result.body.result.structuredContent
  }
  // Positive control: one account, two conversations, one recipient and route key.
  const first = await bind('account-conversation-1', 'account-a')
  const second = await bind('account-conversation-2', 'account-a')
  assert.equal(second.recipient_id, first.recipient_id)
  assert.equal(second.hosted_thread_id, first.hosted_thread_id)
  assert.equal(first.account_fingerprint, hash('account-a'))
  // Counterfactuals: another account, and conversations with no account, stay apart.
  const other = await bind('account-conversation-3', 'account-b')
  assert.notEqual(other.recipient_id, first.recipient_id)
  // A conversation without an account creates no agent: it is refused, saying why.
  for (const conversation of ['bare-conversation-1', 'bare-conversation-2']) {
    const refused = await f.call('hosted_binding', {}, { conversation, subject: null })
    assert.equal(refused.status, 403)
    assert.equal(refused.body.error.data.rejection, 'missing-account')
    assert.match(refused.body.error.message, /didn't tell tlda which ChatGPT account/)
    assert.doesNotMatch(refused.body.error.message, /openai|_meta|subject/, 'the field name goes to the log, not to him')
    assert.equal(f.observations.at(-1).missing, '_meta["openai/subject"]')
  }
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM hosted_owner_labels').get().n, 2)

  // A conversation enrolled before accounts were recorded still resolves by
  // its conversation, and adopts its account on its own next call that has one;
  // that account's other conversations then reach it.
  const legacy = await legacyLabel(f, 'bare-conversation-1')
  assert.equal((await bind('bare-conversation-1', null)).recipient_id, legacy.recipient_id)
  assert.equal((await bind('bare-conversation-1', 'account-c')).recipient_id, legacy.recipient_id)
  assert.equal((await bind('later-conversation', 'account-c')).recipient_id, legacy.recipient_id)
  // A conversation already tied to one account cannot be claimed by another.
  const refused = await f.call('hosted_binding', {}, { conversation: 'bare-conversation-1', subject: 'account-d' })
  assert.equal(refused.status, 403)
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM hosted_owner_labels').get().n, 3)

  // After a restart and its restore, an account reaches its label from a
  // conversation the new process never saw, with the label's own route key.
  const warm = createHostedEvents(f.config, { fleetStore: f.store, environment: f.environment, post: f.post })
  await warm.rehydrate()
  const again = await warm.resolveRequest(await warm.authenticateOwner('Bearer ' + f.environment.OWNER_TOKEN), null, 'tools/call',
    { _meta: { 'openai/session': 'warm-conversation', 'openai/subject': 'account-c' } })
  assert.equal(again.binding.recipientId, legacy.recipient_id)
  const selected = await warm.resolveRequest(await warm.authenticateOwner('Bearer ' + f.environment.OWNER_TOKEN), null, 'tools/call',
    { _meta: { 'openai/session': 'cold-conversation', 'openai/subject': 'account-a' } })
  assert.equal(selected.binding.recipientId, first.recipient_id)
  assert.equal(selected.binding.hostedThreadId, first.hosted_thread_id)
})

test('an account moves to an older label: dry run, apply, then restart', async t => {
  const f = await setup(t, c => { enableLabels(c); c.ownerLabelEnrollment.maxMembers = 10 })
  const bind = async (conversation, subject) => (await f.call('hosted_binding', {}, { conversation, subject })).body.result.structuredContent
  const old = await legacyLabel(f, 'old-conversation')          // enrolled before accounts were recorded
  const current = await bind('new-conversation', 'the-account') // the account's current label
  assert.notEqual(current.recipient_id, old.recipient_id)
  const move = apply => moveOwnerLabelAccount(f.store.db, { namespace: 'openai-test', from: current.recipient_id, to: old.recipient_id, apply })

  assert.throws(() => moveOwnerLabelAccount(f.store.db, { namespace: 'openai-test', from: old.recipient_id, to: current.recipient_id }), /has no account recorded yet/)
  const dry = move(false)
  assert.equal(dry.wouldChange, true)
  assert.equal((await bind('third-conversation', 'the-account')).recipient_id, current.recipient_id, 'a dry run changes nothing')

  assert.equal(move(true).changed, true)
  assert.throws(() => move(true), /has no account recorded yet/, 'a second apply refuses and changes nothing')
  const restarted = createHostedEvents(f.config, { fleetStore: f.store, environment: f.environment, post: f.post })
  await restarted.rehydrate()
  const owner = await restarted.authenticateOwner('Bearer ' + f.environment.OWNER_TOKEN)
  for (const conversation of ['new-conversation', 'fourth-conversation', 'old-conversation']) {
    const selected = await restarted.resolveRequest(owner, null, 'tools/call', { _meta: { 'openai/session': conversation, 'openai/subject': 'the-account' } })
    assert.equal(selected?.binding.recipientId, old.recipient_id, conversation)
    assert.equal(selected.binding.hostedThreadId, old.hosted_thread_id)
  }
  // The label the account left stays an ordinary live agent.
  assert.equal((await f.store.getAgent(current.recipient_id)).dead, false)
  assert.equal(f.store.hostedOwnerLabelActive(current.recipient_id), true)
})

test('a dead or revoked label never locks its account out', async t => {
  const f = await setup(t, c => { enableLabels(c); c.ownerLabelEnrollment.maxMembers = 10 })
  const bind = async (conversation, subject) => {
    const result = await f.call('hosted_binding', {}, { conversation, subject })
    assert.equal(result.status, 200, JSON.stringify(result.body))
    return result.body.result.structuredContent
  }
  const dot = await bind('dot-conversation', 'skip-account')
  await f.store.upsertAgent({ id: dot.recipient_id, dead: true })

  // From the dead label's own conversation, whose selector death tombstoned:
  // a fresh label holds the account, and the dead one stays exactly as it was.
  const fresh = await bind('dot-conversation', 'skip-account')
  assert.notEqual(fresh.recipient_id, dot.recipient_id)
  assert.equal(fresh.account_fingerprint, hash('skip-account'))
  assert.equal((await f.store.getAgent(dot.recipient_id)).dead, true)
  assert.equal(f.store.hostedOwnerLabelActive(dot.recipient_id), false)
  // Every other conversation of the account reaches the fresh label.
  assert.equal((await bind('another-conversation', 'skip-account')).recipient_id, fresh.recipient_id)

  // Killing that one too, from a new conversation: another fresh label.
  await f.store.upsertAgent({ id: fresh.recipient_id, dead: true })
  const third = await bind('third-conversation', 'skip-account')
  assert.notEqual(third.recipient_id, fresh.recipient_id)
  assert.equal((await bind('dot-conversation', 'skip-account')).recipient_id, third.recipient_id)

  // Counterfactual: without an account, a dead conversation stays refused.
  assert.equal((await f.call('hosted_binding', {}, { conversation: 'dot-conversation', subject: null })).status, 403)

  // A restarted server rebuilds the fresh labels from the store and reaches the live one.
  const restarted = createHostedEvents(f.config, { fleetStore: f.store, environment: f.environment, post: f.post })
  await restarted.rehydrate()
  for (const id of [fresh.recipient_id, dot.recipient_id]) assert.equal(restarted.configured(id), false, id)
  assert.equal(restarted.configured(third.recipient_id), true)
  const selected = await restarted.resolveRequest(await restarted.authenticateOwner('Bearer ' + f.environment.OWNER_TOKEN), null, 'tools/call',
    { _meta: { 'openai/session': 'dot-conversation', 'openai/subject': 'skip-account' } })
  assert.equal(selected.binding.recipientId, third.recipient_id)
  assert.equal(selected.binding.hostedThreadId, third.hosted_thread_id)
})

test('owner-label enrollment works through the worker-backed store the server runs', async t => {
  // The server's fleet store runs in a worker, so every argument crosses a
  // structured-clone boundary. A function argument cannot cross it, and the
  // in-process store the other tests use would never notice.
  const store = new FleetStoreClient(join(root, randomBytes(6).toString('hex') + '.db'), { taskDoc: false })
  await store.ready(); t.after(() => store.close())
  const selected = config(); enableLabels(selected); selected.ownerLabelEnrollment.maxMembers = 10
  const environment = { OWNER_TOKEN: randomBytes(32).toString('hex'), OTHER_TOKEN: randomBytes(32).toString('hex') }
  for (const id of [...selected.bindings.map(row => row.recipientId), 'fleet:peer']) {
    await store.upsertAgent({ id, friendly_name: id.slice(6), human: false, dead: false })
  }
  const service = createHostedEvents(selected, { fleetStore: store, environment, sendChat: async () => ({ ok: true }),
    queueCli: async () => { throw new Error('no provider CLI here') } })
  await service.rehydrate()
  const owner = await service.authenticateOwner('Bearer ' + environment.OWNER_TOKEN)
  const resolve = async (session, subject) => (await service.resolveRequest(owner, null, 'tools/call',
    { _meta: { 'openai/session': session, 'openai/subject': subject } }))?.binding

  // 1. A live label: two conversations of one account reach one recipient.
  const live = await resolve('worker-a1', 'account-a')
  assert.match(live.recipientId, /^fleet:chatgpt-[a-f0-9]{24}$/)
  assert.equal((await resolve('worker-a2', 'account-a')).recipientId, live.recipientId)

  // 2. A dead label, called from its own conversation: a fresh label for the account.
  await store.upsertAgent({ id: live.recipientId, dead: true })
  const fromSame = await resolve('worker-a1', 'account-a')
  assert.ok(fromSame, 'the account is not locked out')
  assert.notEqual(fromSame.recipientId, live.recipientId)
  assert.equal((await store.getAgent(live.recipientId)).dead, true)
  assert.equal((await resolve('worker-a2', 'account-a')).recipientId, fromSame.recipientId)

  // 3. A dead label, called from another conversation: a fresh label for the account.
  const other = await resolve('worker-b1', 'account-b')
  await store.upsertAgent({ id: other.recipientId, dead: true })
  const fromOther = await resolve('worker-b2', 'account-b')
  assert.ok(fromOther, 'the account is not locked out')
  assert.notEqual(fromOther.recipientId, other.recipientId)
  assert.equal((await resolve('worker-b1', 'account-b')).recipientId, fromOther.recipientId)

  // A restarted service rebuilds both fresh labels from the store.
  const restarted = createHostedEvents(selected, { fleetStore: store, environment, sendChat: async () => ({ ok: true }) })
  await restarted.rehydrate()
  for (const id of [fromSame.recipientId, fromOther.recipientId]) assert.equal(restarted.configured(id), true, id)
})

test('through the worker store, a label is created only for an account that has none', async t => {
  const store = new FleetStoreClient(join(root, randomBytes(6).toString('hex') + '.db'), { taskDoc: false })
  await store.ready(); t.after(() => store.close())
  const selected = config(); enableLabels(selected); selected.ownerLabelEnrollment.maxMembers = 10
  const environment = { OWNER_TOKEN: randomBytes(32).toString('hex'), OTHER_TOKEN: randomBytes(32).toString('hex') }
  for (const id of [...selected.bindings.map(row => row.recipientId), 'fleet:peer']) {
    await store.upsertAgent({ id, friendly_name: id.slice(6), human: false, dead: false })
  }
  const service = createHostedEvents(selected, { fleetStore: store, environment, sendChat: async () => ({ ok: true }) })
  const app = express(); app.use(createHostedEventsRouter(service, { ready: service.rehydrate() }))
  const server = app.listen(0, '127.0.0.1'); await new Promise(done => server.once('listening', done))
  t.after(async () => { server.closeAllConnections(); await new Promise(done => server.close(done)) })
  const rpc = async (method, params, meta) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/mcp/hosted`, { method: 'POST', headers: {
      authorization: 'Bearer ' + environment.OWNER_TOKEN, 'content-type': 'application/json', 'mcp-protocol-version': MCP_VERSION, 'mcp-method': method,
      ...(method === 'tools/call' ? { 'mcp-name': params.name } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params: { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': MCP_VERSION,
        'io.modelcontextprotocol/clientInfo': { name: 'worker-test', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {}, ...meta } } }) })
    return { status: response.status, body: await response.json() }
  }
  const labels = async () => (await store.listHostedOwnerLabels(selected.namespace)).length

  // No account: refused with what was missing and what to do, and no agent.
  const refused = await rpc('tools/call', { name: 'hosted_binding', arguments: {} }, { 'openai/session': 'no-account-conversation' })
  assert.equal(refused.status, 403)
  assert.equal(refused.body.id, 7)
  assert.equal(refused.body.error.data.rejection, 'missing-account')
  assert.match(refused.body.error.message, /didn't tell tlda which ChatGPT account.*won't make a new one.*conversation that is already linked to tlda/s)
  assert.doesNotMatch(refused.body.error.message, /openai|_meta|subject/)
  assert.equal(await labels(), 0)
  // Discovery without an account still works and still creates nothing.
  assert.equal((await rpc('tools/list', {}, { 'openai/session': 'no-account-conversation' })).status, 200)
  assert.equal(await labels(), 0)

  // With the account: the first call enrolls; every later conversation reaches it.
  const first = await rpc('tools/call', { name: 'hosted_binding', arguments: {} }, { 'openai/session': 'conversation-1', 'openai/subject': 'the-account' })
  assert.equal(first.status, 200)
  for (const conversation of ['conversation-2', 'conversation-3']) {
    const again = await rpc('tools/call', { name: 'hosted_binding', arguments: {} }, { 'openai/session': conversation, 'openai/subject': 'the-account' })
    assert.equal(again.body.result.structuredContent.recipient_id, first.body.result.structuredContent.recipient_id)
  }
  assert.equal(await labels(), 1)
})

test('thread-only callers (finite CLI, stdio bridge, Claude cloud) are untouched by the account rule', async t => {
  // These clients send X-Tlda-Hosted-Thread and neither openai/session nor
  // openai/subject. The account rule only governs enrollment, which needs a
  // conversation and no thread, so none of them can be refused as missing-account.
  const f = await setup(t, (c, env) => {
    enableLabels(c)
    env.CLAUDE_TOKEN = randomBytes(32).toString('hex')
    c.bindings.push(...['one', 'two'].map(name => ({ recipientId: `fleet:claude-${name}`, hostedThreadId: `session_${name}`,
      tokenEnv: 'CLAUDE_TOKEN', claudeCloud: { mode: 'cli', accountContext: '/srv/claude/example' } })))
  })
  const threadOnly = (thread, credential) => f.call('hosted_binding', {}, { thread, subject: null, ...(credential ? { credential } : {}) })
  const label = await legacyLabel(f, 'existing-label-conversation')

  // (1) A thread naming a configured member, or an existing label: served as today.
  for (const [thread, recipient] of [['task-pm', 'fleet:pm'], ['task-parent', 'fleet:parent'], [label.hosted_thread_id, label.recipient_id]]) {
    const result = await threadOnly(thread)
    assert.equal(result.status, 200, thread)
    assert.equal(result.body.result.structuredContent.recipient_id, recipient)
  }
  // (2) A thread naming nothing: refused as unknown-thread, as today, and no agent.
  const before = f.store.db.prepare('SELECT count(*) AS n FROM hosted_owner_labels').get().n
  const unknown = await threadOnly('session_not_bound_here')
  assert.equal(unknown.status, 403)
  assert.deepEqual(unknown.body, { error: 'Forbidden hosted recipient' })
  assert.equal(f.observations.at(-1).rejection, 'unknown-thread')
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM hosted_owner_labels').get().n, before)
  // (3) Claude cloud bindings: each session's own thread is served; another is refused as today.
  for (const name of ['one', 'two']) {
    const result = await threadOnly(`session_${name}`, f.environment.CLAUDE_TOKEN)
    assert.equal(result.status, 200)
    assert.equal(result.body.result.structuredContent.recipient_id, `fleet:claude-${name}`)
  }
  assert.equal((await threadOnly('session_other', f.environment.CLAUDE_TOKEN)).status, 403)
  assert.equal(f.observations.at(-1).rejection, 'unknown-thread')

  assert.equal(f.observations.some(value => value.rejection === 'missing-account'), false, 'no thread-only call is refused as missing-account')
})
