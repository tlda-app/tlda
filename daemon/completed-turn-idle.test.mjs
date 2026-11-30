import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createAgentStatus as currentAgentStatus } from './agent-status.mjs'
import { createEvidenceAdmission } from './agent-evidence.mjs'
import { harnessFactsToEnvelope, extractCodexStatusFacts as currentCodexStatusFacts } from '../agent-runtime/codex-activity.mjs'
import { createClaudeStatusState, extractClaudeStatusFacts as currentClaudeStatusFacts } from '../agent-runtime/claude-status.mjs'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { agyActivityTick, agyIdleEvidence } from '../agent-runtime/agy-activity.mjs'

let extractClaudeStatusFacts = currentClaudeStatusFacts
if (process.env.COMPLETION_IDLE_CLAUDE_REF) {
  const source = execFileSync('git', ['show', `${process.env.COMPLETION_IDLE_CLAUDE_REF}:agent-runtime/claude-status.mjs`], { encoding: 'utf8' })
  ;({ extractClaudeStatusFacts } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64')))
}

let extractCodexStatusFacts = currentCodexStatusFacts
if (process.env.COMPLETION_IDLE_CODEX_REF) {
  const url = new URL('../agent-runtime/codex-activity.mjs', import.meta.url)
  const source = execFileSync('git', ['show', `${process.env.COMPLETION_IDLE_CODEX_REF}:agent-runtime/codex-activity.mjs`], { encoding: 'utf8' })
    .replace(/from '([.][^']+)'/g, (_m, rel) => `from '${new URL(rel, url).href}'`)
  ;({ extractCodexStatusFacts } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64')))
}

let createAgentStatus = currentAgentStatus
if (process.env.COMPLETION_IDLE_BASELINE_REF) {
  const url = new URL('./agent-status.mjs', import.meta.url)
  const source = execFileSync('git', ['show', `${process.env.COMPLETION_IDLE_BASELINE_REF}:daemon/agent-status.mjs`], { encoding: 'utf8' })
    .replace(/from '([.][^']+)'/g, (_m, rel) => `from '${new URL(rel, url).href}'`)
  ;({ createAgentStatus } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64')))
}

const conversations = {
  claude: 'A retained completed conversation.\n❯\n⏵⏵ bypass permissions on (shift+tab to cycle)',
  codex: 'A retained completed conversation.\n›\nGPT-6.1-Sol high · /example/work · Task',
}
function harness(kind = 'codex') {
  let time = 1_000_000, key = 0, pane = conversations[kind], fail = false, during = null
  let proof = { held: false, binding: 'watch-a\0session-a' }
  const agents = [{ id: 'fleet:a', tmux_session: 'fleet-a', session_id: 'session-a' }]
  const status = createAgentStatus({
    getAgents: () => agents, getAdmit: () => admit, harnessForAgent: () => ({ kind }),
    getTranscriptEvidence: () => proof, isConnected: () => true, statusScanMs: 3000,
    now: () => time, sendMsg() {}, capturePane: async () => {
      during?.()
      if (fail) throw new Error('capture unavailable')
      return { stdout: pane }
    },
  })
  const admit = createEvidenceAdmission({ activity: status, now: () => time })
  const edge = (facts, recordKey = key++) => admit({ ...harnessFactsToEnvelope({ ts: new Date(time).toISOString(), ...facts }, 'fleet:a'),
    transcriptBinding: 'watch-a\0session-a', recordKey })
  return { status, agents, edge, timestamp: () => new Date(time).toISOString(),
    start: () => edge({ turn: 'open', turnId: 'turn-a' }),
    complete: () => edge({ turn: 'close', turnId: 'turn-a' }),
    advance: ms => { time += ms }, pane: text => { pane = text }, fail: () => { fail = true },
    advanceTo: timestamp => { time = Math.max(time, Date.parse(timestamp)) },
    during: fn => { during = fn }, proof: value => { proof = value },
    inspect: () => status.inspectIdle('fleet:a', 1200, 'fleet-a'),
  }
}

test('native Claude ordinal order retains the earlier-stamped fresh open after watch catch-up', async () => {
  // Native record order and times, with prose/tool payloads omitted. The watch
  // has drained startup history before this fresh input. API metadata was
  // appended first even though the input carries an earlier source timestamp.
  const sessionId = 'bfd23de7-1dea-4467-ace7-4856b648bbdc'
  const records = [
    [136, { type: 'queue-operation', timestamp: '2026-10-26T00:55:53.265Z', operation: 'enqueue' }],
    [137, { type: 'queue-operation', timestamp: '2026-10-26T00:55:53.379Z', operation: 'dequeue' }],
    [138, { type: 'api-request-blob', message: { content: [{ type: 'text' }] } }],
    [139, { type: 'api-request', timestamp: '2026-10-26T00:55:54.823Z' }],
    [140, { type: 'user', timestamp: '2026-10-26T00:55:53.526Z', uuid: 'b42180d9-bcd6-4542-87b3-1a5ac54ee2c1', parentUuid: '81f3d134-dd09-461c-8ef2-be3fcfbcf1b6', message: { content: 'input' } }],
    [141, { type: 'assistant', timestamp: '2026-10-26T00:55:56.705Z', uuid: 'bb8b59ce-0d4f-4195-9073-26271ddea2e1', parentUuid: 'b42180d9-bcd6-4542-87b3-1a5ac54ee2c1', message: { stop_reason: 'tool_use', content: [{ type: 'thinking' }] } }],
    [142, { type: 'assistant', timestamp: '2026-10-26T00:55:56.713Z', uuid: '4f57cfb1-9726-4db1-aba1-a162def9aa71', parentUuid: 'bb8b59ce-0d4f-4195-9073-26271ddea2e1', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'toolu_01NurJyGd8hd9FvMpg2Gejz7' }] } }],
    [143, { type: 'api-request-blob', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_01NurJyGd8hd9FvMpg2Gejz7' }] } }],
    [144, { type: 'api-request-blob', message: { content: [{ type: 'text' }] } }],
    [145, { type: 'api-request', timestamp: '2026-10-26T00:56:01.555Z' }],
    [146, { type: 'attachment', timestamp: '2026-10-26T00:56:00.820Z', uuid: 'bd72bb14-e519-4134-9256-90bddc928e30', parentUuid: '4f57cfb1-9726-4db1-aba1-a162def9aa71' }],
    [147, { type: 'user', timestamp: '2026-10-26T00:56:01.497Z', uuid: '8b9214af-c927-4427-9849-a85c93eb9645', parentUuid: '4f57cfb1-9726-4db1-aba1-a162def9aa71', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_01NurJyGd8hd9FvMpg2Gejz7' }] } }],
    [148, { type: 'attachment', timestamp: '2026-10-26T00:56:01.516Z', uuid: 'd9aefc5b-cc0a-4048-a940-9bc772eb021b', parentUuid: '8b9214af-c927-4427-9849-a85c93eb9645' }],
    [149, { type: 'assistant', timestamp: '2026-10-26T00:56:03.193Z', uuid: 'a415d567-22ee-442d-a2d6-8c4da317ce7e', parentUuid: 'd9aefc5b-cc0a-4048-a940-9bc772eb021b', message: { stop_reason: 'end_turn', content: [{ type: 'text' }] } }],
    ...['last-prompt', 'ai-title', 'mode', 'permission-mode', 'atis-latch'].map((type, i) => [150 + i, { type }]),
    [155, { type: 'attachment', timestamp: '2026-10-26T00:56:06.887Z', uuid: '31f4f9ca-21bc-4367-9b4f-676ca7b3754f', parentUuid: 'a415d567-22ee-442d-a2d6-8c4da317ce7e' }],
    [156, { type: 'system', subtype: 'stop_hook_summary', timestamp: '2026-10-26T00:56:06.902Z', uuid: '61b1bc7f-637b-411e-80cc-5586d6644bed', parentUuid: '31f4f9ca-21bc-4367-9b4f-676ca7b3754f', hookErrors: [], preventedContinuation: false, stopReason: '' }],
    [157, { type: 'system', subtype: 'turn_duration', timestamp: '2026-10-26T00:56:06.917Z', uuid: '8ab8a63d-e497-48dd-abb4-08f280fc72b1', parentUuid: '61b1bc7f-637b-411e-80cc-5586d6644bed' }],
  ]
  const h = harness('claude'), state = createClaudeStatusState()
  for (const [key, record] of records) {
    if (record.timestamp) h.advanceTo(record.timestamp)
    const facts = extractClaudeStatusFacts({ sessionId, isSidechain: false, ...record }, state, sessionId)
    if (facts) h.edge(facts, key)
  }
  h.advanceTo('2026-10-26T01:00:32.101Z')
  const observed = await h.inspect()
  assert.equal(observed.reason, 'local-idle-threshold')
  assert.equal(observed.idleSinceMs, Date.parse('2026-10-26T00:56:06.917Z'))
  h.advanceTo('2026-10-26T01:16:06.916Z')
  assert.equal((await h.inspect()).held, true)
  h.advance(1)
  assert.equal((await h.inspect()).held, false)
})

test('increasing transcript ordinals do not move work or idle clocks backwards', async () => {
  const h = harness()
  h.edge({ work: true }, 10)
  h.edge({ turn: 'open', turnId: 'turn-a', ts: new Date(999_000).toISOString() }, 11)
  h.edge({ turn: 'close', turnId: 'turn-a', ts: new Date(998_000).toISOString() }, 12)
  const early = await h.inspect()
  assert.equal(early.reason, 'local-idle-threshold')
  assert.equal(early.lastWorkAtMs, 1_000_000)
  assert.equal(early.idleSinceMs, 1_000_000)
  h.advance(1_199_999)
  assert.equal((await h.inspect()).held, true)
  h.advance(1)
  assert.equal((await h.inspect()).held, false)
})

test('a duplicate or older ordinal cannot complete a newer turn even with a newer timestamp', async () => {
  const h = harness()
  h.edge({ turn: 'open', turnId: 'turn-a' }, 20)
  h.edge({ turn: 'open', turnId: 'turn-b' }, 21)
  h.advance(1000)
  h.edge({ turn: 'close', turnId: 'turn-b' }, 21)
  h.edge({ turn: 'close', turnId: 'turn-b' }, 19)
  h.advance(25 * 60_000)
  assert.equal((await h.inspect()).reason, 'harness-turn-open')
})

test('malformed Codex function_call then completion stays held until a fresh turn', async () => {
  const h = harness()
  const read = (type, payload) => h.edge(extractCodexStatusFacts({ timestamp: h.timestamp(), type, payload }))
  read('event_msg', { type: 'task_started', turn_id: 'turn-a' })
  read('response_item', { type: 'function_call', name: 'exec_command' })
  read('event_msg', { type: 'task_complete', turn_id: 'turn-a' })
  h.advance(25 * 60_000)
  assert.equal((await h.inspect()).held, true)
  read('response_item', { type: 'reasoning' })
  read('event_msg', { type: 'task_complete', turn_id: 'turn-a' })
  h.advance(25 * 60_000)
  assert.equal((await h.inspect()).held, true)
  read('event_msg', { type: 'task_started', turn_id: 'turn-b' })
  read('event_msg', { type: 'task_complete', turn_id: 'turn-b' })
  h.advance(20 * 60_000)
  assert.equal((await h.inspect()).held, false)
})

test('Claude tool_use without an id then completion stays held until a fresh turn', async () => {
  const h = harness('claude'), state = createClaudeStatusState()
  const read = record => {
    const facts = extractClaudeStatusFacts({ timestamp: h.timestamp(), sessionId: 'session-a', ...record }, state, 'session-a')
    if (facts) h.edge(facts)
  }
  const start = uuid => read({ type: 'user', uuid, message: { content: 'work' } })
  const end = (uuid, parentUuid) => read({ type: 'assistant', uuid, parentUuid,
    message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'finished' }] } })
  const duration = (uuid, parentUuid) => read({ type: 'system', subtype: 'turn_duration', uuid, parentUuid })
  start('turn-a')
  read({ type: 'assistant', uuid: 'tool', parentUuid: 'turn-a',
    message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Bash' }] } })
  end('answer-a', 'tool'); duration('duration-a', 'answer-a')
  h.advance(25 * 60_000)
  assert.equal((await h.inspect()).held, true)
  start('turn-b'); end('answer-b', 'turn-b'); duration('duration-b', 'answer-b')
  h.advance(20 * 60_000)
  assert.equal((await h.inspect()).held, false)
})

test('UUID-less Claude assistant then duration stays held until a fresh turn', async () => {
  const h = harness('claude'), state = createClaudeStatusState()
  const read = record => {
    const facts = extractClaudeStatusFacts({ timestamp: h.timestamp(), sessionId: 'session-a', ...record }, state, 'session-a')
    if (facts) h.edge(facts)
  }
  const start = uuid => read({ type: 'user', uuid, message: { content: 'work' } })
  start('turn-a')
  read({ type: 'assistant', parentUuid: 'turn-a', message: { stop_reason: 'end_turn', content: [] } })
  read({ type: 'system', subtype: 'turn_duration', uuid: 'duration-a', parentUuid: 'turn-a' })
  h.advance(25 * 60_000)
  assert.equal((await h.inspect()).held, true)
  start('turn-b')
  read({ type: 'assistant', uuid: 'answer-b', parentUuid: 'turn-b', message: { stop_reason: 'end_turn', content: [] } })
  read({ type: 'system', subtype: 'turn_duration', uuid: 'duration-b', parentUuid: 'answer-b' })
  h.advance(20 * 60_000)
  assert.equal((await h.inspect()).held, false)
})

for (const kind of ['claude', 'codex']) {
  test(`completed ${kind} conversation qualifies after the unchanged 20-minute interval`, async () => {
    const h = harness(kind); h.start(); h.complete()
    h.advance(1_199_000); assert.equal((await h.inspect()).held, true)
    h.advance(1000); assert.equal((await h.inspect()).held, false)
  })
}

test('no completion, newer turns, pending tools and pending input cannot qualify', async () => {
  for (const work of ['open-turn', 'new-turn', 'tool', 'input']) {
    const h = harness(); h.start()
    if (work === 'new-turn') h.edge({ turn: 'open', turnId: 'turn-b' })
    if (work === 'tool') h.edge({ tool: 'open', toolName: 'Bash', callId: 'call-a' })
    if (work === 'input') h.edge({ work: true, pendingInput: true })
    if (work !== 'open-turn') h.complete()
    h.advance(25 * 60_000)
    assert.equal((await h.inspect()).held, true, work)
  }
})

test('fresh work racing the pane scan vetoes a completed turn', async () => {
  const h = harness(); h.start(); h.complete(); h.advance(25 * 60_000)
  h.during(() => { h.advance(1); h.edge({ turn: 'open', turnId: 'new-turn' }) })
  assert.equal((await h.inspect()).held, true)
})

test('failed capture, dialog and real queued composer text invalidate completion', async () => {
  for (const state of ['capture', 'dialog', 'queued']) {
    const h = harness('claude'); h.start(); h.complete(); h.advance(25 * 60_000)
    if (state === 'capture') h.fail()
    if (state === 'dialog') h.pane('Allow access to this file?\n❯\n⏵⏵ bypass permissions on (shift+tab to cycle)')
    if (state === 'queued') h.pane('retained output\n❯ real pending input\n⏵⏵ bypass permissions on (shift+tab to cycle)')
    assert.equal((await h.inspect()).held, true, state)
  }
})

test('tail lag, a changed watch, quota uncertainty and restart reset require fresh evidence', async () => {
  for (const state of ['lag', 'watch', 'quota', 'restart']) {
    const h = harness(); h.start(); h.complete(); h.advance(25 * 60_000)
    if (state === 'lag') h.proof({ held: true, reason: 'transcript-not-caught-up' })
    if (state === 'watch') h.proof({ held: false, binding: 'watch-b\0session-a' })
    if (state === 'quota') h.edge({ turn: 'unknown' })
    if (state === 'restart') h.status.invalidateIdle()
    assert.equal((await h.inspect()).held, true, state)
    h.proof({ held: false, binding: 'watch-a\0session-a' })
    h.advance(25 * 60_000)
    assert.equal((await h.inspect()).held, true, `old completion returned after ${state}`)
  }
})

// --- agy (Gemini) ------------------------------------------------------
//
// agy writes turns to sqlite instead of JSONL, so its completion evidence
// comes from agyActivityTick rather than the JSONL ingestor. These cases run
// the real store, the real protobuf reader and the real status machine: a
// temporary conversation database, the actual tick, the actual admission, and
// the actual automatic-hibernation decision.

const AGY_IDLE_PANE = [
  'A retained completed conversation.',
  '●  Called 1 MCP tool (tlda/inbox)',
  '────────────────────',
  '>',
  '────────────────────',
  '? for shortcuts                                 Gemini 4 Argon · medium',
].join('\n')

// Minimal protobuf writer, enough to build the step payloads the reader in
// agent-runtime/agy-activity.mjs looks for. Keeping it here means the tests
// exercise that reader rather than a second copy of its assumptions.
function varint(value) {
  const out = []
  let v = BigInt(value)
  do { let b = Number(v & 0x7fn); v >>= 7n; if (v) b |= 0x80; out.push(b) } while (v)
  return Buffer.from(out)
}
function field(number, body) {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8')
  return Buffer.concat([varint((number << 3) | 2), varint(bytes.length), bytes])
}
function varintField(number, value) {
  return Buffer.concat([varint((number << 3) | 0), varint(value)])
}
function stamp(atMs) {
  return field(5, field(1, Buffer.concat([
    varintField(1, Math.floor(atMs / 1000)),
    varintField(2, (atMs % 1000) * 1e6),
  ])))
}
// agy settles a finished row at status 3 and streams an unfinished one at a
// lower status, so every builder takes the status it should carry.
function userStep(idx, atMs, text = 'please do the thing', status = 3) {
  return { idx, step_type: 14, status, payload: Buffer.concat([stamp(atMs), field(19, field(2, text))]) }
}
// A system notice. Only its timestamp matters here: it opens a turn exactly
// as a user step does.
function noticeStep(idx, atMs, status = 3) {
  return { idx, step_type: 101, status, payload: stamp(atMs) }
}
function toolStep(idx, atMs, name = 'read_file', status = 3) {
  return { idx, step_type: 132, status, payload: Buffer.concat([stamp(atMs),
    field(5, field(4, Buffer.concat([field(1, 'call_1'), field(2, name), field(3, '{}')])))]) }
}
// 20.1 is prose; 20.7 is a tool-call request. Prose with no request ends the turn.
function assistantStep(idx, atMs, { prose = null, requestsTool = false, status = 3 } = {}) {
  const parts = []
  if (prose) parts.push(field(1, prose))
  if (requestsTool) parts.push(field(7, Buffer.concat([field(1, 'call_1'), field(2, 'read_file')])))
  return { idx, step_type: 15, status, payload: Buffer.concat([stamp(atMs), field(20, Buffer.concat(parts))]) }
}

async function agyHarness({ seed = [] } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), 'agy-idle-'))
  mkdirSync(path.join(home, '.gemini/antigravity-cli/conversations'), { recursive: true })
  const dbPath = path.join(home, '.gemini/antigravity-cli/conversations/conv-a.db')
  const store = new Database(dbPath)
  store.exec('CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, step_payload blob)')
  const insert = store.prepare(`INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)
    ON CONFLICT(idx) DO UPDATE SET step_type = excluded.step_type, status = excluded.status, step_payload = excluded.step_payload`)

  let time = 1_000_000, pane = AGY_IDLE_PANE
  const agents = [{ id: 'fleet:a', tmux_session: 'fleet-a', session_id: 'conv-a',
    cwd: '/example/work', metadata: { kind: 'agy' }, runtimeKind: 'agy' }]
  const lastSeen = new Map()
  const status = createAgentStatus({
    getAgents: () => agents, getAdmit: () => admit, harnessForAgent: () => ({ kind: 'agy' }),
    getTranscriptEvidence: id => agyIdleEvidence(agents.find(a => a.id === id), { lastSeen, home }),
    isConnected: () => true, statusScanMs: 3000, now: () => time, sendMsg() {},
    capturePane: async () => ({ stdout: pane }),
  })
  const admit = createEvidenceAdmission({ activity: status, now: () => time })
  const tick = () => agyActivityTick(agents, { bufferActivity() {}, submitStatus: admit,
    lastSeen, log: { warn() {} }, home })

  // Anything seeded is already in the store when the daemon starts, which is
  // what a restart leaves behind. First sight only moves the cursor: old turns
  // must not move today's verdict, so it emits no status for them.
  for (const step of seed) insert.run(step.idx, step.step_type, step.status, step.payload)
  await tick()
  return {
    status, lastSeen, agents,
    write: steps => { for (const s of steps) insert.run(s.idx, s.step_type, s.status, s.payload) },
    tick, advance: ms => { time += ms }, pane: text => { pane = text },
    now: () => time, home,
    inspect: () => status.inspectIdle('fleet:a', 1200, 'fleet-a'),
    cleanup: () => { store.close(); rmSync(home, { recursive: true, force: true }) },
  }
}

