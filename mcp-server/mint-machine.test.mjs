// delegate({ mint: { machine } }) launches on the connected daemon it names. The
// machine rides on the spawn as routing (the server's resolveSpawnMachine checks
// it against the connected daemons), and the seat check asks that machine's
// daemon. It is never a daemon model option. Omitted, nothing about the mint
// changes. delegate(help) lists the machines it may name.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

process.env.FLEET_ID = 'fleet:test-agent'
const CONFIG_DIR_FIXTURE = mkdtempSync(join(tmpdir(), 'mint-machine-'))
process.env.TLDA_CONFIG_DIR = CONFIG_DIR_FIXTURE
process.env.TLDA_ENV = 'mint-machine-test'
writeFileSync(join(CONFIG_DIR_FIXTURE, 'daemon.yaml'), [
  'environments:',
  '  default: mint-machine-test',
  '  values:',
  '    mint-machine-test:',
  '      database: http://127.0.0.1:1',
  '      store: http://127.0.0.1:1',
  '      licenseKey: ""',
  '',
].join('\n'))

const { __setFleetTransportForTest, handleFleetTool } = await import('./fleet-tools.mjs')

function stub({ spawnReply = { ok: true, agent_id: 'fleet:minted', assigned_name: 'minted', task_id: 'task-1' } } = {}) {
  const spawns = []
  const asked = []
  __setFleetTransportForTest({
    ephemeral: async operation => { throw new Error(`unexpected ephemeral ${operation}`) },
    durable: async (operation, payload) => {
      if (operation !== 'spawn') throw new Error(`unexpected durable ${operation}`)
      spawns.push(payload)
      if (spawnReply instanceof Error) throw spawnReply
      return spawnReply
    },
  })
  globalThis.fetch = async url => {
    const u = new URL(String(url))
    if (u.pathname === '/api/health') return { ok: true, status: 200, json: async () => ({ ok: true, machines: ['air:testing', 'mini:testing'] }) }
    if (u.pathname !== '/api/fleet/seat-usage') throw new Error(`offline: ${u.pathname}`)
    asked.push(Object.fromEntries(u.searchParams))
    return { ok: true, status: 200, json: async () => ({ ok: true, machine_id: 'air', seats: [], mint: { verdict: null } }) }
  }
  return { spawns, asked }
}
const text = result => result.content.map(c => c.text).join('\n')

test('a named machine rides on the spawn and the seat check, never as a model option', async () => {
  const { spawns, asked } = stub()
  const result = await handleFleetTool('delegate', { mint: { name: 'x', machine: 'air:testing' }, message: 'work' })
  assert.notEqual(result.isError, true, text(result))
  assert.equal(spawns.length, 1)
  assert.equal(spawns[0].machine, 'air:testing')
  assert.equal(spawns[0].modelOptions?.machine, undefined, 'machine is never a model option')
  assert.equal(asked[0].machine, 'air:testing')
})

test('the server\'s refusal of an unconnected machine reaches the caller with the connected list', async () => {
  const { spawns } = stub({ spawnReply: new Error('machine "studio:testing" is not a connected daemon — connected: air:testing, mini:testing') })
  const result = await handleFleetTool('delegate', { mint: { name: 'x', machine: 'studio:testing' }, message: 'work' })
  assert.equal(result.isError, true)
  assert.match(text(result), /^mint failed before delegation: machine "studio:testing" is not a connected daemon — connected: air:testing, mini:testing$/)
  assert.equal(spawns.length, 1)
})

test('a machine that is not a string is refused before anything is sent', async () => {
  const { spawns, asked } = stub()
  const result = await handleFleetTool('delegate', { mint: { name: 'x', machine: 7 }, message: 'work' })
  assert.equal(result.isError, true)
  assert.match(text(result), /mint\.machine must be a connected daemon key/)
  assert.equal(spawns.length, 0)
  assert.equal(asked.length, 0)
})

test('an omitted machine sends no machine anywhere', async () => {
  const { spawns, asked } = stub()
  const result = await handleFleetTool('delegate', { mint: { name: 'x' }, message: 'work' })
  assert.notEqual(result.isError, true, text(result))
  assert.equal(Object.hasOwn(spawns[0], 'machine'), false)
  assert.equal(asked[0].machine, undefined)
})

test('delegate(help) lists the connected machines a mint may name', async () => {
  stub()
  const help = text(await handleFleetTool('delegate', { help: true }))
  assert.match(help, /^Machines: air:testing, mini:testing$/m)
  assert.match(help, /^Mint targets your own machine by default; mint\.machine picks one of the machines above\.$/m)
})
