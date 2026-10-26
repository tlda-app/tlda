import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createAgentStatus as currentAgentStatus } from './agent-status.mjs'
import { createEvidenceAdmission } from './agent-evidence.mjs'
import { harnessFactsToEnvelope, extractCodexStatusFacts as currentCodexStatusFacts } from '../agent-runtime/codex-activity.mjs'
import { createClaudeStatusState, extractClaudeStatusFacts as currentClaudeStatusFacts } from '../agent-runtime/claude-status.mjs'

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
  const edge = facts => admit({ ...harnessFactsToEnvelope({ ts: new Date(time).toISOString(), ...facts }, 'fleet:a'),
    transcriptBinding: 'watch-a\0session-a', recordKey: key++ })
  return { status, agents, edge, timestamp: () => new Date(time).toISOString(),
    start: () => edge({ turn: 'open', turnId: 'turn-a' }),
    complete: () => edge({ turn: 'close', turnId: 'turn-a' }),
    advance: ms => { time += ms }, pane: text => { pane = text }, fail: () => { fail = true },
    during: fn => { during = fn }, proof: value => { proof = value },
    inspect: () => status.inspectIdle('fleet:a', 1200, 'fleet-a'),
  }
}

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