// An API-error row (step_type 17): how a turn that died on an API error
// (RESOURCE_EXHAUSTED 429 in the measured corpus) ends its conversation.
function errorStep(idx, atMs, status = 3) {
  return { idx, step_type: 17, status, payload: stamp(atMs) }
}

// One ordinary turn: prompt, tool call, tool-driven reply, final prose.
function agyTurn(startMs, { finish = true } = {}) {
  const steps = [
    userStep(0, startMs),
    assistantStep(1, startMs + 100, { requestsTool: true }),
    toolStep(2, startMs + 200),
    assistantStep(3, startMs + 300, { prose: 'reading that file now', requestsTool: true }),
  ]
  if (finish) steps.push(assistantStep(4, startMs + 400, { prose: 'Done. The file says 42.' }))
  return steps
}

test('an agy turn that ends in prose releases an idle agent', async () => {
  const h = await agyHarness()
  try {
    h.write(agyTurn(h.now()))
    await h.tick()
    h.advance(25 * 60_000)
    const verdict = await h.inspect()
    assert.equal(verdict.held, false, verdict.reason)
    assert.equal(verdict.reason, 'local-idle-confirmed')
  } finally { h.cleanup() }
})

test('an agy turn still waiting on its final prose holds', async () => {
  const h = await agyHarness()
  try {
    h.write(agyTurn(h.now(), { finish: false }))
    await h.tick()
    h.advance(25 * 60_000)
    assert.equal((await h.inspect()).reason, 'harness-turn-open')
  } finally { h.cleanup() }
})

