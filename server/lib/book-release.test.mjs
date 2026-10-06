import assert from 'node:assert/strict'
import test from 'node:test'

import {
  annotateReleased,
  linkTargetSource,
  parseScheduleData,
  releasedSources,
  scheduleYear,
  sessionDateIso,
} from './book-release.mjs'

// A schedule in the real file's syntax: escaped brackets, a double-quoted
// payload, a unicode minus, a date range, a spring row. Small enough to
// assert by hand, shaped exactly like SCHEDULE_CONTENT.
const PY = `SCHEDULE_DATES = [
    'Th Aug 27',
    'T Sep 1',
    'Th Sep 3',
    'T Jan 5',
    'Dec 10-19',
]

SCHEDULE_CONTENT = [
    ('section', 'Part 1: One-Sample Inference'),
    ('session', '[Intro](chapters/chapter-social-pressure-experiment.qmd) \\u00b7 *[HW \\u22121](homework/homework-setup.html) out \\\\[[download zip](homework/handouts/homework-setup-handout.zip)\\\\]*'),
    ('session', "[Sampling](chapters/chapter-sampling.qmd)"),
    ('session', '[Estimates](chapters/chapter-point-and-interval-estimates.qmd) \\u00b7 *HW 0 due \\\\[[solutions](homework/homework-descriptive-solutions.html)\\\\] \\u00b7 [HW 1](homework/homework-calibration.html) out \\\\[[download zip](homework/handouts/homework-calibration-handout.zip)\\\\]*'),
    ('session', '[Spring Chapter](chapters/chapter-spring.qmd)'),
    ('session', '**Exam 1**'),
]
`

const INDEX = `---
title: "Prediction, Inference, and Causality I"
subtitle: "DATASCI 285 \\u00b7 Fall 2026"
---

## Schedule
`

test('parses the real syntax: escapes, double quotes, unicode', () => {
  const { dates, entries } = parseScheduleData(PY)
  assert.deepEqual(dates, ['Th Aug 27', 'T Sep 1', 'Th Sep 3', 'T Jan 5', 'Dec 10-19'])
  const kinds = entries.map(entry => entry.kind)
  assert.deepEqual(kinds, ['section', 'session', 'session', 'session', 'session', 'session'])
  // Escapes decoded the way Python decodes them: \\[ is a visible bracket.
  assert.match(entries[1].payload, /\[download zip\]\(homework\/handouts\/homework-setup-handout\.zip\)/)
})

test('refuses rather than parses halfway', () => {
  assert.throws(() => parseScheduleData('SCHEDULE_DATES = []\nSCHEDULE_CONTENT = []\n'), /empty/)
  assert.throws(() => parseScheduleData('no schedules here'), /not found/)
  assert.throws(
    () => parseScheduleData('SCHEDULE_DATES = [\n]\nSCHEDULE_CONTENT = [\n]\n'),
    /empty/,
  )
  assert.throws(() => scheduleYear('no subtitle here'), /no term year/)
  assert.throws(() => sessionDateIso('someday', 2026), /unreadable meeting date/)
})

test('dates: ranges start, spring rolls the year', () => {
  assert.equal(sessionDateIso('Th Aug 27', 2026), '2026-08-27')
  assert.equal(sessionDateIso('Dec 10-19', 2026), '2026-12-10')
  assert.equal(sessionDateIso('T Jan 5', 2026), '2027-01-05')
  assert.equal(scheduleYear(INDEX), 2026)
})

test('link targets resolve to sources the way rolling_book_spec does', () => {
  assert.equal(linkTargetSource('chapters/chapter-sampling.qmd'), 'chapters/chapter-sampling.qmd')
  assert.equal(linkTargetSource('homework/homework-setup.html'), 'homework/homework-setup.qmd')
  assert.equal(
    linkTargetSource('homework/homework-descriptive-solutions.html'),
    'homework/homework-descriptive.solutions.qmd',
  )
  assert.equal(linkTargetSource('chapters/chapter-x.qmd#section'), 'chapters/chapter-x.qmd')
  assert.equal(linkTargetSource('https://example.com/x.html'), null)
  assert.equal(linkTargetSource('/absolute/path.html'), null)
  assert.equal(linkTargetSource('homework/handouts/hw.zip'), null)
})

test('today is included, future is not, unscheduled never is', () => {
  const { dates, entries } = parseScheduleData(PY)
  const year = scheduleYear(INDEX)
  // The last day of the fall block: everything dated is out.
  const released = releasedSources({ dates, entries, year, today: '2026-09-03' })
  assert.deepEqual([...released].sort(), [
    'chapters/chapter-point-and-interval-estimates.qmd',
    'chapters/chapter-sampling.qmd',
    'chapters/chapter-social-pressure-experiment.qmd',
    'homework/homework-calibration.qmd',
    'homework/homework-descriptive.solutions.qmd',
    'homework/homework-setup.qmd',
  ])
  // One day earlier: Sep 3's session (estimates, HW1) has not happened.
  const before = releasedSources({ dates, entries, year, today: '2026-09-02' })
  assert.ok(!before.has('chapters/chapter-point-and-interval-estimates.qmd'))
  assert.ok(!before.has('homework/homework-calibration.qmd'))
  assert.ok(before.has('chapters/chapter-sampling.qmd'))
  // The spring row and the exam row name sources only past their dates.
  assert.ok(!released.has('chapters/chapter-spring.qmd'))
  const spring = releasedSources({ dates, entries, year, today: '2027-01-05' })
  assert.ok(spring.has('chapters/chapter-spring.qmd'))
})

test('sessions and dates must align, or nothing is released', () => {
  const { entries } = parseScheduleData(PY)
  assert.throws(
    () => releasedSources({ dates: ['Th Aug 27'], entries, year: 2026, today: '2026-09-03' }),
    /session entries but .* meeting dates/,
  )
})

test('annotation: data by the set, structure by rule', () => {
  const items = [
    'index.qmd',
    'chapters/chapter-social-pressure-experiment.qmd',
    'homework/homework-setup.qmd',
    'part1-one-sample.qmd',
    'chapters/chapter-sampling.qmd',
    'chapters/chapter-future.qmd',
    'part1-empty.qmd',
    'chapters/chapter-also-future.qmd',
    'references.qmd',
  ]
  const levels = new Map([
    ['part1-one-sample.qmd', 'part'],
    ['part1-empty.qmd', 'part'],
  ])
  const released = new Set([
    'chapters/chapter-social-pressure-experiment.qmd',
    'homework/homework-setup.qmd',
    'chapters/chapter-sampling.qmd',
  ])
  const flags = annotateReleased(items, levels, released)
  assert.equal(flags.get('index.qmd'), true)
  assert.equal(flags.get('references.qmd'), true)
  assert.equal(flags.get('chapters/chapter-sampling.qmd'), true)
  assert.equal(flags.get('chapters/chapter-future.qmd'), false)
  // A part is released exactly when it heads a released member.
  assert.equal(flags.get('part1-one-sample.qmd'), true)
  assert.equal(flags.get('part1-empty.qmd'), false)
})
