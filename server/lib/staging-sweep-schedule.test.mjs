// The executor runs the existing staging reclaim on a schedule, instead of only
// by hand: what a killed build leaves in rsync-instances is swept by the rule
// `reclaim-build-caches.mjs --staging` already states.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { createStagingSweep } from './staging-sweep-schedule.mjs'

function harness(options = {}) {
  const spawned = [], timers = [], logs = []
  const sweep = createStagingSweep({
    executorRoot: '/data/executor-cache',
    executorPort: 7711,
    ...options,
    script: '/app/bin/reclaim-build-caches.mjs',
    log: line => logs.push(line),
    spawnProcess: (command, args) => { const child = new EventEmitter(); spawned.push({ command, args, child }); return child },
    setTimer: (fn, delay) => { const timer = { fn, delay }; timers.push(timer); return timer },
    clearTimer: () => {},
  })
  return { sweep, spawned, timers, logs }
}

test('the sweep runs the staging reclaim for this executor and the server its jobs named', () => {
  const { sweep, spawned } = harness()
  sweep.noteServer('https://tlda.example.test/git/some-project')
  sweep.sweep()
  assert.equal(spawned.length, 1)
  assert.deepEqual(spawned[0].args, ['/app/bin/reclaim-build-caches.mjs',
    '--executor-cache', '/data/executor-cache', '--staging',
    '--executor-url', 'http://127.0.0.1:7711', '--server-url', 'https://tlda.example.test',
    '--apply'])
})

test('no sweep before a job has named the server, and never two at once', () => {
  const { sweep, spawned, logs } = harness()
  assert.equal(sweep.sweep(), null)
  assert.match(logs.at(-1), /no job has named the server/)
  sweep.noteServer('https://tlda.example.test')
  sweep.sweep()
  assert.equal(sweep.sweep(), null, 'the running sweep is not doubled')
  spawned[0].child.emit('exit', 0, null)
  sweep.sweep()
  assert.equal(spawned.length, 2, 'the next sweep runs once the previous one has exited')
})

test('started once, it sweeps after the first delay and then on every interval', () => {
  const { sweep, spawned, timers } = harness()
  sweep.noteServer('https://tlda.example.test')
  sweep.start()
  sweep.start()
  assert.equal(timers.length, 1, 'a second start does not double the schedule')
  assert.equal(timers[0].delay, 10 * 60 * 1000)
  timers[0].fn()
  assert.equal(spawned.length, 1)
  assert.equal(timers[1].delay, 60 * 60 * 1000)
  spawned[0].child.emit('exit', 0, null)
  timers[1].fn()
  assert.equal(spawned.length, 2)
})

// Where the executor shares the server's disk it is told the server's projects
// directory, and each sweep then also runs the workspace rule.
test('with the server\'s projects directory, the workspace rule runs after the staging sweep, never alongside it', () => {
  const { sweep, spawned } = harness({ projectsDir: '/data/projects' })
  sweep.noteServer('https://tlda.example.test')
  sweep.sweep()
  assert.equal(spawned.length, 1, 'the staging sweep runs first, alone')
  assert.ok(spawned[0].args.includes('--staging'))
  spawned[0].child.emit('exit', 1, null)
  assert.equal(spawned.length, 2, 'the workspace rule follows whatever the staging sweep\'s outcome')
  assert.deepEqual(spawned[1].args, ['/app/bin/reclaim-build-caches.mjs',
    '--executor-cache', '/data/executor-cache', '--projects', '/data/projects', '--idle-days', '7', '--apply'])
  assert.equal(sweep.sweep(), null, 'no new sweep while the workspace rule runs')
  spawned[1].child.emit('exit', 0, null)
  sweep.sweep()
  assert.equal(spawned.length, 3)
})

test('without the server\'s projects directory, the workspace rule does not run', () => {
  const { sweep, spawned } = harness()
  sweep.noteServer('https://tlda.example.test')
  sweep.sweep()
  spawned[0].child.emit('exit', 0, null)
  assert.equal(spawned.length, 1)
})
