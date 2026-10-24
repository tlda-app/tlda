// The history walk must pause when the durable outbox is deep, not pour.
//
// The JSONL child is stop-and-wait: it sends one job-batch and blocks for the
// parent's job-ack before sending the next. The parent therefore paces the
// walk by delaying the ack -- no child change, and never a negative ack (which
// would fail the job and burn one of its three attempts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createJsonlIngestor } from './jsonl-ingestor.mjs'

function mockChild() {
  const child = new EventEmitter()
  child.sent = []
  child.connected = true
  child.killed = false
  child.send = msg => { child.sent.push(msg); return true }
  child.kill = () => { child.killed = true }
  return child
}

function ingestorHarness(t, { depthOf = () => 0, gate = {}, onHistorical = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-backpressure-'))
  // startJsonlIngester only checks the script exists; the fork itself is mocked.
  writeFileSync(join(dir, 'fleet-jsonl-ingester.mjs'), '// stub: fork is mocked\n')
  const child = mockChild()
  const buffered = []
  const logs = { warn: [], info: [], error: [] }
  const ingestor = createJsonlIngestor({
    configDir: join(dir, 'config'),
    cursorsFile: join(dir, 'config', 'cursors.json'),
    projectsDir: join(dir, 'projects'),
    daemonDir: dir,
    log: {
      warn: line => logs.warn.push(String(line)),
      info: line => logs.info.push(String(line)),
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
    bufferHistoricalActivity: (agentId, events) => {
      buffered.push({ agentId, events })
      onHistorical?.(agentId, events)
      return true
    },
    extractActivityEvents: () => [],
    machineId: 'test-box',
    envName: 'test',
    daemonKey: 'test-box:test',
    forkProcess: () => child,
    getOutboxDepth: depthOf,
    outboxBackpressurePauseAt: 3,
    outboxBackpressureResumeAt: 1,
    backpressurePollMs: 5,
    ...gate,
  })
  t.after(() => {
    try { ingestor.shutdown() } catch { /* mock child teardown is best-effort */ }
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, child, buffered, logs, ingestor }
}

async function waitFor(cond, { timeoutMs = 2000, label = 'condition' } = {}) {
  const start = Date.now()
  for (;;) {
    if (cond()) return
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

const acks = child => child.sent.filter(m => m?.type === 'job-ack')

function emitBatch(child, seq) {
  child.emit('message', {
    type: 'job-batch',
    jobId: 'muse-history:v1',
    seq,
    activities: [{ agentId: 'fleet:walk', events: [{ tool: 'Bash', arg: 'ls' }] }],
  })
}

test('the walk pauses above the depth threshold and resumes below it', async t => {
  const depth = { value: 10 }
  const { child, buffered, logs, ingestor } = ingestorHarness(t, { depthOf: () => depth.value })
  assert.equal(ingestor.startMuseHistoricalBackfill(), true)

  emitBatch(child, 1)
  await waitFor(() => buffered.length === 1, { label: 'batch buffering' })
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(acks(child).length, 0, 'no ack while the outbox is deep: the walk holds')
  assert.equal(logs.warn.length, 1)
  assert.match(logs.warn[0], /pausing muse-history:v1 backfill: daemon broker buffer depth 10 >= 3/)

  depth.value = 0
  await waitFor(() => acks(child).length === 1, { label: 'delayed ack' })
  assert.deepEqual(acks(child)[0], { type: 'job-ack', jobId: 'muse-history:v1', seq: 1, ok: true })
  assert.equal(logs.info.length, 1)
  assert.match(logs.info[0], /resuming muse-history:v1 backfill: daemon broker buffer depth 0 <= 1/)
})

test('batches ack promptly while the outbox is shallow', async t => {
  const { child, logs, ingestor } = ingestorHarness(t, { depthOf: () => 0 })
  assert.equal(ingestor.startMuseHistoricalBackfill(), true)

  emitBatch(child, 1)
  await waitFor(() => acks(child).length === 1, { label: 'prompt ack' })
  assert.deepEqual(acks(child)[0], { type: 'job-ack', jobId: 'muse-history:v1', seq: 1, ok: true })
  assert.equal(logs.warn.length, 0, 'no pause line when already below the line')
})

test('a failing depth probe fails open: the batch still acks', async t => {
  const { child, ingestor } = ingestorHarness(t, {
    depthOf: () => { throw new Error('probe down') },
  })
  assert.equal(ingestor.startMuseHistoricalBackfill(), true)

  emitBatch(child, 1)
  await waitFor(() => acks(child).length === 1, { label: 'fail-open ack' })
  assert.equal(acks(child)[0].ok, true)
})

test('search-only batches never wait for capacity', async t => {
  const depth = { value: 10 }
  const { child, ingestor } = ingestorHarness(t, { depthOf: () => depth.value })
  assert.equal(ingestor.startMuseHistoricalBackfill(), true)

  child.emit('message', {
    type: 'job-batch',
    jobId: 'muse-history:v1',
    seq: 1,
    entries: [{ agent_id: 'fleet:walk', text: 'hello world' }],
  })
  await waitFor(() => acks(child).length === 1, { label: 'search-batch ack' })
  assert.equal(acks(child)[0].ok, true, 'index entries travel direct, not via the outbox')
})
