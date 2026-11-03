import assert from 'node:assert/strict'
import test from 'node:test'

import { createBuildQueue } from './build-queue.mjs'
import { BuildQueueStore } from './build-queue-store.mjs'

test('records a revision admission before its worker can start', async t => {
  const events = []
  const store = new BuildQueueStore(':memory:')
  t.after(() => store.close())

  const queue = createBuildQueue({
    store,
    getProjectsDir: () => '/tmp/projects',
    getCurrentHead: async () => null,
    recordAdmission: async job => events.push(`admitted:${job.sourceRevision}`),
    transport: {
      start(job) {
        events.push(`worker:${job.sourceRevision}`)
        return { cancel() {} }
      },
    },
  }, { stallTimeoutMs: 0 })

  await queue.admitBuild('project', {
    revision: 'revision-1',
    daemonId: 'mini:testing',
  })

  assert.deepEqual(events, [
    'admitted:revision-1',
    'worker:revision-1',
  ])
})

test('an admission waits for an operation holding the admission chain', async t => {
  const events = []
  const store = new BuildQueueStore(':memory:')
  t.after(() => store.close())
  const queue = createBuildQueue({
    store,
    getProjectsDir: () => '/tmp/projects',
    getCurrentHead: async () => null,
    recordAdmission: async job => events.push(`admitted:${job.sourceRevision}`),
    transport: { start() { return { cancel() {} } } },
  }, { stallTimeoutMs: 0 })

  let release
  const held = queue.serializeAdmissions(async () => {
    events.push('held')
    await new Promise(resolve => { release = resolve })
    events.push('released')
  })
  const admitted = queue.admitBuild('project', { revision: 'revision-1', daemonId: 'mini:testing' })
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.deepEqual(events, ['held'], 'the admission is not recorded while the chain is held')
  release()
  await Promise.all([held, admitted])
  assert.deepEqual(events, ['held', 'released', 'admitted:revision-1'])
})
