// A terminal capture whose reply does not come fails on the server, inside the
// 10s an MCP tool call allows, and says what the server knew: the daemon and
// when it was last heard. Before, the server waited with no deadline and the
// caller saw only "The operation was aborted due to timeout".
//
// The real route and the real RPC sender, against a daemon connection the
// server believes is open and that never replies.
import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import express from 'express'

import { CAPTURE_PANE_RPC_TIMEOUT_MS, createFleetRouter } from './fleet.mjs'
import { createDaemonRpcSender } from '../lib/spawn-launch-rpc.mjs'

const MCP_TOOL_CALL_BUDGET_MS = 10_000

test('a capture that gets no reply fails inside the tool-call budget, naming the daemon and when it was last heard', { timeout: 30_000 }, async () => {
  assert.ok(CAPTURE_PANE_RPC_TIMEOUT_MS < MCP_TOOL_CALL_BUDGET_MS)
  const daemonKey = 'mini:testing'
  const daemonConnections = new Map([[daemonKey, { readyState: 1, _lastSeenMs: Date.now() - 1500, send() {} }]])
  const sender = createDaemonRpcSender({
    daemonConnections,
    daemonWelcomeSeenAt: new Map([[daemonKey, Date.now()]]),
    pendingRpcs: new Map(),
    waitForDaemonReady: () => new Promise(() => {}),
    isTransientRpcError: () => false,
    logSpawnDaemonMiss: () => {},
    reconnectGraceMs: 20,
  })
  const app = express()
  app.use(express.json())
  app.use(createFleetRouter({
    fleetStore: {
      findAgent: async () => ({ id: 'fleet:manager' }),
      getAgentDaemonRoute: async () => ({ daemon_key: daemonKey }),
    },
    broadcastEvent: () => {}, broadcastState: () => {}, clearEphemeralState: () => {}, suppressEchoFor: () => {},
    sendDaemonEphemeral: (key, op, params, rpcOptions = {}) => sender.attempt(key, op, params, rpcOptions),
    resolveRpc: () => { throw new Error('unused') },
    daemonConnections,
    resolveSpawnTarget: null,
    requireOperationRead: () => true,
  }))
  const server = http.createServer(app)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const started = Date.now()
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/capture-pane`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'manager', lines: 20 }),
      signal: AbortSignal.timeout(MCP_TOOL_CALL_BUDGET_MS),
    })
    const elapsed = Date.now() - started
    const body = await res.json()
    assert.equal(res.status, 502)
    assert.ok(elapsed < MCP_TOOL_CALL_BUDGET_MS, `answered in ${elapsed}ms`)
    assert.match(body.error, new RegExp(`^RPC timeout after ${CAPTURE_PANE_RPC_TIMEOUT_MS}ms \\(op=capture-pane, daemon=${daemonKey}, daemon last heard \\d+ms ago\\)$`))
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})
