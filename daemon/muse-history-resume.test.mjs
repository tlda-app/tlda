// A daemon start does not walk Muse history it already walked. Each run here is
// a real ingestor with the real JSONL child, as a daemon start makes it: the
// first walk emits everything, a restart with nothing changed emits nothing,
// a file that grew emits only its new records, and a file replaced in place
// (same inode, other bytes) is walked again from the start.
import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createJsonlIngestor } from './jsonl-ingestor.mjs'

const binDir = join(import.meta.dirname, '..', 'bin')

function museRecord(id, payloadType, payload) {
  return JSON.stringify({ id, recorded_at: 1789273076102828, payload_type: payloadType, payload })
}

const marker = fleetId => museRecord(`${fleetId}-marker`, 'runtime.session', {
  kind: 'run',
  event: { kind: 'tool_result_batch_committed', results: [{ text: `TLDA_LOGIN_MARKER {"type":"tlda-login-marker","version":1,"fleet_id":"${fleetId}","harness_kind":"muse"}` }] },
})

// One completed Bash call: two records, one activity event.
const call = (prefix, i) => [
  museRecord(`${prefix}-commit-${i}`, 'runtime.session', {
    kind: 'run',
    event: { kind: 'assistant_tool_calls_committed', tool_calls: [{ call_id: `${prefix}-call-${i}`, name: 'bash', args: `{"command":"echo ${prefix} ${i}"}` }] },
  }),
  museRecord(`${prefix}-terminal-${i}`, 'tool_batch.effect.terminal', {
    record: { call_id: `${prefix}-call-${i}`, tool_name: 'bash', outcome: { kind: 'completed' } },
  }),
]

const lines = (fleetId, prefix, from, to) => {
  const out = from === 0 ? [marker(fleetId)] : []
  for (let i = from; i < to; i += 1) out.push(...call(prefix, i))
  return `${out.join('\n')}\n`
}

// One daemon start: walk, wait for completion, shut down. Returns the events
// handed to the outbox and the completion line.
async function daemonStart(home) {
  const historical = []
  const logs = { info: [], warn: [], error: [] }
  const ingestor = createJsonlIngestor({
    configDir: join(home, 'config'),
    cursorsFile: join(home, 'config', 'daemon-cursors.json'),
    projectsDir: join(home, 'projects'),
    daemonDir: binDir,
    log: {
      info: line => logs.info.push(String(line)),
      warn: line => logs.warn.push(String(line)),
      error: line => logs.error.push(String(line)),
    },
    sendMsg: () => true,
    sendMsgWithReply: async () => ({}),
    isConnected: () => true,
    isServerReady: () => true,
    getAgents: () => [],
    listSessions: async () => ({ sessions: [] }),
    selectAgentKind: () => null,
    harnessAdapters: { muse: { activity: {} } },
    permissionLedger: {},
    bufferActivity: () => true,
    bufferHistoricalActivity: (agentId, events) => { historical.push(...events.map(event => ({ agentId, ...event }))); return true },
    extractActivityEvents: () => [],
    machineId: 'test-box',
    envName: 'test',
    daemonKey: 'test-box:test',
    museSessionsRoot: join(home, 'muse', 'sessions'),
    museSessionIndexPath: join(home, 'muse', 'session-index.db'),
  })
  try {
    assert.equal(ingestor.startMuseHistoricalBackfill(), true)
    const deadline = Date.now() + 20_000
    let done
    while (!(done = logs.info.find(line => line.startsWith('Muse history backfill:')))) {
      const failed = logs.warn.find(line => line.includes('job failed'))
      if (failed) throw new Error(failed)
      if (Date.now() > deadline) throw new Error(`no completion within 20s; logs: ${JSON.stringify(logs)}`)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    return { historical, done }
  } finally {
    ingestor.shutdown()
  }
}

test('a restart walks only the Muse history that is new since the last walk', { timeout: 120_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'muse-history-resume-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const sessions = join(home, 'muse', 'sessions', '2026', '10', '26')
  const file = id => join(sessions, id, 'session.jsonl')
  const grows = file('01900000-0000-7000-8000-00000000000a')
  const replaced = file('01900000-0000-7000-8000-00000000000b')
  const steady = file('01900000-0000-7000-8000-00000000000c')
  const probe = file('01900000-0000-7000-8000-00000000000d')
  for (const path of [grows, replaced, steady, probe]) mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(grows, lines('fleet:grows', 'g', 0, 3))
  writeFileSync(replaced, lines('fleet:replaced', 'r', 0, 2))
  writeFileSync(steady, lines('fleet:steady', 's', 0, 4))
  writeFileSync(probe, `${museRecord('probe-1', 'runtime.user_intent.accepted', { refill_blocks: [{ kind: 'text', text: 'hello' }] })}\n`)

  const first = await daemonStart(home)
  assert.equal(first.historical.length, 3 + 2 + 4, first.done)
  assert.match(first.done, /walked=4 unchanged=0 /)

  const restart = await daemonStart(home)
  assert.deepEqual(restart.historical, [], 'nothing changed, so a restart emits no history')
  assert.match(restart.done, /walked=4 unchanged=4 ingested=0 activity_events=0 /)

  const replacedInode = statSync(replaced).ino
  appendFileSync(grows, lines('fleet:grows', 'g', 3, 5))
  // Rewritten in place, larger, different bytes from the first byte on: the
  // same inode must not pass for a file that grew.
  writeFileSync(replaced, lines('fleet:replaced', 'R', 0, 3))
  assert.equal(statSync(replaced).ino, replacedInode)

  const third = await daemonStart(home)
  const byAgent = agentId => third.historical.filter(event => event.agentId === agentId).map(event => event.arg)
  assert.deepEqual(byAgent('fleet:grows'), ['echo g 3', 'echo g 4'], 'a grown file emits only its new records')
  assert.deepEqual(byAgent('fleet:replaced'), ['echo R 0', 'echo R 1', 'echo R 2'], 'a replaced file is walked again in full')
  assert.deepEqual(byAgent('fleet:steady'), [], 'an unchanged file is not walked')
  assert.match(third.done, /walked=4 unchanged=2 ingested=2 activity_events=5 /)
})

test('without recorded progress, a restart walks all history again (the cost this removes)', { timeout: 60_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'muse-history-control-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const path = join(home, 'muse', 'sessions', '2026', '10', '26', '01900000-0000-7000-8000-00000000000e', 'session.jsonl')
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, lines('fleet:control', 'c', 0, 3))
  const first = await daemonStart(home)
  assert.equal(first.historical.length, 3)
  rmSync(join(home, 'config', 'daemon-muse-history.json'))
  const restart = await daemonStart(home)
  assert.equal(restart.historical.length, 3)
})

