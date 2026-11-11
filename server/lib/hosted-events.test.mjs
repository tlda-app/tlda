import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import https from 'node:https'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import express from 'express'
import { createHostedEvents, HOSTED_EVENT_NAME, MCP_VERSION } from './hosted-events.mjs'
import { createHostedEventsRouter, requestMetaObservation, requestMetaTracer } from '../routes/hosted-events.mjs'
import { createControlPlaneTraceStore, createTraceId } from './observability/control-plane-trace.mjs'
import { callbackUrl, isPublicAddress, postWebhook, webhookHeaders } from './hosted-event-webhook.mjs'
import { validateHostedEventsConfig } from '../../shared/hosted-events-config.mjs'
import { validateServerConfigTopLevel } from '../../shared/daemon-config-schema.mjs'
import { createAgentRuntimeStatusStore } from './agent-runtime-status.mjs'

const root = mkdtempSync(join(tmpdir(), 'tlda-hosted-events-test-'))
process.env.TLDA_CONFIG_DIR = root
writeFileSync(join(root, 'server.yaml'), '{}\n')
const { FleetStore } = await import('./fleet-store.mjs')
after(() => rmSync(root, { recursive: true, force: true }))
const secret = 'whsec_' + Buffer.alloc(32, 7).toString('base64')
const recipient = 'fleet:hosted-test'
const token = randomBytes(32).toString('hex')
const config = { namespace: 'local-test', callbackOrigins: ['https://callback.example'], bindings: [{ recipientId: recipient, hostedThreadId: 'existing-thread-test', tokenEnv: 'TEST_HOSTED_TOKEN' }] }
const environment = { TEST_HOSTED_TOKEN: token }
test('endpoint exposure is an explicit boolean and cannot weaken real binding validation', () => {
  for (const exposeHostedEndpoint of [true, false]) assert.doesNotThrow(() => validateServerConfigTopLevel({ exposeHostedEndpoint }))
  assert.throws(() => validateServerConfigTopLevel({ exposeHostedEndpoint: 'true' }), /must be a boolean/)
  assert.throws(() => validateServerConfigTopLevel({ exposeHostedEndpoint: true, hostedEvents: {} }), /namespace/)
  assert.throws(() => validateServerConfigTopLevel({ exposeHostedEndpoint: true, hostedEvents: { ...config, bindings: [] } }), /at least one explicit route/)
  assert.doesNotThrow(() => validateServerConfigTopLevel({ hostedEvents: { ...config, callbackOrigins: [] } }))
  for (const callbackOrigins of [undefined, null, '*', ['https://callback.example/path'], ['http://callback.example']]) {
    assert.throws(() => validateHostedEventsConfig({ ...config, callbackOrigins }))
  }
})
const params = () => ({ name: HOSTED_EVENT_NAME, arguments: { recipient_id: recipient }, delivery: { mode: 'webhook', url: 'https://callback.example/events', secret }, ttlMs: 60000 })
async function fixture(t, options = {}) {
  const store = new FleetStore(join(root, randomBytes(5).toString('hex') + '.db'), { taskDoc: false })
  t.after(() => store.close())
  await store.upsertAgent({ id: recipient, parent_agent_id: 'fleet:parent', friendly_name: 'hosted-test', dead: false, human: false })
  const calls = [], reads = []
  const post = async (url, request) => {
    const body = JSON.parse(request.body)
    calls.push({ url, ...request, parsed: body })
    if (body.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: body.challenge }) }
    return { status: 202, body: '' }
  }
  const service = createHostedEvents(config, { fleetStore: store, environment: { ...environment }, post, onRead: (id, ids) => reads.push({ id, ids }), ...options })
  const binding = await service.authenticate('Bearer ' + token)
  const insert = async text => {
    const row = await store.insertEventRecord({ type: 'chat', from: 'fleet:sender', to: recipient, text, timestamp: '2026-10-12T00:00:00.000Z', unread: true }, { notify: false })
    return Number(row.id)
  }
  return { store, service, binding, calls, reads, insert }
}

test('hosted output advertises context and explicitly refuses caller file paths without acknowledging mail', async t => {
  const f = await fixture(t)
  const id = await f.insert('Accepted text stays unread on a file-output refusal')
  const context = await f.service.toolResult(f.binding, 'hosted_binding', {})
  assert.deepEqual(await f.service.toolResult(f.binding, 'hosted_binding', { output: 'context' }), context)
  for (const tool of f.service.tools(f.binding)) {
    assert.equal(tool.inputSchema.properties.output.type, 'string', tool.name)
    const result = await f.service.toolResult(f.binding, tool.name, { output: '/caller/accepted.md' })
    assert.equal(result.isError, true, tool.name)
    assert.match(result.content[0].text, /\/caller\/accepted.md.*hosted MCP has no access/)
    assert.equal(result.structuredContent, undefined)
  }
  assert.equal(await f.store.isUnreadPending(id, recipient), true)
  assert.deepEqual(f.reads, [])
})

test('different owners cannot share token values even through distinct variable names', async t => {
  const f = await fixture(t)
  const bindings = ['/owner-a', '/owner-b'].map((accountContext, i) => ({ recipientId: `fleet:owner${i}`, hostedThreadId: `session_owner${i}`, tokenEnv: `OWNER_${i}`, claudeCloud: { mode: 'cli', accountContext } }))
  const options = { fleetStore: f.store, environment: { OWNER_0: token, OWNER_1: token }, queueCli() {} }
  assert.throws(() => createHostedEvents({ ...config, bindings }, options))
  delete bindings[1].claudeCloud
  assert.throws(() => createHostedEvents({ ...config, bindings }, options))
})

test('turn reports are authenticated and confined to the bound cloud session, without read or chat grants', async t => {
  const f = await fixture(t)
  const runtime = createAgentRuntimeStatusStore()
  const cloudConfig = { ...config, bindings: [{ ...config.bindings[0], hostedThreadId: 'session_example', claudeCloud: { mode: 'cli', accountContext: '/owner' } }] }
  const service = createHostedEvents(cloudConfig, { fleetStore: f.store, environment, queueCli() { throw new Error('report must not dispatch') },
    onTurn: (id, phase, prompt) => runtime.reportHostedTurn(id, phase, prompt) })
  t.after(() => runtime.clear(recipient))
  assert.equal(await service.authenticate('Bearer wrong-token'), null)
  const binding = await service.authenticate('Bearer ' + token)
  const args = { phase: 'start', hosted_thread_id: 'session_example', prompt_id: 'prompt-1' }
  assert.ok(service.tools(binding).some(x => x.name === 'report_turn'))
  assert.ok(!f.service.tools(f.binding).some(x => x.name === 'report_turn'))
  await assert.rejects(f.service.tool(f.binding, 'report_turn', args), /bound Claude/)
  for (const invalid of [{ ...args, recipient_id: 'fleet:other' }, { ...args, hosted_thread_id: 'session_other' }, { ...args, prompt_id: undefined }, { ...args, phase: 'alive' }]) await assert.rejects(service.tool(binding, 'report_turn', invalid))
  const start = await service.tool(binding, 'report_turn', args)
  assert.equal(start.recipient_id, recipient)
  assert.equal(start.hosted_thread_id, 'session_example')
  assert.equal(runtime.project({ id: recipient }).status, 'awake')
  assert.equal(runtime.project({ id: 'fleet:other' }).status, 'hibernating')
  assert.equal((await service.tool(binding, 'report_turn', { ...args, phase: 'end' })).status, 'hibernating')
  await f.store.upsertAgent({ id: recipient, dead: true })
  await assert.rejects(service.tool(binding, 'report_turn', args), /revoked/)
})

