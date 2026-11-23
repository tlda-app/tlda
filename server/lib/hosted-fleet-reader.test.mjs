import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import express from 'express'
import { FleetStoreClient } from './fleet-store-client.mjs'
import { FleetSearchClient } from './fleet-search-client.mjs'
import { FleetStore } from './fleet-store.mjs'
import { createHostedEvents, MCP_VERSION } from './hosted-events.mjs'
import { createHostedEventsRouter } from '../routes/hosted-events.mjs'
import { validateHostedEventsConfig } from '../../shared/hosted-events-config.mjs'

const recipientId = 'fleet:cloud-reader', peer = 'fleet:worker', token = 'a'.repeat(64)
const stamp = '2026-01-01T12:00:00.000Z'

test('hosted search stays within canonical events for the requested agent', async t => {
  const f = await setup(t)
  const wanted = await f.event({ from: peer, text: 'needle approved event' })
  const received = await f.event({ from: recipientId, to: peer, text: 'needle received event' })
  const owned = await f.event({ from: null, to: null, agentId: peer, type: 'task_update', text: 'needle owned event' })
  await f.event({ from: 'fleet:outside', to: 'fleet:outside', text: 'needle other event' })
  const result = await f.call('search', { query: 'needle', agent_id: peer })
  for (const event of [wanted, received, owned]) assert.ok(result.results.some(row => row.id === event.id))
  assert.ok(result.results.every(row => !row.text.includes('other event')))
  for (const args of [{ query: 'needle' }, { query: 'needle', agent_id: '../private' }, { query: 'needle', agent_id: peer, project: 'extra-scope' }]) await assert.rejects(f.call('search', args))
  const denied = await setup(t, false)
  await assert.rejects(denied.call('search', { query: 'needle', agent_id: peer }), /not configured/)
})

test('empty typed history stays on identity indexes instead of scanning global activity', t => {
  const store = new FleetStore(':memory:', { taskDoc: false })
  t.after(() => store.close())
  const prepare = store.db.prepare.bind(store.db), plans = []
  store.db.prepare = sql => {
    const statement = prepare(sql), all = statement.all.bind(statement)
    if (sql.trimStart().startsWith('SELECT')) statement.all = (...args) => {
      plans.push(...prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(row => row.detail))
      return all(...args)
    }
    return statement
  }
  assert.deepEqual(store.getFleetEventsPage({ agent: peer, types: ['activity'], limit: 4 }), [])
  assert.deepEqual(store.getFleetEventsPage({ taskId: 'empty-task', types: ['activity'], limit: 4 }), [])
  for (const index of ['idx_events_from', 'idx_events_agent', 'idx_recipients_agent_ts', 'idx_events_task']) {
    assert.ok(plans.some(plan => plan.includes(index)), `Missing identity-index plan: ${index}`)
  }
  assert.equal(plans.some(plan => /idx_events_type|SCAN events/.test(plan)), false, plans.join('\n'))
})

async function setup(t, fleetRead = true) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-hosted-fleet-read-'))
  const store = new FleetStoreClient(join(root, 'fleet.db'), { taskDoc: false })
  let search
  t.after(async () => { await search?.close(); await store.close(); rmSync(root, { recursive: true, force: true }) })
  await store.ready()
  search = new FleetSearchClient(join(root, 'fleet.db'), { workers: 1 })
  await search.ready()
  // A passing history/search result must have used the real isolated worker;
  // silently falling back to the communications worker is the regression.
  store.searchAll = store.getFleetEventsPage = () => { throw new Error('History scan reached the communications worker') }
  for (const id of [recipientId, peer, 'fleet:other']) await store.upsertAgent({ id, friendly_name: id.slice(6), last_seen: stamp })
  const config = { namespace: 'reader-test', callbackOrigins: [], bindings: [{ recipientId, hostedThreadId: 'existing-thread', tokenEnv: 'READER_TOKEN', ...(fleetRead === undefined ? {} : { fleetRead }) }] }
  const environment = { READER_TOKEN: token }
  const service = createHostedEvents(config, { fleetStore: store, fleetSearchStore: search, environment, now: () => Date.parse(stamp) })
  const binding = await service.authenticate('Bearer ' + token)
  return { store, config, service, binding, environment,
    call: (name, args = {}) => service.tool(binding, name, args),
    event: event => store.insertEventRecord({ from: peer, to: recipientId, timestamp: stamp, type: 'chat', ...event }, { notify: false }),
  }
}

