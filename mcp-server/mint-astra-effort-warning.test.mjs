import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

process.env.FLEET_ID = 'fleet:test-agent'
const CONFIG_DIR_FIXTURE = mkdtempSync(join(tmpdir(), 'mint-astra-effort-'))
process.env.TLDA_CONFIG_DIR = CONFIG_DIR_FIXTURE
process.env.TLDA_ENV = 'mint-astra-test'
const effortValues = ['            low: {}', '            medium: {}', '            high: {}', '            xhigh: {}', '            max: {}']
writeFileSync(join(CONFIG_DIR_FIXTURE, 'daemon.yaml'), [
  'models:',
  '  default: sol',
  '  values:',
  '    astra:',
  '      id: gpt-6-astra',
  '      harness:',
  '        kind: codex',
  '      options:',
  '        effort:',
  '          default: medium',
  '          values:',
  ...effortValues,
  '    sol:',
  '      id: gpt-6.1-sol',
  '      harness:',
  '        kind: codex',
  '      options:',
  '        effort:',
  '          default: medium',
  '          values:',
  ...effortValues,
  'environments:',
  '  default: mint-astra-test',
  '  values:',
  '    mint-astra-test:',
  '      database: http://127.0.0.1:1',
  '      store: http://127.0.0.1:1',
  '      licenseKey: ""',
  '',
].join('\n'))

const { __setFleetTransportForTest, handleFleetTool } = await import('./fleet-tools.mjs')

function installTransportStub(spawnResult) {
  const durableCalls = []
  __setFleetTransportForTest({
    ephemeral: async operation => {
      throw new Error(`unexpected ephemeral operation ${operation}`)
    },
    durable: async (operation, payload) => {
      durableCalls.push({ operation, payload })
      if (operation === 'spawn') return spawnResult
      throw new Error(`unexpected durable operation ${operation}`)
    },
  })
  return { durableCalls }
}

async function mint(mintArgs) {
  const { durableCalls } = installTransportStub({
    ok: true,
    agent_id: 'fleet:minted-abc',
    assigned_name: mintArgs.name,
    task_id: 'task-1',
  })
  const result = await handleFleetTool('delegate', { mint: mintArgs, message: 'do the thing' })
  assert.equal(result.isError, undefined, result.content?.[0]?.text)
  return { text: result.content[0].text, spawn: durableCalls[0].payload }
}

const WARNING = /^warning: /m

test('delegate mint of astra with no effort warns in the tool result and still mints', async () => {
  const { text, spawn } = await mint({ name: 'astra-seat', model: 'astra' })
  const warned = text.split('\n').filter(line => line.startsWith('warning: '))
  assert.deepEqual(warned, ['warning: astra-seat: astra effort=medium — Astra seats run at xhigh or above'])
  assert.match(text, /Minted astra-seat and delegated \[task-1\]/)
  assert.equal(spawn.model, 'astra')
  assert.equal(spawn.effort, undefined, 'the mint request is unchanged')
})

test('delegate mint of astra at high warns', async () => {
  const { text } = await mint({ name: 'astra-seat', model: 'astra', effort: 'high' })
  assert.match(text, /^warning: astra-seat: astra effort=high — Astra seats run at xhigh or above$/m)
})

test('delegate mint of astra at xhigh does not warn', async () => {
  assert.match((await mint({ name: 'control', model: 'astra' })).text, WARNING, 'positive control')
  const { text } = await mint({ name: 'astra-seat', model: 'astra', effort: 'xhigh' })
  assert.doesNotMatch(text, WARNING)
})

test('delegate mint of a non-astra model at medium does not warn', async () => {
  assert.match((await mint({ name: 'control', model: 'astra' })).text, WARNING, 'positive control')
  const { text } = await mint({ name: 'sol-seat', model: 'sol', effort: 'medium' })
  assert.doesNotMatch(text, WARNING)
})
