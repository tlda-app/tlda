import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { platform, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createForkTransport } from './build-transport.mjs'

const root = mkdtempSync(join(tmpdir(), 'tlda-priority-'))
test.after(() => rmSync(root, { recursive: true, force: true }))

let workerSeq = 0
// A worker that stays alive until cancelled: the priority tests need a live
// pid to background and, afterwards, a dead one to fail against.
function liveWorker() {
  workerSeq += 1
  const path = join(root, `worker-${workerSeq}.mjs`)
  writeFileSync(path, `process.on('message', () => {})\n`)
  return path
}

function startWith(workerPath, osPriority) {
  const transport = createForkTransport(workerPath)
  let resolveExit
  const exited = new Promise(resolve => { resolveExit = resolve })
  return {
    exited,
    started: transport.start({ name: 'p', osPriority }, {
      onMessage() {},
      onError() {},
      onExit: (...args) => resolveExit(...args),
    }),
  }
}

// THE ORDERING THIS EXISTS FOR. start() is async so the initial background
// class lands BEFORE the build message: a worker whose render begins at
// foreground priority breaks the scheduler contract. Awaiting start() must
// therefore mean the class is already applied, with the resolved outcome on
// the handle — not a promise the caller has to chase.
test('a background worker is already backgrounded when start() resolves', async () => {
  const { started, exited } = startWith(liveWorker(), 19)
  assert.ok(started instanceof Promise, 'start() is async')
  const handle = await started
  const outcome = handle.initialPriorityOutcome
  assert.ok(outcome && typeof outcome === 'object' && !(outcome instanceof Promise),
    'initialPriorityOutcome is the resolved outcome, not a promise')
  assert.equal(outcome.ok, true)
  if (platform() === 'darwin') {
    assert.equal(outcome.mechanism, 'taskpolicy')
    assert.ok(outcome.applied.includes(handle.pid),
      'the worker pid is backgrounded before its render can begin')
  } else {
    assert.equal(outcome.mechanism, 'nice')
  }
  handle.cancel()
  await exited
})

// The utility rung (value 5): a worker started there reports mode
// 'utility' with the same resolved-outcome contract, on either mechanism.
test('a utility worker starts in the utility mode', async () => {
  const { started, exited } = startWith(liveWorker(), 5)
  const handle = await started
  const outcome = handle.initialPriorityOutcome
  assert.equal(outcome.ok, true)
  assert.equal(outcome.mode, 'utility')
  if (platform() === 'darwin') {
    assert.equal(outcome.mechanism, 'taskpolicy')
    assert.ok(outcome.applied.includes(handle.pid))
  } else {
    assert.equal(outcome.mechanism, 'nice')
  }
  const reapplied = await handle.setPriority(5)
  assert.equal(reapplied.ok, true)
  assert.equal(reapplied.mode, 'utility')
  handle.cancel()
  await exited
})

// Legacy guard: values no producer assigns (notably the queue default 10)
// keep their background meaning, so the rung changes no default.
test('an unassigned nonzero value still starts background', async () => {
  const { started, exited } = startWith(liveWorker(), 10)
  const handle = await started
  assert.equal(handle.initialPriorityOutcome.ok, true)
  assert.equal(handle.initialPriorityOutcome.mode, 'background')
  handle.cancel()
  await exited
})

test('setPriority resolves its outcome and records a dead worker as failure, not a throw', async () => {
  const { started, exited } = startWith(liveWorker(), 0)
  const handle = await started
  const reapplied = await handle.setPriority(0)
  assert.equal(reapplied.ok, true)
  handle.cancel()
  await exited
  const outcome = await handle.setPriority(19)
  assert.equal(outcome.ok, false)
  if (platform() === 'darwin') {
    assert.ok(outcome.failures.some(failure => failure.pid === handle.pid),
      'the dead pid is a recorded failure carrying its reason')
    assert.ok(outcome.failures.every(failure => failure.reason),
      'every recorded failure says why')
  } else {
    assert.ok(outcome.reason, 'the failure reason stays visible')
  }
})
