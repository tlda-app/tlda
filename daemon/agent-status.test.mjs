import assert from 'node:assert/strict'
import test from 'node:test'

import { createAgentStatus } from './agent-status.mjs'
import { createEvidenceAdmission } from './agent-evidence.mjs'
import { hookBodyToEvidence } from './remote-evidence.mjs'

function scanner({ panes, now }) {
  const sent = []
  const agents = [{ id: 'fleet:a', tmux_session: 'fleet-a', sessionKind: 'claude' }]
  const status = createAgentStatus({
    tmuxArgs: [],
    sendMsg: msg => sent.push(msg),
    log: { info() {} },
    getAgents: () => agents,
    getAdmit: () => admit,
    harnessForAgent: () => ({ kind: 'claude' }),
    isConnected: () => true,
    statusScanMs: 1000,
    setIntervalFn: () => ({ unref() {} }),
    listSessions: async () => ({ sessions: ['fleet-a'] }),
    capturePane: async () => ({ stdout: panes.shift() || '' }),
    ...(now ? { now } : {}),
  })
  const admit = createEvidenceAdmission({ activity: status, log: { info() {}, warn() {} } })
  return { status, admit, sent }
}

const TRANSCRIPT_THINKING = {
  agentId: 'fleet:a', source: 'transcript', atMs: Date.now(), activity: 'thinking',
}
const TRANSCRIPT_IDLE = {
  agentId: 'fleet:a', source: 'transcript', atMs: Date.now(), activity: 'idle',
}
const PANE_UNKNOWN = {
  agentId: 'fleet:a', source: 'pane-scrape', atMs: Date.now(), activity: 'unknown',
}

test('an awaited transcript flush uses a fresh pane and discards intervening work or rebinding', async () => {
  for (const change of ['pane', 'work', 'binding']) {
    let pane = '❯\n? for shortcuts', release, started
    const gate = new Promise(r => { release = r }), entered = new Promise(r => { started = r })
    const agents = [{ id: 'fleet:a', tmux_session: 's', session_id: 'old' }], readings = []
    const status = createAgentStatus({
      getAgents: () => agents, getAdmit: () => e => { readings.push(e); return { activity: true } },
      sendMsg() {},
      harnessForAgent: () => ({ kind: 'claude' }), isConnected: () => true, statusScanMs: 1000,
      getTranscriptEvidence: async () => { started(); await gate; return { held: false, binding: 'old', completedTurnNow: true } },
      capturePanes: async () => new Map([['s', pane]]),
    })
    status.armAgent('fleet:a')
    const scan = status.scanStatus(); await entered
    if (change === 'pane') pane = 'Working…\nesc to interrupt'
    if (change === 'work') status.consumeActivity('fleet:a', 'thinking', { source: 'transcript', atMs: Date.now(), transcriptBinding: 'old', recordKey: 1, turnId: 'turn' })
    if (change === 'binding') agents[0] = { ...agents[0], session_id: 'new' }
    release(); await scan
    if (change === 'pane') assert.equal(readings.at(-1).activity, 'thinking')
    else assert.deepEqual(readings, [], `${change} during the wait must discard the captured pane`)
  }
})

test('both asynchronous inspectIdle proof boundaries reject work admitted while waiting', async () => {
  for (const delayedCall of [1, 3]) {
    const agents = [{ id: 'fleet:a', tmux_session: 's', session_id: 'old' }]
    let calls = 0, release, started
    const gate = new Promise(r => { release = r }), entered = new Promise(r => { started = r })
    const status = createAgentStatus({
      getAgents: () => agents, getAdmit: () => e => { status.consumeActivity(e.agentId, e.activity, e); return { activity: false } },
      harnessForAgent: () => ({ kind: 'claude' }), isConnected: () => true, statusScanMs: 1000, now: () => 100_000,
      getTranscriptEvidence: async () => { if (++calls === delayedCall) { started(); await gate }; return { held: false, binding: 'old', completedTurnNow: true, completedAtMs: 0 } },
      capturePane: async () => ({ stdout: '❯\n? for shortcuts' }), sendMsg() {},
    })
    const inspection = status.inspectIdle('fleet:a', 0, 's'); await entered
    status.consumeActivity('fleet:a', 'thinking', { source: 'transcript', atMs: 100_000, transcriptBinding: 'old', recordKey: 1, turnId: 'turn' })
    release()
    assert.equal((await inspection).reason, 'activity-changed-during-probe')
  }
})

