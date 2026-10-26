// The /ws/fleet handlers that change an agent's row must broadcast that agent.
// They run inside unified-server's dispatcher, which a unit test cannot drive,
// so this reads each handler's block from the source: a bare broadcastState()
// pushes only the ephemeral maps and leaves open tabs on the old row.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const source = readFileSync(new URL('../unified-server.mjs', import.meta.url), 'utf8')

function handlerBlock(type) {
  const start = source.indexOf(`  if (type === '${type}') {`)
  assert.ok(start >= 0, `handler ${type} not found`)
  const next = source.indexOf('\n  if (type === ', start + 10)
  return source.slice(start, next < 0 ? undefined : next)
}

for (const [type, write] of [
  ['inbox-status', 'updateAgentMeta'],
  ['delivery-channel', 'updateAgentMeta'],
  ['rename', 'renameAgentFriendlyName'],
  ['label', 'mutateAgentLabels'],
  ['plan-mode-respond', 'updateAgentMeta'],
  ['plan-mode-toggle', 'updateAgentMeta'],
  ['plan-mode-prompt', 'updateAgentMeta'],
]) {
  test(`the ${type} handler broadcasts the agent it changed`, () => {
    const block = handlerBlock(type)
    assert.ok(block.includes(write), `${type} still writes the row through ${write}`)
    assert.doesNotMatch(block, /broadcastState\(\)/, `${type} must not broadcast without the agent`)
    assert.match(block, /broadcastState\([^)]/, `${type} broadcasts with the agent`)
  })
}

test('the death helper every death path uses broadcasts the dead agent', () => {
  const start = source.indexOf('async function markAgentDeadAndRetire(')
  assert.ok(start >= 0)
  const block = source.slice(start, source.indexOf('\n}\n', start))
  assert.ok(block.includes('fleetStore.markDead'))
  assert.match(block, /broadcastState\(agentId\)/)
})
