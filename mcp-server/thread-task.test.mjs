import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

const dir = mkdtempSync(join(tmpdir(), 'thread-task-'))
process.env.FLEET_ID = 'fleet:reader'
process.env.TLDA_CONFIG_DIR = dir
process.env.TLDA_ENV = 'thread-task-test'
writeFileSync(join(dir, 'daemon.yaml'), `environments:
  default: thread-task-test
  values:
    thread-task-test:
      database: http://127.0.0.1:1
      store: http://127.0.0.1:1
      licenseKey: ""
`)
const { __setFleetTransportForTest, handleFleetTool } = await import('./fleet-tools.mjs')
const { FleetStore } = await import('../server/lib/fleet-store.mjs')
const { appendTaskLifecycle } = await import('../server/lib/task-lifecycle.mjs')
after(() => rmSync(dir, { recursive: true, force: true }))

// Execute the actual search dispatch with its store/reply boundaries supplied.
// This is a component check, not a server runtime or live MCP acceptance. Keeping
// the dispatch itself in the path catches a task ID lost between MCP and SQL.
const source = readFileSync(new URL('../server/unified-server.mjs', import.meta.url), 'utf8')
const start = source.indexOf("  if (type === 'fleet-search') {")
const end = source.indexOf('  const previewForWake = ', start)
assert.ok(start > 0 && end > start)
const dispatchSearch = new (Object.getPrototypeOf(async function () {}).constructor)(
  'type', 'msg', 'fleetSearchStore', 'reply', 'error', 'stampNames', 'randomUUID', source.slice(start, end),
)

async function setup(t) {
  const store = new FleetStore(join(dir, `${randomUUID()}.db`), { taskDoc: false })
  t.after(() => store.close())
  const oldOwner = 'fleet:previous'
  const owner = 'fleet:current'
  const taskA = 'task:requested'
  const taskB = 'task:other'
  for (const id of [oldOwner, owner, 'fleet:reader']) await store.upsertAgent({ id })
  await store.upsertTask({ id: taskA, agent: oldOwner, description: 'requested task', delegated_by: 'fleet:reader' })
  await store.upsertTask({ id: taskB, agent: owner, description: 'other task', delegated_by: 'fleet:reader' })
  const base = Date.now() - 60_000
  const at = n => new Date(base + n * 1000).toISOString()
  const emit = (type, taskId, text, n, from = oldOwner, metadata) => store.share({
    type, taskId, text, timestamp: at(n), from, to: from, metadata,
  })
  const initial = await emit('delegate', taskA, 'requested initial delegation', 1)
  const prior = await emit('report', taskA, 'requested previous-owner report', 2)
  // No overlap in participants can make the old report part of the current
  // owner's stream. The persistent task relation must be what retrieves it.
  assert.equal(store.transferTasks(oldOwner, owner), 1)
  const transfer = store.getEventsForTask(taskA).find(e => e.type === 'task_update' && JSON.parse(e.metadata).transferred)
  assert.ok(transfer, 'the real transfer must record a task event')
  // Space timestamps for deterministic forward-page boundaries.
  store.db.prepare('UPDATE events SET timestamp = ? WHERE id = ?').run(at(3), transfer.id)
  const current = await emit('report', taskA, 'requested current-owner report', 4, owner)
  await emit('delegate', taskB, 'OTHER TASK INSTRUCTIONS', 5, owner)
  await emit('report', taskB, 'OTHER TASK REPORT', 6, owner)
  await emit('chat', undefined, 'UNRELATED OWNER CHAT', 7, owner)
  await emit('activity', taskA, 'requested terminal prose', 8, owner, { tool: '_text', text: 'requested terminal prose' })
  await emit('activity', taskA, 'requested tool traffic', 9, owner, { tool: 'test-tool' })
  const calls = []
  let failSearch = null
  let searchResponse = null
  __setFleetTransportForTest({
    ephemeral: async (operation, payload) => {
      calls.push({ operation, payload })
      if (operation === 'task-by-id') return { task: store.getTask(payload.task_id) }
      if (operation === 'resolve-agent') return { agent: store.getAgent(payload.agent) }
      if (operation === 'store-agents-by-ids') return store.getAgentsByIds(payload.ids)
      if (operation === 'fleet-search') {
        if (failSearch) throw new Error(failSearch)
        if (searchResponse) return searchResponse
        let result
        await dispatchSearch('fleet-search', payload, store,
          value => { result = value }, message => { throw new Error(message) },
          async rows => rows, randomUUID)
        return result
      }
      throw new Error(`unexpected operation ${operation}`)
    },
    durable: async () => { throw new Error('thread must be read-only') },
  })
  return { store, taskA, taskB, at, initial, prior, transfer, current, calls,
    fail: message => { failSearch = message }, respond: value => { searchResponse = value } }
}

