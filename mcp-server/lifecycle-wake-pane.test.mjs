import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// Stub fleet server for /api/capture-pane. Mode flips per test: 'ok' returns a
// fixed pane, 'fail' returns a 500 so capturePaneText reports { ok: false }.
let captureMode = 'ok'
let captureRequests = 0
const PANE_TEXT = 'agent-x-harness$ tlda status\nawake, 1 task open'
const stub = createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/api/capture-pane') {
    captureRequests += 1
    req.resume()
    req.on('end', () => {
      if (captureMode === 'slow') {
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ pane: PANE_TEXT }))
        }, 5000)
        return
      }
      if (captureMode === 'ok') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ pane: PANE_TEXT }))
      } else {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'tmux session gone' }))
      }
    })
    return
  }
  res.writeHead(404, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ error: 'not stubbed' }))
})
await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve))
const stubUrl = `http://127.0.0.1:${stub.address().port}`
test.after(() => { stub.close() })

process.env.FLEET_ID = 'fleet:test-agent'
const CONFIG_DIR_FIXTURE = mkdtempSync(join(tmpdir(), 'lifecycle-wake-pane-'))
process.env.TLDA_CONFIG_DIR = CONFIG_DIR_FIXTURE
process.env.TLDA_ENV = 'lifecycle-wake-pane-test'
// The whole lifecycle wake's budget, small enough to exhaust in a test.
process.env.TLDA_LIFECYCLE_WAKE_DEADLINE_MS = '3000'
writeFileSync(join(CONFIG_DIR_FIXTURE, 'daemon.yaml'), [
  'environments:',
  '  default: lifecycle-wake-pane-test',
  '  values:',
  '    lifecycle-wake-pane-test:',
  `      database: ${stubUrl}`,
  `      store: ${stubUrl}`,
  '      licenseKey: ""',
  '',
].join('\n'))

const { __setFleetTransportForTest, handleFleetTool } = await import('./fleet-tools.mjs')

let lifecycleReply = { agent: 'agent-x', harness: 'claude' }
let lastLifecycleSend = null
let lifecycleReplyDelayMs = 0
__setFleetTransportForTest({
  // The wake RPC itself succeeds — the pane read is what fails.
  durable: async (operation, payload, options = {}) => {
    assert.ok(['spawn', 'hibernate-session', 'kill-session', 'reanimate'].includes(operation))
    assert.equal(payload.agent, 'agent-x')
    lastLifecycleSend = { operation, payload, options }
    if (lifecycleReplyDelayMs) await new Promise(resolve => setTimeout(resolve, lifecycleReplyDelayMs))
    return lifecycleReply
  },
  ephemeral: async (operation) => { throw new Error(`unexpected ephemeral operation ${operation}`) },
})

test('queued lifecycle actions report an unconfirmed operation rather than completion', async () => {
  lifecycleReply = { ok: true, queued: true, operation_id: 'lifecycle-queued-control' }
  try {
    for (const action of ['wake', 'hibernate', 'kill', 'reanimate']) {
      const result = await handleFleetTool('lifecycle', { action, agent: 'agent-x' })
      assert.equal(result.isError, true, `${action} must not confirm a queued action`)
      assert.match(result.content[0].text, /queued.*completion.*unconfirmed/i)
      assert.match(result.content[0].text, /lifecycle-queued-control/)
      assert.match(result.content[0].text, /Do not re-send/)
      assert.doesNotMatch(result.content[0].text, new RegExp(`^${action} agent-x\\.`))
    }
  } finally {
    lifecycleReply = { agent: 'agent-x', harness: 'claude' }
  }
})

test('confirmed absent sessions are described as already absent', async () => {
  lifecycleReply = { ok: true, already_unavailable: true, reason: 'tmux session already absent' }
  try {
    for (const action of ['hibernate', 'kill']) {
      const result = await handleFleetTool('lifecycle', { action, agent: 'agent-x' })
      assert.equal(result.isError, undefined)
      assert.match(result.content[0].text, /session was already absent/)
    }
  } finally {
    lifecycleReply = { agent: 'agent-x', harness: 'claude' }
  }
})

test('a wake whose terminal cannot be read is unverified, not confirmed', async () => {
  captureMode = 'fail'
  const result = await handleFleetTool('lifecycle', { action: 'wake', agent: 'agent-x' })
  assert.equal(result.isError, true)
  const text = result.content[0].text
  assert.match(text, /^Lifecycle wake unverified:/)
  assert.match(text, /Do not treat agent-x as reachable/)
  assert.match(text, /tmux session gone/)
  assert.doesNotMatch(text, /^wake agent-x\./m)
})

test('a wake with a readable terminal keeps its exact success shape', async () => {
  captureMode = 'ok'
  const result = await handleFleetTool('lifecycle', { action: 'wake', agent: 'agent-x' })
  assert.equal(result.isError, undefined)
  const text = result.content[0].text
  const m = text.match(/^wake agent-x\.\nprocess started\. agent-x's MCP announces its unread mail once Claude has listed the tools; this does not confirm that agent-x takes a turn \(a message shows read once agent-x has fetched it\)\.\n\nI, tlda, looked at agent-x's terminal at (\S+) and it looked like this:\n\n```\n([\s\S]*)\n```\n\nThat is what the terminal held at (\S+)\. It could have changed since\.\nTo look again, say: terminal\(agent: "agent-x"\)$/)
  assert.ok(m, `success shape changed:\n${text}`)
  assert.equal(m[1], m[3])
  assert.equal(m[2], PANE_TEXT)
})