test('agy prose accompanied by a tool request is mid-turn, not a completion', async () => {
  const h = await agyHarness()
  try {
    // The last model output wrote prose AND asked for another tool. That is
    // the step the whole rule turns on: writing something is not finishing.
    h.write([userStep(0, h.now()), assistantStep(1, h.now() + 100, { prose: 'checking', requestsTool: true })])
    await h.tick()
    h.advance(25 * 60_000)
    assert.equal((await h.inspect()).reason, 'harness-turn-open')
  } finally { h.cleanup() }
})

test('an agy completion holds while the tick is behind the conversation', async () => {
  const h = await agyHarness()
  try {
    h.write(agyTurn(h.now()))
    await h.tick()
    h.advance(25 * 60_000)
    assert.equal((await h.inspect()).held, false)
    // A later step lands and the tick has not read it yet.
    h.write([userStep(5, h.now())])
    assert.equal((await h.inspect()).reason, 'agy-conversation-not-caught-up')
  } finally { h.cleanup() }
})

test('a live or occupied agy pane vetoes a recorded completion', async () => {
  for (const [state, pane] of [
    ['live turn', AGY_IDLE_PANE.replace('? for shortcuts', 'esc to cancel')],
    ['approval', 'Run this command?\n> 1. Yes, run it\n────\n>\n────\n? for shortcuts    Gemini 4 Argon · medium'],
    ['queued input', AGY_IDLE_PANE.replace('\n>\n', '\n> real pending input\n')],
  ]) {
    const h = await agyHarness()
    try {
      h.write(agyTurn(h.now()))
      await h.tick()
      h.advance(25 * 60_000)
      h.pane(pane)
      assert.equal((await h.inspect()).held, true, state)
    } finally { h.cleanup() }
  }
})