const textOf = result => result.content.map(c => c.text || '').join('\n')
const idsOf = result => [...textOf(result).matchAll(/(?:delegate|report|task_update|activity)#(\d+)/g)].map(m => Number(m[1]))

test('two same-owner tasks stay distinct and requested history survives a transfer', async t => {
  const f = await setup(t)
  assert.equal(f.store.getTask(f.taskA).agent, f.store.getTask(f.taskB).agent)
  const a = await handleFleetTool('thread', { task_id: f.taskA, types: ['delegate', 'report', 'task_update'], since: f.at(0), page_size: 20 })
  assert.equal(a.isError, undefined, textOf(a))
  assert.deepEqual(idsOf(a), [f.initial.id, f.prior.id, f.transfer.id, f.current.id])
  assert.match(textOf(a), /requested previous-owner report/)
  assert.match(textOf(a), /requested current-owner report/)
  assert.doesNotMatch(textOf(a), /OTHER TASK|UNRELATED OWNER CHAT/)
  const b = await handleFleetTool('thread', { task_id: f.taskB, since: f.at(0), page_size: 20 })
  assert.equal(b.isError, undefined, textOf(b))
  assert.match(textOf(b), /OTHER TASK INSTRUCTIONS/)
  assert.doesNotMatch(textOf(b), /requested previous-owner|requested current-owner/)
  assert.notEqual(textOf(a), textOf(b))
})

test('task identity, type and time predicates precede the page limit, with forward continuation', async t => {
  const f = await setup(t)
  const args = { task_id: f.taskA, types: ['report'], since: f.at(0), until: f.at(4), page_size: 1 }
  const first = await handleFleetTool('thread', args)
  assert.deepEqual(idsOf(first), [f.prior.id], textOf(first))
  assert.match(textOf(first), /More messages exist/)
  assert.match(textOf(first), new RegExp(`task_id: "${f.taskA}"`))
  assert.match(textOf(first), /types: \["report"\], page_size: 1/)
  const next = await handleFleetTool('thread', { ...args, since: f.at(2) })
  assert.deepEqual(idsOf(next), [f.current.id], textOf(next))
  assert.doesNotMatch(textOf(next), /More messages exist/)
  const request = f.calls.find(c => c.operation === 'fleet-search').payload
  assert.equal(request.task_id, f.taskA)
  assert.equal(request.agent, undefined, 'task history must not be narrowed by its current owner')
  assert.equal(request.limit, 2)
  assert.equal(request.eventType, 'report')
  const limited = await handleFleetTool('thread', { task_id: f.taskA, types: ['report'], since: f.at(0), limit: 1 })
  assert.deepEqual(idsOf(limited), [f.prior.id], textOf(limited))
})

test('task conversation default and explicit activity/all-type overrides reach SQL', async t => {
  const f = await setup(t)
  const normal = await handleFleetTool('thread', { task_id: f.taskA, since: f.at(0) })
  assert.match(textOf(normal), /requested terminal prose/)
  assert.doesNotMatch(textOf(normal), /test-tool/)
  const activity = await handleFleetTool('thread', { task_id: f.taskA, types: ['activity'], since: f.at(0) })
  assert.equal(idsOf(activity).length, 2, textOf(activity))
  assert.match(textOf(activity), /test-tool/)
  assert.doesNotMatch(textOf(activity), /requested initial delegation|OTHER TASK/)
  const all = await handleFleetTool('thread', { task_id: f.taskA, types: [], since: f.at(0) })
  assert.equal(idsOf(all).length, 6, textOf(all))
})

test('an unbounded task read starts at its oldest events and pages forward through the transfer', async t => {
  const f = await setup(t)
  const args = { task_id: f.taskA, types: ['delegate', 'report', 'task_update'], page_size: 2 }
  const first = await handleFleetTool('thread', args)
  assert.deepEqual(idsOf(first), [f.initial.id, f.prior.id], textOf(first))
  assert.match(textOf(first), /More messages exist/)
  const since = /since: "([^"]+)"/.exec(textOf(first))?.[1]
  assert.equal(since, f.at(2))
  const next = await handleFleetTool('thread', { ...args, since })
  assert.deepEqual(idsOf(next), [f.transfer.id, f.current.id], textOf(next))
  assert.doesNotMatch(textOf(first) + textOf(next), /OTHER TASK|UNRELATED OWNER CHAT/)
  assert.doesNotMatch(textOf(next), /More messages exist/)
})

