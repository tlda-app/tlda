import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BuildQueueStore } from './build-queue-store.mjs'
import { createBuildQueue } from './build-queue.mjs'
import { createDispatcherWithOptions } from './build-dispatch.mjs'
import { closeProjectStore, createProject, initProjectStore, projectDir, sourceLifecycleStore } from './project-store.mjs'

function rpc(worker, m, a) {
  return new Promise(resolve => worker.onMessage({ t: 'rpc', id: 1, m, a }, { send: resolve }))
}

async function retriedProject(t) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-attempt-fence-'))
  await initProjectStore(root)
  const store = new BuildQueueStore(':memory:')
  const workers = []
  const queue = createDispatcherWithOptions({
    start(job, handlers) { workers.push({ ...handlers, job }); return { cancel() {} } },
  }, { store, stallTimeoutMs: 0 })
  t.after(async () => {
    await workers.at(-1)?.onExit(0)
    store.close()
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  createProject({ name: 'paper', documentRoots: ['main.tex'] })
  await queue.admitBuild('paper', { revision: 'r1', daemonId: 'd1' })
  const old = workers[0]
  await old.onExit(1, null, 'old failure')
  const retry = await queue.admitBuild('paper', { revision: 'r1', daemonId: 'd1' }, { retryTerminal: true })
  const current = workers[1]
  assert.notEqual(old.job.id, retry.id)
  const lifecycle = await sourceLifecycleStore('paper')
  return { root, old, current, retry, queue, lifecycle }
}

for (const state of ['build_failed', 'built']) {
  test(`late prior ${state} RPC cannot overwrite a same-revision retry`, { timeout: 10000 }, async t => {
    const { old, current, retry, queue, lifecycle } = await retriedProject(t)
    const before = lifecycle.listRevisionLifecycles('paper')
    const reply = await rpc(old, 'recordBuildResult', ['paper', 'r1', old.job.acceptSeq, state, { old: true }])
    assert.deepEqual(lifecycle.listRevisionLifecycles('paper'), before)
    assert.equal(reply.ok, false)
    assert.match(reply.error, /submission.*no longer accepting/)
    // An old done/duplicate exit cannot settle the current queue row either.
    old.onMessage({ t: 'done', ok: false, error: 'late old failure' })
    await old.onExit(1)
    assert.equal(queue.store.get('paper', 'r1').id, retry.id)
    assert.equal(queue.store.get('paper', 'r1').state, 'running')
    const accepted = await rpc(current, 'recordBuildResult', ['paper', 'r1', retry.id, 'built', { current: true }])
    assert.equal(accepted.ok, true)
    assert.deepEqual(lifecycle.listRevisionLifecycles('paper')[0].build.result, { current: true })
  })
}

test('late prior diagnostic publication cannot erase current retry logs', { timeout: 10000 }, async t => {
  const { root, old, current, lifecycle } = await retriedProject(t)
  const instance = join(root, 'current-instance')
  mkdirSync(instance)
  writeFileSync(join(instance, 'latex.log'), '! Current TeX failure\n')
  writeFileSync(join(instance, 'build.log'), '[build] current attempt\n')
  const published = await rpc(current, 'publishBuildDiagnostics', ['paper', instance, 'current failure'])
  assert.equal(published.ok, true)
  const live = projectDir('paper')
  const logs = () => ['latex.log', 'build.log'].map(file => readFileSync(join(live, file), 'utf8'))
  const before = logs()
  const reply = await rpc(old, 'publishBuildDiagnostics', ['paper', null, 'late old failure'])
  assert.deepEqual(logs(), before)
  assert.equal(reply.ok, false)
  assert.match(reply.error, /submission.*no longer accepting/)
  current.onMessage({ t: 'done', ok: false, error: 'current failure', diagnostics: published.result })
  await current.onExit(1)
  const after = logs()
  assert.equal(after[0], before[0], 'the current worker acknowledgment preserves its LaTeX log')
  assert.ok(after[1].startsWith(before[1]), 'outer failure detail may append but cannot replace the worker log')
  assert.doesNotMatch(after[1], /late old failure/)
  assert.equal(lifecycle.listRevisionLifecycles('paper')[0].build.state, 'build_failed')
})

for (const cancelled of [false, true]) test(`exit drains already accepted relays but rejects deliveries during drain (cancelled: ${cancelled})`, { timeout: 10000 }, async t => {
  const store = new BuildQueueStore(':memory:')
  t.after(() => store.close())
  let worker
  let release
  const gate = new Promise(resolve => { release = resolve })
  const relayed = []
  const queue = createBuildQueue({
    store, getProjectsDir: () => '/tmp',
    transport: { start(_job, handlers) { worker = handlers; return { cancel() {} } } },
    async relayMessage(_name, message) { relayed.push(message.m); await gate; return 'accepted' },
  }, { stallTimeoutMs: 0 })
  await queue.admitBuild('paper', { revision: 'r1', daemonId: 'd1' })
  const accepted = rpc(worker, 'beforeExit', [])
  if (cancelled) await queue.killRevision('paper', 'r1')
  const exit = worker.onExit(0)
  const late = await rpc(worker, 'duringExit', [])
  assert.equal(late.ok, false)
  assert.equal(queue.workState().active, 1, 'publication remains live until accepted relays drain')
  release()
  assert.equal((await accepted).ok, true)
  await exit
  assert.deepEqual(queue.workState(), { active: 0, pending: 0 })
  await worker.onExit(1)
  assert.deepEqual(relayed, ['beforeExit'])
  assert.equal(store.get('paper', 'r1').state, cancelled ? 'killed' : 'complete')
})