test('agy completion needs its own conversation binding', async () => {
  const h = await agyHarness()
  try {
    h.write(agyTurn(h.now()))
    await h.tick()
    h.advance(25 * 60_000)
    assert.equal((await h.inspect()).held, false)
    // Forgotten idle facts (what a daemon restart leaves) are restored from
    // the store's completed turn, measured from when that turn ended: Skip,
    // 2026-11-10, "Todd is supposed to do fucking hibernation", and starting
    // the clock at the first reading after every restart meant none happened.
    h.status.invalidateIdle()
    const restored = await h.inspect()
    assert.equal(restored.held, false, JSON.stringify(restored))
    assert.ok(restored.idleSeconds >= 24 * 60, JSON.stringify(restored))
    // The agent is rebound to a conversation this completion did not come from.
    h.agents[0].session_id = 'conv-b'
    h.status.invalidateIdle()
    assert.equal((await h.inspect()).held, true)
  } finally { h.cleanup() }
})

test('a system notice after an agy completion reopens the turn', async () => {
  // pic-route-reviewer's counterexample, 9990469: in six settled conversations
  // a completing assistant row is followed by a type-101 notice and then by
  // further assistant and tool work, 11 to 88 rows of it, before the next user
  // row. Measured over the same corpus, work resumes 0 seconds after such a
  // notice, so the notice is a turn opener and not punctuation. Releasing the
  // agent on the completion before it would kill live work.
  const h = await agyHarness()
  try {
    const start = h.now()
    h.write([...agyTurn(start), noticeStep(5, start + 500)])
    await h.tick()
    h.advance(25 * 60_000)
    assert.equal((await h.inspect()).reason, 'harness-turn-open', 'the notice must reopen the turn')

    // The work the notice brought on, then its own completion.
    h.write([
      assistantStep(6, h.now() + 100, { requestsTool: true }),
      toolStep(7, h.now() + 200),
      assistantStep(8, h.now() + 300, { prose: 'Done with the follow-up.' }),
    ])
    await h.tick()
    h.advance(25 * 60_000)
    const verdict = await h.inspect()
    assert.equal(verdict.held, false, verdict.reason)
  } finally { h.cleanup() }
})