test('a wake says it started the process, or that it was already running', async () => {
  captureMode = 'ok'
  try {
    lifecycleReply = { agent: 'agent-x', resumed: true, harness: 'claude' }
    let text = (await handleFleetTool('lifecycle', { action: 'wake', agent: 'agent-x' })).content[0].text
    assert.match(text, /^wake agent-x\.\nprocess started\. agent-x's MCP announces its unread mail once Claude has listed the tools; this does not confirm that agent-x takes a turn \(a message shows read once agent-x has fetched it\)\.\n\nI, tlda, looked at agent-x's terminal/)
    lifecycleReply = { agent: 'agent-x', alreadyAlive: true }
    text = (await handleFleetTool('lifecycle', { action: 'wake', agent: 'agent-x' })).content[0].text
    assert.match(text, /^wake agent-x\.\nagent-x was already running; nothing was started\.\n\nI, tlda, looked at/)
    assert.doesNotMatch(text, /kickoff/)
  } finally {
    lifecycleReply = { agent: 'agent-x', harness: 'claude' }
  }
})

test('a wake waits for the daemon\'s own result, within what a client will wait', async () => {
  captureMode = 'ok'
  await handleFleetTool('lifecycle', { action: 'wake', agent: 'agent-x' })
  assert.equal(lastLifecycleSend.operation, 'spawn')
  assert.equal(lastLifecycleSend.payload.await_ready, true)
  assert.equal(lastLifecycleSend.options.deadlineMs, 3000, 'the whole call\'s budget')
  await handleFleetTool('lifecycle', { action: 'hibernate', agent: 'agent-x' })
  assert.equal(lastLifecycleSend.payload.await_ready, undefined, 'other actions are unchanged')
  assert.equal(lastLifecycleSend.options.deadlineMs, undefined)
})

test('a wake still running past the reply window is unconfirmed, with its operation id', async () => {
  captureMode = 'ok'
  lifecycleReply = { ok: true, async: true, status: 'pending', outcome_by_message: true, operation_id: 'op-wake-late', mailbox_id: 'mbx-late', agent_id: 'fleet:agent-x', name: 'agent-x' }
  try {
    const result = await handleFleetTool('lifecycle', { action: 'wake', agent: 'agent-x' })
    assert.equal(result.isError, true)
    const text = result.content[0].text
    assert.match(text, /^Lifecycle wake for agent-x is still running; completion is unconfirmed as of /)
    assert.match(text, /operation_id: op-wake-late · mailbox: mbx-late/)
    assert.match(text, /fleet:tlda will try to message you the outcome\. That message is best effort: it is lost if the server restarts first, or if writing it fails \(logged on the server, not retried\)\./)
    assert.doesNotMatch(text, /^wake agent-x\./m, 'not reported as woken')
    assert.doesNotMatch(text, /looked at agent-x's terminal/, 'no terminal from before the wake')
  } finally {
    lifecycleReply = { agent: 'agent-x', harness: 'claude' }
  }
})

test('a wake whose reply used up the budget is answered without reading the terminal', async () => {
  captureMode = 'ok'
  lifecycleReply = { agent: 'agent-x', harness: 'claude' }
  lifecycleReplyDelayMs = 1500
  const before = captureRequests
  const startedAt = Date.now()
  try {
    const result = await handleFleetTool('lifecycle', { action: 'wake', agent: 'agent-x' })
    const elapsed = Date.now() - startedAt
    const text = result.content[0].text
    assert.match(text, /^wake agent-x\.\nprocess started\. agent-x's MCP announces its unread mail once Claude has listed the tools; this does not confirm that agent-x takes a turn \(a message shows read once agent-x has fetched it\)\.\n\nterminal not read: time budget \(\d+s of 3s used\)\. To look, say: terminal\(agent: "agent-x"\)$/)
    assert.equal(captureRequests, before, 'no terminal read was started')
    assert.ok(elapsed < 3000, `answered within the budget (${elapsed}ms)`)
  } finally {
    lifecycleReply = { agent: 'agent-x', harness: 'claude' }
    lifecycleReplyDelayMs = 0
  }
})

test('a wake failing near the window with a slow terminal keeps its error and stays inside the budget', async () => {
  captureMode = 'slow'
  lifecycleReply = { ok: false, error: 'wake did not produce a live runtime for agent-x.' }
  lifecycleReplyDelayMs = 500
  const startedAt = Date.now()
  try {
    const result = await handleFleetTool('lifecycle', { action: 'wake', agent: 'agent-x' })
    const elapsed = Date.now() - startedAt
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /^Lifecycle wake failed: wake did not produce a live runtime for agent-x\.\nterminal not read: time budget \(\d+s of 3s used\)\. To look, say: terminal\(agent: "agent-x"\)$/)
    assert.ok(elapsed < 3300, `answered within the budget (${elapsed}ms)`)
  } finally {
    captureMode = 'ok'
    lifecycleReply = { agent: 'agent-x', harness: 'claude' }
    lifecycleReplyDelayMs = 0
  }
})