test('a file whose already-read bytes were rewritten past the first 4 KiB is walked again in full', { timeout: 60_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'muse-history-rewrite-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const path = join(home, 'muse', 'sessions', '2026', '10', '26', '01900000-0000-7000-8000-00000000000f', 'session.jsonl')
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, lines('fleet:rewrite', 'w', 0, 40))
  assert.ok(statSync(path).size > 3 * 4096, 'the rewrite below lands well past the first 4 KiB')
  const first = await daemonStart(home)
  assert.equal(first.historical.length, 40)

  // The last emitted call's command changes (same length), then two calls are
  // appended: the same inode, the same first 4 KiB, a larger file.
  const inode = statSync(path).ino
  writeFileSync(path, lines('fleet:rewrite', 'w', 0, 40).replace('echo w 39', 'echo W 39') + lines('fleet:rewrite', 'w', 40, 42))
  assert.equal(statSync(path).ino, inode)
  const second = await daemonStart(home)
  const args = second.historical.map(event => event.arg)
  assert.equal(args.length, 42, 'walked again from record 1')
  assert.equal(args[39], 'echo W 39')
})

test('a record half-written during a walk is emitted once, when it is complete', { timeout: 60_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'muse-history-partial-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const path = join(home, 'muse', 'sessions', '2026', '10', '26', '01900000-0000-7000-8000-000000000010', 'session.jsonl')
  mkdirSync(join(path, '..'), { recursive: true })
  const whole = lines('fleet:partial', 'p', 0, 3)
  const cut = whole.lastIndexOf('{') + 20
  writeFileSync(path, whole.slice(0, cut))
  const first = await daemonStart(home)
  assert.deepEqual(first.historical.map(event => event.arg), ['echo p 0', 'echo p 1'])
  appendFileSync(path, whole.slice(cut))
  const second = await daemonStart(home)
  assert.deepEqual(second.historical.map(event => event.arg), ['echo p 2'])
})