test('agy work arriving after a completion in the same batch still holds', async () => {
  // The whole sequence lands between two ticks, so the completion and the work
  // that supersedes it are admitted back to back.
  const h = await agyHarness()
  try {
    const start = h.now()
    h.write([
      ...agyTurn(start),
      noticeStep(5, start + 500),
      assistantStep(6, start + 600, { requestsTool: true }),
      toolStep(7, start + 700),
    ])
    await h.tick()
    h.advance(25 * 60_000)
    assert.equal((await h.inspect()).held, true)
  } finally { h.cleanup() }
})

test('a half-written agy row that already shows prose cannot complete a turn', async () => {
  // The failure pic-route-reviewer asked for, 9989636. agy streams a step into
  // its row: an assistant row appears at status 8 with a few hundred bytes and
  // grows to several kilobytes before settling at status 3. Caught in the
  // middle it can show prose and no tool request, which is the exact shape of
  // a finished turn. Measured on a live turn 2026-10-30, no row ever changed
  // again once it reached status 3, so status 3 is the finality to require.
  //
  // The row settles seconds after it appears, as it does in life, and only
  // then does the agent go quiet.
  const h = await agyHarness()
  try {
    const start = h.now()
    h.write([userStep(0, start), assistantStep(1, start + 100, { prose: 'Looking at that now', status: 8 })])
    await h.tick()
    // Two gates refuse this, and the evidence gate answers first: the store
    // itself is mid-write, so no completion from it can be trusted yet.
    assert.equal((await h.inspect()).reason, 'agy-conversation-step-in-flight',
      'a streaming row must not release the agent')

    // The same row settles, and what it actually wanted was another tool.
    h.advance(2000)
    h.write([assistantStep(1, h.now(), { prose: 'Looking at that now', requestsTool: true })])
    await h.tick()
    assert.equal((await h.inspect()).reason, 'harness-turn-open', 'the settled row is mid-turn, not a completion')

    h.advance(2000)
    h.write([toolStep(2, h.now()), assistantStep(3, h.now() + 100, { prose: 'Done. It says 42.' })])
    await h.tick()
    h.advance(25 * 60_000)
    const verdict = await h.inspect()
    assert.equal(verdict.held, false, verdict.reason)
  } finally { h.cleanup() }
})

test('the agy cursor does not advance past a row that is still being written', async () => {
  // Consuming an in-flight row would move the cursor past content that has not
  // arrived, and the completion that eventually lands in it would never be
  // seen. The tick must stop short and read it again.
  const h = await agyHarness()
  try {
    const start = h.now()
    h.write([userStep(0, start), assistantStep(1, start + 100, { prose: 'half of a sentence', status: 8 })])
    await h.tick()
    assert.equal(h.lastSeen.get('fleet:a'), 0, 'the cursor must stop before the in-flight row')

    h.advance(2000)
    h.write([assistantStep(1, h.now(), { prose: 'Done. It says 42.' })])
    await h.tick()
    assert.equal(h.lastSeen.get('fleet:a'), 1)
    h.advance(25 * 60_000)
    const verdict = await h.inspect()
    assert.equal(verdict.held, false, verdict.reason)
  } finally { h.cleanup() }
})