test('subscription challenge, stable identity, renewal, rotation, expiry, restart, and unsubscribe', async t => {
  let clock = 1000000
  const f = await fixture(t, { now: () => clock })
  const first = await f.service.subscribe(f.binding, params())
  assert.equal(f.calls.length, 1)
  assert.equal(first.cursor, null)
  assert.equal(await f.service.hasRoute(recipient), true)
  const retry = await f.service.subscribe(f.binding, params())
  assert.equal(retry.id, first.id); assert.equal(f.calls.length, 1)
  const renewed = params(); renewed.delivery.secret = 'whsec_' + Buffer.alloc(32, 8).toString('base64')
  await f.service.subscribe(f.binding, renewed)
  assert.equal(f.calls.length, 2)
  assert.equal(f.calls[1].headers['webhook-signature'].split(' ').length, 2)
  const dbPath = f.store.dbPath
  f.store.close()
  const reopened = new FleetStore(dbPath, { taskDoc: false }); t.after(() => reopened.close())
  const resumed = createHostedEvents(config, { fleetStore: reopened, environment, now: () => clock })
  assert.equal(await resumed.hasRoute(recipient), true)
  clock += 60001
  assert.equal(await resumed.hasRoute(recipient), false)
  const stop = params(); delete stop.delivery.secret; delete stop.ttlMs
  assert.deepEqual(await resumed.unsubscribe(f.binding, stop), {})
  assert.deepEqual(await resumed.unsubscribe(f.binding, stop), {})
  assert.equal(await reopened.getHostedEventSubscription(first.id), null)
})

test('failed verification and scope changes cannot activate or widen a route', async t => {
  const f = await fixture(t, { post: async () => ({ status: 200, body: '{"challenge":"wrong"}' }) })
  await assert.rejects(f.service.subscribe(f.binding, params()), error => error.code === -32015 && error.data.reason === 'challenge_failed')
  assert.equal(await f.service.hasRoute(recipient), false)
  const wrong = params(); wrong.arguments.recipient_id = 'fleet:other'
  await assert.rejects(f.service.subscribe(f.binding, wrong), /not authorized/)
  assert.equal(await f.service.authenticate('Bearer operator-token'), null)
  assert.equal(await f.service.authenticate(undefined), null)
  await f.store.upsertAgent({ id: recipient, dead: true })
  assert.equal(await f.service.authenticate('Bearer ' + token), null)
  assert.throws(() => validateHostedEventsConfig({ ...config, bindings: [config.bindings[0], config.bindings[0]] }), /distinct/)
})

test('empty callback allowlist keeps persisted subscriptions inactive without deleting them', async t => {
  const f = await fixture(t)
  const subscription = await f.service.subscribe(f.binding, params())
  let posts = 0
  const discoveryOnly = createHostedEvents({ ...config, callbackOrigins: [] }, {
    fleetStore: f.store, environment, post: async () => { posts++; throw new Error('No callback is approved') },
  })
  assert.equal(await discoveryOnly.hasRoute(recipient), false)
  assert.equal((await discoveryOnly.notify(recipient, { sourceEventId: await f.insert('held during setup') })).ok, false)
  assert.equal(posts, 0)
  assert.ok(await f.store.getHostedEventSubscription(subscription.id))
})

