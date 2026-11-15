import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { createForkTransport } from './build-transport.mjs'

const fixture = fileURLToPath(new URL('./fixtures/build-process-tree-worker.mjs', import.meta.url))

function pgid(pid) {
  try { return Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' }).trim()) || null }
  catch { return null }
}

async function waitForGone(pids) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (pids.every(pid => pgid(pid) === null)) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.deepEqual(pids.map(pid => pgid(pid)), pids.map(() => null))
}

test('transport cancellation terminates the worker and every descendant in its process group', async () => {
  const transport = createForkTransport(fixture)
  let resolveTree
  const tree = new Promise(resolve => { resolveTree = resolve })
  let resolveExit
  const exited = new Promise(resolve => { resolveExit = resolve })
  const handle = await transport.start({ name: 'paper', osPriority: 10 }, {
    onMessage(message) { if (message?.t === 'tree') resolveTree(message) },
    onError: assert.fail,
    onExit: (...args) => resolveExit(...args),
  })
  const message = await tree
  const pids = [message.worker, message.child, message.grandchild]
  const groups = pids.map(pgid)
  assert.ok(groups[0])
  assert.deepEqual(groups, [groups[0], groups[0], groups[0]])
  handle.cancel()
  await exited
  await waitForGone(pids)
})

for (const timing of ['at spawn', 'during priority setup']) {
  test(`spawn handoff can cancel ${timing} before sending the build`, { timeout: 5000 }, async t => {
    let spawned
    const messages = []
    const errors = []
    let resolveExit
    const exited = new Promise(resolve => { resolveExit = resolve })
    const starting = createForkTransport(fixture).start({ name: 'paper', osPriority: 10 }, {
      onSpawn(handle) {
        spawned = handle
        if (timing === 'at spawn') handle.cancel()
        else queueMicrotask(() => handle.cancel())
      },
      onMessage: message => messages.push(message),
      onError: error => errors.push(error),
      onExit: resolveExit,
    })
    const handle = await starting
    t.after(() => handle.cancel())
    assert.equal(spawned, handle, 'owner receives the real handle before start resolves')
    await exited
    await waitForGone([handle.pid])
    assert.deepEqual(messages, [], 'cancelled worker never receives a build')
    assert.deepEqual(errors, [], 'no send on a cancelled IPC channel')
  })
}
