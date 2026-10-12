import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { createInFlightRequestTracker } from './in-flight-request-tracker.mjs'

test('reports held project and docs handlers after ten seconds, then clears them on finish or close', async () => {
  let currentTime = 0
  const warnings = []
  const tracker = createInFlightRequestTracker({
    now: () => currentTime,
    warn: warning => warnings.push(warning),
  })

  const projectResponse = new EventEmitter()
  let releaseProjectHandler
  let projectHandlerFinished = false
  const projectHandler = new Promise(resolve => { releaseProjectHandler = resolve })
  const projectCompletion = (async () => {
    tracker.start({
      method: 'GET',
      path: '/api/projects/demo/build',
      originalUrl: '/api/projects/demo/build?wait=1',
    }, projectResponse)
    await projectHandler
    projectHandlerFinished = true
    projectResponse.emit('finish')
  })()

  currentTime = 9_999
  tracker.tick()
  assert.deepEqual(warnings, [])

  currentTime = 10_001
  tracker.tick()
  assert.equal(projectHandlerFinished, false)
  assert.deepEqual(warnings, ['[http-in-flight] GET /api/projects/demo/build age=10001ms'])

  currentTime = 20_000
  tracker.tick()
  assert.equal(warnings.length, 1, 'one global cooldown suppresses another warning before ten seconds')

  releaseProjectHandler()
  await projectCompletion

  currentTime = 20_002
  const docsResponse = new EventEmitter()
  let releaseDocsHandler
  const docsHandler = new Promise(resolve => { releaseDocsHandler = resolve })
  const docsCompletion = (async () => {
    tracker.start({ method: 'GET', path: '/docs/manifest.json', originalUrl: '/docs/manifest.json?fresh=1' }, docsResponse)
    await docsHandler
  })()

  currentTime = 30_003
  tracker.tick()
  assert.deepEqual(warnings, [
    '[http-in-flight] GET /api/projects/demo/build age=10001ms',
    '[http-in-flight] GET /docs/manifest.json age=10001ms',
  ])
  docsResponse.emit('close')
  currentTime = 40_004
  tracker.tick()
  assert.equal(warnings.length, 2, 'closed responses are no longer reported while their handlers remain pending')

  releaseDocsHandler()
  await docsCompletion

  const unrelatedResponse = new EventEmitter()
  tracker.start({ method: 'GET', path: '/api/diagnostics/live-perf' }, unrelatedResponse)
  currentTime = 60_005
  tracker.tick()
  assert.equal(warnings.length, 2, 'other API routes are not tracked')
  unrelatedResponse.emit('close')
})
