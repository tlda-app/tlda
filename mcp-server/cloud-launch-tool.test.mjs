import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

process.env.FLEET_ID = 'fleet:launcher'
const configDir = mkdtempSync(join(tmpdir(), 'cloud-launch-tool-'))
process.env.TLDA_CONFIG_DIR = configDir
process.env.TLDA_ENV = 'cloud-launch-tool-test'
writeFileSync(join(configDir, 'daemon.yaml'), [
  'environments:',
  '  default: cloud-launch-tool-test',
  '  values:',
  '    cloud-launch-tool-test:',
  '      database: http://127.0.0.1:1',
  '      store: http://127.0.0.1:1',
  '      licenseKey: ""',
  '',
].join('\n'))

const { __setFleetTransportForTest, handleFleetTool } = await import('./fleet-tools.mjs')
const ARGS = { machine: 'claude-cloud-a', name: 'worker', prompt: 'first task' }

function transport(ephemeral) {
  const calls = []
  __setFleetTransportForTest({
    ephemeral: async (operation, payload, options) => { calls.push({ operation, payload, options }); return ephemeral(options) },
    durable: async operation => { calls.push({ operation, durable: true }); throw new Error('a launch must not use the durable outbox') },
  })
  return calls
}

test('cloud_launch sends one ephemeral request and reports the launched agent', async () => {
  const calls = transport(async () => ({ ok: true, agent_id: 'fleet:abc', name: 'worker', session_url: 'https://claude.ai/code/session_x' }))
  const result = await handleFleetTool('cloud_launch', ARGS)
  assert.equal(result.isError, undefined)
  assert.match(result.content[0].text, /^Launched worker as fleet:abc in https:\/\/claude\.ai\/code\/session_x\./)
  assert.deepEqual(calls.map(call => [call.operation, call.payload]), [['cloud-launch', ARGS]])
})

test('an unanswered or dropped launch is an unknown outcome; a server category and an unsent request pass through', async () => {
  const cases = [
    [options => { throw options.makeDeadlineError() }, /^cloud_launch failed: unknown-outcome: no answer within 90s after the launch request; a session may have been created; not retried$/],
    [() => { throw new Error('closed during cloud-launch: reconnect') }, /^cloud_launch failed: unknown-outcome: the connection failed after the launch request was sent \(closed during cloud-launch: reconnect\); a session may have been created; not retried$/],
    [() => { throw new Error('refused: name "worker" is unavailable: x') }, /^cloud_launch failed: refused: name "worker" is unavailable: x$/],
    [() => { throw new Error('fleet WS request was not accepted before deadline after 90000ms (type=cloud-launch); the fleet websocket was disconnected when we gave up, so the request was never sent — a transport outage, not a slow server') }, /^cloud_launch failed: fleet WS request .* so the request was never sent/],
  ]
  for (const [fail, expected] of cases) {
    const calls = transport(fail)
    const result = await handleFleetTool('cloud_launch', ARGS)
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, expected)
    assert.equal(calls.length, 1, 'one attempt, never retried')
  }
})