test('queued input during the final transcript wait vetoes idle without another proof wait', async () => {
  for (const occupied of [false, true]) {
    const agents = [{ id: 'fleet:a', tmux_session: 's', session_id: 'old' }]
    let pane = 'A completed answer.\n────\n>\n────\n? for shortcuts    Gemini 4 Argon · medium'
    let calls = 0, captures = 0, release, entered
    const gate = new Promise(r => { release = r }), started = new Promise(r => { entered = r })
    const status = createAgentStatus({
      getAgents: () => agents, getAdmit: () => e => { status.consumeActivity(e.agentId, e.activity, e); return { activity: false } },
      harnessForAgent: () => ({ kind: 'agy' }), isConnected: () => true, statusScanMs: 1000, now: () => 2_000_000,
      getTranscriptEvidence: async () => { if (++calls === 3) { entered(); await gate }; return { held: false, binding: 'old', completedTurnNow: true, completedAtMs: 0 } },
      capturePane: async () => { captures++; return { stdout: pane } }, sendMsg() {},
    })
    const inspection = status.inspectIdle('fleet:a', 1200, 's'); await started
    if (occupied) pane = pane.replace('\n>\n', '\n> unsent question\n')
    release()
    assert.equal((await inspection).held, occupied)
    assert.equal(calls, 3, 'no transcript wait may follow the final pane veto')
    assert.equal(captures, 3)
  }
})

test('the final pane wait still rejects intervening work or a changed binding', async () => {
  for (const change of ['work', 'binding']) {
    const agents = [{ id: 'fleet:a', tmux_session: 's', session_id: 'old' }]
    let captures = 0, release, entered
    const gate = new Promise(r => { release = r }), started = new Promise(r => { entered = r })
    const status = createAgentStatus({
      getAgents: () => agents, getAdmit: () => e => { status.consumeActivity(e.agentId, e.activity, e); return { activity: false } },
      harnessForAgent: () => ({ kind: 'claude' }), isConnected: () => true, statusScanMs: 1000, now: () => 2_000_000,
      getTranscriptEvidence: async () => ({ held: false, binding: 'old', completedTurnNow: true, completedAtMs: 0 }),
      capturePane: async () => { if (++captures === 3) { entered(); await gate }; return { stdout: '❯\n? for shortcuts' } }, sendMsg() {},
    })
    const inspection = status.inspectIdle('fleet:a', 1200, 's'); await started
    if (change === 'work') status.consumeActivity('fleet:a', 'thinking', { source: 'transcript', atMs: 2_000_000, transcriptBinding: 'old', recordKey: 1, turnId: 'new' })
    else agents[0] = { ...agents[0], session_id: 'new' }
    release()
    assert.equal((await inspection).reason, change === 'work' ? 'activity-changed-during-probe' : 'activity-binding-changed')
  }
})

test('a status sweep batches armed panes and keeps missing captures unknown', async () => {
  const agents = ['a', 'b'].map(id => ({ id: `fleet:${id}`, tmux_session: `fleet-${id}` }))
  const readings = []
  const batches = []
  const status = createAgentStatus({
    getAgents: () => agents,
    getAdmit: () => reading => { readings.push(reading); return { activity: true } },
    harnessForAgent: () => ({ kind: 'claude' }),
    isConnected: () => true, statusScanMs: 1000,
    capturePanes: async sessions => { batches.push(sessions); return new Map([['fleet-a', 'Working…\nesc to interrupt']]) },
  })
  for (const agent of agents) status.armAgent(agent.id)
  await status.scanStatus()
  assert.deepEqual(batches, [['fleet-a', 'fleet-b']])
  assert.deepEqual(readings.map(r => [r.agentId, r.activity]), [['fleet:a', 'thinking'], ['fleet:b', 'unknown']])
})

test('sustained text generation is working when the pane still shows a spinner', async () => {
  const { status, sent } = scanner({
    panes: ['draft text streaming\nWorking…\nesc to interrupt'],
  })

  status.armAgent('fleet:a')
  await status.scanStatus()

  assert.equal(sent.length, 1)
  assert.equal(sent[0].type, 'agent-status')
  assert.equal(sent[0].agent_id, 'fleet:a')
  assert.equal(sent[0].activity, 'thinking')
})

test('finished prompt becomes idle only after the quiet pane is confirmed', async () => {
  const { status, sent } = scanner({
    panes: [
      'Working…\nEsc to interrupt',
      '❯\n? for shortcuts',
      '❯\n? for shortcuts',
    ],
  })

  status.armAgent('fleet:a')
  await status.scanStatus()
  await status.scanStatus()
  await status.scanStatus()

  assert.deepEqual(sent.map(msg => msg.activity), ['thinking', 'idle'])
})

