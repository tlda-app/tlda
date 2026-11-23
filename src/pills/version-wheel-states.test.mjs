import test from 'node:test'
import assert from 'node:assert/strict'
import * as currency from './build-currency.mjs'
import * as progress from './build-progress-label.mjs'
import * as queueLabel from './build-queue-label.mjs'
import { timeShort } from '../../shared/time-short.mjs'

// The four approved states of the version wheel's top row and the build pill
// (text mockups chat#10675767): idle, latest save building, a second save
// queued behind it, failed. Each test reads the wheel row and the pill text
// through the functions the two components call.
//
// Namespace imports so a function a revision lacks fails its own test instead
// of the whole file.

const now = new Date('2026-11-23T07:20:00Z')
const at = hhmm => `2026-11-23T${hhmm}:00Z`
const t = iso => timeShort(iso, now)
const fmt = ts => timeShort(ts, now)

const REV_1207 = '1207aaaa00000000000000000000000000000000'
const REV_1212 = '1212bbbb00000000000000000000000000000000'
const REV_1213 = '1213cccc00000000000000000000000000000000'

function wheelRow(verdictInput, savedAt) {
  const verdict = currency.describeBuildCurrency({ ...verdictInput, now: now.getTime() })
  const savedHash = currency.shortRevision(verdictInput.savedRevision)
  // The component's condition for showing the row at all, unchanged.
  const shown = verdict.loud || verdict.state === 'stale-building' || verdict.state === 'stale-queued'
  if (!shown) return null
  return currency.wheelSaveEntryText({ state: verdict.state, savedHash, savedTime: savedAt ? t(savedAt) : null })
}

// The pill's compiling text goes through `buildProgressLabel`, which every
// revision has; a revision without `buildingSaveLabel` passes no building text,
// so it fails on the label rather than on a missing function.
function compilingPill({ running, savedRevision, savedAt, queued }) {
  const building = progress.buildingSaveLabel?.({ running, savedRevision, savedAt, queued, formatTime: fmt }) ?? null
  return progress.buildProgressLabel({ visible: true, phase: 'compiling', detail: '[3/12] chapter-intro', activityLabel: '', building })
}

test('state 1, idle: no wheel row, and the pill says built <time>', () => {
  const row = wheelRow({
    renderedRevision: REV_1213, renderedSeq: 13, savedRevision: REV_1213, savedSeq: 13,
    status: 'success', queued: false, lastBuild: at('07:13'),
  }, at('07:13'))
  assert.equal(row, null)
  const built = Date.parse(at('07:13'))
  assert.equal(
    queueLabel.queueLastCompact({ last: { disposition: 'built', revision: REV_1213, acceptSeq: 13, timestamp: built }, subject: 'example-paper', now }),
    `built ${t(at('07:13'))}`,
  )
})

test('state 2, latest save building: wheel row <time> · building', () => {
  const row = wheelRow({
    renderedRevision: REV_1207, renderedSeq: 7, savedRevision: REV_1212, savedSeq: 12,
    status: 'building', queued: false, lastBuild: at('07:12'),
  }, at('07:12'))
  assert.equal(row, `${t(at('07:12'))} · building`)
})

test('state 2, latest save building: pill building the <time> save', () => {
  assert.equal(
    compilingPill({ running: { sourceRevision: REV_1212, acceptedAt: at('07:12') }, savedRevision: REV_1212, savedAt: at('07:12'), queued: false }),
    `building the ${t(at('07:12'))} save`,
  )
})

test('state 3, second save queued: wheel row <time> · queued', () => {
  const row = wheelRow({
    renderedRevision: REV_1207, renderedSeq: 7, savedRevision: REV_1213, savedSeq: 13,
    status: 'building', queued: true, lastBuild: at('07:12'),
  }, at('07:13'))
  assert.equal(row, `${t(at('07:13'))} · queued`)
})

test('state 3, second save queued: pill names both saves on two lines', () => {
  assert.equal(
    compilingPill({ running: { sourceRevision: REV_1212, acceptedAt: at('07:12') }, savedRevision: REV_1213, savedAt: at('07:13'), queued: true }),
    `building the ${t(at('07:12'))} save\n${t(at('07:13'))} save queued`,
  )
})

test('state 4, failed: wheel <time> · failed, pill failed · <doc>', () => {
  const row = wheelRow({
    renderedRevision: REV_1207, renderedSeq: 7, savedRevision: REV_1212, savedSeq: 12,
    status: 'error', queued: false, lastBuild: at('07:05'),
  }, at('07:05'))
  assert.equal(row, `${t(at('07:05'))} · failed`)
  assert.equal(
    queueLabel.queueSummaryLabel({ current: null, last: { disposition: 'failed', revision: REV_1212, acceptSeq: 12 }, recentTerminal: true, subject: 'manuscript' }),
    'failed · manuscript',
  )
})

// A server that does not send the save times: the wheel and pill keep today's text.
test('without the save times the wheel names the revision and the pill keeps the compiler line', () => {
  const row = wheelRow({
    renderedRevision: REV_1207, renderedSeq: 7, savedRevision: REV_1212, savedSeq: 12,
    status: 'building', queued: false, lastBuild: at('07:12'),
  }, null)
  assert.equal(row, `${currency.shortRevision(REV_1212)} · not built`)
  assert.equal(
    compilingPill({ running: null, savedRevision: REV_1212, savedAt: null, queued: false }),
    'compiling [3/12] chapter-intro',
  )
  // Queued alone does not say a save of this project is building: no running
  // build named, no two-line pill.
  assert.equal(
    compilingPill({ running: { sourceRevision: REV_1213, acceptedAt: null }, savedRevision: REV_1213, savedAt: at('07:13'), queued: true }),
    'compiling [3/12] chapter-intro',
  )
})