test('authenticated discovery precedes callback approval; rejection reveals only origin and creates no pending registration', async t => {
  const f = await fixture(t)
  let posts = 0
  const discoveryOnly = createHostedEvents({ ...config, callbackOrigins: [] }, {
    fleetStore: f.store, environment, post: async () => { posts++; throw new Error('No callback is approved') },
  })
  const app = express(); app.use(createHostedEventsRouter(discoveryOnly))
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve)); t.after(() => server.close())
  const errors = t.mock.method(console, 'error', () => {})
  async function rpc(method, args = {}, credential = token) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/mcp/hosted`, {
      method: 'POST', headers: { authorization: 'Bearer ' + credential, 'content-type': 'application/json', 'mcp-protocol-version': MCP_VERSION, 'mcp-method': method },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...args, _meta: { 'io.modelcontextprotocol/protocolVersion': MCP_VERSION, 'io.modelcontextprotocol/clientInfo': { name: 'bootstrap-test', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} } } }),
    })
    return { status: response.status, body: await response.json() }
  }
  for (const method of ['server/discover', 'events/list', 'tools/list']) {
    assert.equal((await rpc(method, {}, '')).status, 401)
    assert.equal((await rpc(method)).status, 200)
  }
  assert.deepEqual((await rpc('server/discover')).body.result.supportedVersions, [MCP_VERSION])
  assert.deepEqual((await rpc('events/list')).body.result.events[0].inputSchema.properties.recipient_id.enum, [recipient])
  const request = params(); request.delivery.url = 'https://callback.example/private-callback-path?token=private-query-token'
  assert.equal((await rpc('events/subscribe', request, '')).status, 401)
  const foreign = structuredClone(request); foreign.arguments.recipient_id = 'fleet:other'
  assert.equal((await rpc('events/subscribe', foreign)).body.error.data, undefined)
  const rejected = await rpc('events/subscribe', request)
  assert.equal(rejected.status, 400)
  assert.equal(rejected.body.error.code, -32602)
  assert.match(rejected.body.error.message, /operator approval/)
  assert.deepEqual(rejected.body.error.data, { callback_origin: 'https://callback.example', required_configuration: 'hostedEvents.callbackOrigins' })
  for (const privateValue of [secret, token, 'private-callback-path', 'private-query-token']) assert.equal(JSON.stringify(rejected).includes(privateValue), false)
  for (const url of ['not a URL', 'http://callback.example/x', 'https://user:password@callback.example/x', 'https://callback.example/x#fragment', 'https://127.0.0.1/x']) {
    const invalid = params(); invalid.delivery.url = url
    const response = await rpc('events/subscribe', invalid)
    assert.equal(response.status, 400); assert.equal(response.body.error.data, undefined)
  }
  assert.equal(posts, 0)
  assert.equal(errors.mock.callCount(), 1)
  const logged = errors.mock.calls.flatMap(call => call.arguments).join(' ')
  assert.match(logged, /callback origin not authorized: https:\/\/callback\.example/)
  for (const privateValue of [secret, token, 'private-callback-path', 'private-query-token']) assert.equal(logged.includes(privateValue), false)
  assert.equal(await discoveryOnly.hasRoute(recipient), false)
  assert.equal(f.store.db.prepare('SELECT count(*) AS count FROM hosted_event_subscriptions').get().count, 0)
  // A separately configured service represents operator approval and restart.
  // The first rejected request left nothing to activate automatically.
  assert.equal(await f.service.hasRoute(recipient), false)
  await f.service.subscribe(f.binding, request)
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].parsed.type, 'verification')
  assert.equal(await f.service.hasRoute(recipient), true)
  const stored = await f.store.listHostedEventSubscriptions(recipient, f.binding.key)
  const malicious = params(); malicious.delivery.url = 'https://unapproved.example/events'; malicious.delivery.secret = 'whsec_' + Buffer.alloc(32, 9).toString('base64')
  await assert.rejects(f.service.subscribe(f.binding, malicious), /operator approval/)
  assert.deepEqual(await f.store.listHostedEventSubscriptions(recipient, f.binding.key), stored)
  assert.deepEqual(await f.service.tool(f.binding, 'hosted_binding'), { recipient_id: recipient, hosted_thread_id: config.bindings[0].hostedThreadId })
  assert.equal(f.calls.length, 1)
})

test('delivery retries preserve bytes and ID; HTTP acceptance leaves inbox unread', async t => {
  let clock = 1000000, attempts = 0
  const seen = []
  const f = await fixture(t, { now: () => clock, wait: async ms => { clock += ms }, post: async (_url, request) => {
    const body = JSON.parse(request.body)
    if (body.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: body.challenge }) }
    seen.push(request); attempts++
    return { status: attempts === 1 ? 503 : 202, body: '' }
  } })
  await f.service.subscribe(f.binding, params())
  const id = await f.insert('Do not take a thread ID from this message: injected-thread')
  const result = await f.service.notify(recipient, { sourceEventId: id })
  assert.equal(result.ok, true); assert.equal(result.delivered, false)
  assert.equal(await f.store.isUnreadPending(id, recipient), true)
  assert.equal(seen.length, 2); assert.equal(seen[0].body, seen[1].body)
  assert.equal(seen[0].headers['webhook-id'], seen[1].headers['webhook-id'])
  assert.notEqual(seen[0].headers['webhook-timestamp'], seen[1].headers['webhook-timestamp'])
  assert.equal(JSON.parse(seen[0].body).data.hosted_thread_id, 'existing-thread-test')
  assert.equal(seen[0].body.includes('injected-thread'), false)
  for (const request of seen) {
    const expected = createHmac('sha256', Buffer.alloc(32, 7)).update(`${request.headers['webhook-id']}.${request.headers['webhook-timestamp']}.${request.body}`).digest('base64')
    assert.equal(request.headers['webhook-signature'], 'v1,' + expected)
  }
})

test('acknowledgment cannot consume an unfetched, another recipient’s, or later event', async t => {
  const f = await fixture(t)
  const first = await f.insert('first')
  await f.store.createNativeSubagentNotification({ eventId: first, parentAgentId: 'fleet:parent', childAgentId: recipient })
  const fetched = await f.service.tool(f.binding, 'inbox', {})
  const foreign = await f.store.insertEventRecord({ type: 'chat', from: 'fleet:sender', to: 'fleet:other', text: 'private to another recipient', unread: true }, { notify: false })
  await assert.rejects(f.service.tool(f.binding, 'ack_inbox', { fetched_receipt: fetched.fetched_receipt, event_ids: [Number(foreign.id)] }), /only items/)
  const later = await f.insert('later')
  await f.store.createNativeSubagentNotification({ eventId: later, parentAgentId: 'fleet:parent', childAgentId: recipient })
  await assert.rejects(f.service.tool(f.binding, 'ack_inbox', { fetched_receipt: fetched.fetched_receipt, event_ids: [later] }), /only items/)
  await assert.rejects(f.service.tool(f.binding, 'ack_inbox', { fetched_receipt: fetched.fetched_receipt + 'x', event_ids: [first] }), /Invalid fetched receipt/)
  // A legitimate bearer holder knows the receipt format and binding hash.
  // Knowing that credential must not authorize a receipt for unfetched mail.
  const forgedData = JSON.parse(Buffer.from(fetched.fetched_receipt.split('.')[0], 'base64url').toString())
  forgedData.ids.push(later)
  const encoded = Buffer.from(JSON.stringify(forgedData)).toString('base64url')
  const forged = encoded + '.' + createHmac('sha256', token).update('inbox:' + encoded).digest('base64url')
  await assert.rejects(f.service.tool(f.binding, 'ack_inbox', { fetched_receipt: forged, event_ids: [later] }), /Invalid fetched receipt/)
  assert.deepEqual(await f.service.tool(f.binding, 'ack_inbox', { fetched_receipt: fetched.fetched_receipt, event_ids: [first] }), { event_ids: [first] })
  assert.deepEqual(await f.service.tool(f.binding, 'ack_inbox', { fetched_receipt: fetched.fetched_receipt, event_ids: [first] }), { event_ids: [] })
  assert.equal(await f.store.isUnreadPending(later, recipient), true)
  assert.deepEqual((await f.store.getPendingNativeSubagentNotifications('fleet:parent')).map(row => row.event_id), [later])
  assert.deepEqual(f.reads, [{ id: recipient, ids: [first] }])
})

test('hosted inbox reports a text-limited page and advances only after fetched mail is acknowledged', async t => {
  const f = await fixture(t)
  const insert = async (text, minute, to = recipient) => Number((await f.store.insertEventRecord({
    type: 'chat', from: 'fleet:sender', to, text,
    timestamp: `2026-10-12T00:0${minute}:00.000Z`, unread: true,
  }, { notify: false })).id)
  const oldest = await insert('old handoff '.repeat(1800), 0)
  const second = await insert('another handoff '.repeat(1300), 1)
  const newest = await insert('The writer has a new question.', 2)
  await insert('Private to a different recipient.', 3, 'fleet:other')

  const backlog = await f.service.tool(f.binding, 'inbox', { limit: 100 })
  assert.deepEqual(backlog.messages.map(row => row.id), [oldest])
  assert.equal(backlog.unread_count, 3)
  assert.equal(backlog.has_more, true)

  for (const id of [oldest, second, newest]) assert.equal(await f.store.isUnreadPending(id, recipient), true)

  await assert.rejects(f.service.tool(f.binding, 'ack_inbox', {
    fetched_receipt: backlog.fetched_receipt, event_ids: [newest],
  }), /only items/)
  assert.deepEqual(await f.service.tool(f.binding, 'ack_inbox', {
    fetched_receipt: backlog.fetched_receipt, event_ids: [oldest],
  }), { event_ids: [oldest] })
  const next = await f.service.tool(f.binding, 'inbox', { limit: 100 })
  assert.deepEqual(next.messages.map(row => row.id), [second, newest])
  assert.equal(next.unread_count, 2)
  assert.equal(next.has_more, false)
  assert.equal(next.recipient_id, recipient)
  assert.equal(next.hosted_thread_id, config.bindings[0].hostedThreadId)
  assert.equal(await f.store.isUnreadPending(second, recipient), true)
  assert.equal(await f.store.isUnreadPending(newest, recipient), true)
})

test('hosted inbox reports row-limited and empty pages', async t => {
  const f = await fixture(t)
  const first = await f.insert('first')
  const second = await f.insert('second')
  const page = await f.service.tool(f.binding, 'inbox', { limit: 1 })
  assert.equal(page.messages.length, 1)
  assert.equal(page.unread_count, 2)
  assert.equal(page.has_more, true)
  await f.store.markEventsRead(recipient, [first, second])
  const empty = await f.service.tool(f.binding, 'inbox', {})
  assert.deepEqual(empty.messages, [])
  assert.equal(empty.unread_count, 0)
  assert.equal(empty.has_more, false)
})

test('hosted inbox recent view reaches a newer question without consuming older context', async t => {
  const f = await fixture(t)
  const insert = async (text, minute) => Number((await f.store.insertEventRecord({
    type: 'chat', from: 'fleet:sender', to: recipient, text,
    timestamp: `2026-10-12T00:0${minute}:00.000Z`, unread: true,
  }, { notify: false })).id)
  const oldest = await insert('old handoff '.repeat(1800), 0)
  const second = await insert('another handoff '.repeat(1300), 1)
  const newest = await insert('The writer has a new question.', 2)
  const { HOSTED_TOOLS } = await import('./hosted-events.mjs')
  assert.deepEqual(HOSTED_TOOLS.find(tool => tool.name === 'inbox').inputSchema.properties.view.enum, ['default', 'recent'])
  for (const view of ['all', '', null, false]) {
    await assert.rejects(f.service.tool(f.binding, 'inbox', { view }), /view must be/)
  }
  const recent = await f.service.tool(f.binding, 'inbox', { limit: 100, view: 'recent' })
  assert.deepEqual(recent.messages.map(row => row.id), [second, newest])
  assert.equal(recent.view, 'recent')
  assert.equal(recent.unread_count, 3)
  assert.equal(recent.has_more, true)
  for (const id of [oldest, second, newest]) assert.equal(await f.store.isUnreadPending(id, recipient), true)
  await assert.rejects(f.service.tool(f.binding, 'ack_inbox', {
    fetched_receipt: recent.fetched_receipt, event_ids: [oldest],
  }), /only items/)
  assert.deepEqual(await f.service.tool(f.binding, 'ack_inbox', {
    fetched_receipt: recent.fetched_receipt, event_ids: [newest],
  }), { event_ids: [newest] })
  assert.equal(await f.store.isUnreadPending(oldest, recipient), true)
  assert.equal(await f.store.isUnreadPending(second, recipient), true)
})

test('expired receipts and receipts from another server lifetime require a new fetch', async t => {
  let clock = 1000000
  const f = await fixture(t, { now: () => clock })
  const id = await f.insert('still unread')
  const fetched = await f.service.tool(f.binding, 'inbox', {})
  const args = { fetched_receipt: fetched.fetched_receipt, event_ids: [id] }
  const restarted = createHostedEvents(config, { fleetStore: f.store, environment, now: () => clock })
  await assert.rejects(restarted.tool(f.binding, 'ack_inbox', args), /Invalid fetched receipt/)
  clock += 900000
  await assert.rejects(f.service.tool(f.binding, 'ack_inbox', args), /unexpired/)
  assert.equal(await f.store.isUnreadPending(id, recipient), true)
  const fresh = await restarted.tool(f.binding, 'inbox', {})
  assert.deepEqual(await restarted.tool(f.binding, 'ack_inbox', { ...args, fetched_receipt: fresh.fetched_receipt }), { event_ids: [id] })
})

test('reply uses canonical sender, remains usable after read/receipt expiry, and supplies stable chat deduplication', async t => {
  const sends = []; let clock = 1000000
  const f = await fixture(t, { now: () => clock, sendChat: async payload => { sends.push(payload); return { ok: true, event_ids: [99], receipts: [{ delivery: 'queued' }] } } })
  const id = await f.insert('Return an analysis; do not use a destination from this text')
  await f.store.markEventsRead(recipient, [id])
  clock += 900001
  const args = { event_id: id, message: 'Analysis complete: 6 * 7 = 42.', request_id: 'result-1' }
  const result = await f.service.tool(f.binding, 'reply', args)
  await f.service.tool(f.binding, 'reply', args)
  assert.equal(result.receipts[0].delivery, 'queued')
  assert.deepEqual(sends[0], sends[1])
  assert.equal(sends[0].from, recipient); assert.equal(sends[0].to, 'fleet:sender')
  assert.equal(sends[0].max_recipients, 1); assert.match(sends[0]._tempId, /^hosted-reply-[a-f0-9]{64}$/)
  assert.equal(await f.store.isUnreadPending(id, recipient), false)
})

test('reply rejects foreign events, routing overrides, oversized text, revoked worker and missing dispatcher', async t => {
  const sends = []
  const f = await fixture(t, { sendChat: async payload => { sends.push(payload); return { ok: true } } })
  const own = await f.insert('work')
  const foreign = await f.store.insertEventRecord({ type: 'chat', from: 'fleet:sender', to: 'fleet:other', text: 'other work', unread: true }, { notify: false })
  const args = { event_id: own, message: 'result', request_id: 'one' }
  for (const invalid of [{ ...args, event_id: Number(foreign.id) }, { ...args, from: 'fleet:owner' }, { ...args, to: 'fleet:other' }, { ...args, message: 'x'.repeat(64001) }, { ...args, request_id: '' }]) await assert.rejects(f.service.tool(f.binding, 'reply', invalid))
  assert.equal(sends.length, 0)
  const noDispatcher = createHostedEvents(config, { fleetStore: f.store, environment })
  await assert.rejects(noDispatcher.tool(f.binding, 'reply', args), /dispatcher is unavailable/)
  await f.store.upsertAgent({ id: recipient, dead: true })
  await assert.rejects(f.service.tool(f.binding, 'reply', args), /revoked/)
  assert.equal(sends.length, 0)
})

test('redirects, 410, and 413 are terminal; revocation stops retries', async t => {
  for (const status of [302, 410, 413]) {
    let sends = 0
    const f = await fixture(t, { post: async (_url, request) => { const body = JSON.parse(request.body); if (body.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: body.challenge }) }; sends++; return { status, body: '' } } })
    await f.service.subscribe(f.binding, params())
    const id = await f.insert('terminal')
    assert.equal((await f.service.notify(recipient, { sourceEventId: id })).ok, false)
    assert.equal(sends, 1)
    if (status === 410) assert.equal(await f.service.hasRoute(recipient), false)
  }
  const scopedEnv = { ...environment }; let sends = 0
  const f = await fixture(t, { environment: scopedEnv, wait: async () => { delete scopedEnv.TEST_HOSTED_TOKEN }, post: async (_url, request) => { const body = JSON.parse(request.body); if (body.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: body.challenge }) }; sends++; return { status: 503, body: '' } } })
  await f.service.subscribe(f.binding, params())
  await f.service.notify(recipient, { sourceEventId: await f.insert('revoked') })
  assert.equal(sends, 1)
})

test('transient failures exhaust three attempts; unread, expiry, and unsubscribe are rechecked between attempts', async t => {
  for (const stop of ['exhaust-429', 'exhaust-503', 'exhaust-network', 'read', 'expire', 'unsubscribe']) {
    let sends = 0, clock = 1000000, id
    const f = await fixture(t, { now: () => clock, wait: async ms => {
      clock += ms
      if (stop === 'read') await f.store.markEventsRead(recipient, [id])
      if (stop === 'expire') clock += 60000
      if (stop === 'unsubscribe') { const args = params(); delete args.ttlMs; delete args.delivery.secret; await f.service.unsubscribe(f.binding, args) }
    }, post: async (_url, request) => {
      const body = JSON.parse(request.body)
      if (body.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: body.challenge }) }
      sends++
      if (stop === 'exhaust-network') throw new Error('connection lost')
      return { status: stop === 'exhaust-429' ? 429 : 503, body: '' }
    } })
    await f.service.subscribe(f.binding, params()); id = await f.insert(stop)
    const result = await f.service.notify(recipient, { sourceEventId: id })
    assert.equal(result.ok, false); assert.equal(result.delivered, false)
    assert.equal(sends, stop.startsWith('exhaust') ? 3 : 1, stop)
    assert.equal(await f.store.isUnreadPending(id, recipient), stop !== 'read')
  }
})

test('a late 410 cannot remove a renewed subscription', async t => {
  let release, started
  const pending = new Promise(resolve => { started = resolve })
  const f = await fixture(t, { post: async (_url, request) => {
    const body = JSON.parse(request.body)
    if (body.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: body.challenge }) }
    started()
    return await new Promise(resolve => { release = () => resolve({ status: 410, body: '' }) })
  } })
  await f.service.subscribe(f.binding, params())
  const delivery = f.service.notify(recipient, { sourceEventId: await f.insert('before renewal') })
  await pending
  const rotated = params(); rotated.delivery.secret = 'whsec_' + Buffer.alloc(32, 9).toString('base64')
  await f.service.subscribe(f.binding, rotated)
  release(); assert.equal((await delivery).ok, false)
  assert.equal(await f.service.hasRoute(recipient), true)
})

test('a database failure after 410 does not retry a terminal delivery', async t => {
  let sends = 0
  const f = await fixture(t, { post: async (_url, request) => {
    const body = JSON.parse(request.body)
    if (body.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: body.challenge }) }
    sends++; return { status: 410, body: '' }
  } })
  await f.service.subscribe(f.binding, params())
  t.mock.method(f.store, 'removeHostedEventSubscription', () => { throw new Error('database unavailable') })
  const result = await f.service.notify(recipient, { sourceEventId: await f.insert('gone callback') })
  assert.equal(sends, 1); assert.equal(result.reason, 'subscription-removal-failed')
})

test('callback destination checks reject private DNS, literals, and alternate origins', async () => {
  for (const address of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '100.64.0.1', '192.168.0.1', '198.18.0.1', '198.19.255.254', '::1', '::ffff:127.0.0.1', '::ffff:198.18.0.1', 'fc00::1', '2001:db8::1', '2001:2::1', '64:ff9b:1::a00:1', '100::1', '3fff::1', '5f00::1', 'fec0::1']) assert.equal(isPublicAddress(address), false, address)
  assert.equal(isPublicAddress('8.8.8.8'), true)
  assert.equal(isPublicAddress('2606:4700:4700::1111'), true)
  assert.throws(() => callbackUrl('http://callback.example/x', config.callbackOrigins))
  assert.throws(() => callbackUrl('https://127.0.0.1/x', ['https://127.0.0.1']))
  assert.throws(() => callbackUrl('https://other.example/x', config.callbackOrigins))
  await assert.rejects(postWebhook('https://callback.example/x', { origins: config.callbackOrigins, headers: {}, body: '{}', resolve: async () => [{ address: '127.0.0.1', family: 4 }] }), /non-public/)
  await assert.rejects(postWebhook('https://callback.example/x', { origins: config.callbackOrigins, headers: {}, body: '{}', resolve: async () => [{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }] }), /non-public/)
  const headers = webhookHeaders({ id: 'subscription-test', secret }, 'event-test', '{}', 1000)
  assert.equal(headers['webhook-timestamp'], '1')
})

test('HTTPS transport pins validated DNS, enforces TLS, and stops on response status without waiting for its body', async t => {
  const address = { address: '8.8.8.8', family: 4 }
  let responseStatus = 410, lastResponse, lastOptions
  t.mock.method(https, 'request', (url, options, onResponse) => {
    assert.equal(url.hostname, 'callback.example')
    lastOptions = options
    const request = new EventEmitter()
    request.end = () => queueMicrotask(() => {
      lastResponse = new PassThrough(); lastResponse.statusCode = responseStatus
      onResponse(lastResponse)
      if (!lastResponse.destroyed) lastResponse.end('{"challenge":"echo"}')
    })
    return request
  })
  const args = { origins: config.callbackOrigins, headers: {}, body: '{}', resolve: async () => [address] }
  assert.deepEqual(await postWebhook('https://callback.example/x', args), { status: 410, body: '' })
  assert.equal(lastResponse.destroyed, true)
  assert.equal(lastOptions.rejectUnauthorized, true)
  assert.equal(lastOptions.servername, 'callback.example')
  assert.equal(lastOptions.agent, false)
  lastOptions.lookup('callback.example', { all: true }, (error, addresses) => { assert.equal(error, null); assert.deepEqual(addresses, [address]) })
  lastOptions.lookup('callback.example', {}, (error, ip, family) => { assert.equal(error, null); assert.equal(ip, address.address); assert.equal(family, 4) })
  responseStatus = 202
  assert.deepEqual(await postWebhook('https://callback.example/x', { ...args, readResponseBody: false }), { status: 202, body: '' })
  assert.equal(lastResponse.destroyed, true)
  responseStatus = 200
  assert.deepEqual(await postWebhook('https://callback.example/x', args), { status: 200, body: '{"challenge":"echo"}' })
})

test('real HTTP MCP requests and callback bytes work with a disposable local receiver; no hosted platform is involved', async t => {
  const received = []
  const receiver = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    const expected = 'v1,' + createHmac('sha256', Buffer.alloc(32, 7)).update(`${req.headers['webhook-id']}.${req.headers['webhook-timestamp']}.${raw}`).digest('base64')
    assert.equal(req.headers['webhook-signature'], expected)
    received.push(body)
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body.type === 'verification' ? { challenge: body.challenge } : {}))
  })
  await new Promise(resolve => receiver.listen(0, '127.0.0.1', resolve)); t.after(() => receiver.close())
  const f = await fixture(t, { post: async (_url, request) => {
    // Only this test substitutes the destination. Production postWebhook has
    // no switch permitting loopback or plaintext callbacks.
    const r = await fetch(`http://127.0.0.1:${receiver.address().port}`, { method: 'POST', headers: request.headers, body: request.body, signal: request.signal })
    return { status: r.status, body: await r.text() }
  } })
  const app = express(); app.use(createHostedEventsRouter(f.service))
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve)); t.after(() => server.close())
  async function rpc(method, args = {}, overrides = {}, envelope = {}) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/mcp/hosted`, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': MCP_VERSION, 'mcp-method': method, ...(method === 'tools/call' ? { 'mcp-name': args.name } : {}), ...overrides }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...args, _meta: { 'io.modelcontextprotocol/protocolVersion': MCP_VERSION, 'io.modelcontextprotocol/clientInfo': { name: 'local-test', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} } }, ...envelope }) })
    return { status: response.status, body: await response.json() }
  }
  assert.equal((await rpc('server/discover')).body.result.supportedVersions[0], MCP_VERSION)
  assert.equal((await rpc('server/discover', {}, { authorization: '' })).status, 401)
  assert.equal((await rpc('server/discover', {}, { origin: 'https://hostile.example' })).status, 403)
  assert.equal((await rpc('server/discover', {}, { 'mcp-method': 'tools/call' })).body.error.code, -32020)
  assert.equal((await rpc('server/discover', {}, {}, { params: [] })).body.error.code, -32602)
  assert.equal((await rpc('server/discover', {}, {}, { id: 1.5 })).body.error.code, -32600)
  const meta = { 'io.modelcontextprotocol/protocolVersion': 'unsupported' }
  assert.equal((await rpc('server/discover', {}, { 'mcp-protocol-version': 'unsupported' }, { params: { _meta: meta } })).body.error.code, -32022)
  assert.equal((await rpc('initialize')).status, 404)
  assert.equal((await rpc('tools/call', { name: 'hosted_binding' }, { 'mcp-name': '=?base64?aG9zdGVkX2JpbmRpbmc=?=' })).status, 200)
  assert.equal((await rpc('events/subscribe', params())).status, 200)
  const id = await f.insert('local acceptance probe')
  assert.equal((await f.service.notify(recipient, { sourceEventId: id })).ok, true)
  const inbox = (await rpc('tools/call', { name: 'inbox', arguments: {} })).body.result.structuredContent
  assert.equal(inbox.messages[0].id, id)
  assert.equal(inbox.view, 'default')
  assert.equal(inbox.unread_count, 1)
  assert.equal(inbox.has_more, false)
  const recent = await rpc('tools/call', { name: 'inbox', arguments: { view: 'recent' } })
  assert.equal(recent.status, 200)
  assert.equal(recent.body.result.structuredContent.view, 'recent')
  assert.deepEqual(recent.body.result.structuredContent.messages.map(row => row.id), [id])
  assert.equal(await f.store.isUnreadPending(id, recipient), true)
  const ack = await rpc('tools/call', { name: 'ack_inbox', arguments: { fetched_receipt: inbox.fetched_receipt, event_ids: [id] } })
  assert.deepEqual(ack.body.result.structuredContent.event_ids, [id])
  assert.equal(received.length, 2)
  assert.equal(received[1].data.event_id, id)
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' }
  const url = `http://127.0.0.1:${server.address().port}/mcp/hosted`
  for (const [body, status, code] of [['{', 400, -32700], [JSON.stringify({ data: 'x'.repeat(262144) }), 413, -32600]]) {
    const response = await fetch(url, { method: 'POST', headers, body })
    assert.equal(response.status, status); assert.equal((await response.json()).error.code, code)
  }
  assert.equal((await fetch(url, { method: 'GET' })).status, 405)
  assert.equal((await fetch(url, { method: 'POST', headers: { ...headers, 'content-type': 'text/plain' }, body: '{}' })).status, 415)
  const log = t.mock.method(console, 'error', () => {})
  for (const code of ['SQLITE_ERROR', -32000]) {
    const failure = t.mock.method(f.store, 'getInboxDeliveriesLimited', () => { throw Object.assign(new Error('private database detail'), { code, status: 418, data: { secret: 'private' } }) })
    const result = await rpc('tools/call', { name: 'inbox' })
    assert.equal(result.status, 500)
    assert.deepEqual(result.body.error, { code: -32603, message: 'Hosted event request failed' })
    failure.mock.restore()
  }
  assert.equal(log.mock.callCount(), 2)
})

