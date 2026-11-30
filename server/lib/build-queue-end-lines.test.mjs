import assert from 'node:assert/strict'
import test from 'node:test'

import { createBuildQueue } from './build-queue.mjs'
import { BuildQueueStore } from './build-queue-store.mjs'

// A project's revisions r1 → r2 → r3 form one line of history, so a later one
// descends from every earlier one.
const order = ['r1', 'r2', 'r3']
const isAncestor = async (a, b) => order.indexOf(a) <= order.indexOf(b)

function harness(t, { maxConcurrency }) {
  const store = new BuildQueueStore(':memory:')
  t.after(() => store.close())
  const started = []
  const workers = new Map()
  const logs = []
  const log = console.log
  console.log = (...args) => { logs.push(args.join(' ')) }
  t.after(() => { console.log = log })
  const queue = createBuildQueue({
    store,
    getProjectsDir: () => '/tmp/projects',
    getCurrentHead: async () => null,
    isAncestor,
    transport: {
      start(job, { onExit }) {
        started.push(`${job.name}@${job.sourceRevision}`)
        workers.set(`${job.name}@${job.sourceRevision}`, onExit)
        return { cancel() {} }
      },
    },
  }, { stallTimeoutMs: 0, maxConcurrency })
  const finish = key => workers.get(key)(0, null, '')
  return { queue, store, started, finish, logs }
}

test('a superseded revision and a finished build each log their end, naming the revision', async t => {
  const { queue, store, started, finish, logs } = harness(t, { maxConcurrency: 1 })
  await queue.admitBuild('paper', { revision: 'r1', daemonId: 'mini:testing' })
  await queue.admitBuild('paper', { revision: 'r2', daemonId: 'mini:testing' })
  await queue.admitBuild('paper', { revision: 'r3', daemonId: 'mini:testing' })
  assert.equal(store.get('paper', 'r2').terminal_reason, 'superseded')
  assert.ok(logs.some(line => line.includes('paper r2: killed — superseded by r3')), JSON.stringify(logs))
  await finish('paper@r1')
  assert.ok(logs.some(line => line.includes('paper r1: complete')), JSON.stringify(logs))
  assert.deepEqual(started, ['paper@r1', 'paper@r3'])
})
