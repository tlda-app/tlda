import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createForkTransport } from './build-transport.mjs'

const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

function launch(t, prepareJob, { exitEarly = false, delayMs = 35 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-worker-prepare-'))
  const worker = join(root, 'worker.mjs')
  writeFileSync(worker, `
    await new Promise(resolve => setTimeout(resolve, ${delayMs}));
    process.send({ t: 'modules-loaded' });
    ${exitEarly ? 'process.exit(7);' : `process.on('message', job => {
      process.send({ t: 'received', job });
    });`}
  `)
  const loaded = deferred(), exited = deferred(), received = deferred()
  const messages = [], errors = []
  let spawned
  const started = createForkTransport(worker).start({ name: 'p' }, {
    prepareJob,
    onSpawn(handle) { spawned = handle },
    onMessage(message) {
      messages.push(message)
      if (message.t === 'modules-loaded') loaded.resolve()
      if (message.t === 'received') received.resolve(message.job)
    },
    onError(error) { errors.push(error) },
    onExit(code, signal) { exited.resolve({ code, signal }) },
  })
  // Rejection is asserted by the test; attach now so a fast failure is handled.
  started.catch(() => {})
  t.after(async () => {
    spawned?.cancel()
    await exited.promise
    rmSync(root, { recursive: true, force: true })
  })
  return { started, loaded: loaded.promise, exited: exited.promise,
    received: received.promise, messages, errors, handle: () => spawned }
}

test('modules load during preparation, with no job until prepared priority and revision arrive', { timeout: 5000 }, async t => {
  const gate = deferred()
  const run = launch(t, () => gate.promise)
  await run.loaded
  assert.equal(run.messages.some(m => m.t === 'received'), false)
  gate.resolve({ name: 'p', sourceRevision: 'verified', acceptSeq: 42, osPriority: 19, liveRoots: ['deck.qmd'] })
  const handle = await run.started
  assert.equal(handle.initialPriorityOutcome.ok, true)
  assert.equal(handle.initialPriorityOutcome.mode, 'background')
  const job = await run.received
  assert.equal(job.sourceRevision, 'verified')
  assert.equal(job.acceptSeq, 42)
  assert.deepEqual(job.liveRoots, ['deck.qmd'])
})

test('cancellation reaps a warming child and never delivers the prepared job', { timeout: 5000 }, async t => {
  const gate = deferred()
  const run = launch(t, () => gate.promise)
  await run.loaded
  const pid = run.handle().pid
  run.handle().cancel()
  await run.exited
  gate.resolve({ name: 'p', sourceRevision: 'verified' })
  await run.started
  assert.equal(run.messages.some(m => m.t === 'received'), false)
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  assert.deepEqual(run.errors, [])
})

test('failed preparation rejects and terminates the child without delivering work', { timeout: 5000 }, async t => {
  const gate = deferred()
  const run = launch(t, async () => { await gate.promise; throw new Error('revision fetch refused') })
  await run.loaded
  gate.resolve()
  await assert.rejects(run.started, /revision fetch refused/)
  await run.exited
  assert.equal(run.messages.some(m => m.t === 'received'), false)
})

test('a worker that exits while preparation waits receives no later IPC send', { timeout: 5000 }, async t => {
  const gate = deferred()
  const run = launch(t, () => gate.promise, { exitEarly: true })
  assert.equal((await run.exited).code, 7)
  gate.resolve({ name: 'p', sourceRevision: 'verified' })
  await run.started
  assert.deepEqual(run.errors, [])
  assert.equal(run.messages.some(m => m.t === 'received'), false)
})

test('a slow module load receives an already prepared job only after its handler exists', { timeout: 5000 }, async t => {
  const run = launch(t, async () => ({ name: 'p', sourceRevision: 'verified' }), { delayMs: 80 })
  await run.started
  assert.equal(run.messages.length, 0, 'preparation finishes before deliberately slow module evaluation')
  await run.received
  assert.deepEqual(run.messages.map(m => m.t), ['modules-loaded', 'received'])
})
