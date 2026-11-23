import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { convertChatEvent } from '../src/fleet/convert-chat-event.mjs'
import { renderActivityGroup, taskCallDescriptor, resolveTaskCall, renderTaskCallCard } from '../src/fleet/activity-render.mjs'

// Recorded activity envelopes: append 10672092, file-backed delegate 10672614,
// report 10675503, close 10672765, file-backed default-task report 10675214.
// Identifying prose, machine paths and routing IDs are redacted. Preserve tool
// input shapes, result shapes, correlation IDs, timestamps and completion states.
const events = [
  { id: 10672092, timestamp: '2026-11-23T07:19:27.000Z', from: 'fleet:manager', type: 'activity', text: 'tlda/task-append', metadata: { tool: 'tlda/task-append', status: 'completed', correlationId: 'toolu_append', input: { task_id: 'fleet:aaaa-123456', message: 'Read the session.\n\nSend the findings to the app owner.' }, result: { line: 'Appended to [fleet:aaaa-123456] for fleet:worker (59 chars).' } } },
  { id: 10672614, timestamp: '2026-11-23T07:24:25.291Z', from: 'fleet:manager', type: 'activity', text: 'tlda/delegate', metadata: { tool: 'tlda/delegate', status: 'completed', correlationId: 'toolu_01E2hmVAoHYqRvizhUtXYdQp', activityLatency: { jsonlTs: '2026-11-23T07:24:11.757Z' }, resultTaskId: 'fleet:aaaa-123456', arg: 'Task rendering', input: { mint: { name: 'worker', model: 'sol', effort: 'medium', permissionRequest: 'app-dev', cwd: '/workspace/app' }, file: '/workspace/brief.md', selector: 'taskrender', description: 'Task rendering' }, result: { line: 'Minted worker and delegated [fleet:aaaa-123456] to fleet:worker: Task rendering' } } },
  { id: 10675503, timestamp: '2026-11-23T08:24:10.117Z', from: 'fleet:worker', type: 'activity', text: 'tlda/report', metadata: { tool: 'tlda/report', status: 'completed', correlationId: 'exec-52a67f48-c601-43f0-afe4-abc192024b22', activityLatency: { jsonlTs: '2026-11-23T08:10:17.444Z' }, input: { task_id: 'fleet:aaaa-123456', close: false, summary: 'The accepted labels are implemented.\n\nReal-app checks remain after deployment.', files_changed: ['src/example.tsx'], test_method: 'TypeScript and focused tests.', verified: true }, result: { line: 'Report accepted for task: Task rendering.' } } },
  { id: 10672765, timestamp: '2026-11-23T07:25:32.540Z', from: 'fleet:manager', type: 'activity', text: 'tlda/report', metadata: { tool: 'tlda/report', status: 'completed', correlationId: 'toolu_01AnZBBp8ehcatG6y7PCoJzZ', input: { task_id: 'fleet:aaaa-123456', close: true, reason: 'superseded', summary: 'Duplicate. The same brief is running on the replacement task.' }, result: { line: 'Report accepted. Closed task: Task rendering.' } } },
]
const task = { id: 'fleet:aaaa-123456', agent: 'fleet:worker', delegated_by: 'fleet:manager', description: 'Task rendering', message: 'The original brief.\n\nA later unrelated addition.' }
const ctx = { agentLabel: id => ({ 'fleet:worker': 'worker', 'fleet:manager': 'manager' }[id] || id), getNickClass: () => '', getAgents: () => [], getTasks: () => [task], renderMarkdown: s => s }
const delegation = { id: 10672589, from: 'fleet:manager', type: 'delegate', timestamp: '2026-11-23T07:24:11.000Z', task_id: task.id, metadata: { message: 'Find the session renderer.\n\nSend a proposal before implementing.' } }
const request = async (kind, input) => kind === 'task-by-id' ? { task } : kind === 'task-events' ? { events: [delegation] } : { event: { ...report, id: input.event_id } }
const doc = html => new JSDOM(html).window.document

for (const [i, action] of ['Added to', 'Delegated', 'Reported on', 'Closed'].entries()) {
  test(`recorded ${events[i].metadata.tool} ${action}: one named block with owner and the actual message`, async () => {
    const item = convertChatEvent(structuredClone(events[i]))
    // A completed delegate or report (a close included) is left to its
    // lifecycle card (2026-11-11, chat#10344028); only the append draws here.
    if (i === 0) {
      const initial = doc(renderActivityGroup([item], ctx))
      assert.equal(initial.querySelectorAll('.task-call-card').length, 1)
      assert.equal(initial.querySelectorAll('.tool-line').length, 1)
    } else {
      assert.equal(renderActivityGroup([item], ctx), '')
    }
    const call = await resolveTaskCall(taskCallDescriptor(item), request, async () => [])
    const card = doc(renderTaskCallCard(call, ctx))
    assert.equal(card.querySelector('.task-call-action').textContent, action)
    assert.equal(card.querySelector('.task-call-title').textContent, 'Task rendering')
    assert.equal(card.querySelector('.task-call-owner').textContent, i === 1 ? 'To worker · by manager' : 'Current owner: worker')
    assert.equal(card.querySelector('.pretty-msg-body').textContent, i === 1 ? delegation.metadata.message : events[i].metadata.input.message || events[i].metadata.input.summary)
    assert.ok(!card.body.textContent.includes('fleet:aaaa-123456'), 'opaque IDs stay in Details')
    assert.ok(!card.body.textContent.includes('A later unrelated addition.'), 'the call never substitutes the current whole brief')
  })
}