test('agy idle evidence holds while the newest row is still being written', async () => {
  const h = await agyHarness()
  try {
    const start = h.now()
    h.write(agyTurn(start))
    await h.tick()
    h.advance(25 * 60_000)
    assert.equal((await h.inspect()).held, false)
    h.write([assistantStep(5, h.now(), { prose: 'starting the next', status: 8 })])
    assert.equal((await h.inspect()).reason, 'agy-conversation-step-in-flight')
  } finally { h.cleanup() }
})

test('a cancelled or failed agy tool row does not park the reader in front of it', async () => {
  // pic-route-reviewer, 9990857: settling is not succeeding. Across the settled
  // corpus only statuses 3, 6 and 7 survive, and 55 of 61 status-6 rows and all
  // 29 status-7 rows sit mid-conversation with work continuing after them.
  // Treating every non-3 row as still being written would stop the cursor at a
  // cancelled tool call forever and that agent could never be released.
  for (const settledButNotDone of [6, 7]) {
    const h = await agyHarness()
    try {
      const start = h.now()
      h.write([
        userStep(0, start),
        assistantStep(1, start + 100, { requestsTool: true }),
        toolStep(2, start + 200, 'read_file', settledButNotDone),
        assistantStep(3, start + 300, { requestsTool: true }),
        toolStep(4, start + 400),
        assistantStep(5, start + 500, { prose: 'That one failed; the second worked. It says 42.' }),
      ])
      await h.tick()
      assert.equal(h.lastSeen.get('fleet:a'), 5, `status ${settledButNotDone} must not stop the cursor`)
      h.advance(25 * 60_000)
      const verdict = await h.inspect()
      assert.equal(verdict.held, false, `${settledButNotDone}: ${verdict.reason}`)
    } finally { h.cleanup() }
  }
})

// --- a turn that completed before this daemon started -------------------
//
// A restart loses the recorded completion, and nothing replays one. These
// cover the present-tense answer that replaces it: the reader is caught up
// and the store, as it stands, ends on a completed turn.

test('an agent given new work is NOT released, and this fails without the pane veto', async () => {
  // The headline control, rebuilt. The first version checked only the first
  // observation, so every case held on its idle clock rather than on the
  // protection, and deleting the protection left it green (pic-route-reviewer,
  // 9997095). This one establishes an eligible baseline FIRST — idle
  // confirmed, interval crossed — and only then presents the pane that must
  // refuse. Queued input is the case that isolates the veto: it is not
  // classified as thinking, so nothing else can hold it.
  const h = await agyHarness({ seed: agyTurn(1_000_000) })
  try {
    await h.tick()
    assert.equal((await h.inspect()).reason, 'local-idle-threshold')
    h.advance(25 * 60_000)
    assert.equal((await h.inspect()).held, false, 'eligible before the pane changes')

    h.pane(AGY_IDLE_PANE.replace('\n>\n', '\n> a question typed and not yet sent\n'))
    h.advance(25 * 60_000)
    assert.equal((await h.inspect()).held, true, 'work waiting in the composer must refuse release')
  } finally { h.cleanup() }
})

test('a live turn and an approval prompt also refuse, across a full interval', async () => {
  // These hold on their own classification as well as the veto, so they are
  // not counterfactual-sensitive the way the queued-input case is. They are
  // here because they are the shapes a working agent actually presents.
  for (const [state, pane] of [
    ['live turn', AGY_IDLE_PANE.replace('? for shortcuts', 'esc to cancel')],
    ['approval', 'Run this command?\n> 1. Yes, run it\n────\n>\n────\n? for shortcuts    Gemini 4 Argon · medium'],
  ]) {
    const h = await agyHarness({ seed: agyTurn(1_000_000) })
    try {
      await h.tick()
      await h.inspect()
      h.advance(25 * 60_000)
      assert.equal((await h.inspect()).held, false, `${state}: eligible first`)
      h.pane(pane)
      h.advance(25 * 60_000)
      assert.equal((await h.inspect()).held, true, state)
    } finally { h.cleanup() }
  }
})

// The final gate also revalidates completedTurnNow when there is no recorded
// completion, for the race pic-route-reviewer constructed in 9997095: the
// condition true for the precheck and the pane reading, false by the final
// proof. There is no test for it here, deliberately. This harness flips the
// proof inside the pane capture, and scanAgent re-reads the proof after the
// capture, so the flip lands before the scan rather than between the scan and
// the gate — the case then holds as `local-idle-unconfirmed` and the guard is
// never the reason. The reviewer's own control has finer ordering than this
// fixture allows. The guard stays because the race is real; the absence of a
// counterfactual for it is stated rather than papered over.

test('an open turn still vetoes it, even with a completed-looking store and pane', async () => {
  const h = harness('claude')
  h.proof({ held: false, binding: 'watch-a\0session-a', completedTurnNow: true })
  h.start()                         // a turn opened and never closed
  h.advance(25 * 60_000)
  assert.equal((await h.inspect()).reason, 'harness-turn-open')
})

test('a store that does not end on a completed turn releases nothing', async () => {
  const h = harness('claude')
  h.proof({ held: false, binding: 'watch-a\0session-a', completedTurnNow: false })
  h.advance(25 * 60_000)
  assert.equal((await h.inspect()).held, true, 'a quiet pane alone is not enough')
})

test('a reader that is not caught up releases nothing', async () => {
  const h = harness('claude')
  h.proof({ held: true, reason: 'transcript-not-caught-up', completedTurnNow: true })
  h.advance(25 * 60_000)
  assert.equal((await h.inspect()).reason, 'transcript-not-caught-up')
})