test('an open transcript turn holds pane idle across scans', async () => {
  const { status, admit, sent } = scanner({ panes: ['done\n❯ ', 'done\n❯ ', 'done\n❯ '] })

  admit({ ...TRANSCRIPT_THINKING })
  status.armAgent('fleet:a')
  await status.scanStatus()
  await status.scanStatus()
  await status.scanStatus()

  assert.deepEqual(sent.map(msg => msg.activity), ['thinking'])
})

test('transcript turn-close releases the hold; the next pane idle resolves', async () => {
  const { status, admit, sent } = scanner({ panes: ['done\n❯ ', '❯\n? for shortcuts'] })

  admit({ ...TRANSCRIPT_THINKING })
  status.armAgent('fleet:a')
  await status.scanStatus()
  admit({ ...TRANSCRIPT_IDLE })
  await status.scanStatus()

  assert.deepEqual(sent.map(msg => msg.activity), ['thinking', 'idle'])
})

test('a second turn-open supersedes without closing the turn', async () => {
  const { status, admit, sent } = scanner({ panes: ['done\n❯ ', 'done\n❯ ', 'done\n❯ '] })

  admit({ ...TRANSCRIPT_THINKING })
  status.armAgent('fleet:a')
  await status.scanStatus()
  admit({ ...TRANSCRIPT_THINKING })
  await status.scanStatus()
  await status.scanStatus()

  assert.deepEqual(sent.map(msg => msg.activity), ['thinking'])
})

test('pane unknown is held while a turn is open', () => {
  const { admit, sent } = scanner({ panes: [] })

  admit({ ...TRANSCRIPT_THINKING })
  admit({ ...PANE_UNKNOWN })
  admit({ ...PANE_UNKNOWN })

  assert.deepEqual(sent.map(msg => msg.activity), ['thinking'])
})

test('closeTurn releases the hold without voting', async () => {
  const { status, admit, sent } = scanner({ panes: ['done\n❯ ', '❯\n? for shortcuts', '❯\n? for shortcuts'] })

  admit({ ...TRANSCRIPT_THINKING })
  status.armAgent('fleet:a')
  await status.scanStatus()
  assert.deepEqual(sent.map(msg => msg.activity), ['thinking'])
  status.closeTurn('fleet:a')
  assert.deepEqual(sent.map(msg => msg.activity), ['thinking'])
  await status.scanStatus()
  await status.scanStatus()

  assert.deepEqual(sent.map(msg => msg.activity), ['thinking', 'idle'])
})

test('25 minutes without a spinner does not close a working transcript turn', async () => {
  let atMs = Date.now()
  const { status, admit, sent } = scanner({
    panes: ['reasoning quietly', 'reasoning quietly', 'reasoning quietly'],
    now: () => atMs,
  })

  admit({ ...TRANSCRIPT_THINKING })
  status.armAgent('fleet:a')
  await status.scanStatus()
  atMs += 25 * 60_000
  await status.scanStatus()
  await status.scanStatus()

  assert.deepEqual(sent.map(msg => msg.activity), ['thinking'])
})

test('a positive ready pane recovers a missed turn-close', async () => {
  const { status, admit, sent } = scanner({
    panes: ['reasoning quietly', '❯\n? for shortcuts', '❯\n? for shortcuts'],
  })

  admit({ ...TRANSCRIPT_THINKING })
  status.armAgent('fleet:a')
  await status.scanStatus()
  await status.scanStatus()
  await status.scanStatus()

  assert.deepEqual(sent.map(msg => msg.activity), ['thinking', 'idle'])
})

test('non-transcript thinking does not open a turn', async () => {
  const { status, admit, sent } = scanner({ panes: ['❯\n? for shortcuts', '❯\n? for shortcuts'] })

  admit({ agentId: 'fleet:a', source: 'hook', atMs: Date.now(), activity: 'thinking' })
  status.armAgent('fleet:a')
  await status.scanStatus()
  await status.scanStatus()

  assert.deepEqual(sent.map(msg => msg.activity), ['thinking', 'idle'])
})

