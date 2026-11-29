import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { execFileSync } from 'node:child_process'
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
writeFileSync(join(dir, 'server.yaml'), JSON.stringify({ tokenGating: true, tokensFromEnvironmentOnly: true }))
process.env.TLDA_TOKEN_AGENT = 'thread-task-admission-control'
const { __setFleetTransportForTest, handleFleetTool } = await import('./fleet-tools.mjs')
const { FleetStore } = await import('../server/lib/fleet-store.mjs')
const { appendTaskLifecycle } = await import('../server/lib/task-lifecycle.mjs')
const { normalizeTaskThreadCursor } = await import('../shared/task-thread-page.mjs')
const { fleetSearchLimit } = await import('../shared/fleet-search-limits.mjs')
const { documentProjectFilter, documentResultFilter, resultKindFilter } = await import('../shared/fleet-search-query.mjs')
after(() => rmSync(dir, { recursive: true, force: true }))

// Execute the actual search dispatch with its store/reply boundaries supplied.
// This is a component check, not a server runtime or live MCP acceptance. Keeping
// the dispatch itself in the path catches a task ID lost between MCP and SQL.
const source = readFileSync(new URL('../server/unified-server.mjs', import.meta.url), 'utf8')
const start = source.indexOf("  if (type === 'fleet-search') {")
const end = source.indexOf('  const previewForWake = ', start)
assert.ok(start > 0 && end > start)
const dispatchSearch = new (Object.getPrototypeOf(async function () {}).constructor)(
  'type', 'msg', 'fleetSearchStore', 'reply', 'error', 'stampNames', 'randomUUID', 'normalizeTaskThreadCursor', 'fleetSearchLimit',
  'documentProjectFilter', 'documentResultFilter', 'resultKindFilter', source.slice(start, end),
)

async function setup(t) {
  const store = new FleetStore(join(dir, `${randomUUID()}.db`), { taskDoc: false })
  t.after(() => store.close())
  const oldOwner = 'fleet:previous'
  const owner = 'fleet:current'
  const taskA = 'task:requested'
  const taskB = 'task:other'
  for (const id of [oldOwner, owner, 'fleet:reader']) await store.upsertAgent({ id })
  await store.upsertTask({ id: taskA, agent: oldOwner, description: 'requested task', delegated_by: 'fleet:delegator' })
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
  let hasSearchResponse = false
  const transport = {
    ephemeral: async (operation, payload) => {
      calls.push({ operation, payload })
      if (operation === 'task-by-id') return { task: store.getTask(payload.task_id) }
      if (operation === 'resolve-agent') return { agent: store.getAgent(payload.agent) }
      if (operation === 'store-agents-by-ids') return store.getAgentsByIds(payload.ids)
      if (operation === 'fleet-search') {
        if (failSearch) throw new Error(failSearch)
        if (hasSearchResponse) return searchResponse
        let result
        await dispatchSearch('fleet-search', payload, store,
          value => { result = value }, message => { throw new Error(message) },
          async rows => rows, randomUUID, normalizeTaskThreadCursor, fleetSearchLimit,
          documentProjectFilter, documentResultFilter, resultKindFilter)
        return result
      }
      throw new Error(`unexpected operation ${operation}`)
    },
    durable: async () => { throw new Error('thread must be read-only') },
  }
  __setFleetTransportForTest(transport)
  return { store, taskA, taskB, at, initial, prior, transfer, current, calls,
    transport, fail: message => { failSearch = message }, respond: value => { hasSearchResponse = true; searchResponse = value } }
}

