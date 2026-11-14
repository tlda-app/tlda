/**
 * The "DM, tools hidden" rung keeps what the agent wrote in its terminal.
 *
 * Skip, 2026-11-14, chat#10481277 and chat#10481280: "I'm not getting terminal
 * text for this astra agent I'm working with ... I must get terminal text for
 * all agents. Because they sometimes think that's a communication to me." The
 * quiet rung dropped every activity event, and an agent's terminal prose is an
 * activity event (`tool: '_text'`), so it went with the tool calls.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

import { renderActivityGroup } from '../src/fleet/activity-render.mjs'
import { convertChatEvent } from '../src/fleet/convert-chat-event.mjs'
import { quietTrafficHidesEvent, quietTrafficSuppressesActivity } from '../shared/filter-semantics.mjs'

const CTX = {
  agentLabel: () => 'hw7-writer-astra',
  getNickClass: () => '',
  getAgents: () => [],
  renderMarkdown: value => value,
  highlightSyntax: value => value,
  langFromFilePath: () => '',
}

const activity = (id, tool, arg, extra = {}) => convertChatEvent({
  id,
  type: 'activity',
  from: 'fleet:astra',
  text: tool,
  timestamp: `2026-11-14T11:3${id}:00.000Z`,
  metadata: { tool, arg, ...extra },
})

const PROSE = 'I should only have removed “dollars.” The proposal again uses a true effect of 2,000.'
const events = [
  activity(1, '_reasoning', 'Thinking about which effect size to use'),
  activity(2, 'tlda.inbox', '{}'),
  activity(3, '_text', PROSE),
  activity(4, 'Bash', 'python3 - <<PY', { input: { command: 'python3 - <<PY' } }),
]

test('the quiet rung applies only to a DM filter in quiet mode', () => {
  assert.equal(quietTrafficSuppressesActivity([[['dm', 'fleet:astra']]], 'quiet'), true)
  assert.equal(quietTrafficSuppressesActivity([[['dm', 'fleet:astra']]], 'normal'), false)
})

test('tools hidden keeps terminal prose and drops tool calls and reasoning', () => {
  const kept = events.filter(m => !quietTrafficHidesEvent(m))
  assert.deepEqual(kept.map(m => m._dbId), [3])
  const doc = new JSDOM(renderActivityGroup(kept, CTX)).window.document
  assert.equal(doc.querySelectorAll('.activity-text-block').length, 1)
  assert.match(doc.querySelector('.activity-text-block').textContent, /removed “dollars\.”/)
  assert.equal(doc.querySelectorAll('.tool-line').length, 0)
  assert.equal(doc.querySelectorAll('.activity-reasoning-block').length, 0)
})

// Positive control: the same events, unfiltered, do draw the tool lines and the
// reasoning, so their absence above is the filter's doing.
test('without the quiet rung the same group draws tools and reasoning too', () => {
  const doc = new JSDOM(renderActivityGroup(events, CTX)).window.document
  assert.equal(doc.querySelectorAll('.activity-text-block').length, 1)
  assert.ok(doc.querySelectorAll('.tool-line').length >= 2)
  assert.equal(doc.querySelectorAll('.activity-reasoning-block').length, 1)
})

test('terminal text that is only harness tags draws no card at all', () => {
  const tagsOnly = [activity(5, '_text', '<system-reminder>internal</system-reminder>\n<task-notification>x</task-notification>')]
  assert.equal(tagsOnly.every(m => !quietTrafficHidesEvent(m)), true)
  assert.equal(renderActivityGroup(tagsOnly, CTX), '')
})