// Stop and PreToolUse hooks run in the background, so a turn's Stop post can
// arrive after the next turn's PreToolUse. Each carries the time the hook
// observed its event (at_ms), and hook evidence orders by that stamp, not by
// arrival. One idle confirmation makes an admitted idle visible at once.
function hookScanner() {
  const sent = []
  const agents = [{ id: 'fleet:a', tmux_session: 'fleet-a', sessionKind: 'claude' }]
  const status = createAgentStatus({
    tmuxArgs: [], sendMsg: msg => sent.push(msg), log: { info() {} }, getAgents: () => agents,
    getAdmit: () => admit, harnessForAgent: () => ({ kind: 'claude' }), isConnected: () => true,
    statusScanMs: 1000, setIntervalFn: () => ({ unref() {} }), idleConfirmScans: 1,
    listSessions: async () => ({ sessions: ['fleet-a'] }), capturePane: async () => ({ stdout: '' }),
  })
  const admit = createEvidenceAdmission({ activity: status, log: { info() {}, warn() {} } })
  return { admit, sent }
}

test('a late background Stop post does not override the newer edge it was stamped before', () => {
  const { admit, sent } = hookScanner()
  const stopObservedAt = Date.now() - 2000
  admit(hookBodyToEvidence({ agent_id: 'fleet:a', activity: 'thinking', tool: 'Bash', at_ms: stopObservedAt + 1000 }))
  admit(hookBodyToEvidence({ agent_id: 'fleet:a', activity: 'idle', at_ms: stopObservedAt }))
  assert.deepEqual(sent.map(msg => msg.activity), ['thinking'])
})

test('without the hook stamp, the same late Stop wins: arrival order is not event order', () => {
  const { admit, sent } = hookScanner()
  const arrival = Date.now()
  admit(hookBodyToEvidence({ agent_id: 'fleet:a', activity: 'thinking', tool: 'Bash' }, arrival))
  admit(hookBodyToEvidence({ agent_id: 'fleet:a', activity: 'idle' }, arrival + 50))
  assert.deepEqual(sent.map(msg => msg.activity), ['thinking', 'idle'])
})

test('an in-order stamped Stop still ends the turn', () => {
  const { admit, sent } = hookScanner()
  const t = Date.now() - 2000
  admit(hookBodyToEvidence({ agent_id: 'fleet:a', activity: 'thinking', tool: 'Bash', at_ms: t }))
  admit(hookBodyToEvidence({ agent_id: 'fleet:a', activity: 'idle', at_ms: t + 1000 }))
  assert.deepEqual(sent.map(msg => msg.activity), ['thinking', 'idle'])
})

test('a restart arms every observable binding, so an agent doing nothing still reaches idle', async () => {
  // Measured on 2026-10-30: after a daemon restart, twelve agents in different
  // lanes on different models sat awake at `unknown` with one identical
  // last-seen, filling the 33-slot cap. Arming is driven by work, and an agent
  // that is NOT working emits neither evidence nor a terminal event, so it was
  // never looked at and automatic hibernation could never fire for it.
  // A steadily quiet pane: inspectIdle takes its own fresh reading too.
  const { status, sent } = scanner({ panes: Array(6).fill('❯\n? for shortcuts') })

  status.start()
  await status.armAllObservable()   // the welcome sweep; nothing has worked yet
  await status.scanStatus()
  await status.scanStatus()         // idle is confirmed on a second quiet pane

  const activity = sent.filter(msg => msg.type === 'agent-status').map(msg => msg.activity)
  assert.ok(activity.includes('idle'), `expected idle, saw ${JSON.stringify(activity)}`)

  const verdict = await status.inspectIdle('fleet:a', 0, 'fleet-a')
  assert.equal(verdict.held, false, verdict.reason)
})

test('a restart does not arm a binding with no terminal, a dead row or a person', async () => {
  const sent = []
  const agents = [
    { id: 'fleet:live', tmux_session: 'fleet-live' },
    { id: 'fleet:no-terminal' },
    { id: 'fleet:dead', tmux_session: 'fleet-dead', dead: true },
    { id: 'fleet:person', tmux_session: 'fleet-person', human: true },
  ]
  const status = createAgentStatus({
    tmuxArgs: [], sendMsg: msg => sent.push(msg), log: { info() {} },
    getAgents: () => agents, getAdmit: () => admit, harnessForAgent: () => ({ kind: 'claude' }),
    isConnected: () => true, statusScanMs: 1000, setIntervalFn: () => ({ unref() {} }),
    listSessions: async () => ({ sessions: ['fleet-live', 'fleet-dead', 'fleet-person'] }),
    capturePane: async () => ({ stdout: '❯\n? for shortcuts' }),
  })
  const admit = createEvidenceAdmission({ activity: status, log: { info() {}, warn() {} } })

  assert.equal(await status.armAllObservable(), 1)
  assert.equal(status.isArmed('fleet:live'), true)
  for (const id of ['fleet:no-terminal', 'fleet:dead', 'fleet:person']) {
    assert.equal(status.isArmed(id), false, id)
  }
})

