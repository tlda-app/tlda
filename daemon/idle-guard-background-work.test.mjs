// A Claude session waiting on its own background job or wakeup has closed its
// turn and looks idle at the prompt. It is not idle, and automatic hibernation
// must not kill it (2026-11-29: every agent session that ended "on its own"
// was todd's 1200 s rule firing on such a session). Bounded: a task open past
// the cap no longer holds the seat, and the hibernate result names it.
//
// The real idle guard (agent-status inspectIdle) reads the real transcript
// window (harness-background-work.mjs) from a transcript file written with
// Claude Code's record shapes, measured on a live session.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAgentStatus } from './agent-status.mjs'
import { createEvidenceAdmission } from './agent-evidence.mjs'
import { pendingHarnessWork, readTranscriptWindow, BACKGROUND_TASK_CAP_MS } from './harness-background-work.mjs'

const iso = ms => new Date(ms).toISOString()
const startedShell = (atMs, id) => ({ type: 'user', timestamp: iso(atMs), message: { content: [{ type: 'tool_result', tool_use_id: `toolu_${id}`, content: `Command running in background with ID: ${id}.` }] },
  toolUseResult: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: id } })
const notified = (atMs, id, status) => ({ type: 'queue-operation', operation: 'enqueue', timestamp: iso(atMs),
  content: `<task-notification>\n<task-id>${id}</task-id>\n<tool-use-id>toolu_${id}</tool-use-id>\n<status>${status}</status>\n<summary>Background command finished</summary>\n</task-notification>` })
const monitorEvent = (atMs, id) => ({ type: 'queue-operation', operation: 'enqueue', timestamp: iso(atMs),
  content: `<task-notification>\n<task-id>${id}</task-id>\n<summary>Monitor event</summary>\n<event>still searching</event>\n</task-notification>` })
const wakeup = (atMs, dueMs) => ({ type: 'user', timestamp: iso(atMs), message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_w', content: 'Next wakeup scheduled' }] },
  toolUseResult: { scheduledFor: dueMs, clampedDelaySeconds: 1200, wasClamped: false } })

function harness(t, records, { unreadable = false } = {}) {
  let time = Date.parse('2026-11-29T15:00:00Z')
  const dir = mkdtempSync(join(tmpdir(), 'idle-guard-bg-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const transcript = join(dir, 'session.jsonl')
  const write = list => writeFileSync(transcript, list.map(r => JSON.stringify(typeof r === 'function' ? r(time) : r)).join('\n') + '\n')
  write(records)
  const agents = [{ id: 'fleet:a', tmux_session: 'fleet-a', session_id: 'session-a' }]
  const status = createAgentStatus({
    getAgent: id => agents.find(agent => agent.id === id),
    getAgents: () => agents,
    getAdmit: () => admit,
    harnessForAgent: () => ({ kind: 'claude' }),
    isConnected: () => true,
    statusScanMs: 3000,
    now: () => time,
    sendMsg() {},
    capturePane: async () => ({ stdout: '❯\n? for shortcuts' }),
    getBackgroundWork: (agentId, nowMs) => (unreadable ? { unreadable: 'EACCES: transcript unreadable' } : pendingHarnessWork(readTranscriptWindow(fs, transcript, nowMs), nowMs)),
  })
  const admit = createEvidenceAdmission({ activity: status, now: () => time })
  return {
    now: () => time,
    write,
    // A turn that started work, ended, and then sat for the 1200 s threshold.
    idleFor: async ms => {
      admit({ agentId: 'fleet:a', source: 'transcript', atMs: time, activity: 'thinking', turnId: 'turn-1' })
      admit({ agentId: 'fleet:a', source: 'transcript', atMs: time, activity: 'idle', turnId: 'turn-1' })
      time += ms
      return status.inspectIdle('fleet:a', 1200, 'fleet-a')
    },
  }
}

test('a session idle 1200 s waiting on an open background shell is not hibernated', async t => {
  const h = harness(t, [now => startedShell(now - 60_000, 'bgopen1'), now => monitorEvent(now - 30_000, 'bgopen1')])
  const verdict = await h.idleFor(1_200_000)
  assert.equal(verdict.held, true, JSON.stringify(verdict))
  assert.equal(verdict.reason, 'background-task-open')
  assert.deepEqual(verdict.tasks, ['bgopen1'], 'a Monitor-style event is not the task ending')
})

test('a task its notification closed holds nothing: the idle session is hibernated', async t => {
  const h = harness(t, [now => startedShell(now - 60_000, 'bgdone1'), now => notified(now - 10_000, 'bgdone1', 'completed')])
  const verdict = await h.idleFor(1_200_000)
  assert.equal(verdict.held, false, JSON.stringify(verdict))
  assert.equal(verdict.reason, 'local-idle-confirmed')
})

test('a task open past the cap no longer holds the seat, and the hibernate names it', async t => {
  const h = harness(t, [now => startedShell(now - BACKGROUND_TASK_CAP_MS + 60_000, 'bgstale1')])
  // After 1200 s the task started more than the cap ago.
  const verdict = await h.idleFor(1_200_000)
  assert.equal(verdict.held, false, JSON.stringify(verdict))
  assert.deepEqual(verdict.backgroundTasksPastCap, ['bgstale1'])
})

test('a wakeup due later holds the session; one already past does not', async t => {
  const due = harness(t, [now => wakeup(now - 1000, now + 1_200_000 + 600_000)])
  const held = await due.idleFor(1_200_000)
  assert.deepEqual([held.held, held.reason], [true, 'wakeup-scheduled'], JSON.stringify(held))
  const past = harness(t, [now => wakeup(now - 1000, now + 60_000)])
  const released = await past.idleFor(1_200_000)
  assert.equal(released.held, false, JSON.stringify(released))
})

test('an unreadable transcript holds only under the cap; past it the hibernate goes ahead and says why', async t => {
  const recent = harness(t, [], { unreadable: true })
  const held = await recent.idleFor(1_200_000)
  assert.deepEqual([held.held, held.reason], [true, 'background-work-unreadable'], JSON.stringify(held))
  const long = harness(t, [], { unreadable: true })
  const released = await long.idleFor(BACKGROUND_TASK_CAP_MS + 60_000)
  assert.equal(released.held, false, JSON.stringify(released))
  assert.equal(released.backgroundWorkUnreadablePastCap, 'EACCES: transcript unreadable')
})
