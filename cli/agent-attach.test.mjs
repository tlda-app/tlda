import test from 'node:test'
import assert from 'node:assert/strict'
import { attachToAgent } from './tlda.mjs'

const empty = { mintId: 'mint-pending', friendlyName: 'reader', envName: 'testing', processState: null }
const bound = {
  mintId: 'mint-bound', fleetId: 'fleet:bound', friendlyName: 'reader', envName: 'testing',
  processState: { tmux_session: 'fleet-reader' },
}

async function attach({ name = 'reader', resolved = empty, candidates = [empty, bound], sessions = ['fleet-reader'] } = {}) {
  const calls = [], errors = [], exits = []
  const result = await attachToAgent(name, {
    openLedger: () => ({ resolve: () => resolved, getAllByFriendlyName: () => candidates, close() {} }),
    spawnSyncImpl: (_cmd, args) => {
      calls.push(args)
      return { status: args.includes('has-session') ? (sessions.includes(args.at(-1).slice(1)) ? 0 : 1) : 0 }
    },
    log: { error: message => errors.push(message) },
    exitImpl: code => exits.push(code),
  })
  return { result, calls, errors, exits }
}

test('a newer empty same-name mint does not hide a bound terminal', async () => {
  const { result, calls, exits } = await attach()
  assert.equal(result.ok, true)
  assert.equal(result.agent.fleetId, bound.fleetId)
  assert.ok(calls.some(args => args[0] === 'attach-session' && args.at(-1) === '=fleet-reader'))
  assert.deepEqual(exits, [0])
})

test('exact mint identifiers never fall through to another same-name agent', async () => {
  const { result, calls } = await attach({ name: empty.mintId })
  assert.equal(result.error, 'process-missing')
  assert.equal(calls.length, 0)
})

test('absent terminals, retired mints and other environments cannot supply the terminal', async () => {
  for (const candidate of [bound, { ...bound, envName: 'preview' }, { ...bound, processState: { ...bound.processState, retired: true } }]) {
    const { result, calls } = await attach({ candidates: [candidate], sessions: candidate === bound ? [] : ['fleet-reader'] })
    assert.equal(result.error, 'process-missing')
    assert.ok(!calls.some(args => args[0] === 'attach-session'))
  }
})

test('multiple bound terminals require an explicit fleet identifier', async () => {
  const other = { ...bound, mintId: 'mint-other', fleetId: 'fleet:other', processState: { tmux_session: 'fleet-reader-2' } }
  const { result, errors, calls } = await attach({ candidates: [bound, other], sessions: ['fleet-reader', 'fleet-reader-2'] })
  assert.equal(result.error, 'ambiguous-name')
  assert.match(errors[0], /fleet:bound.*fleet:other/)
  assert.ok(!calls.some(args => args[0] === 'attach-session'))
})

test('the directly recorded terminal keeps the existing attach path', async () => {
  const { result, calls } = await attach({ resolved: bound })
  assert.equal(result.ok, true)
  assert.deepEqual(calls.map(args => args[0]), ['has-session', 'attach-session'])
})
