/**
 * "Chat only": an added choice on the chat's traffic rail that shows messages
 * and hides every activity row (tool calls, reasoning, terminal prose) and the
 * terminal rows. Dan's ask via Skip, 2026-11-23 (chat#10666888); decided as an
 * added option with the default and every existing rung unchanged.
 *
 * The existing rungs must keep terminal text (chat#10481280), so this file also
 * pins that the quiet rung and the default still show it.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { convertChatEvent } from '../src/fleet/convert-chat-event.mjs'
import {
  buildFleetAgentFilter,
  buildFleetDmFilter,
  chatOnlyTrafficHidesEvent,
  chatOnlyTrafficSuppressesRows,
  classifyFleetComposerTrafficMode,
  filterForFleetComposerTrafficMode,
  nextFleetComposerTrafficMode,
  quietTrafficHidesEvent,
  quietTrafficSuppressesActivity,
} from '../shared/filter-semantics.mjs'

const ev = (id, type, extra = {}) => convertChatEvent({
  id,
  type,
  from: 'fleet:astra',
  recipients: ['fleet:skip'],
  text: extra.text || type,
  timestamp: `2026-11-23T10:0${id}:00.000Z`,
  metadata: extra.metadata || {},
})

const events = [
  ev(1, 'chat', { text: 'Here is the draft.' }),
  ev(2, 'activity', { metadata: { tool: '_text', arg: 'I think Skip wants the draft.' } }),
  ev(3, 'activity', { metadata: { tool: 'Bash', arg: 'ls' } }),
  ev(4, 'activity', { metadata: { tool: '_reasoning', arg: 'thinking' } }),
  ev(5, 'terminal_attention', { metadata: { reason: 'permission' } }),
  ev(6, 'terminal_card', { metadata: {} }),
  ev(7, 'delegate', { text: 'Please review section 2.' }),
  ev(8, 'report', { text: 'Done: section 2 reviewed.' }),
]

const dm = [[['dm', 'fleet:astra']]]

// The chat's render rule, as FleetChatShape applies it.
const shown = (filter, trafficMode) => events.filter(m =>
  !(quietTrafficSuppressesActivity(filter, trafficMode) && quietTrafficHidesEvent(m)) &&
  !(chatOnlyTrafficSuppressesRows(filter, trafficMode) && chatOnlyTrafficHidesEvent(m)))
  .map(m => m._dbId)

test('chat only shows messages and hides activity and terminal rows', () => {
  assert.deepEqual(shown(dm, 'chat'), [1, 7, 8])
})

test('the default and the quiet rung are unchanged and keep terminal text', () => {
  assert.deepEqual(shown(dm, 'normal'), [1, 2, 3, 4, 5, 6, 7, 8])
  assert.deepEqual(shown(dm, 'quiet'), [1, 2, 5, 6, 7, 8])
  assert.equal(chatOnlyTrafficSuppressesRows(dm, 'normal'), false)
  assert.equal(chatOnlyTrafficSuppressesRows(dm, 'quiet'), false)
})

test('chat only applies only to a DM filter', () => {
  assert.equal(chatOnlyTrafficSuppressesRows(buildFleetAgentFilter('astra'), 'chat'), false)
  assert.equal(chatOnlyTrafficSuppressesRows([], 'chat'), false)
})

test('the rail classifies chat only and leaves the existing modes as they were', () => {
  const dmFilter = buildFleetDmFilter('skip', 'astra')
  assert.equal(classifyFleetComposerTrafficMode(dmFilter, 'chat', 'skip', 'astra'), 'dm-chat')
  assert.equal(classifyFleetComposerTrafficMode(dmFilter, 'quiet', 'skip', 'astra'), 'dm-quiet')
  assert.equal(classifyFleetComposerTrafficMode(dmFilter, 'normal', 'skip', 'astra'), 'dm')
  assert.equal(classifyFleetComposerTrafficMode(buildFleetAgentFilter('astra'), 'normal', 'skip', 'astra'), 'agent')
  assert.equal(classifyFleetComposerTrafficMode(dm, 'chat', 'skip', ''), 'dm-chat')
  assert.equal(classifyFleetComposerTrafficMode(dm, 'quiet', 'skip', ''), 'dm-quiet')
  assert.equal(classifyFleetComposerTrafficMode(dm, 'normal', 'skip', ''), 'dm')
  assert.deepEqual(filterForFleetComposerTrafficMode('dm-chat', 'skip', 'astra'), dmFilter)
})

test('the tap cycle over the existing modes is unchanged', () => {
  assert.equal(nextFleetComposerTrafficMode('dm-quiet'), 'dm')
  assert.equal(nextFleetComposerTrafficMode('dm'), 'agent')
  assert.equal(nextFleetComposerTrafficMode('agent'), 'dm-quiet')
  assert.equal(nextFleetComposerTrafficMode('custom'), 'dm-quiet')
  assert.equal(nextFleetComposerTrafficMode('dm-chat'), 'dm-quiet')
})

test('the traffic rail offers Chat only beside the existing choices', () => {
  const shape = readFileSync(new URL('../src/shapes/FleetChatShape.tsx', import.meta.url), 'utf8')
  assert.match(shape, /data-composer-rail-values="dm-chat,dm-quiet,dm,agent"/)
  assert.match(shape, /data-composer-rail-labels="Chat only\|DM\|DM tools\|All"/)
  assert.match(shape, /nextMode === 'dm-chat' \? 'chat'/)
  assert.match(shape, /chatOnlyDmTraffic && chatOnlyTrafficHidesEvent\(m\)/)
})
