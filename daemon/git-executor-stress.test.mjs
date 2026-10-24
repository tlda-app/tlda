import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

// An external process owns the deadline: an in-process timer cannot detect a
// native MessagePort close deadlock that blocks the tested event loop itself.
export const invocationStress = String.raw`
import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import { Worker } from 'node:worker_threads';
const moduleURL = new URL(process.argv[1]);
const { createDaemonGitExecutor } = await import(moduleURL);
let starts = 0;
const executor = createDaemonGitExecutor({ createWorker: () => {
  starts++;
  return new Worker(moduleURL, { execArgv: [] });
} });
await executor.execFile('git', ['--version']);
let replyPorts = 0;
const hook = createHook({ init(id, type) { if (type === 'MESSAGEPORT') replyPorts++; } });
hook.enable();
let ticks = 0;
const heartbeat = setInterval(() => ticks++, 5);
const invocations = 2048;
const concurrency = 8;
let next = 0;
try {
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < invocations) {
      const id = String(next++);
      const result = await executor.execFile('git', ['-c', 'tlda.executorCall=' + id, 'config', '--get', 'tlda.executorCall'], { encoding: 'utf8' });
      assert.equal(result.stdout, id + '\n');
      assert.equal(result.stderr, '');
    }
  }));
} finally {
  clearInterval(heartbeat);
  hook.disable();
  await executor.close('stress finished');
}
console.log(JSON.stringify({ node: process.version, invocations, concurrency, starts, replyPorts, ticks }));
assert.equal(starts, 1);
assert.ok(ticks > 0, 'main event loop remained responsive');
`;

test('real Git invocations reuse one worker channel under sustained concurrency', { timeout: 70_000 }, async () => {
  const { stdout, stderr } = await promisify(execFile)(process.execPath,
    ['--input-type=module', '-e', invocationStress, new URL('./git-executor.mjs', import.meta.url).href],
    { timeout: 60_000, killSignal: 'SIGKILL' })
  assert.equal(stderr, '')
  const result = JSON.parse(stdout)
  assert.equal(result.invocations, 2048)
  assert.equal(result.replyPorts, 0)
})

test('an idle executor does not retain the process after its last invocation', { timeout: 10_000 }, async () => {
  const moduleURL = new URL('./git-executor.mjs', import.meta.url).href
  const script = `const {createDaemonGitExecutor}=await import(${JSON.stringify(moduleURL)}); const executor=createDaemonGitExecutor(); await executor.execFile('git',['--version']); console.log('completed');`
  const { stdout, stderr } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script],
    { timeout: 5000, killSignal: 'SIGKILL' })
  assert.equal(stdout, 'completed\n')
  assert.equal(stderr, '')
})
