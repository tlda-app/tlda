import test from 'node:test'
import assert from 'node:assert/strict'
import { createAgentStatus } from './agent-status.mjs'
import { createEvidenceAdmission } from './agent-evidence.mjs'

// Tonight's deploys restarted the server and the daemon every 9-17 minutes.
// Each restart started every agent's idle clock again at the moment the new
// process first looked, so no agent reached the 20-minute threshold and Todd
// hibernated nobody. A transcript that ends on a completed turn says when
// that turn ended; that time, not the restart, is when the agent went idle.
const quietPane = 'A retained completed conversation.\n❯\n⏵⏵ bypass permissions on (shift+tab to cycle)'

function restartedDaemon({ completedAtMs, now }) {
  let time = now
  const sent = []
  const proof = { held: false, binding: 'watch-a\0session-a', completedTurnNow: true, completedAtMs }
  const agents = [{ id: 'fleet:a', tmux_session: 'fleet-a', session_id: 'session-a' }]
  const status = createAgentStatus({
    getAgents: () => agents, getAdmit: () => admit, harnessForAgent: () => ({ kind: 'claude' }),
    getTranscriptEvidence: () => proof, isConnected: () => true, statusScanMs: 3000,
    now: () => time, sendMsg: msg => sent.push(msg),
    capturePane: async () => ({ stdout: quietPane }),
    listSessions: async () => ({ sessions: ['fleet-a'] }),
  })
  const admit = createEvidenceAdmission({ activity: status, now: () => time })
  return { status, sent, advance: ms => { time += ms } }
}

test('after a daemon restart, idle is measured from the completed turn, not from the first scan', async () => {
  const now = 50_000_000
  const completedAtMs = now - 1_300_000
  const daemon = restartedDaemon({ completedAtMs, now })
  await daemon.status.armAllObservable()
  await daemon.status.scanStatus()
  daemon.advance(3000)
  await daemon.status.scanStatus()
  const verdict = await daemon.status.inspectIdle('fleet:a', 1200, 'fleet-a')
  assert.equal(verdict.held, false, JSON.stringify(verdict))
  assert.equal(verdict.idleSeconds, 1303)
})

test('the idle edge carries when idle began, and a reconnect declares it again', async () => {
  const now = 50_000_000
  const completedAtMs = now - 1_300_000
  const daemon = restartedDaemon({ completedAtMs, now })
  await daemon.status.armAllObservable()
  await daemon.status.scanStatus()
  daemon.advance(3000)
  await daemon.status.scanStatus()
  const edges = daemon.sent.filter(msg => msg.type === 'agent-status')
  assert.equal(edges.at(-1).activity, 'idle')
  assert.equal(edges.at(-1).idle_since, new Date(completedAtMs).toISOString())
  daemon.sent.length = 0
  assert.equal(daemon.status.declareActivity(), 1)
  assert.deepEqual(daemon.sent.map(msg => [msg.type, msg.agent_id, msg.activity, msg.idle_since]),
    [['agent-status', 'fleet:a', 'idle', new Date(completedAtMs).toISOString()]])
})
