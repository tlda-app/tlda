import test from 'node:test'
import assert from 'node:assert/strict'
import * as currency from './build-currency.mjs'
import * as progress from './build-progress-label.mjs'
import * as queueLabel from './build-queue-label.mjs'
import { projectRevisionStatus } from '../../server/lib/project-revision-status.mjs'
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

// The pill through a LaTeX build, which sends this document no compiler line:
// the sequence the real-browser check ran on testing (report#10686192). The pill
// text is the component's precedence -- queue summary, then the live label, then
// the last result -- with the live label given no compiler phase at all.
test('the pill says building the <time> save for the whole build, with no compiler output', () => {
  const REV_0815 = '0815dddd00000000000000000000000000000000'
  const REV_0816 = '0816eeee00000000000000000000000000000000'
  const lastBuilt = { disposition: 'built', revision: REV_1213, acceptSeq: 13, timestamp: Date.parse(at('07:11')) }
  const pill = ({ record, activityLabel = '', recentTerminal = false, last = lastBuilt }) => {
    const building = progress.buildingSaveLabel({
      running: record.runningBuild, savedRevision: record.sourceRevision, savedAt: record.acceptedAt,
      queued: record.buildQueued, formatTime: fmt,
    })
    const summary = queueLabel.queueSummaryLabel({ current: null, last, recentTerminal, subject: 'manuscript' })
    const live = progress.buildProgressLabel({ visible: false, phase: null, detail: null, activityLabel, building })
    return summary || live || queueLabel.queueLastCompact({ last, subject: 'manuscript', now })
  }
  const running0815 = { sourceRevision: REV_0815, acceptSeq: 15, acceptedAt: at('07:15') }

  // The 8:15 save is building; nothing has come from the compiler.
  const building = { sourceRevision: REV_0815, acceptedAt: at('07:15'), buildQueued: false, runningBuild: running0815 }
  assert.equal(pill({ record: building }), `building the ${t(at('07:15'))} save`)
  // The file's edit note does not hide the build.
  assert.equal(pill({ record: building, activityLabel: 'Not being edited · last changed 7:15 AM by example-author' }), `building the ${t(at('07:15'))} save`)

  // The 8:16 save arrives mid-build and waits.
  const queued = { sourceRevision: REV_0816, acceptedAt: at('07:16'), buildQueued: true, runningBuild: running0815 }
  assert.equal(pill({ record: queued }), `building the ${t(at('07:15'))} save\n${t(at('07:16'))} save queued`)

  // The 8:15 build is done: its result shows for four seconds, then the 8:16 build.
  const doneLast = { disposition: 'built', revision: REV_0815, acceptSeq: 15, timestamp: Date.parse(at('07:16')) }
  const second = { sourceRevision: REV_0816, acceptedAt: at('07:16'), buildQueued: false, runningBuild: { sourceRevision: REV_0816, acceptSeq: 16, acceptedAt: at('07:16') } }
  assert.equal(pill({ record: second, recentTerminal: true, last: doneLast }), 'done · manuscript')
  assert.equal(pill({ record: second, last: doneLast }), `building the ${t(at('07:16'))} save`)

  // Both done: idle.
  const idle = { sourceRevision: REV_0816, acceptedAt: at('07:16'), buildQueued: false, runningBuild: null }
  assert.equal(pill({ record: idle, last: { ...doneLast, revision: REV_0816, acceptSeq: 16, timestamp: Date.parse(at('07:17')) } }), `built ${t(at('07:17'))}`)
})

test('wheel distinguishes queue receipts from a save with no recorded build', () => {
  const row = { project: 'paper', sourceRevision: REV_1212, acceptSeq: 12, build: { state: 'pending' } }
  const shown = (receipt, savedAt = at('07:12')) => {
    const status = projectRevisionStatus([row], { submission: () => receipt && {
      project: row.project, revision: row.sourceRevision, ...receipt,
    } })
    return wheelRow({ renderedRevision: REV_1207, renderedSeq: 7, savedRevision: status.sourceRevision,
      savedSeq: status.acceptSeq, status: status.status, queued: receipt?.state === 'pending' }, savedAt)
  }
  const time = t(at('07:12'))
  assert.equal(shown({ state: 'pending' }), time + ' · queued')
  assert.equal(shown({ state: 'running' }), time + ' · building')
  assert.equal(shown({ state: 'failed' }), time + ' · failed')
  assert.equal(shown(null), '1212bbb · not built')
  for (const reason of ['superseded', 'needs-rebase']) {
    assert.equal(shown({ state: 'killed', reason }), time + ' · superseded')
    assert.equal(shown({ state: 'killed', reason }, null), '1212bbb · superseded')
  }
})

test('the wheel keeps the finished save entry until its built row arrives', () => {
  const rows = [{ key: REV_1207, hash: 'shadow1207', timestamp: Date.parse(at('12:07')) }]
  const current = currency.describeBuildCurrency({ renderedRevision: REV_1212, renderedSeq: 2, savedRevision: REV_1212, savedSeq: 2, status: 'success', lastBuild: at('12:12'), now: now.getTime() })
  assert.equal(current.state, 'current')
  // Sentinel already shows the save; the record has not listed it yet.
  assert.equal(currency.wheelHoldsSaveEntry({ state: current.state, savedRevision: REV_1212, builtRows: rows }), true)
  assert.equal(currency.wheelSaveEntryText({ state: 'stale-building', savedHash: '1212bbb', savedTime: '12:12' }), '12:12 · building')
  // The row arrives: the entry goes, and the row is the newest save.
  assert.equal(currency.wheelHoldsSaveEntry({ state: current.state, savedRevision: REV_1212, builtRows: [{ key: REV_1212 }, ...rows] }), false)
  // Only a rendered-equals-saved verdict holds; other states keep their own rule,
  // and a record without built saves never holds.
  for (const state of ['source-only', 'stale-dead', 'failed', 'building']) {
    assert.equal(currency.wheelHoldsSaveEntry({ state, savedRevision: REV_1212, builtRows: rows }), false, state)
  }
  assert.equal(currency.wheelHoldsSaveEntry({ state: 'current', savedRevision: REV_1212, builtRows: null }), false)
})
