// A mint whose launch failed is retired on its daemon. The retirement used to
// carry only the code, so the daemon recorded `reason=launch-failed` and
// nothing else, although the server held the daemon's own account of why.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const slice = (source, from, to) => {
  const start = source.indexOf(from)
  const end = source.indexOf(to, start + from.length)
  assert.ok(start >= 0 && end > start, `${from} … ${to}`)
  return source.slice(start, end)
}

const CAUSE = 'Wake did not produce a live runtime for dan-agent (fleet:dan): tmux session fleet-dan-agent exists but has no live runtime; wake declined to replace it.'

test('a failed mint retires its agent on the daemon with the launch\'s own cause beside the code', async () => {
  const source = readFileSync(new URL('../unified-server.mjs', import.meta.url), 'utf8')
  const chain = [
    slice(source, 'async function retireAgentOnOwningDaemon(', '\n}\n') + '\n}',
    slice(source, 'async function markAgentDeadAndRetire(', '\nasync function failServerMintShell('),
    slice(source, 'async function failServerMintShell(', '\n}\n') + '\n}',
  ].join('\n')
  const sent = []
  const context = {
    fleetStore: {
      getAgentDaemonRoute: async () => ({ daemon_key: 'box:test' }),
      getActiveTasksByAgent: async () => [], getAgent: async () => ({ metadata: { shell: true } }),
      getActiveTasksForGoneAgent: async () => [],
      markDead: async () => {}, recordRuntimeState: async () => {},
    },
    spawnLibrarian: { failPending() {} },
    daemonless: () => false,
    sendDaemonDurable: async (daemonKey, op, params) => { sent.push({ daemonKey, op, params }) },
    notifyOwningDaemonOfFailure: async () => {},
    launchRpcOptions: () => ({}),
    noteDaemonCapabilitiesChanged() {}, broadcastState() {},
    RUNTIME_KIND: { AI: 'ai' }, RUNTIME_STATUS: { DEAD: 'dead' },
    fleetBroker: { deleteAgentConsumers: async () => {} },
    console,
  }
  vm.runInNewContext(`${chain}\nglobalThis.failServerMintShell = failServerMintShell`, context)
  await context.failServerMintShell('fleet:dan', 'launch-failed', { cause: CAUSE })
  assert.deepEqual(JSON.parse(JSON.stringify(sent.map(({ op, params }) => [op, params]))), [
    ['agent-retired', { agent_id: 'fleet:dan', retired: true, reason: 'launch-failed', cause: CAUSE }],
  ])
})

test('the daemon records the cause of a retirement next to its code', async () => {
  const source = readFileSync(new URL('../../bin/fleet-daemon.mjs', import.meta.url), 'utf8')
  const handler = slice(source, 'async function rpcAgentRetired(', '\n}\n') + '\n}'
  const lines = []
  const context = {
    mintStore: { getByFleetId: () => ({ mintId: 'mint-dan', friendlyName: 'dan-agent', processState: { tmux_session: 'fleet-dan-agent' } }), setRetired() {} },
    removeModeFiles() {}, removeCourseLockFiles() {},
    terminalRpc: { handlers: { 'kill-session': async () => ({ already_unavailable: true }) } },
    log: { info: line => lines.push(line), warn: line => lines.push(line) },
    MACHINE_ID: 'box', ACTIVE_ENV: 'test',
  }
  vm.runInNewContext(`${handler}\nglobalThis.rpcAgentRetired = rpcAgentRetired`, context)
  await context.rpcAgentRetired({ agent_id: 'fleet:dan', retired: true, reason: 'launch-failed', cause: CAUSE })
  assert.deepEqual(lines, [`agent retired: dan-agent session=fleet-dan-agent kill=already-absent reason=launch-failed cause=${JSON.stringify(CAUSE)}`])
  // A server that predates the field still gets the line it always got.
  lines.length = 0
  await context.rpcAgentRetired({ agent_id: 'fleet:dan', retired: true, reason: 'kill-session' })
  assert.deepEqual(lines, ['agent retired: dan-agent session=fleet-dan-agent kill=already-absent reason=kill-session'])
})