test('task query failures are errors, and an unknown task never runs history search', async t => {
  const f = await setup(t)
  f.fail('task query unavailable')
  const failed = await handleFleetTool('thread', { task_id: f.taskA })
  assert.equal(failed.isError, true, textOf(failed))
  assert.match(textOf(failed), /task query unavailable/)
  const before = f.calls.length
  const missing = await handleFleetTool('thread', { task_id: 'task:absent' })
  assert.equal(missing.isError, true)
  assert.match(textOf(missing), /not found/)
  assert.equal(f.calls.slice(before).some(c => c.operation === 'fleet-search'), false)
})

test('an old receiver that ignores task identity fails closed rather than exposing global history', async t => {
  const f = await setup(t)
  f.respond({ results: [{ source: 'fleet', id: 123, type: 'delegate', text: 'OLD RECEIVER GLOBAL INSTRUCTIONS' }] })
  const result = await handleFleetTool('thread', { task_id: f.taskA })
  assert.equal(result.isError, true, textOf(result))
  assert.match(textOf(result), /task.*scope|task.*identity/i)
  assert.doesNotMatch(textOf(result), /OLD RECEIVER GLOBAL INSTRUCTIONS/)
})

test('the current brief includes task_append without inventing a history event', async t => {
  const f = await setup(t)
  const before = f.store.getEventsForTask(f.taskA).map(e => e.id)
  await appendTaskLifecycle({ fleetStore: f.store, task: f.store.getTask(f.taskA),
    caller: { id: 'fleet:reader' }, message: 'Appended follow-up only in the current brief.' })
  assert.deepEqual(f.store.getEventsForTask(f.taskA).map(e => e.id), before)
  const result = await handleFleetTool('thread', { task_id: f.taskA, since: f.at(0) })
  assert.equal(result.isError, undefined, textOf(result))
  const [brief, events] = textOf(result).split('## Recorded task events')
  assert.match(brief, /## Current brief/)
  assert.match(brief, /Appended follow-up only in the current brief\./)
  assert.doesNotMatch(events, /Appended follow-up/)
  assert.match(events, /requested previous-owner report/)
  const empty = await handleFleetTool('thread', { task_id: f.taskA, since: '2099-01-01T00:00:00Z' })
  assert.match(textOf(empty), /Appended follow-up only in the current brief\./)
  assert.match(textOf(empty), /No messages found/)
})