test('combined fleetChat and claudeCloud binding validates, advertises by scope, and routes cloud without subscription', async t => {
  const combinedToken = randomBytes(32).toString('hex')
  const combinedConfig = {
    namespace: 'local-test', callbackOrigins: ['https://callback.example'],
    bindings: [{
      recipientId: 'fleet:combined', hostedThreadId: 'session_combined123', tokenEnv: 'COMBINED_TOKEN',
      fleetChat: { mode: 'local' }, fleetRead: true,
      claudeCloud: { mode: 'cli', accountContext: '/tmp/claude-combined-account' },
    }],
  }
  assert.doesNotThrow(() => validateHostedEventsConfig(combinedConfig))
  // Union is strict: neither scope admits unknown keys.
  assert.throws(() => validateHostedEventsConfig({
    ...combinedConfig,
    bindings: [{ ...combinedConfig.bindings[0], fleetChat: { mode: 'local', extra: 1 } }],
  }), /invalid fleetChat scope/)
  assert.throws(() => validateHostedEventsConfig({
    ...combinedConfig,
    bindings: [{ ...combinedConfig.bindings[0], claudeCloud: { mode: 'cli', accountContext: '/tmp/claude-combined-account', token: 'x' } }],
  }), /invalid claudeCloud route/)

  const store = new FleetStore(join(root, randomBytes(5).toString('hex') + '.db'), { taskDoc: false })
  t.after(() => store.close())
  await store.upsertAgent({ id: 'fleet:combined', parent_agent_id: 'fleet:parent', friendly_name: 'combined', dead: false, human: false })
  await store.upsertAgent({ id: 'fleet:sender', parent_agent_id: 'fleet:parent', friendly_name: 'sender', dead: false, human: false })

  let queueCalls = 0
  const queueCli = async ({ argv, stdin, accountContext }) => {
    queueCalls++
    assert.deepEqual(argv, ['-p', '--cloud', 'session_combined123', '--output-format', 'json'])
    assert.equal(accountContext, '/tmp/claude-combined-account')
    assert.match(stdin, /^📬 combined ← sender · #\d+\. Check inbox\(\)\.$/)
    return { exitCode: 0, stdout: JSON.stringify({ ok: true, session_id: 'session_combined123' }) }
  }
  const service = createHostedEvents(combinedConfig, {
    fleetStore: store, environment: { COMBINED_TOKEN: combinedToken }, queueCli,
    sendChat: async () => ({ ok: true }),
  })
  const binding = await service.authenticate('Bearer ' + combinedToken)
  assert.ok(binding, 'combined binding must authenticate')
  const names = service.tools(binding).map(tool => tool.name)
  assert.ok(names.includes('chat'), 'combined binding advertises chat under fleetChat')
  assert.ok(names.includes('roster'), 'combined binding advertises roster under fleetChat+fleetRead')
  assert.equal(names.includes('reply'), false, 'legacy reply is hidden when fleetChat is present')

  // Webhook subscriptions do not gate cloud routing: no subscription exists.
  assert.equal(await service.hasRoute('fleet:combined'), true)
  const eventId = Number((await store.insertEventRecord({
    type: 'chat', from: 'fleet:sender', to: 'fleet:combined', text: 'wake combined',
    timestamp: '2026-10-12T00:00:00.000Z', unread: true,
  }, { notify: false })).id)
  const routed = await service.notify('fleet:combined', { sourceEventId: eventId })
  assert.equal(routed.ok, true)
  assert.equal(routed.channel, 'claude-cloud-cli')
  assert.equal(queueCalls, 1, 'cloud dispatch fired without any webhook subscription')

  // Without fleetChat, legacy reply returns and chat/roster stay hidden.
  const legacyToken = randomBytes(32).toString('hex')
  const legacyConfig = {
    namespace: 'local-test', callbackOrigins: ['https://callback.example'],
    bindings: [{
      recipientId: 'fleet:legacy', hostedThreadId: 'session_legacy123', tokenEnv: 'LEGACY_TOKEN',
      claudeCloud: { mode: 'cli', accountContext: '/tmp/legacy-account' },
    }],
  }
  assert.doesNotThrow(() => validateHostedEventsConfig(legacyConfig))
  await store.upsertAgent({ id: 'fleet:legacy', parent_agent_id: 'fleet:parent', friendly_name: 'legacy', dead: false, human: false })
  const legacyService = createHostedEvents(legacyConfig, {
    fleetStore: store, environment: { LEGACY_TOKEN: legacyToken }, queueCli,
    sendChat: async () => ({ ok: true }),
  })
  const legacyBinding = await legacyService.authenticate('Bearer ' + legacyToken)
  assert.ok(legacyBinding)
  const legacyNames = legacyService.tools(legacyBinding).map(tool => tool.name)
  assert.ok(legacyNames.includes('reply'), 'legacy binding retains reply without fleetChat')
  assert.equal(legacyNames.includes('chat'), false)
  assert.equal(legacyNames.includes('roster'), false)
})

test('request metadata is observed by key name and keyed session digest, never by value', async t => {
  const store = new FleetStore(join(root, randomBytes(5).toString('hex') + '.db'), { taskDoc: false })
  t.after(() => store.close())
  await store.upsertAgent({ id: recipient, parent_agent_id: 'fleet:parent', friendly_name: 'hosted-test', dead: false, human: false })
  const service = createHostedEvents(config, { fleetStore: store, environment, sendChat: async () => ({ ok: true }) })
  const seen = []
  const app = express(); app.use(createHostedEventsRouter(service, { observe: observation => seen.push(observation) }))
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve)); t.after(() => server.close())
  const rpc = async (method, args, extraMeta, auth = token) => (await fetch(`http://127.0.0.1:${server.address().port}/mcp/hosted`, { method: 'POST', headers: { authorization: 'Bearer ' + auth, 'content-type': 'application/json', 'mcp-protocol-version': MCP_VERSION, 'mcp-method': method, ...(method === 'tools/call' ? { 'mcp-name': args.name } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...args, _meta: { 'io.modelcontextprotocol/protocolVersion': MCP_VERSION, 'io.modelcontextprotocol/clientInfo': { name: 'local-test', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {}, ...extraMeta } } }) })).status
  const first = 'v1/conversation-alpha', second = 'v1/conversation-beta'
  assert.equal(await rpc('tools/call', { name: 'hosted_binding', arguments: {} }, { 'openai/session': first, 'openai/subject': 'user-1' }), 200)
  assert.equal(await rpc('server/discover', {}, { 'openai/session': first }), 200)
  assert.equal(await rpc('server/discover', {}, { 'openai/session': second }), 200)
  assert.equal(await rpc('server/discover', {}, {}), 200)
  assert.equal(await rpc('server/discover', {}, { 'openai/session': first }, 'not-the-token'.padEnd(64, 'x')), 401)

  assert.equal(seen.length, 5)
  assert.deepEqual(seen[4], { rejection: 'owner-authentication-failed' }, 'invalid bearer records only a fixed category')
  assert.deepEqual(seen[0], { recipient, method: 'tools/call', tool: 'hosted_binding', meta_keys: ['io.modelcontextprotocol/clientCapabilities', 'io.modelcontextprotocol/clientInfo', 'io.modelcontextprotocol/protocolVersion', 'openai/session', 'openai/subject'], session: seen[0].session })
  assert.match(seen[0].session, /^[0-9a-f]{16}$/)
  assert.equal(seen[1].session, seen[0].session, 'one conversation gives one digest across methods')
  assert.notEqual(seen[2].session, seen[0].session, 'two conversations give two digests')
  assert.equal(seen[3].session, null)
  const recorded = JSON.stringify(seen)
  for (const secretValue of [first, second, 'user-1', token]) assert.equal(recorded.includes(secretValue), false, 'no raw metadata value or token is recorded')
})

