import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { parse } from 'espree'

import { daemonAddress } from '../../shared/agent-move-target.mjs'
import { rejectMatchingWsRequests } from '../../shared/ws-request-policy.mjs'
import { createDaemonRpcSender } from './spawn-launch-rpc.mjs'

// Evaluate the actual server functions without starting its listeners. In
// particular, do not duplicate the error producer or its retry classifier:
// their disagreement is what made a daemon restart permanently fail a ref.
const source = readFileSync(new URL('../unified-server.mjs', import.meta.url), 'utf8')
const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module', range: true })
const names = [
  'rpcErrorMessage', 'isTransientRpcError', 'failPendingRpcsForDaemon',
  'waitForDaemonReady', 'notifyDaemonReady',
]
const declarations = names.map(name => {
  const node = ast.body.find(node => node.type === 'FunctionDeclaration' && node.id.name === name)
  assert.ok(node, `server function ${name} must exist`)
  return source.slice(...node.range)
}).join('\n')

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

function harness(t) {
  const daemonConnections = new Map()
  const pendingRpcs = new Map()
  const pendingRpcFailureTimers = new Map()
  const daemonReadyWaiters = new Map()
  const classified = deferred()
  const server = runInNewContext(`${declarations}\n({ ${names.join(', ')} })`, {
    Error, Promise, setTimeout, clearTimeout, daemonAddress, rejectMatchingWsRequests,
    daemonConnections, pendingRpcs, pendingRpcFailureTimers, daemonReadyWaiters,
    DAEMON_RPC_RECONNECT_GRACE_MS: 1,
  })
  t.after(() => {
    for (const timer of pendingRpcFailureTimers.values()) clearTimeout(timer)
    for (const waiters of daemonReadyWaiters.values()) {
      for (const waiter of waiters) clearTimeout(waiter.timer)
    }
  })
  const sender = createDaemonRpcSender({
    daemonConnections, pendingRpcs, daemonWelcomeSeenAt: new Map(),
    waitForDaemonReady: server.waitForDaemonReady,
    isTransientRpcError(error) {
      const transient = server.isTransientRpcError(error)
      classified.resolve({ error, transient })
      return transient
    },
    logSpawnDaemonMiss() {},
    reconnectGraceMs: 1,
  })
  return { server, sender, daemonConnections, pendingRpcs, daemonReadyWaiters, classified }
}

test('attachment RPC stays pending across daemon-bye and resumes on daemon ready', { timeout: 2000 }, async t => {
  const h = harness(t)
  const sent = deferred()
  const frames = []
  const key = 'recipient:testing'
  h.daemonConnections.set(key, { readyState: 1, send(raw) {
    frames.push(JSON.parse(raw))
    sent.resolve()
  } })
  let settled = false
  const result = h.sender.durable(key, 'materialize-attachment', { event_id: 7 }, {
    totalDeadlineMs: 1000,
  }).then(value => { settled = true; return { value } }, error => { settled = true; return { error } })
  await sent.promise
  h.daemonConnections.delete(key)
  h.server.failPendingRpcsForDaemon('recipient', 'testing', 'daemon gone (daemon-bye)')
  const { error, transient } = await h.classified.promise
  assert.equal(error.message, 'daemon gone (daemon-bye)', 'keep the detailed disconnect reason')
  assert.equal(error.code, 'NO_DAEMON')
  assert.equal(transient, true)
  assert.equal(settled, false)
  assert.equal(h.daemonReadyWaiters.get(key)?.size, 1)

  h.daemonConnections.set(key, { readyState: 1, send(raw) {
    const frame = JSON.parse(raw)
    frames.push(frame)
    queueMicrotask(() => h.pendingRpcs.get(frame.id).resolve({ localPath: '/recipient/report.md' }))
  } })
  h.server.notifyDaemonReady(key)
  assert.deepEqual(await result, { value: { localPath: '/recipient/report.md' } })
  assert.equal(frames.length, 2)
  assert.deepEqual(frames[1], frames[0], 'retry the same request, including its identity')
  assert.equal(h.pendingRpcs.size, 0)
  assert.equal(h.daemonReadyWaiters.size, 0)
})

for (const message of ['attachment sha256 mismatch', 'attachment fetch failed: HTTP 404']) {
  test(`attachment terminal error is not retried: ${message}`, async t => {
    const h = harness(t)
    let attempts = 0
    const error = new Error(message)
    h.daemonConnections.set('recipient:testing', { readyState: 1, send(raw) {
      attempts++
      const frame = JSON.parse(raw)
      queueMicrotask(() => h.pendingRpcs.get(frame.id).reject(error))
    } })
    await assert.rejects(h.sender.durable('recipient:testing', 'materialize-attachment', {}, {
      totalDeadlineMs: 1000,
    }), actual => actual === error)
    assert.equal(attempts, 1)
    assert.equal(h.daemonReadyWaiters.size, 0)
  })
}