const report = { id: 10674529, type: 'report', from: 'fleet:worker', task_id: task.id, timestamp: '2026-11-23T07:56:33.678Z', text: '## Review packet\n\nProposal ready; implementation remains held.', metadata: { close_requested: false } }
test('recorded file-backed report without task_id uses its actual report event and original call time', async () => {
  const item = convertChatEvent({ id: 10675214, type: 'activity', timestamp: '2026-11-23T08:17:30.558Z', from: 'fleet:worker', metadata: { tool: 'tlda/report', status: 'completed', input: { close: false, file: '/workspace/proposal.md', selector: 'review-packet', verified: true }, activityLatency: { jsonlTs: '2026-11-23T07:56:33.901Z' }, result: { line: 'Report accepted for task: Task rendering.' } } })
  const call = await resolveTaskCall(taskCallDescriptor(item), request, async (_query, _limit, filters) => {
    assert.ok(filters.before < '2026-11-23T07:57:00Z', 'delayed ingestion does not shift the matching window')
    return [report]
  })
  assert.equal(call.taskId, task.id)
  assert.equal(call.body, report.text)
})

test('a file-backed append shows its own follow-up, without later appends or the whole task', async () => {
  const call = { ...taskCallDescriptor(convertChatEvent(events[0])), input: { task_id: task.id, file: '/workspace/note.md' }, body: '' }
  const appended = { ...task, message: 'Original brief\n\n---\n\n### Appended by fleet:manager\n<!-- tlda-append-operation: first -->\n\nAt: 2026-11-23T07:19:26.000Z\n\nThe first note.\n\n---\n\n### Appended by fleet:manager\n\nAt: 2026-11-23T07:22:00.000Z\n\nA later note.' }
  const resolved = await resolveTaskCall(call, async () => ({ task: appended }), async () => [])
  assert.equal(resolved.body, 'The first note.')
})

test('queued, failed and still-running calls never claim the operation succeeded', async () => {
  for (const state of [{ status: 'started' }, { status: 'error', error: 'Not authorized.' }, { status: 'completed', result: 'Report queued durably for Task rendering.' }]) {
    const call = { ...taskCallDescriptor(convertChatEvent(events[2])), ...state }
    assert.notEqual(doc(renderTaskCallCard(call, ctx)).querySelector('.task-call-action').textContent, 'Reported on')
  }
  const pending = { ...taskCallDescriptor(convertChatEvent(events[2])), taskId: '', body: '', status: 'started' }
  assert.deepEqual(await resolveTaskCall(pending, () => { throw new Error('must not read a prior report') }), pending)
})

test('long messages retain every line, with a several-line show-all fold and Details kept separate', () => {
  const call = { ...taskCallDescriptor(convertChatEvent(events[0])), body: Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`).join('\n') }
  const closed = doc(renderTaskCallCard(call, ctx))
  assert.ok(closed.querySelector('.code-collapsed').textContent.includes('Line 20'))
  assert.equal(closed.querySelector('[data-task-call-open="message"]').textContent, 'show all')
  assert.equal(closed.querySelector('[data-task-call-open="details"]').textContent, 'Details')
  const open = doc(renderTaskCallCard(call, ctx, { expanded: true, details: true }))
  assert.equal(open.querySelector('.code-collapsed'), null)
  assert.ok(open.querySelector('pre').textContent.includes('fleet:aaaa-123456'))
})

test('unrelated tool rows and delegation help keep their existing renderer', () => {
  const items = [
    { from: 'fleet:worker', _toolName: 'Read', _toolInput: { file_path: '/workspace/notes.md' } },
    { from: 'fleet:worker', _toolName: 'tlda/delegate', _toolInput: { help: true }, _toolStatus: 'completed', _toolResult: { line: 'Choices' } },
  ]
  const html = doc(renderActivityGroup(items, ctx))
  assert.equal(html.querySelector('.task-call-card'), null)
  assert.equal(html.querySelectorAll('.tool-line').length, 2)
  assert.equal(html.querySelector('.tool-arg').textContent, 'read notes.md')
})