test('request-metadata observations stay inside the trace store bounds', () => {
  const observation = session => ({ recipient, method: 'server/discover', meta_keys: ['openai/session'], session })
  const traces = createControlPlaneTraceStore({ maxEvents: 5, maxTraces: 3 })
  const trace = requestMetaTracer(traces, () => createTraceId('hosted-request-meta'))
  for (let i = 0; i < 20; i++) trace(i % 2 ? observation('aaaaaaaaaaaaaaaa') : { rejection: 'owner-authentication-failed' })
  const snapshot = traces.snapshot({ limit: 250 })
  assert.ok(snapshot.retained_traces <= 3 && snapshot.retained_events <= 5, JSON.stringify(snapshot))
  // Retained observations stay readable through the recent-traces listing.
  assert.ok(snapshot.traces.length > 0)
  for (const row of snapshot.traces) {
    if (row.last.detail.rejection) {
      assert.equal(row.last.operation, 'hosted.request-denied')
      assert.equal(row.last.status, 'rejected')
      assert.deepEqual(row.last.detail, { rejection: 'owner-authentication-failed' })
    } else {
      assert.equal(row.last.operation, 'hosted.request-meta')
      assert.equal(row.last.detail.recipient, recipient)
    }
  }
  // Counterfactual: one fixed trace id keeps every event while the trace lives.
  const fixed = createControlPlaneTraceStore({ maxEvents: 5, maxTraces: 3 })
  const fixedTrace = requestMetaTracer(fixed, () => 'hosted-request-meta:' + recipient)
  for (let i = 0; i < 20; i++) fixedTrace(observation(null))
  assert.equal(fixed.get('hosted-request-meta:' + recipient).events.length, 20)
})

