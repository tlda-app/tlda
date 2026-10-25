import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// Stub fleet server for /api/capture-pane. Mode flips per test: 'ok' returns a
// fixed pane, 'fail' returns a 500 so capturePaneText reports { ok: false }.
let captureMode = 'ok'
const PANE_TEXT = 'agent-x-harness$ tlda status\nawake, 1 task open'
const stub = createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/api/capture-pane') {
    req.resume()
    req.on('end', () => {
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

let lifecycleReply = { agent: 'agent-x' }
__setFleetTransportForTest({
  // The wake RPC itself succeeds — the pane read is what fails.
  durable: async (operation, payload) => {
    assert.ok(['spawn', 'hibernate-session', 'kill-session', 'reanimate'].includes(operation))
    assert.equal(payload.agent, 'agent-x')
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
    lifecycleReply = { agent: 'agent-x' }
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
    lifecycleReply = { agent: 'agent-x' }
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
  const m = text.match(/^wake agent-x\.\n\nI, tlda, looked at agent-x's terminal at (\S+) and it looked like this:\n\n```\n([\s\S]*)\n```\n\nThat is what the terminal held at (\S+)\. It could have changed since\.\nTo look again, say: terminal\(agent: "agent-x"\)$/)
  assert.ok(m, `success shape changed:\n${text}`)
  assert.equal(m[1], m[3])
  assert.equal(m[2], PANE_TEXT)
})

test('a wake reply carrying the kickoff says so after the label', async () => {
  captureMode = 'ok'
  try {
    lifecycleReply = { agent: 'agent-x', kickoff: 'delivered' }
    let text = (await handleFleetTool('lifecycle', { action: 'wake', agent: 'agent-x' })).content[0].text
    assert.match(text, /^wake agent-x\.\nkickoff: delivered\n\nI, tlda, looked at agent-x's terminal/)

    lifecycleReply = { agent: 'agent-x', kickoff: 'submission-outcome-unknown', kickoffNote: 'Submission of the kickoff was attempted in fleet-agent-x, outcome unknown: tmux send-keys failed: no server. Claude was left running and nothing was typed again.' }
    const result = await handleFleetTool('lifecycle', { action: 'wake', agent: 'agent-x' })
    text = result.content[0].text
    assert.equal(result.isError, undefined)
    assert.match(text, /^wake agent-x\.\nkickoff: submission-outcome-unknown — Submission of the kickoff was attempted in fleet-agent-x, outcome unknown: tmux send-keys failed: no server\. Claude was left running and nothing was typed again\.\n\nI, tlda, looked at/)
  } finally {
    lifecycleReply = { agent: 'agent-x' }
  }
})