test('the welcome sweep arms only bindings whose tmux session exists now', async () => {
  // Measured on mini:testing, 2026-10-30, on the deployed sweep: the daemon
  // logged `agent status watcher sync: armed=4757` against 26 live tmux
  // sessions. The rest are process-binding rows keeping the `tmux_session` of
  // a session long gone, and arming on the binding alone took a pane capture
  // and emitted an activity edge for each -- ten minutes of one welcome spent
  // at roughly 550 agents a minute.
  const sent = []
  const captured = []
  const agents = [
    { id: 'fleet:running', tmux_session: 'fleet-running' },
    { id: 'fleet:session-gone', tmux_session: 'fleet-session-gone' },
  ]
  const status = createAgentStatus({
    tmuxArgs: [], sendMsg: msg => sent.push(msg), log: { info() {}, warn() {} },
    getAgents: () => agents, getAdmit: () => admit, harnessForAgent: () => ({ kind: 'claude' }),
    isConnected: () => true, statusScanMs: 1000, setIntervalFn: () => ({ unref() {} }),
    listSessions: async () => ({ sessions: ['fleet-running'] }),
    capturePane: async session => { captured.push(session); return { stdout: '❯\n? for shortcuts' } },
  })
  const admit = createEvidenceAdmission({ activity: status, log: { info() {}, warn() {} } })

  assert.equal(await status.armAllObservable(), 1)
  assert.equal(status.isArmed('fleet:running'), true)
  assert.equal(status.isArmed('fleet:session-gone'), false, 'no session, no reading to take')

  await status.scanStatus()
  await status.scanStatus()         // idle is confirmed on a second quiet pane
  assert.deepEqual(captured, ['fleet-running', 'fleet-running'])
  assert.deepEqual([...new Set(sent.filter(msg => msg.type === 'agent-status').map(msg => msg.agent_id))],
    ['fleet:running'])
})

test('the welcome sweep arms nothing when the session list cannot be read', async () => {
  const warnings = []
  const status = createAgentStatus({
    tmuxArgs: [], sendMsg: () => {}, log: { info() {}, warn: text => warnings.push(text) },
    getAgents: () => [{ id: 'fleet:a', tmux_session: 'fleet-a' }],
    getAdmit: () => ({}), harnessForAgent: () => ({ kind: 'claude' }),
    isConnected: () => true, statusScanMs: 1000, setIntervalFn: () => ({ unref() {} }),
    listSessions: async () => { throw new Error('no server running') },
    capturePane: async () => ({ stdout: '' }),
  })

  assert.equal(await status.armAllObservable(), 0)
  assert.equal(status.isArmed('fleet:a'), false)
  assert.match(warnings.join('\n'), /session list failed/)
})

test('a reconnect re-arms an agent that was disarmed while quiet', async () => {
  // The sweep runs on every server welcome, not only at boot: a dropped
  // connection invalidates local idle evidence and the agent has long since
  // been disarmed, so without re-arming it is never looked at again and can
  // never hibernate (pic-route-reviewer, 9996144).
  let time = 1_000_000
  const sent = []
  const agents = [{ id: 'fleet:a', tmux_session: 'fleet-a' }]
  const status = createAgentStatus({
    tmuxArgs: [], sendMsg: msg => sent.push(msg), log: { info() {} },
    getAgents: () => agents, getAdmit: () => admit, harnessForAgent: () => ({ kind: 'claude' }),
    isConnected: () => true, statusScanMs: 1000, setIntervalFn: () => ({ unref() {} }),
    now: () => time, listSessions: async () => ({ sessions: ['fleet-a'] }),
    capturePane: async () => ({ stdout: '❯\n? for shortcuts' }),
  })
  const admit = createEvidenceAdmission({ activity: status, log: { info() {}, warn() {} }, now: () => time })

  await status.armAllObservable()
  await status.scanStatus()
  await status.scanStatus()
  time += 60_000                    // quiet past the linger window
  await status.scanStatus()
  assert.equal(status.isArmed('fleet:a'), false, 'the linger rule disarms a quiet agent, as it should')

  status.invalidateIdle()           // what a dropped connection does
  assert.equal(await status.armAllObservable(), 1, 'the welcome sweep arms it again')
  await status.scanStatus()
  await status.scanStatus()
  const verdict = await status.inspectIdle('fleet:a', 0, 'fleet-a')
  assert.equal(verdict.held, false, verdict.reason)
})