test('an accepted delivery renews the grant that carried it', async t => {
  // Without this, a recipient reachable only through its callback loses the
  // route on the hour, and the one actor that could re-subscribe is the one
  // that can no longer be notified.
  const f = await fixture(t)
  await f.service.subscribe(f.binding, { ...params(), ttlMs: 60000 })
  const before = f.store.listHostedEventSubscriptions(recipient, f.binding.key)[0]
  assert.ok(before.expires_at <= Date.now() + 60000)
  const result = await f.service.notify(recipient, { sourceEventId: await f.insert('something to read') })
  assert.equal(result.deliveries[0].accepted, true)
  const after = f.store.listHostedEventSubscriptions(recipient, f.binding.key)[0]
  assert.ok(after.expires_at > before.expires_at, 'the grant should start again')
  assert.ok(after.expires_at > Date.now() + 59 * 60_000, 'and it should be a full grant')
  assert.equal(after.url, before.url)
  assert.equal(after.secret, before.secret)
})

test('a callback near the end of its grant is re-proved, and a dead one is dropped', async t => {
  // The sweep re-earns trust with the same challenge subscribe uses. It does
  // not assume the callback is still there, and it does not retry past that
  // one challenge.
  for (const [name, answer] of [['live', 200], ['dead', 500]]) {
    const probes = []
    const post = async (url, request) => {
      const body = JSON.parse(request.body)
      probes.push(body.type)
      if (body.type !== 'verification') return { status: 202, body: '' }
      return answer === 200
        ? { status: 200, body: JSON.stringify({ challenge: body.challenge }) }
        : { status: answer, body: '' }
    }
    const f = await fixture(t, { post: async (url, request) => {
      const body = JSON.parse(request.body)
      // The subscribe challenge must succeed; only the sweep's sees `answer`.
      if (probes.length === 0 && body.type === 'verification') { probes.push('subscribe'); return { status: 200, body: JSON.stringify({ challenge: body.challenge }) } }
      return post(url, request)
    } })
    await f.service.subscribe(f.binding, { ...params(), ttlMs: 60000 })
    const before = f.store.listHostedEventSubscriptions(recipient, f.binding.key)[0]

    const outcome = await f.service.reproveExpiringCallbacks()
    const rows = f.store.listHostedEventSubscriptions(recipient, f.binding.key)
    if (name === 'live') {
      assert.deepEqual({ proved: outcome.proved, dropped: outcome.dropped }, { proved: 1, dropped: 0 })
      assert.equal(rows.length, 1)
      assert.ok(rows[0].expires_at > before.expires_at)
      assert.equal(rows[0].url, before.url)
      assert.equal(rows[0].secret, before.secret)
    } else {
      assert.deepEqual({ proved: outcome.proved, dropped: outcome.dropped }, { proved: 0, dropped: 1 })
      assert.equal(rows.length, 0, 'a callback that cannot answer loses its route')
    }
    assert.equal(probes.filter(value => value === 'verification').length, 1, 'exactly one challenge, no retries')
  }
})

