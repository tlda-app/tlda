import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createAgentStatus as currentAgentStatus } from './agent-status.mjs'
import { createEvidenceAdmission } from './agent-evidence.mjs'
import { harnessFactsToEnvelope } from '../agent-runtime/codex-activity.mjs'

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
  return { status, agents, edge,
    start: () => edge({ turn: 'open', turnId: 'turn-a' }),
    complete: () => edge({ turn: 'close', turnId: 'turn-a' }),
    advance: ms => { time += ms }, pane: text => { pane = text }, fail: () => { fail = true },
    during: fn => { during = fn }, proof: value => { proof = value },
    inspect: () => status.inspectIdle('fleet:a', 1200, 'fleet-a'),
  }
}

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
