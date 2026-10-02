// The stall probe's mirror image: a panel whose rows collapse to zero with the
// filter unchanged must name itself in client.log. A refilter legitimately
// empties the list; same-filter N→0 is the "chat blanks out if i let it sit"
// report, and the record carries the memo's input length so the first question
// — buffer wiped (input 0) or render dropped held rows (input nonzero) — is
// answered without a second instrument.
import assert from 'node:assert/strict'
import test from 'node:test'

import { notePanelTail, noteBufferMatch } from '../src/fleet/chat-freeze-probe.mjs'
import { log } from '../src/logger.ts'

let captured = []
const realMetric = log.metric
log.metric = (ns, msg, data) => { captured.push({ ns, msg, data }) }
// NOTE: intentionally not restored — this file owns log.metric for its process,
// and node:test runs files in separate processes.

function blanks() {
  return captured.filter((c) => c.msg.startsWith('PANEL BLANKED'))
}

let seq = 0
function panel() {
  seq += 1
  return `test-panel-${seq}`
}
function tail({ count, dbId = 100, eventId = 1000, filterKey = 'F1', bufferKey = 'chat:test', eventCount = null }) {
  return { messageCount: count, lastDbId: dbId, lastEventId: eventId, filterKey, bufferKey, eventCount }
}

test('same-filter rows N→0 emits PANEL BLANKED with the collapse state', () => {
  const p = panel()
  const before = blanks().length
  notePanelTail(p, tail({ count: 12, dbId: 100, eventCount: 14 }))
  notePanelTail(p, tail({ count: 0, dbId: null, eventId: 1040, eventCount: 0 }))
  const fresh = blanks().slice(before)
  assert.equal(fresh.length, 1)
  assert.equal(fresh[0].ns, 'chat-freeze')
  assert.equal(fresh[0].data.panelId, p)
  assert.equal(fresh[0].data.prevCount, 12)
  assert.equal(fresh[0].data.messageCount, 0)
  assert.equal(fresh[0].data.eventCount, 0)
  assert.equal(fresh[0].data.filterKey, 'F1')
  assert.equal(fresh[0].data.bufferKey, 'chat:test')
})

test('blank record distinguishes render-drop (input held) from buffer wipe', () => {
  const p = panel()
  const before = blanks().length
  notePanelTail(p, tail({ count: 5, dbId: 50, eventCount: 5 }))
  notePanelTail(p, tail({ count: 0, dbId: null, eventId: 1010, eventCount: 5 }))
  const fresh = blanks().slice(before)
  assert.equal(fresh.length, 1)
  assert.equal(fresh[0].data.prevCount, 5)
  assert.equal(fresh[0].data.eventCount, 5)
})

test('initial mount baselines silently, whether empty or full', () => {
  const before = blanks().length
  notePanelTail(panel(), tail({ count: 0, dbId: null }))
  notePanelTail(panel(), tail({ count: 9, dbId: 90 }))
  assert.equal(blanks().length, before)
})

test('refilter N→0 is legitimate and stays silent', () => {
  const p = panel()
  const before = blanks().length
  notePanelTail(p, tail({ count: 12, dbId: 100 }))
  notePanelTail(p, tail({ count: 0, dbId: null, eventId: 1040, filterKey: 'F2' }))
  assert.equal(blanks().length, before)
})

test('partial drops and refills are not blanks', () => {
  const p = panel()
  const before = blanks().length
  notePanelTail(p, tail({ count: 12, dbId: 100 }))
  notePanelTail(p, tail({ count: 4, dbId: 100, eventId: 1010 }))
  notePanelTail(p, tail({ count: 9, dbId: 120, eventId: 1020 }))
  assert.equal(blanks().length, before)
})

test('a second collapse after refill fires again', () => {
  const p = panel()
  const before = blanks().length
  notePanelTail(p, tail({ count: 3, dbId: 30 }))
  notePanelTail(p, tail({ count: 0, dbId: null, eventId: 1010 }))
  notePanelTail(p, tail({ count: 2, dbId: 40, eventId: 1020 }))
  notePanelTail(p, tail({ count: 0, dbId: null, eventId: 1030 }))
  assert.equal(blanks().length - before, 2)
})

test('steady states stay silent', () => {
  const p = panel()
  const before = captured.length
  notePanelTail(p, tail({ count: 7, dbId: 70 }))
  notePanelTail(p, tail({ count: 7, dbId: 70, eventId: 1001 }))
  notePanelTail(p, tail({ count: 7, dbId: 70, eventId: 1002 }))
  assert.equal(captured.length, before)
})

test('buffer matches do not trip the blank on a quiet panel', () => {
  // noteBufferMatch feeds the STALL denominator only; the blank verdict reads
  // the tail transition, so matching traffic without a collapse stays silent.
  const p = panel()
  const before = blanks().length
  notePanelTail(p, tail({ count: 2, dbId: 20 }))
  noteBufferMatch('chat:test')
  notePanelTail(p, tail({ count: 2, dbId: 20, eventId: 1001 }))
  assert.equal(blanks().length, before)
})