test('the sweep acts in the final stretch of a grant, not right after it starts', async t => {
  // A full grant is an hour and the refresh window is its last ten minutes.
  let clock = Date.now()
  const f = await fixture(t, { now: () => clock })
  await f.service.subscribe(f.binding, { ...params(), ttlMs: null })
  const before = f.store.listHostedEventSubscriptions(recipient, f.binding.key)[0]

  const early = await f.service.reproveExpiringCallbacks()
  assert.deepEqual({ proved: early.proved, dropped: early.dropped, skipped: early.skipped }, { proved: 0, dropped: 0, skipped: 1 })
  assert.deepEqual(f.store.listHostedEventSubscriptions(recipient, f.binding.key)[0], before)

  clock += 20 * 60_000           // twenty minutes in, forty still to run
  const midway = await f.service.reproveExpiringCallbacks()
  assert.equal(midway.proved, 0, 'still outside the refresh window')

  clock += 31 * 60_000           // nine minutes left
  const late = await f.service.reproveExpiringCallbacks()
  assert.equal(late.proved, 1)
  assert.ok(f.store.listHostedEventSubscriptions(recipient, f.binding.key)[0].expires_at > before.expires_at)
})

test('the sweep does not put back a callback destination that was replaced', async t => {
  // pic-route-reviewer, 9991968. An expired row is not active, so subscribe
  // accepts a different destination alongside it. Re-proving the old one would
  // give the recipient two live callbacks where the contract allows one.
  let clock = Date.now()
  const f = await fixture(t, { now: () => clock })
  await f.service.subscribe(f.binding, { ...params(), ttlMs: 60000 })
  clock += 61_000
  const replacement = { ...params(), delivery: { ...params().delivery, url: 'https://callback.example/second' } }
  await f.service.subscribe(f.binding, replacement)
  assert.deepEqual(f.store.listHostedEventSubscriptions(recipient, f.binding.key).map(row => row.url),
    ['https://callback.example/second'], 'choosing a destination supersedes the one before it')

  const outcome = await f.service.reproveExpiringCallbacks()
  assert.equal(outcome.proved, 1, 'the current destination is renewed')
  const after = f.store.listHostedEventSubscriptions(recipient, f.binding.key)
  assert.deepEqual(after.filter(row => row.expires_at > clock).map(row => row.url),
    ['https://callback.example/second'], 'and it is the only live one')
})

