import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Worker } from 'node:worker_threads'
import { execFile as callbackExecFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createDaemonGitExecutor } from './git-executor.mjs'

const nativeExecFile = promisify(callbackExecFile)
const script = "process.stdout.write(Buffer.from([0,255,65]));process.stderr.write(Buffer.from([254,66]))"
async function errorFrom(promise) {
  try { await promise } catch (error) { return error }
  assert.fail('expected rejection')
}

test('real worker preserves text/Buffer output and invocation cwd/env on one lifetime', async t => {
  let starts = 0
  const executor = createDaemonGitExecutor({ createWorker: () => {
    starts++
    return new Worker(new URL('./git-executor.mjs', import.meta.url), { execArgv: [] })
  } })
  t.after(() => executor.close('test finished'))
  assert.equal(starts, 0, 'creation is lazy')
  for (const encoding of [undefined, 'buffer', null, 'utf8', 'hex']) {
    const options = { encoding }
    const expected = await nativeExecFile(process.execPath, ['-e', script], options)
    const actual = await executor.execFile(process.execPath, ['-e', script], options)
    assert.equal(Buffer.isBuffer(actual.stdout), Buffer.isBuffer(expected.stdout))
    assert.equal(Buffer.isBuffer(actual.stderr), Buffer.isBuffer(expected.stderr))
    assert.deepEqual(actual, expected)
  }
  const command = 'process.stdout.write(process.cwd()+"\\n"+process.env.TLDA_GIT_EXECUTOR_TEST_VALUE+"\\n"+process.env.GIT_INDEX_FILE)'
  const previous = process.env.TLDA_GIT_EXECUTOR_TEST_VALUE
  t.after(() => {
    if (previous === undefined) delete process.env.TLDA_GIT_EXECUTOR_TEST_VALUE
    else process.env.TLDA_GIT_EXECUTOR_TEST_VALUE = previous
  })
  for (const value of ['first', 'second']) {
    process.env.TLDA_GIT_EXECUTOR_TEST_VALUE = value
    const actual = await executor.execFile(process.execPath, ['-e', command], { cwd: tmpdir() })
    const expected = await nativeExecFile(process.execPath, ['-e', command], { cwd: tmpdir() })
    assert.equal(actual.stdout, expected.stdout, 'environment is from this call, not worker startup')
  }
  const explicit = { cwd: tmpdir(), env: { ...process.env, TLDA_GIT_EXECUTOR_TEST_VALUE: 'explicit', GIT_INDEX_FILE: 'explicit-index' } }
  assert.deepEqual(await executor.execFile(process.execPath, ['-e', command], explicit), await nativeExecFile(process.execPath, ['-e', command], explicit))
  assert.equal(starts, 1)
})

test('normal process errors preserve caller-used fields, bytes and error class without poisoning the worker', async t => {
  const executor = createDaemonGitExecutor()
  t.after(() => executor.close('test finished'))
  const cases = [
    [process.execPath, ['-e', script + ';process.exit(7)'], { encoding: 'buffer' }],
    ['/does-not-exist/tlda-command', ['argument'], {}],
    [process.execPath, ['-e', 'process.stdout.write("x".repeat(100))'], { maxBuffer: 4 }],
    [process.execPath, ['-e', 'setInterval(()=>{},1000)'], { timeout: 50, killSignal: 'SIGTERM' }],
  ]
  for (const args of cases) {
    const expected = await errorFrom(nativeExecFile(...args))
    const actual = await errorFrom(executor.execFile(...args))
    for (const field of ['name', 'message', 'code', 'errno', 'syscall', 'path', 'spawnargs', 'killed', 'signal', 'stdout', 'stderr', 'cmd']) {
      assert.deepEqual(actual[field], expected[field], `process error preserves ${field}`)
    }
    assert.equal(actual.constructor.name, expected.constructor.name)
    assert.equal(typeof actual.stack, 'string')
  }
  assert.equal((await executor.execFile(process.execPath, ['-e', 'process.stdout.write("still usable")'])).stdout, 'still usable')
})

class FakeWorker extends EventEmitter {
  threadId = 17
  requests = []
  terminations = 0
  referenced = false
  ref() { this.referenced = true }
  unref() { this.referenced = false }
  postMessage(request) { this.requests.push(request) }
  terminate() { this.terminations++; this.emit('exit', 0); return Promise.resolve(0) }
}

for (const failure of ['error', 'exit-zero', 'exit-nonzero', 'messageerror', 'invalid-reply', 'unknown-id', 'unreadable-reply']) {
  test(`${failure} settles concurrent calls once and future calls refuse without replay`, { timeout: 5000 }, async t => {
    const worker = new FakeWorker()
    let starts = 0
    const executor = createDaemonGitExecutor({
      createWorker: () => { starts++; return worker },
    })
    t.after(() => executor.close('test finished'))
    let settled = 0
    const pending = Promise.allSettled([1, 2, 3].map(() => executor.execFile('git', ['status']).finally(() => { settled++ })))
    if (failure === 'error') worker.emit('error', new Error('worker failed'))
    if (failure === 'exit-zero') worker.emit('exit', 0)
    if (failure === 'exit-nonzero') worker.emit('exit', 19)
    if (failure === 'messageerror') worker.emit('messageerror', new Error('bad transfer'))
    if (failure === 'invalid-reply') worker.emit('message', { id: worker.requests[0].id, notAReply: true })
    if (failure === 'unknown-id') worker.emit('message', { id: -1, ok: true })
    if (failure === 'unreadable-reply') worker.emit('message', { id: worker.requests[0].id, ok: true })
    const results = await pending
    assert.equal(settled, 3)
    for (const result of results) {
      assert.equal(result.status, 'rejected')
      assert.equal(result.reason.outcomeUnknown, true)
      assert.match(result.reason.message, /whether the child process completed is unknown/)
      assert.equal(result.reason.workerThreadId, 17)
    }
    worker.emit('exit', 23)
    const later = await errorFrom(executor.execFile('git', ['status']))
    assert.equal(later.outcomeUnknown, false)
    assert.equal(starts, 1)
    assert.equal(worker.requests.length, 3, 'no respawn, resend, fallback or retry')
    assert.equal(settled, 3)
  })
}