test('fleet reads are opt-in and cannot be granted or retargeted by tool arguments', async t => {
  const f = await setup(t, false)
  assert.equal(f.service.tools(f.binding).some(tool => tool.name === 'tasks'), false)
  await assert.rejects(f.call('tasks'), /not configured/)
  await assert.rejects(f.call('thread', { agent_id: peer }), /not configured/)
  const absent = { ...f.config, bindings: [{ recipientId, hostedThreadId: 'existing-thread', tokenEnv: 'READER_TOKEN' }] }
  const disabled = createHostedEvents(absent, { fleetStore: f.store, environment: f.environment })
  const binding = await disabled.authenticate('Bearer ' + token)
  await assert.rejects(disabled.tool(binding, 'tasks'), /not configured/)
  for (const bad of ['all', [], null]) assert.throws(() => validateHostedEventsConfig({ ...f.config, bindings: [{ ...f.config.bindings[0], fleetRead: bad }] }), /boolean/)
  const enabled = await setup(t)
  for (const args of [{ fleetRead: true }, { recipient_id: peer }, { limit: 0 }, { limit: 51 }, { limit: '1' }, { offset: 0 }, { cursor: 'malformed' }]) await assert.rejects(enabled.call('tasks', args))
  for (const args of [{}, { agent_id: peer, task_id: 't' }, { agent_id: 'worker' }, { agent_id: peer, before_id: 0 }, { agent_id: peer, types: [] }, { agent_id: peer, types: ['unknown'] }, { message_id: 1, limit: 1 }, { agent_id: peer, offset: 1 }]) await assert.rejects(enabled.call('thread', args))
})

test('missing isolated history worker fails explicitly without using the communications worker', async t => {
  const f = await setup(t)
  const service = createHostedEvents(f.config, { fleetStore: f.store, environment: f.environment })
  const binding = await service.authenticate('Bearer ' + token)
  for (const [name, args] of [['search', { query: 'needle', agent_id: peer }], ['thread', { agent_id: peer }]]) {
    await assert.rejects(service.tool(binding, name, args), /isolated search worker was not configured/)
  }
  const event = await f.event({ text: 'direct event reads remain available' })
  const result = await service.tool(binding, 'thread', { message_id: event.id })
  assert.equal(JSON.parse(result.event.content).text, 'direct event reads remain available')
})

test('task pages and complete task windows expose current ownership and checkpoints without heartbeat/read writes', async t => {
  const f = await setup(t)
  for (let i = 0; i < 3; i++) await f.store.upsertTask({ id: `fleet:task-${i}`, agent: peer, delegated_by: recipientId, description: `Job ${i}`, delegated_at: stamp, status: 'pending', metadata: { checkpoint: 'inspect current source', long: 'x'.repeat(25000) } })
  await f.store.upsertTask({ id: 'fleet:closed-task', agent: peer, status: 'done' })
  const input = await f.event({ text: 'still unread' })
  const beforeAgent = await f.store.getAgent(peer), beforeUnread = await f.store.getInboxDeliveryCount(recipientId)
  const seen = [], pages = []
  let cursor
  do {
    const page = await f.call('tasks', { limit: 1, ...(cursor ? { cursor } : {}) })
    pages.push(page); seen.push(...page.tasks.map(task => task.id)); cursor = page.next_cursor
    assert.equal(page.total, 3)
    assert.equal(page.tasks[0].agent, peer)
  } while (cursor && pages.length < 10)
  assert.equal(new Set(seen).size, 3)
  assert.equal(pages.at(-1).has_more, false)
  await f.store.upsertTask({ id: seen[0], agent: 'fleet:other', status: 'in_progress', metadata: { checkpoint: 'new owner verified source', long: 'y'.repeat(25000) } })
  let serialized = '', offset = 0, revision
  do {
    const result = await f.call('tasks', { task_id: seen[0], offset, ...(revision ? { revision } : {}) })
    assert.ok(result.task.content.length <= 24000)
    serialized += result.task.content; offset = result.task.next_offset; revision = result.task.revision
  } while (offset !== null)
  const task = JSON.parse(serialized)
  assert.equal(task.agent, 'fleet:other'); assert.equal(task.status, 'in_progress'); assert.equal(task.metadata.checkpoint, 'new owner verified source')
  await f.store.upsertTask({ id: task.id, agent: peer, status: 'done' })
  await assert.rejects(f.call('tasks', { task_id: task.id, offset: 24000, revision }), /Record changed/)
  assert.equal((await f.store.getAgent(peer)).last_seen, beforeAgent.last_seen)
  assert.equal(await f.store.getInboxDeliveryCount(recipientId), beforeUnread)
  assert.ok(await f.store.isUnreadPending(input.id, recipientId))
})