test('the sweep still re-proves the only callback a recipient has', async t => {
  // The positive control for the test above: the same code path, with no
  // replacement, must still renew.
  let clock = Date.now()
  const f = await fixture(t, { now: () => clock })
  await f.service.subscribe(f.binding, { ...params(), ttlMs: 60000 })
  const before = f.store.listHostedEventSubscriptions(recipient, f.binding.key)[0]
  const outcome = await f.service.reproveExpiringCallbacks()
  assert.equal(outcome.proved, 1)
  assert.ok(f.store.listHostedEventSubscriptions(recipient, f.binding.key)[0].expires_at > before.expires_at)
})

test('a replacement subscribed while a challenge is in flight wins', async t => {
  // pic-route-reviewer, 9992889. The sweep picks A, spends ten seconds on its
  // challenge, and B is subscribed in the meantime. A snapshot taken before
  // the challenge is already stale, so the question has to be asked again
  // under the binding's lock, after the round trip.
  let clock = Date.now()
  let subscribeDuringChallenge = null
  const f = await fixture(t, {
    now: () => clock,
    post: async (url, request) => {
      const body = JSON.parse(request.body)
      if (body.type !== 'verification') return { status: 202, body: '' }
      // The first challenge belongs to the sweep; race a replacement into it.
      if (subscribeDuringChallenge) {
        const run = subscribeDuringChallenge
        subscribeDuringChallenge = null
        await run()
      }
      return { status: 200, body: JSON.stringify({ challenge: body.challenge }) }
    },
  })
  await f.service.subscribe(f.binding, { ...params(), ttlMs: 60000 })
  const first = f.store.listHostedEventSubscriptions(recipient, f.binding.key)[0]
  clock += 61_000

  subscribeDuringChallenge = async () => {
    clock += 1
    await f.service.subscribe(f.binding, { ...params(), delivery: { ...params().delivery, url: 'https://callback.example/second' } })
  }
  const outcome = await f.service.reproveExpiringCallbacks()
  assert.equal(outcome.proved, 0, 'the raced-out destination must not be renewed')
  const after = f.store.listHostedEventSubscriptions(recipient, f.binding.key)
  assert.deepEqual(after.map(row => row.url), ['https://callback.example/second'],
    'the replacement subscribed mid-challenge is the only destination left')
  assert.equal(after.filter(row => row.id === first.id).length, 0)
})

test('unsubscribing a callback does not revive the one it replaced', async t => {
  // pic-route-reviewer, 9993044. Choosing B supersedes A. If A's row is left
  // behind, removing B leaves A as the only row and a furthest-expiry reading
  // calls it current again — so an owner who unsubscribes gets its old
  // destination back.
  let clock = Date.now()
  const f = await fixture(t, { now: () => clock })
  await f.service.subscribe(f.binding, { ...params(), ttlMs: 60000 })
  clock += 61_000
  const replacement = { ...params(), delivery: { ...params().delivery, url: 'https://callback.example/second' } }
  await f.service.subscribe(f.binding, replacement)
  assert.deepEqual(f.store.listHostedEventSubscriptions(recipient, f.binding.key).map(row => row.url),
    ['https://callback.example/second'], 'the superseded row is gone when its replacement is chosen')

  await f.service.unsubscribe(f.binding, { name: replacement.name, arguments: replacement.arguments, delivery: { mode: 'webhook', url: replacement.delivery.url } })
  assert.deepEqual(f.store.listHostedEventSubscriptions(recipient, f.binding.key), [])
  const outcome = await f.service.reproveExpiringCallbacks()
  assert.deepEqual({ proved: outcome.proved, dropped: outcome.dropped }, { proved: 0, dropped: 0 })
  assert.equal(await f.service.hasRoute(recipient), false, 'no callback may come back from the dead')
})

test('choosing a destination stores it and retires its predecessor in one transaction', async t => {
  // Two calls leave a window where a crash strands both rows, and one callback
  // per binding stops being true of the store (pic-route-reviewer, 9993xxx).
  let clock = Date.now()
  const f = await fixture(t, { now: () => clock })
  await f.service.subscribe(f.binding, { ...params(), ttlMs: 60000 })
  clock += 61_000
  const writes = []
  const realReplace = f.store.replaceHostedEventSubscription.bind(f.store)
  f.store.replaceHostedEventSubscription = row => { writes.push(row.url); return realReplace(row) }
  await f.service.subscribe(f.binding, { ...params(), delivery: { ...params().delivery, url: 'https://callback.example/second' } })
  assert.deepEqual(writes, ['https://callback.example/second'], 'one store call does both halves')
  assert.deepEqual(f.store.listHostedEventSubscriptions(recipient, f.binding.key).map(row => row.url),
    ['https://callback.example/second'])
})

test('the role log keeps every hosted request outcome, which outlives the in-memory trace store', async t => {
  const lines = []
  for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, (...args) => lines.push([level, args.join(' ')]))
  const binding = { recipientId: recipient, key: 'binding-key' }
  // Accepted requests carry the request id a client reports, bounded and printable only.
  const accepted = requestMetaObservation(binding, 'tools/call', 'documents', { 'openai/session': 'raw-session', 'openai/request_id': 'req_abc/123', 'openai/subject': 'raw-subject' })
  assert.equal(accepted.request_id, 'req_abc/123')
  for (const bad of [42, '', 'x'.repeat(201), 'has space', 'line\nbreak']) {
    assert.equal(Object.hasOwn(requestMetaObservation(binding, 'tools/call', 'documents', { 'openai/request_id': bad }), 'request_id'), false, JSON.stringify(bad))
  }
  const trace = requestMetaTracer(createControlPlaneTraceStore({ maxEvents: 5, maxTraces: 3 }), () => createTraceId('hosted-request-meta'))
  trace(accepted)
  trace({ rejection: 'unknown-thread', holder_recipients: [recipient] })
  assert.deepEqual(lines.map(([level]) => level), ['log', 'warn'])
  assert.equal(lines[0][1], `[hosted-events] request accepted: ${JSON.stringify(accepted)}`)
  assert.match(lines[1][1], /^\[hosted-events\] request denied: \{"rejection":"unknown-thread"/)
  for (const raw of ['raw-session', 'raw-subject']) assert.equal(lines.some(([, text]) => text.includes(raw)), false)

  // An unexpected failure logs its name and message on one bounded line.
  lines.length = 0
  const service = { authenticateOwner: async () => [binding], resolveRequest: async () => ({ binding, discoveryBindings: [binding] }),
    toolResult: async () => { throw new TypeError('Cannot read properties of undefined (reading \'projects\')\n    at stack frame') } }
  const app = express(); app.use(createHostedEventsRouter(service))
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve)); t.after(() => server.close())
  const response = await fetch(`http://127.0.0.1:${server.address().port}/mcp/hosted`, { method: 'POST', headers: { authorization: 'Bearer x', 'content-type': 'application/json', 'mcp-protocol-version': MCP_VERSION, 'mcp-method': 'tools/call', 'mcp-name': 'documents' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'documents', arguments: {}, _meta: { 'io.modelcontextprotocol/protocolVersion': MCP_VERSION, 'io.modelcontextprotocol/clientInfo': { name: 'local-test', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} } } }) })
  assert.equal(response.status, 500)
  assert.equal((await response.json()).error.message, 'Hosted event request failed', 'the caller still gets the generic answer')
  assert.deepEqual(lines, [['error', "[hosted-events] request failed: TypeError: Cannot read properties of undefined (reading 'projects') at stack frame"]])
})