const textOf = result => result.content.map(c => c.text || '').join('\n')
const idsOf = result => [...textOf(result).matchAll(/(?:delegate|report|task_update|activity)#(\d+)/g)].map(m => Number(m[1]))
const nextOf = result => JSON.parse(/thread\((\{[^\n]*"cursor"[^\n]*\})\)/.exec(textOf(result))?.[1] || 'null')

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
  const args = { task_id: f.taskA, types: ['report'], since: f.at(0), until: f.at(5), page_size: 1 }
  const first = await handleFleetTool('thread', args)
  assert.deepEqual(idsOf(first), [f.prior.id], textOf(first))
  assert.match(textOf(first), /More messages exist/)
  assert.equal(nextOf(first)?.task_id, f.taskA)
  assert.deepEqual(nextOf(first)?.types, ['report'])
  assert.equal(nextOf(first)?.page_size, 1)
  const next = await handleFleetTool('thread', nextOf(first))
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
  assert.deepEqual(nextOf(first)?.cursor, { timestamp: f.at(2), id: f.prior.id })
  const next = await handleFleetTool('thread', nextOf(first))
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
    caller: { id: 'fleet:delegator' }, message: 'Appended follow-up only in the current brief.' })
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

test('task cursor retains events tied at a one-row page boundary and keeps explicit inputs', async t => {
  const f = await setup(t)
  f.store.db.prepare('UPDATE events SET timestamp = ? WHERE id = ?').run(f.at(2), f.current.id)
  const args = { task_id: f.taskA, types: ['report'], since: f.at(1), until: f.at(5), page_size: 1, limit: 9, env: 'thread-task-test' }
  const first = await handleFleetTool('thread', args)
  assert.deepEqual(idsOf(first), [f.prior.id])
  const continuation = nextOf(first)
  const next = await handleFleetTool('thread', continuation || { ...args, since: /since: "([^"]+)"/.exec(textOf(first))?.[1] })
  assert.deepEqual(idsOf(next), [f.current.id], textOf(next))
  assert.deepEqual(continuation?.cursor, { timestamp: f.at(2), id: f.prior.id })
  for (const key of ['task_id', 'types', 'since', 'until', 'page_size', 'limit', 'env']) assert.deepEqual(continuation[key], args[key])
  assert.doesNotMatch(textOf(next), /## Current brief|More messages exist/)
})

test('task since includes its boundary and until excludes its boundary', async t => {
  const f = await setup(t)
  const result = await handleFleetTool('thread', { task_id: f.taskA, types: ['report'], since: f.at(2), until: f.at(4) })
  assert.deepEqual(idsOf(result), [f.prior.id], textOf(result))
  assert.match(textOf(result), /since inclusive; until exclusive/)
  assert.match(textOf(result), /handshake.*receiver.*not row/i)
})

const briefNextOf = result => JSON.parse(/thread\((\{[^\n]*"brief_offset"[^\n]*\})\)/.exec(textOf(result))?.[1] || 'null')

// Reads every page of a long brief, returning the pages and the brief text
// they carry, joined.
async function readBrief(first) {
  const pages = [first]
  for (let next = briefNextOf(first); next; next = briefNextOf(pages.at(-1))) {
    pages.push(await handleFleetTool('thread', next))
    assert.ok(pages.length < 100, 'brief paging did not end')
  }
  const text = pages.map(page => {
    const body = textOf(page).replace(/^(?:Environment: [^\n]*\n)?# Task [^\n]*\n\n## Current brief[^\n]*\n\n/, '')
    const cut = body.search(/\n\n\[Current brief: bytes |\n\n## Recorded task events/)
    return cut < 0 ? '' : body.slice(0, cut)
  }).join('')
  return { pages, text }
}

test('a long multibyte brief pages in full, then its events follow', async t => {
  const f = await setup(t)
  const brief = '🦆漢é'.repeat(25000)
  await f.store.upsertTask({ ...f.store.getTask(f.taskA), message: brief })
  const first = await handleFleetTool('thread', { task_id: f.taskA, since: '2099-01-01T00:00:00Z', env: 'thread-task-test' })
  const { pages, text } = await readBrief(first)
  assert.ok(pages.length > 2, `${pages.length} pages`)
  for (const page of pages) {
    assert.ok(Buffer.byteLength(textOf(page)) <= 25000, `${Buffer.byteLength(textOf(page))} bytes`)
    assert.doesNotMatch(textOf(page), /�/)
  }
  assert.equal(text, brief, 'the pages carry the whole stored brief, in order')
  assert.match(textOf(pages.at(-1)), /No messages found/)
  assert.doesNotMatch(pages.map(textOf).join('\n'), /task-by-id|node --input-type/)
})

test('a brief offset inside a character is refused', async t => {
  const f = await setup(t)
  await f.store.upsertTask({ ...f.store.getTask(f.taskA), message: '🦆'.repeat(10000) })
  const result = await handleFleetTool('thread', { task_id: f.taskA, brief_offset: 1 })
  assert.equal(result.isError, true, textOf(result))
  assert.match(textOf(result), /character boundary/)
})

test('byte-limited event page uses timestamp and id and does not repeat a huge brief', async t => {
  const f = await setup(t)
  await f.store.upsertTask({ ...f.store.getTask(f.taskA), message: 'huge brief '.repeat(8000) })
  f.store.db.prepare('UPDATE events SET timestamp = ?, text = ? WHERE id IN (?, ?)')
    .run(f.at(2), 'large event body '.repeat(900), f.prior.id, f.current.id)
  const { pages } = await readBrief(await handleFleetTool('thread', { task_id: f.taskA, types: ['report'], page_size: 20 }))
  const first = pages.at(-1)
  assert.ok(Buffer.byteLength(textOf(first)) <= 25000)
  assert.deepEqual(idsOf(first), [f.prior.id], textOf(first).slice(-1000))
  const next = await handleFleetTool('thread', nextOf(first))
  assert.ok(Buffer.byteLength(textOf(next)) <= 25000)
  assert.deepEqual(idsOf(next), [f.current.id])
  assert.doesNotMatch(textOf(next), /## Current brief|huge brief/)
})

test('an oversized single event is bounded and explicitly recoverable by message id', async t => {
  const f = await setup(t)
  f.store.db.prepare('UPDATE events SET text = ? WHERE id = ?').run('🦆'.repeat(10000), f.prior.id)
  const result = await handleFleetTool('thread', { task_id: f.taskA, types: ['report'], page_size: 1 })
  assert.ok(Buffer.byteLength(textOf(result)) <= 25000)
  assert.deepEqual(idsOf(result), [f.prior.id])
  assert.match(textOf(result), /event truncated/i)
  assert.match(textOf(result), /message_id/)
  assert.doesNotMatch(textOf(result), /�/)
})

test('null search response reports absence of a reply, not receiver version or empty history', async t => {
  const f = await setup(t)
  f.respond(null)
  const result = await handleFleetTool('thread', { task_id: f.taskA })
  assert.equal(result.isError, true)
  assert.match(textOf(result), /no.*reply|null.*reply/i)
  assert.doesNotMatch(textOf(result), /scope was not confirmed|No messages found/)
})

test('invalid task cursor and a receiver without cursor support fail without claiming empty history', async t => {
  const f = await setup(t)
  const invalid = await handleFleetTool('thread', { task_id: f.taskA, cursor: { timestamp: '1', id: 1 } })
  assert.equal(invalid.isError, true)
  assert.match(textOf(invalid), /cursor requires/)
  assert.equal(f.calls.some(c => c.operation === 'fleet-search'), false)
  f.respond({ task_id: f.taskA, results: [] })
  const unsupported = await handleFleetTool('thread', { task_id: f.taskA, cursor: { timestamp: f.at(2), id: f.prior.id } })
  assert.equal(unsupported.isError, true)
  assert.match(textOf(unsupported), /did not confirm support.*cursor/)
  assert.doesNotMatch(textOf(unsupported), /No messages found/)
})

test('agent and filter continuation also preserve the active environment', async t => {
  await setup(t)
  for (const selector of [{ agent: 'fleet:current' }, { filter: 'from:fleet:current' }]) {
    // These selector paths are covered independently; return an overflowing
    // ordinary history page here to measure only its emitted environment.
    __setFleetTransportForTest({ ephemeral: async operation => operation === 'fleet-search'
      ? { results: [1, 2].map(id => ({ source: 'fleet', id, type: 'chat', text: `event${id}`, timestamp: `2026-01-01T00:00:0${id}.000Z` })) }
      : operation === 'store-agents-by-ids' ? [] : {} })
    const result = await handleFleetTool('thread', { ...selector, page_size: 1, env: 'thread-task-test' })
    assert.match(textOf(result), /env: "thread-task-test"/)
  }
})

test('the unchanged gated socket boundary refuses unadmitted calls before lookup; admitted nonparticipants retain task access', async t => {
  const f = await setup(t)
  const { initAuth, isTokenGatingEnabled } = await import('../server/lib/auth.mjs')
  const { mayUseFleetSocket } = await import('../server/lib/fleet-socket-access.mjs')
  initAuth()
  assert.equal(isTokenGatingEnabled(), true)
  const frameStart = source.indexOf('async function handleFleetWsFrame(')
  const frameEnd = source.indexOf('function hasOpenFleetSocketForAgent', frameStart)
  const dispatchStart = source.indexOf('async function dispatchFleetWsMessage(')
  const guardEnd = source.indexOf('  const operationEnvelope = ', dispatchStart)
  const baseline = execFileSync('git', ['show', '8a2abcd08:server/unified-server.mjs'], { cwd: new URL('..', import.meta.url), encoding: 'utf8' })
  assert.equal(source.slice(frameStart, frameEnd), baseline.slice(baseline.indexOf('async function handleFleetWsFrame('), baseline.indexOf('function hasOpenFleetSocketForAgent')))
  assert.equal(source.slice(dispatchStart, guardEnd), baseline.slice(baseline.indexOf('async function dispatchFleetWsMessage('), baseline.indexOf('  const operationEnvelope = ', baseline.indexOf('async function dispatchFleetWsMessage('))))
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
  const frame = new AsyncFunction('ws', 'raw', 'mayUseFleetSocket', 'FLEET_FRAME_ACCESS_EPOCH', 'fleetFrameStalls', 'fleetOperationContext', 'handleFleetWsMessage', 'surfaceFleetWsError', 'daemonlessSeatPresence',
    source.slice(frameStart, frameEnd) + '\nreturn await handleFleetWsFrame(ws, raw)')
  const dispatchGuard = new AsyncFunction('ws', 'msg', 'mayUseFleetSocket', 'FLEET_FRAME_ACCESS_EPOCH', 'invoke',
    source.slice(dispatchStart, guardEnd) + '\nreturn await invoke()\n}\nreturn await dispatchFleetWsMessage(ws, msg)')
  const epoch = Symbol('access-epoch')
  const tracker = { note() {}, settle() {} }
  const context = new AsyncLocalStorage()
  let closed = null
  const ws = { _tldaAgentId: 'fleet:reader', _fleetAccess: { required: true, active: true, epoch: 0, request: { url: '/ws/fleet', headers: {} } }, close: (code, reason) => { closed = { code, reason } } }
  __setFleetTransportForTest({ ephemeral: async (operation, payload) => {
    let response
    await frame(ws, JSON.stringify({ type: operation, ...payload }), mayUseFleetSocket, epoch, tracker, context,
      async (_, msg) => { response = await dispatchGuard(ws, msg, mayUseFleetSocket, epoch, () => f.transport.ephemeral(operation, payload)) },
      async (_, __, error) => { throw error },
      { detach() {} })
    if (closed) throw new Error(closed.reason)
    return response
  } })
  const refused = await handleFleetTool('thread', { task_id: f.taskA })
  assert.equal(refused.isError, true, textOf(refused))
  assert.deepEqual(closed, { code: 1008, reason: 'Fleet authorization required' })
  assert.equal(f.calls.length, 0, 'admission must refuse before task-by-id or search')
  closed = null
  ws._fleetAccess.request.headers.authorization = 'Bearer thread-task-admission-control'
  const task = f.store.getTask(f.taskA)
  assert.notEqual(task.agent, 'fleet:reader')
  assert.notEqual(task.delegated_by, 'fleet:reader')
  const allowed = await handleFleetTool('thread', { task_id: f.taskA, types: ['report'] })
  assert.equal(allowed.isError, undefined, textOf(allowed))
  assert.deepEqual(idsOf(allowed), [f.prior.id, f.current.id])
  assert.equal(closed, null)
})