test('construction and module-init failure settle requests and latch refusal', { timeout: 5000 }, async t => {
  let starts = 0
  const construction = createDaemonGitExecutor({ createWorker: () => { starts++; throw new Error('cannot start') } })
  const first = await errorFrom(construction.execFile('git', ['status']))
  assert.equal(first.outcomeUnknown, false)
  await errorFrom(construction.execFile('git', ['status']))
  assert.equal(starts, 1)
  await construction.close()
  const initialization = createDaemonGitExecutor({ createWorker: () => new Worker('throw new Error("module init failed")', { eval: true, execArgv: [] }) })
  t.after(() => initialization.close('test finished'))
  const initError = await errorFrom(initialization.execFile('git', ['status']))
  assert.equal(initError.outcomeUnknown, true, 'no effect-absence claim after posting')
  await assert.rejects(initialization.execFile('git', ['status']), /further executor calls are refused/)
})

test('clone rejection is before execution, does not strand another call, and keeps the healthy worker', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tlda-git-executor-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const marker = path.join(dir, 'marker')
  const executor = createDaemonGitExecutor()
  t.after(() => executor.close('test finished'))
  const ordinary = executor.execFile(process.execPath, ['-e', 'process.stdout.write("ordinary")'])
  const command = 'require("node:fs").writeFileSync(process.argv[1],"executed")'
  const failure = await errorFrom(executor.execFile(process.execPath, ['-e', command, marker], { notCloneable: () => {} }))
  assert.equal(failure.outcomeUnknown, false)
  await assert.rejects(readFile(marker), { code: 'ENOENT' })
  assert.equal((await ordinary).stdout, 'ordinary')
  await executor.execFile(process.execPath, ['-e', command, marker])
  assert.equal(await readFile(marker, 'utf8'), 'executed', 'positive control executes the same command')
})

test('close rejects active work once, refuses future work and does not claim cancellation', async () => {
  const worker = new FakeWorker()
  const executor = createDaemonGitExecutor({ createWorker: () => worker })
  const pending = Promise.allSettled([executor.execFile('git', ['status']), executor.execFile('git', ['log'])])
  const closing = executor.close('SIGTERM')
  assert.equal(executor.close('again'), closing)
  await closing
  for (const result of await pending) {
    assert.equal(result.status, 'rejected')
    assert.equal(result.reason.outcomeUnknown, true)
    assert.match(result.reason.message, /closed.*SIGTERM/)
    assert.equal(result.reason.reason, 'closed', 'callers can tell a shutdown from a failure without reading prose')
  }
  const later = await errorFrom(executor.execFile('git', ['status']))
  assert.equal(later.outcomeUnknown, false)
  assert.equal(worker.terminations, 1)
  assert.equal(worker.requests.length, 2)
  let starts = 0
  const unused = createDaemonGitExecutor({ createWorker: () => { starts++; return new FakeWorker() } })
  await unused.close()
  await assert.rejects(unused.execFile('git', ['status']))
  assert.equal(starts, 0)
})

test('a completed result stays settled after worker loss', async t => {
  const worker = new FakeWorker()
  const executor = createDaemonGitExecutor({ createWorker: () => worker })
  t.after(() => executor.close('test finished'))
  const result = executor.execFile('git', ['status'])
  worker.emit('message', { id: worker.requests[0].id, ok: true, stdout: { value: 'done' }, stderr: { value: '' } })
  assert.deepEqual(await result, { stdout: 'done', stderr: '' })
  worker.emit('error', new Error('later failure'))
  assert.deepEqual(await result, { stdout: 'done', stderr: '' })
})

test('concurrent replies settle their own invocation out of order and ref only pending work', async t => {
  const worker = new FakeWorker()
  const executor = createDaemonGitExecutor({ createWorker: () => worker })
  t.after(() => executor.close('test finished'))
  const results = Array.from({ length: 64 }, (_, index) => executor.execFile('git', [String(index)]))
  assert.equal(worker.referenced, true)
  const requests = [...worker.requests].reverse()
  for (const [index, request] of requests.entries()) {
    worker.emit('message', { id: request.id, ok: true, stdout: { value: request.args[0] }, stderr: { value: '' } })
    assert.equal(worker.referenced, index < requests.length - 1)
  }
  assert.deepEqual((await Promise.all(results)).map(result => result.stdout), Array.from({ length: 64 }, (_, i) => String(i)))
  assert.equal(worker.listenerCount('message'), 1, 'one reply listener per worker lifetime')
})

test('children run below agents and the person, and the daemon keeps its own priority', async t => {
  const { getPriority } = await import('node:os')
  const own = getPriority()
  const executor = createDaemonGitExecutor()
  t.after(() => executor.close('test finished'))
  // The child waits until it has been reniced, then reports its own niceness.
  const { stdout } = await executor.execFile('/bin/sh', ['-c', 'sleep 0.2; ps -o nice= -p $$'])
  assert.equal(Number(stdout.trim()), Math.max(own, Math.min(19, own + 10)), 'ten below this process, as nice -n 10')
  assert.equal(getPriority(), own, 'this process was not reniced')
})
