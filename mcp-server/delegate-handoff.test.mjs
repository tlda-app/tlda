// `delegate(handoff: true)` hands the caller's own task to a successor. The
// server does the transfer (performDelegate keeps `delegated_by`); this covers
// what the MCP end sends and refuses.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

process.env.FLEET_ID = 'fleet:test-agent'
const CONFIG_DIR_FIXTURE = mkdtempSync(join(tmpdir(), 'delegate-handoff-'))
process.env.TLDA_CONFIG_DIR = CONFIG_DIR_FIXTURE
process.env.TLDA_ENV = 'delegate-handoff-test'
writeFileSync(join(CONFIG_DIR_FIXTURE, 'daemon.yaml'), [
  'environments:',
  '  default: delegate-handoff-test',
  '  values:',
  '    delegate-handoff-test:',
  '      database: http://127.0.0.1:1',
  '      store: http://127.0.0.1:1',
  '      licenseKey: ""',
  '',
].join('\n'))

const { __setFleetTransportForTest, handleFleetTool } = await import('./fleet-tools.mjs')

function installTransport() {
  const durableCalls = []
  __setFleetTransportForTest({
    ephemeral: async (operation) => {
      if (operation === 'resolve-agent') return { agent: null }
      return {}
    },
    durable: async (operation, payload) => {
      durableCalls.push({ operation, payload })
      if (operation === 'spawn') return { ok: true, agent_id: 'fleet:successor', assigned_name: 'successor', task_id: 'task-upstream' }
      if (operation === 'delegate') return { ok: true, task_id: payload.task_id }
      throw new Error(`unexpected durable operation ${operation}`)
    },
  })
  return { durableCalls }
}

test('handoff with mint sends one spawn carrying the existing task and the handoff flag', async () => {
  const { durableCalls } = installTransport()

  const result = await handleFleetTool('delegate', {
    task_id: 'task-upstream',
    mint: { name: 'successor' },
    handoff: true,
    message: 'pick up where I left off',
  })

  assert.equal(result.isError, undefined, result.content?.[0]?.text)
  assert.equal(durableCalls.length, 1)
  assert.equal(durableCalls[0].operation, 'spawn')
  assert.equal(durableCalls[0].payload.delegate.task_id, 'task-upstream')
  assert.equal(durableCalls[0].payload.delegate.handoff, true)
  // A transfer the caller did not retitle keeps the task's own title.
  assert.equal(durableCalls[0].payload.delegate.description, undefined)
  assert.match(result.content[0].text, /Minted successor and handed off \[task-upstream\] to fleet:successor: pick up where I left off/)
})

test('handoff with an existing agent sends a delegate carrying the handoff flag', async () => {
  const { durableCalls } = installTransport()

  const result = await handleFleetTool('delegate', {
    task_id: 'task-upstream',
    agent: 'fleet:successor',
    handoff: true,
    message: 'pick up where I left off',
  })

  assert.equal(result.isError, undefined, result.content?.[0]?.text)
  const sent = durableCalls.filter(c => c.operation === 'delegate')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].payload.task_id, 'task-upstream')
  assert.equal(sent[0].payload.handoff, true)
  assert.match(result.content[0].text, /^Handed off to fleet:successor \[task-upstream\]/)
})

test('a plain transfer sends no handoff flag', async () => {
  const { durableCalls } = installTransport()

  await handleFleetTool('delegate', { task_id: 'task-upstream', agent: 'fleet:successor', message: 'more work' })

  assert.equal(durableCalls.find(c => c.operation === 'delegate').payload.handoff, undefined)
})

test('task_id with mint and no handoff is refused and names both ways forward', async () => {
  const { durableCalls } = installTransport()

  const result = await handleFleetTool('delegate', { task_id: 'task-upstream', mint: { name: 'successor' }, message: 'x' })

  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /handoff: true/)
  assert.match(result.content[0].text, /agent instead of mint/)
  assert.equal(durableCalls.length, 0)
})

test('handoff without task_id is refused before anything is sent', async () => {
  const { durableCalls } = installTransport()

  const result = await handleFleetTool('delegate', { mint: { name: 'successor' }, handoff: true, message: 'x' })

  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /needs task_id/)
  assert.equal(durableCalls.length, 0)
})
