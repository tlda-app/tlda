/**
 * A task-append, delegate, report and close call each draw as one block in an
 * agent's session: what happened, the task's name, its owner (or to/by), then
 * the message. Skip, 2026-11-23 2:23 AM, on a task-append: "some opaque
 * bullshit … it has a number". Approved at 4:10 AM.
 *
 * The events are recorded ones (tests/fixtures/task-call-recorded-events.json).
 * The module is imported as a namespace so that, against a tree without the
 * change, each call type fails on its own assertion rather than the whole file
 * failing to link.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { JSDOM } from 'jsdom'

import { convertChatEvent } from '../src/fleet/convert-chat-event.mjs'
import * as render from '../src/fleet/activity-render.mjs'

const fixture = JSON.parse(readFileSync(new URL('./fixtures/task-call-recorded-events.json', import.meta.url), 'utf8'))
const recorded = kind => fixture.events.find(e => e.kind === kind)
const tasks = Object.entries(fixture.tasks).map(([id, task]) => ({ id, ...task }))
const label = id => fixture.agents[id] || id

const ctx = {
  agentLabel: label,
  getNickClass: () => '',
  getAgents: () => [],
  getTasks: () => [],
  renderMarkdown: value => value,
  highlightSyntax: value => value,
  langFromFilePath: () => '',
}
const doc = html => new JSDOM(html).window.document

// The envelope the server stores for an activity row, from the recorded fields.
function envelope(ev) {
  return {
    id: ev.id,
    type: 'activity',
    from: ev.from,
    timestamp: ev.ts,
    text: ev.tool,
    metadata: {
      tool: ev.tool,
      status: ev.status,
      correlationId: ev.callId,
      ...(ev.duration ? { duration: ev.duration } : {}),
      input: { ...ev.input, ...(ev.recovered?.task_id ? { task_id: ev.recovered.task_id } : {}) },
      ...(ev.result ? { result: ev.result } : {}),
    },
  }
}

// Only the existing task-by-id read is needed for these calls: each carries its
// message inline.
const request = async (kind, input) => {
  if (kind !== 'task-by-id') throw new Error(`unexpected read ${kind}`)
  return { task: tasks.find(task => task.id === input.task_id) || null }
}

const CASES = [
  { kind: 'append', action: 'Added to', owner: 'Current owner: app-pm-opus', body: ev => ev.input.message },
  { kind: 'delegate', action: 'Delegated', owner: 'To task-render-sol · by app-pm-iv', body: ev => ev.input.message },
  { kind: 'report', action: 'Reported on', owner: 'Current owner: app-guidance-ii', body: ev => ev.input.summary },
  { kind: 'close', action: 'Closed', owner: 'Current owner: app-lead-astra', body: ev => ev.input.summary },
]

for (const c of CASES) {
  test(`recorded ${c.kind} (activity#${recorded(c.kind).id}) draws one block: ${c.action}, task name, owner, message`, async () => {
    const ev = recorded(c.kind)
    const item = convertChatEvent(structuredClone(envelope(ev)))
    const group = doc(render.renderActivityGroup([item], ctx))

    // In the session view, before any task read: one block that already says
    // what happened and carries the whole message, with no opaque id in sight.
    const blocks = group.querySelectorAll('.task-call-card')
    assert.equal(blocks.length, 1, `expected one task-call block; the row drew: ${JSON.stringify(group.body.textContent.slice(0, 200))}`)
    assert.equal(group.querySelectorAll('.tool-line').length, 1, 'the call draws exactly one row')
    assert.equal(blocks[0].querySelector('.task-call-action')?.textContent, c.action)
    assert.equal(blocks[0].querySelector('.pretty-msg-body')?.textContent, c.body(ev))
    assert.doesNotMatch(blocks[0].querySelector('.task-call-action').textContent + blocks[0].querySelector('.task-call-title').textContent + blocks[0].querySelector('.task-call-owner').textContent, /fleet:[0-9a-f]{4}-/, 'no opaque task id in the header')

    // The mounted view resolves the task through the existing task-by-id read.
    assert.equal(typeof render.resolveTaskCall, 'function', 'resolveTaskCall is not exported')
    const descriptor = JSON.parse(group.querySelector('.task-call-operation').getAttribute('data-semantic-operation'))
    assert.equal(descriptor.kind, 'task-call')
    const call = await render.resolveTaskCall(descriptor.call, request, async () => [])
    const card = doc(render.renderTaskCallCard(call, ctx))
    assert.equal(card.querySelector('.task-call-action').textContent, c.action)
    assert.equal(card.querySelector('.task-call-title').textContent, fixture.tasks[call.taskId].description)
    assert.equal(card.querySelector('.task-call-owner').textContent, c.owner)
    assert.equal(card.querySelector('.pretty-msg-body').textContent, c.body(ev))
    // The task id stays behind Details, the existing toggle, until it is opened.
    const header = ['.task-call-action', '.task-call-title', '.task-call-owner'].map(s => card.querySelector(s).textContent).join(' ')
    assert.ok(!header.includes(call.taskId), header)
    assert.equal(card.querySelector('[data-task-call-open="details"]').textContent, 'Details')
  })
}

test('recorded failed close (activity#10681837) says the close failed and why', () => {
  const ev = recorded('close-failed')
  const group = doc(render.renderActivityGroup([convertChatEvent(structuredClone(envelope(ev)))], ctx))
  const block = group.querySelector('.task-call-card')
  assert.ok(block, 'expected a task-call block for the failed close')
  assert.equal(block.querySelector('.task-call-action').textContent, 'Closing failed')
  assert.ok(block.textContent.includes('signal: killed'))
})