test('history preserves same-timestamp boundaries, received/self/owned events and recorded tool input/results', async t => {
  const f = await setup(t)
  await f.store.upsertTask({ id: 'fleet:job', agent: peer, status: 'pending' })
  const a = await f.event({ text: 'oldest', taskId: 'fleet:job' })
  const b = await f.event({ from: recipientId, to: peer, text: 'received by worker', taskId: 'fleet:job' })
  const activity = await f.event({ from: peer, to: peer, type: 'activity', taskId: 'fleet:job', metadata: { tool: 'Bash', input: { command: 'pwd', description: 'inspect source' }, prettyResult: 'canonical source', status: 'completed' } })
  const owned = await f.event({ from: null, to: null, agentId: peer, type: 'task_update', taskId: 'fleet:job', text: 'status → in_progress' })
  await f.event({ from: 'fleet:other', to: 'fleet:other', text: 'unrelated' })
  const seen = [], pages = []
  let before_id
  do {
    const page = await f.call('thread', { agent_id: peer, types: ['chat', 'activity', 'task_update'], limit: 1, ...(before_id ? { before_id } : {}) })
    pages.push(page); seen.push(...page.messages.map(event => event.id)); before_id = page.next_before_id
  } while (before_id !== null && pages.length < 10)
  assert.deepEqual(seen, [owned.id, activity.id, b.id, a.id])
  const tools = await f.call('thread', { agent_id: peer, types: ['activity'] })
  assert.match(tools.messages[0].text, /pwd/); assert.match(tools.messages[0].text, /canonical source/)
  const taskEvents = await f.call('thread', { task_id: 'fleet:job' })
  assert.deepEqual(taskEvents.messages.map(event => event.id), [a.id, b.id, activity.id, owned.id])
  assert.equal(pages.at(-1).has_more, false)
  const raw = await f.call('thread', { message_id: activity.id })
  assert.equal(JSON.parse(raw.event.content).metadata.input.command, 'pwd')
  await assert.rejects(f.call('thread', { agent_id: 'fleet:missing' }), /Agent not found/)
  await assert.rejects(f.call('thread', { task_id: 'fleet:missing' }), /Task not found/)
})

test('long history records have visible omissions and reconstructable complete JSON windows', async t => {
  const f = await setup(t)
  const event = await f.event({ text: 'a'.repeat(55000), metadata: { exact: 'recorded input' } })
  const list = await f.call('thread', { agent_id: peer })
  const listed = list.messages.find(row => row.id === event.id)
  assert.equal(listed.text.length, 1600); assert.equal(listed.text_truncated, true)
  let serialized = '', offset = 0, revision
  do {
    const result = await f.call('thread', { message_id: event.id, offset, ...(revision ? { revision } : {}) })
    assert.ok(result.event.content.length <= 24000)
    serialized += result.event.content; offset = result.event.next_offset; revision = result.event.revision
  } while (offset !== null)
  assert.deepEqual(JSON.parse(serialized), await f.store.getEventById(event.id))
  await assert.rejects(f.call('thread', { message_id: event.id, offset: 24000 }), /requires.*revision/)
  await assert.rejects(f.call('thread', { message_id: event.id, offset: serialized.length + 1, revision }), /exceeds/)
})

test('actual hosted HTTP catalog and tools enforce binding authentication and revocation', async t => {
  const f = await setup(t)
  const app = express(); app.use(createHostedEventsRouter(f.service))
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve)); t.after(() => server.close())
  const rpc = async (method, name, args = {}, secret = token) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/mcp/hosted`, {
      method: 'POST', headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json', 'mcp-protocol-version': MCP_VERSION, 'mcp-method': method, ...(name ? { 'mcp-name': name } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...(name ? { name, arguments: args } : {}), _meta: { 'io.modelcontextprotocol/protocolVersion': MCP_VERSION, 'io.modelcontextprotocol/clientInfo': { name: 'source-contract', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} } } }),
    })
    return { status: response.status, body: await response.json() }
  }
  const catalog = await rpc('tools/list')
  assert.equal(catalog.status, 200)
  for (const name of ['tasks', 'thread']) assert.equal(catalog.body.result.tools.find(tool => tool.name === name).annotations.readOnlyHint, true)
  const event = await f.event({ type: 'activity', from: peer, to: peer, metadata: { tool: 'Bash', input: { command: 'pwd' } } })
  const read = await rpc('tools/call', 'thread', { message_id: event.id })
  assert.equal(read.status, 200); assert.equal(JSON.parse(read.body.result.structuredContent.event.content).metadata.input.command, 'pwd')
  assert.equal((await rpc('tools/call', 'tasks', {}, 'wrong')).status, 401)
  delete f.environment.READER_TOKEN
  assert.equal((await rpc('tools/call', 'tasks')).status, 401)
  await assert.rejects(f.call('tasks'), /revoked/)
})