test('a cold agent whose store ends on a completed turn is released, after its own quiet interval', async () => {
  // No recorded completion: this daemon never saw the turn close, which is
  // exactly the state a restart leaves behind.
  const h = harness('claude')
  h.proof({ held: false, binding: 'watch-a\0session-a', completedTurnNow: true })

  // The first reading confirms idle and starts the clock from NOW. It
  // deliberately does not inherit however long the agent was quiet before the
  // restart: we did not watch that, so we do not get to count it.
  assert.equal((await h.inspect()).reason, 'local-idle-threshold')

  h.advance(25 * 60_000)
  const verdict = await h.inspect()
  assert.equal(verdict.held, false, verdict.reason)
  assert.equal(verdict.reason, 'local-idle-confirmed')
})

test('a recorded completion is still required to match its own binding', async () => {
  // The ordinary path is unchanged: a recorded completion from another store
  // is refused, and `completedTurnNow` does not paper over it.
  const h = harness('claude')
  h.start(); h.complete()
  h.proof({ held: false, binding: 'watch-b\0session-a', completedTurnNow: true })
  h.advance(25 * 60_000)
  assert.equal((await h.inspect()).held, true)
})

test('the agy store answers the present-tense question from its own rows', async () => {
  // End to end on the real store: a settled conversation whose last model
  // output completed a turn reports completedTurnNow, and one still mid-turn
  // does not. No status envelope is replayed in either case — this is a read
  // of the rows as they stand.
  const finished = await agyHarness()
  try {
    finished.write(agyTurn(finished.now()))
    await finished.tick()
    assert.equal(agyIdleEvidence(
      { id: 'fleet:a', tmux_session: 'fleet-a', session_id: 'conv-a', cwd: '/example/work', metadata: { kind: 'agy' } },
      { lastSeen: finished.lastSeen, home: finished.home },
    ).completedTurnNow, true)
  } finally { finished.cleanup() }

  const midTurn = await agyHarness()
  try {
    midTurn.write(agyTurn(midTurn.now(), { finish: false }))
    await midTurn.tick()
    assert.equal(agyIdleEvidence(
      { id: 'fleet:a', tmux_session: 'fleet-a', session_id: 'conv-a', cwd: '/example/work', metadata: { kind: 'agy' } },
      { lastSeen: midTurn.lastSeen, home: midTurn.home },
    ).completedTurnNow, false, 'a conversation that has not finished must not look finished')
  } finally { midTurn.cleanup() }
})

test('an agy turn that ended in an API error reads as ended, present tense and live', async () => {
  // Measured shape (590 conversation stores on this machine): turns that die
  // on an API error end on a settled step_type 17 row carrying the error.
  // Mid-turn the same row can precede a retry, so it only counts as the
  // store's last word -- which is the question both paths ask of it.
  const cold = await agyHarness({ seed: [...agyTurn(1_000_000, { finish: false }), errorStep(4, 1_000_400)] })
  try {
    await cold.tick()
    assert.equal(agyIdleEvidence(
      { id: 'fleet:a', tmux_session: 'fleet-a', session_id: 'conv-a', cwd: '/example/work', metadata: { kind: 'agy' } },
      { lastSeen: cold.lastSeen, home: cold.home },
    ).completedTurnNow, true, 'a store ending on an API-error row ended its turn')
    assert.equal((await cold.inspect()).reason, 'local-idle-threshold')
    cold.advance(25 * 60_000)
    assert.equal((await cold.inspect()).held, false)
  } finally { cold.cleanup() }

  const live = await agyHarness()
  try {
    live.write(agyTurn(live.now(), { finish: false }))
    await live.tick()
    live.advance(1000)
    live.write([errorStep(4, live.now())])
    await live.tick()
    assert.equal((await live.inspect()).reason, 'local-idle-threshold', 'the live error row closes the watched turn')
    live.advance(25 * 60_000)
    assert.equal((await live.inspect()).held, false)
  } finally { live.cleanup() }

  // An error row the turn recovered from does not end it: work after the
  // error is the store's last word, not the error.
  const recovered = await agyHarness({ seed: [
    userStep(0, 1_000_000), errorStep(1, 1_000_100),
    assistantStep(2, 1_000_200, { requestsTool: true }), toolStep(3, 1_000_300),
  ] })
  try {
    await recovered.tick()
    assert.equal(agyIdleEvidence(
      { id: 'fleet:a', tmux_session: 'fleet-a', session_id: 'conv-a', cwd: '/example/work', metadata: { kind: 'agy' } },
      { lastSeen: recovered.lastSeen, home: recovered.home },
    ).completedTurnNow, false)
  } finally { recovered.cleanup() }
})

test('a cancelled agy step ends its turn for idle', async () => {
  // Status 6 is agy's settled-cancelled. Measured: an assistant row settled
  // cancelled is followed only by a new turn's opener or by nothing.
  const h = await agyHarness({ seed: [...agyTurn(1_000_000, { finish: false }),
    assistantStep(4, 1_000_400, { prose: 'working on it', status: 6 })] })
  try {
    await h.tick()
    assert.equal(agyIdleEvidence(
      { id: 'fleet:a', tmux_session: 'fleet-a', session_id: 'conv-a', cwd: '/example/work', metadata: { kind: 'agy' } },
      { lastSeen: h.lastSeen, home: h.home },
    ).completedTurnNow, true)
  } finally { h.cleanup() }
})

test('a cold agy agent reaches idle without any replayed status', async () => {
  // The conversation finished BEFORE this daemon existed, so first sight
  // emitted nothing for it and there is no recorded completion anywhere. This
  // is the case the previous candidate could not release.
  const h = await agyHarness({ seed: agyTurn(1_000_000) })
  try {
    await h.tick()
    assert.equal((await h.inspect()).reason, 'local-idle-threshold', 'confirmed idle from the store as it stands')
    h.advance(25 * 60_000)
    const verdict = await h.inspect()
    assert.equal(verdict.held, false, verdict.reason)
  } finally { h.cleanup() }
})

