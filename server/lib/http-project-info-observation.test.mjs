import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'

import {
  attachProjectInfoObservation,
  measureProjectInfoSync,
  measureProjectInfoWait,
} from './http-project-info-observation.mjs'

const requestId = 'c6d9ca84-3111-43c7-8a86-36ca4f64dcba'

function request({ requestId: id = requestId, path = '/api/projects/demo', include = 'page-info' } = {}) {
  return {
    method: 'GET',
    path,
    query: { include },
    headers: id ? { 'x-tlda-request-id': id } : {},
    get(name) { return this.headers[name.toLowerCase()] },
  }
}

function response() {
  const res = new EventEmitter()
  res.locals = {}
  res.statusCode = 200
  res.writableFinished = false
  return res
}

test('client close records the pending stage and elapsed time once', async () => {
  let now = 100
  const events = []
  const res = response()
  const observation = attachProjectInfoObservation(request(), res, {
    startedAt: now,
    now: () => now,
    recordServerPerfEvent: (...args) => events.push(args),
  })
  let release
  const deferred = new Promise(resolve => { release = resolve })
  const stage = measureProjectInfoWait(res, 'projectStoreWorkerWaitMs', () => deferred)

  now = 147
  res.emit('close')
  res.emit('close')
  assert.equal(events.length, 1)
  assert.equal(events[0][0], 'http-project-info-observation')
  assert.deepEqual(events[0][1], {
    requestId,
    route: '/api/projects/:name?include=page-info',
    outcome: 'close',
    statusCode: 200,
    durationMs: 47,
    stagesMs: {},
    activeStage: { name: 'projectStoreWorkerWaitMs', elapsedMs: 47 },
  })
  assert.ok(observation.terminalRecorded)

  now = 160
  release('late worker result')
  await stage
  assert.equal(events.length, 1, 'late stage completion must not emit a second terminal event')
})

test('ordinary response records completed stages and finish once', async () => {
  let now = 500
  const events = []
  const res = response()
  attachProjectInfoObservation(request(), res, {
    startedAt: now,
    now: () => now,
    recordServerPerfEvent: (...args) => events.push(args),
  })

  measureProjectInfoSync(res, 'buildQueueCheckMs', () => {
    now = 503
    return false
  })
  await measureProjectInfoWait(res, 'referencedSourcePathsWaitMs', () => {
    now = 508
    return Promise.resolve([])
  })
  now = 515
  res.writableFinished = true
  res.emit('finish')
  res.emit('finish')
  res.emit('close')

  assert.equal(events.length, 1)
  assert.equal(events[0][0], 'http-project-info-observation')
  assert.deepEqual(events[0][1], {
    requestId,
    route: '/api/projects/:name?include=page-info',
    outcome: 'finish',
    statusCode: 200,
    durationMs: 15,
    stagesMs: { buildQueueCheckMs: 3, referencedSourcePathsWaitMs: 5 },
    activeStage: null,
  })
  assert.deepEqual(Object.keys(events[0][1]).sort(), [
    'activeStage', 'durationMs', 'outcome', 'requestId', 'route', 'stagesMs', 'statusCode',
  ])
})

test('untagged project metadata requests do not add observation state or listeners', () => {
  const events = []
  const res = response()
  const initialListeners = { close: res.listenerCount('close'), finish: res.listenerCount('finish') }
  assert.equal(attachProjectInfoObservation(request({ requestId: null }), res, {
    recordServerPerfEvent: (...args) => events.push(args),
  }), null)

  const value = measureProjectInfoSync(res, 'untaggedStage', () => 'unchanged')
  assert.equal(value, 'unchanged')
  assert.equal(res.locals.projectInfoObservation, undefined)
  assert.deepEqual({ close: res.listenerCount('close'), finish: res.listenerCount('finish') }, initialListeners)
  assert.deepEqual(events, [])
})
