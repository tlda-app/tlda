// delegate({ mint }) asks the mint daemon what a mint onto its seat does, before
// anything is reserved, and follows it: refused when exhausted unless
// `force: true`, a warning when low, silent when unknown. `force` travels on the
// spawn so the daemon's own enforcement (rpcMint) lets the forced mint through.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

process.env.FLEET_ID = 'fleet:test-agent'
const CONFIG_DIR_FIXTURE = mkdtempSync(join(tmpdir(), 'mint-seat-refusal-'))
process.env.TLDA_CONFIG_DIR = CONFIG_DIR_FIXTURE
process.env.TLDA_ENV = 'mint-seat-test'
writeFileSync(join(CONFIG_DIR_FIXTURE, 'daemon.yaml'), [
  'environments:',
  '  default: mint-seat-test',
  '  values:',
  '    mint-seat-test:',
  '      database: http://127.0.0.1:1',
  '      store: http://127.0.0.1:1',
  '      licenseKey: ""',
  '',
].join('\n'))

const { __setFleetTransportForTest, handleFleetTool } = await import('./fleet-tools.mjs')

function stub({ verdict }) {
  const spawns = []
  const asked = []
  __setFleetTransportForTest({
    ephemeral: async operation => { throw new Error(`unexpected ephemeral ${operation}`) },
    durable: async (operation, payload) => {
      if (operation !== 'spawn') throw new Error(`unexpected durable ${operation}`)
      spawns.push(payload)
      return { ok: true, agent_id: 'fleet:minted', assigned_name: 'minted', task_id: 'task-1' }
    },
  })
  globalThis.fetch = async url => {
    const u = new URL(String(url))
    if (u.pathname !== '/api/fleet/seat-usage') throw new Error(`offline: ${u.pathname}`)
    asked.push(Object.fromEntries(u.searchParams))
    const force = u.searchParams.get('force') === '1'
    const v = typeof verdict === 'function' ? verdict(force) : verdict
    return { ok: true, status: 200, json: async () => ({ ok: true, machine_id: 'mini', seats: [], mint: { seat: { harness: 'codex', account: null }, verdict: v } }) }
  }
  return { spawns, asked }
}

const exhausted = force => (force
  ? { warn: "⚠️ gpt-6's seat is exhausted (5h 100% used; exhausted · resets in 1h). Minted anyway (force)." }
  : { refuse: "gpt-6's seat is exhausted (5h 100% used; exhausted · resets in 1h). Pass force to mint anyway." })
const text = result => result.content.map(c => c.text).join('\n')

test('exhausted, no force: refused with the numbers and reset, and nothing is minted', async () => {
  const { spawns, asked } = stub({ verdict: exhausted })
  const result = await handleFleetTool('delegate', { mint: { name: 'x' }, message: 'work' })
  assert.equal(result.isError, true)
  assert.match(text(result), /^mint refused: gpt-6's seat is exhausted \(5h 100% used; exhausted · resets in 1h\)\..*`force: true` in `mint`/)
  assert.equal(spawns.length, 0)
  assert.equal(asked[0].force, undefined)
})

test('exhausted, force: true: minted, warned, and force rides on the spawn', async () => {
  const { spawns, asked } = stub({ verdict: exhausted })
  const result = await handleFleetTool('delegate', { mint: { name: 'x', force: true }, message: 'work' })
  assert.notEqual(result.isError, true, text(result))
  assert.match(text(result), /Minted anyway \(force\)/)
  assert.equal(asked[0].force, '1')
  assert.equal(spawns.length, 1)
  assert.equal(spawns[0].force, true)
  assert.equal(spawns[0].modelOptions?.force, undefined, 'force is never a model option')
})

test('low: minted with the warning', async () => {
  const { spawns } = stub({ verdict: { warn: "⚠️ gpt-6's seat is low (8% left · resets in 1h)." } })
  const result = await handleFleetTool('delegate', { mint: { name: 'x' }, message: 'work' })
  assert.notEqual(result.isError, true, text(result))
  assert.match(text(result), /seat is low \(8% left/)
  assert.equal(spawns.length, 1)
  assert.equal(spawns[0].force, undefined)
})

test('unknown or ok: minted silently', async () => {
  const { spawns } = stub({ verdict: null })
  const result = await handleFleetTool('delegate', { mint: { name: 'x' }, message: 'work' })
  assert.notEqual(result.isError, true, text(result))
  assert.doesNotMatch(text(result), /seat is/)
  assert.equal(spawns.length, 1)
})