test('a cleared pane still confirms idle without any present-tense evidence', async () => {
  // The regression the last candidate introduced: paneReadyForInput
  // establishes readiness on its own, so "no recorded completion" does not
  // mean the present-tense reading was what did it. Demanding that reading of
  // every such case broke the quiet-ready path for the harnesses that
  // deliberately never supply it (pic-route-reviewer, 9997580). This is the
  // shape the accepted restart arming repair depends on.
  const h = harness('claude')
  h.proof({ held: false, binding: 'watch-a\0session-a' })   // no completedTurnNow, as JSONL now reports
  h.pane('❯\n? for shortcuts')                              // a cleared, ready pane
  assert.equal((await h.inspect()).reason, 'local-idle-threshold')
  h.advance(25 * 60_000)
  const verdict = await h.inspect()
  assert.equal(verdict.held, false, verdict.reason)
  assert.equal(verdict.reason, 'local-idle-confirmed')
})

// nsw-manager-astra, 2026-11-11: a Codex manager whose native children sent it
// their results mid-turn. The records are the rollout's own, in order, with the
// message text and ids replaced. Both used to read `unknown`, which cleared the
// turn's completion, so the turn never closed and the agent sat at `unknown`.
test('a native child message mid-turn is work, and the turn still completes', async () => {
  const h = harness()
  const read = (type, payload) => {
    const facts = extractCodexStatusFacts({ timestamp: h.timestamp(), type, payload })
    if (facts) h.edge(facts)
  }
  read('event_msg', { type: 'task_started', turn_id: 'turn-a' })
  read('inter_agent_communication_metadata', { trigger_turn: false })
  read('response_item', {
    type: 'agent_message', id: 'amsg_example', author: '/root/read_early', recipient: '/root',
    content: [{ type: 'input_text', text: 'Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/read_early\nPayload:\nexample' }],
  })
  read('event_msg', { type: 'task_complete', turn_id: 'turn-a' })
  h.advance(25 * 60_000)
  assert.equal((await h.inspect()).held, false)
})

// The same agent's pane while it worked, captured with escapes as the daemon
// captures it; the conversation above the status line is dropped and the
// footer's path and task replaced. Codex draws the status line dim and bolds
// `esc`, so a raw read sees `esc<SGR> to interrupt` and a ghost-stripped read
// sees no line at all. Either way it did not read as working, and a recorded
// completion released an agent that was visibly mid-turn.
const CODEX_WORKING_PANE = [
  '\x1b[1m\x1b[38;2;128;128;128m•\x1b[0m Explored',
  '  └ Read notes.md',
  '',
  '\x1b[1m\x1b[38;2;128;128;128m•\x1b[0m \x1b[2mWorking\x1b[0m \x1b[2m(15m 36s • \x1b[0;1mesc\x1b[0;2m to interrupt)\x1b[0m',
  '',
  '',
  '\x1b[1m\x1b[38;2;255;178;66m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m',
  '',
  '  \x1b[38;2;246;226;183mGPT-6-Astra max\x1b[39m · \x1b[38;2;171;223;167m/example/work\x1b[39m · \x1b[38;2;180;190;254mTask\x1b[39m · Main [defaul…  ⚠ \x1b[38;2;196;167;103m3 warnings\x1b[39m · \x1b[1mf2\x1b[0m to view',
].join('\n')

test('a working Codex pane refuses a recorded completion', async () => {
  const h = harness()
  h.start()
  h.complete()
  h.advance(25 * 60_000)
  assert.equal((await h.inspect()).held, false, 'eligible before the pane changes')
  h.pane(CODEX_WORKING_PANE)
  h.advance(25 * 60_000)
  assert.equal((await h.inspect()).held, true)
})

// deck-ui-owner, 2026-11-11: hibernated mid-turn, woken, and resumed to this.
// The interrupted line is verbatim from its pane; the composer and footer are
// a real idle Codex's, captured with escapes, path and task replaced. The
// interrupted turn has no task_complete, so before this nothing could read the
// agent as idle and it sat at `unknown`.
const CODEX_INTERRUPTED_PANE = [
  '    \x1b[2m+149 lines (⌃t to view transcript)\x1b[0m',
  '',
  '■ Conversation interrupted - use /feedback if something went wrong',
  '',
  '',
  '\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m',
  '',
  '  \x1b[38;2;246;226;183mGPT-6-Astra high\x1b[39m · \x1b[38;2;171;223;167m/example/work\x1b[39m · \x1b[38;2;242;205;205mTask\x1b[39m                                      ⚠ \x1b[38;2;196;167;103m3 warnings\x1b[39m · \x1b[1mf2\x1b[0m to view',
].join('\n')

test('an interrupted Codex at an empty composer is idle', async () => {
  const h = harness()
  h.pane(CODEX_INTERRUPTED_PANE)
  assert.equal((await h.inspect()).reason, 'local-idle-threshold')
  h.advance(25 * 60_000)
  const verdict = await h.inspect()
  assert.equal(verdict.held, false, verdict.reason)
  assert.equal(verdict.reason, 'local-idle-confirmed')
})

test('an interrupted Codex with input typed, or working again, is not idle', async () => {
  for (const [state, pane] of [
    ['typed input', CODEX_INTERRUPTED_PANE.replace('\x1b[2mAsk Codex to do anything\x1b[0m', 'a question not yet sent')],
    ['working', CODEX_INTERRUPTED_PANE.replace('\n\n\n\x1b[1m›', '\n\n\x1b[2m• Working (2s • \x1b[0;1mesc\x1b[0;2m to interrupt)\x1b[0m\n\x1b[1m›')],
  ]) {
    const h = harness()
    h.pane(pane)
    await h.inspect()
    h.advance(25 * 60_000)
    assert.equal((await h.inspect()).held, true, state)
  }
})
