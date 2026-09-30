// A recorded death that never reaches browsers leaves a ghost row: the client
// keeps rendering the stale status forever (2026-09-30: two "resurrect-survivall"
// status lines — one thinking, one hibernating — from a live agent plus a
// failed-mint shell the server had marked dead). broadcastState() with no arg
// queues no agent ids, so no agents-delta ever carries the death; every path
// that writes a death must pass the id, the way the HTTP kill-session path
// already does.
//
// Each test below fails against the code as it stood before the repair. Run with:
//   node --test bin/death-delta-broadcast-test.mjs

import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const serverSource = readFileSync(join(here, '..', 'server', 'unified-server.mjs'), 'utf8')

function sliceBetween(startMarker, endMarker) {
  const start = serverSource.indexOf(startMarker)
  assert.ok(start >= 0, `start marker not found: ${startMarker}`)
  const end = serverSource.indexOf(endMarker, start + startMarker.length)
  assert.ok(end > start, `end marker not found: ${endMarker}`)
  return serverSource.slice(start, end)
}

function assertDeathBroadcastsId(name, block) {
  assert.doesNotMatch(
    block,
    /broadcastState\(\s*\)/,
    `${name} calls broadcastState() with no id — the death never ships in an agents-delta`,
  )
  assert.match(
    block,
    /broadcastState\((agentId|agent\.id|\[agent_id\])\)/,
    `${name} must pass the dead agent's id to broadcastState`,
  )
}

test('failServerMintShell broadcasts the dead shell id', () => {
  const start = serverSource.indexOf('async function failServerMintShell')
  assert.ok(start >= 0, 'failServerMintShell not found')
  const end = serverSource.indexOf('\n}\n', start)
  assert.ok(end > start, 'failServerMintShell end not found')
  assertDeathBroadcastsId('failServerMintShell', serverSource.slice(start, end))
})

test('ws mark-dead broadcasts the dead agent id', () => {
  const block = sliceBetween("if (type === 'mark-dead')", "if (type === 'fleet-roster-truth')")
  assertDeathBroadcastsId('ws mark-dead', block)
})

test('ws kill-session broadcasts the killed agent id', () => {
  const block = sliceBetween('// ---- kill-session ----', "// ---- hibernate-session ----")
  assertDeathBroadcastsId('ws kill-session', block)
})
