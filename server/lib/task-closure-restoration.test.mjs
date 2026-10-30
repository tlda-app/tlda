import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import express from 'express'
import { FleetStoreClient } from './fleet-store-client.mjs'
import { FleetStore } from './fleet-store.mjs'
import { createFleetRouter } from '../routes/fleet.mjs'
import { taskStateDigest } from '../../shared/task-state-digest.mjs'
import { restorationEntries } from '../../bin/restore-task-closures.mjs'

const options = { closedBy: 'fleet:cleanup', closeReason: 'mistaken cleanup', actorId: 'fleet:operator', reason: 'restore the original work order' }

function entry(current, original) {
  return { id: current.id, owner: current.agent, expectedDigest: taskStateDigest(current), previous: { status: original.status, completed_at: original.completed_at, metadata: original.metadata } }
}

async function fixture(t, worker = false) {
  const dir = mkdtempSync(join(tmpdir(), 'task-restore-'))
  const store = worker ? new FleetStoreClient(join(dir, 'fleet.db'), { taskDoc: false }) : new FleetStore(join(dir, 'fleet.db'), { taskDoc: false })
  if (worker) await store.ready()
  t.after(async () => { await store.close(); rmSync(dir, { recursive: true, force: true }) })
  return store
}

async function seed(store, id, status = 'pending') {
  await store.upsertTask({ id, agent: 'fleet:dead-owner', status, description: 'Keep the original work', message: 'Original brief and amendments', delegated_by: 'fleet:chief', delegated_at: '2026-10-01T00:00:00Z', blockedBy: status === 'blocked' ? ['dependency'] : [], success_criteria: ['Original criterion'], metadata: { keep: true }, reported: true })
  const original = await store.getTask(id)
  await store.upsertTask({ ...original, status: 'done', completed_at: '2026-10-30T00:00:00Z', metadata: { ...original.metadata, closed_by: options.closedBy, close_reason: options.closeReason } })
  await store.taskDone('fleet:cleanup', id, 'mistaken closure')
  return { original, closed: await store.getTask(id) }
}

test('operator snapshot preparation refuses unrelated metadata changes between the two captures', () => {
  const original = { id: 'task', agent: 'fleet:dead-owner', status: 'pending', completed_at: null, metadata: { keep: true }, updated_at: 'before' }
  const closed = { ...original, status: 'done', completed_at: 'closed', updated_at: 'after', metadata: { ...original.metadata, closed_by: options.closedBy, close_reason: options.closeReason } }
  assert.equal(restorationEntries([closed], [{ tasks: [original] }], options.closedBy, options.closeReason).length, 1)
  assert.throws(() => restorationEntries([{ ...closed, metadata: { ...closed.metadata, unrelated: 'later valid edit' } }], [{ tasks: [original] }], options.closedBy, options.closeReason), /non-closure metadata/)
})

test('dry run preserves every byte; restore preserves owner, task fields and earlier events; replay writes nothing', async t => {
  const store = await fixture(t)
  await store.upsertAgent({ id: 'fleet:dead-owner', friendly_name: 'former-owner', dead: true })
  const owner = store.getAgent('fleet:dead-owner')
  const { original, closed } = await seed(store, 'task', 'blocked')
  const e = entry(closed, original)
  const eventCount = store.db.prepare('SELECT count(*) AS n FROM events').get().n
  assert.equal(store.restoreTaskClosures([e], { ...options, dryRun: true }).restored.length, 1)
  assert.deepEqual(store.getTask('task'), closed)
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM events').get().n, eventCount)
  const result = store.restoreTaskClosures([e], options)
  assert.equal(result.restored.length, 1)
  const restored = store.getTask('task')
  assert.deepEqual({ ...restored, updated_at: original.updated_at }, original)
  assert.deepEqual(store.getAgent('fleet:dead-owner'), owner)
  const events = store.getEventsForTask('task')
  assert.equal(events.filter(event => event.type === 'task_done').length, 1)
  assert.equal(events.filter(event => event.type === 'task_update').length, 1)
  assert.ok(events.every(event => event.recipients.length === 0))
  assert.equal(store.restoreTaskClosures([e], options).restored.length, 0)
  assert.equal(store.getEventsForTask('task').length, events.length)
})

test('changed task, closure author/reason, owner and missing rows are excluded', async t => {
  const store = await fixture(t)
  const { original, closed } = await seed(store, 'task')
  const e = entry(closed, original)
  for (const altered of [
    { ...options, closedBy: 'someone else' }, { ...options, closeReason: 'another reason' },
  ]) assert.equal(store.restoreTaskClosures([e], altered).restored.length, 0)
  assert.equal(store.restoreTaskClosures([{ ...e, owner: 'fleet:other' }], options).restored.length, 0)
  assert.equal(store.restoreTaskClosures([{ ...e, id: 'missing' }], options).restored.length, 0)
  store.upsertTask({ ...closed, message: 'Later legitimate change' })
  assert.equal(store.restoreTaskClosures([e], options).restored.length, 0)
  assert.equal(store.getTask('task').message, 'Later legitimate change')
})

test('a failed audit insert rolls back task restoration and publishes no deltas', async t => {
  const store = await fixture(t)
  const { original, closed } = await seed(store, 'task')
  store.consumeTaskChanges()
  store._insertTaskStateEvent = () => { throw Error('audit failed') }
  assert.throws(() => store.restoreTaskClosures([entry(closed, original)], options), /audit failed/)
  assert.deepEqual(store.getTask('task'), closed)
  assert.equal(store.consumeTaskChanges().changed.length, 0)
})

test('HTTP route and real store worker restore 101 tasks in bounded calls without a wake path', async t => {
  const store = await fixture(t, true)
  const entries = []
  for (let n = 0; n < 101; n++) {
    const { original, closed } = await seed(store, `task-${n}`, n < 3 ? 'blocked' : 'pending')
    entries.push(entry(closed, original))
  }
  const app = express()
  app.use(express.json())
  let broadcasts = 0
  app.use(createFleetRouter({ fleetStore: store, broadcastState: () => { broadcasts++ }, requireOperationRead: (req, res, next) => next() }))
  const server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const post = async batch => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/tasks/restore-closures`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ entries: batch, closed_by: options.closedBy, close_reason: options.closeReason, by: options.actorId, reason: options.reason }) })
    return { status: response.status, result: await response.json() }
  }
  assert.equal((await post(entries)).status, 400)
  assert.equal((await post([entries[0], entries[0]])).status, 400)
  assert.equal((await post([{ ...entries[0], previous: { status: 'done' } }])).status, 400)
  assert.equal((await post(entries.slice(0, 100))).result.restored_count, 100)
  assert.equal((await post(entries.slice(100))).result.restored_count, 1)
  assert.equal(broadcasts, 2)
  for (const e of entries) {
    const task = await store.getTask(e.id)
    assert.equal(task.status, e.previous.status)
    assert.equal(task.agent, e.owner)
    assert.equal(task.completed_at, null)
  }
})
