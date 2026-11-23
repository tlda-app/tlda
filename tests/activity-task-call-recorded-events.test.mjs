/**
 * A task-append draws as one block in an agent's session: what happened, the
 * task's name, its owner, then the message. Skip, 2026-11-23 2:23 AM, on a
 * task-append: "some opaque bullshit … it has a number". Approved at 4:10 AM.
 *
 * A delegate or report call that completed (a close is a report call) stays
 * left to its lifecycle card, as on main since 2026-11-11 (chat#10344028): the
 * server writes a delegate, report or task_done event for it, and that card is
 * what the chat draws. A call that failed made no card; it draws as the block.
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

const groupOf = ev => doc(render.renderActivityGroup([convertChatEvent(structuredClone(envelope(ev)))], ctx))

test(`recorded append (activity#${recorded('append').id}) draws one block: Added to, task name, owner, message`, async () => {
  const ev = recorded('append')
  const group = groupOf(ev)

  // In the session view, before any task read: one block that already says
  // what happened and carries the whole message, with no opaque id in sight.
  const blocks = group.querySelectorAll('.task-call-card')
  assert.equal(blocks.length, 1, `expected one task-call block; the row drew: ${JSON.stringify(group.body.textContent.slice(0, 200))}`)
  assert.equal(group.querySelectorAll('.tool-line').length, 1, 'the call draws exactly one row')
  assert.equal(blocks[0].querySelector('.task-call-action')?.textContent, 'Added to')
  assert.equal(blocks[0].querySelector('.pretty-msg-body')?.textContent, ev.input.message)
  assert.doesNotMatch(blocks[0].querySelector('.task-call-action').textContent + blocks[0].querySelector('.task-call-title').textContent + blocks[0].querySelector('.task-call-owner').textContent, /fleet:[0-9a-f]{4}-/, 'no opaque task id in the header')

  // The mounted view resolves the task through the existing task-by-id read.
  assert.equal(typeof render.resolveTaskCall, 'function', 'resolveTaskCall is not exported')
  const descriptor = JSON.parse(group.querySelector('.task-call-operation').getAttribute('data-semantic-operation'))
  assert.equal(descriptor.kind, 'task-call')
  const call = await render.resolveTaskCall(descriptor.call, request, async () => [])
  const card = doc(render.renderTaskCallCard(call, ctx))
  assert.equal(card.querySelector('.task-call-action').textContent, 'Added to')
  assert.equal(card.querySelector('.task-call-title').textContent, fixture.tasks[call.taskId].description)
  assert.equal(card.querySelector('.task-call-owner').textContent, 'Current owner: app-pm-opus')
  assert.equal(card.querySelector('.pretty-msg-body').textContent, ev.input.message)
  // The task id stays behind Details, the existing toggle, until it is opened.
  const header = ['.task-call-action', '.task-call-title', '.task-call-owner'].map(s => card.querySelector(s).textContent).join(' ')
  assert.ok(!header.includes(call.taskId), header)
  assert.equal(card.querySelector('[data-task-call-open="details"]').textContent, 'Details')
})

for (const kind of ['delegate', 'report', 'close']) {
  test(`recorded completed ${kind} (activity#${recorded(kind).id}) draws nothing: its lifecycle card shows it`, () => {
    const ev = recorded(kind)
    assert.equal(ev.status, 'completed')
    assert.equal(render.renderActivityGroup([convertChatEvent(structuredClone(envelope(ev)))], ctx), '')
  })
}

test('recorded failed close (activity#10681837) says the close failed and why', () => {
  const ev = recorded('close-failed')
  const group = groupOf(ev)
  const block = group.querySelector('.task-call-card')
  assert.ok(block, 'expected a task-call block for the failed close')
  assert.equal(block.querySelector('.task-call-action').textContent, 'Closing failed')
  assert.ok(block.textContent.includes('signal: killed'))
})
