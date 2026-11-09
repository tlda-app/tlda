import test from 'node:test'
import assert from 'node:assert/strict'
import { checkDeckSource, checkDeckStates, formatDeckDeliveryCheck } from './deck-delivery-check.mjs'
import { pictureOrderWarnings } from '../../src/linearizeDeckExport.ts'

function themeIssues(code) {
  return checkDeckSource({
    sourceFile: 'deck.qmd',
    sourceContents: [{ file: 'deck.qmd', content: '' }],
    configLayers: [],
    rChunks: [{ file: 'deck.qmd', line: 1, code, include: true }],
    classScssPresent: true,
  }).filter(issue => issue.rule === 'plot-theme')
}

function picture(kind, index, x, y, width, height, elementIdentity = index) {
  return {
    kind,
    figureIndex: kind === 'figure' ? index : null,
    pictureIndex: index,
    elementIdentity,
    layoutRect: { x, y, width, height, left: x, right: x + width, top: y, bottom: y + height },
  }
}

function state(frame, pictures, figureFragmentText = [], { warnings = [], visibleTextFragments = [] } = {}) {
  return {
    slideIndex: 1,
    frame,
    box: { x: 0, w: 1000 },
    ruleEvidence: {
      complete: true,
      blocks: [],
      warnings,
      pictures,
      visibleTextFragments,
      figureFragmentText,
      boldText: [],
      overflowPx: 0,
      overflowXPx: 0,
    },
  }
}

function checkStates(first, second) {
  return checkDeckStates({
    slides: [{ index: 0, frames: 2 }],
    states: [state(1, first), state(2, second)],
  })
}

test('a literal false theme_set does not certify the following plot', () => {
  const issues = themeIssues('if(FALSE) theme_set(class.theme()); ggplot(d)')
  assert.ok(issues.some(issue => issue.kind === 'missing-proof'))
  assert.ok(!issues.some(issue => issue.kind === 'violation'))
})

test('a plot in a literal false branch is ignored', () => {
  const issues = themeIssues('theme_set(class.theme()); if(FALSE) { ggplot(d) + whitebg.theme() }; ggplot(d)')
  assert.deepEqual(issues, [])
})

test('accepted class.theme helper internals remain opaque', () => {
  const classIssues = themeIssues('class.theme <- function() whitebg.theme() + theme(); ggplot(d) + class.theme()')
  const simplifiedIssues = themeIssues('simplified.theme <- function() whitebg.theme() + theme(); ggplot(d) + simplified.theme()')
  assert.deepEqual(classIssues, [])
  assert.deepEqual(simplifiedIssues, [])
})

test('a caller modifier applies to a simple plot-returning helper', () => {
  const issues = themeIssues('makeplot <- function() ggplot(d); makeplot() + class.theme()')
  assert.deepEqual(issues, [])
})

test('a disallowed theme_set override inside a plot helper remains a violation beside an allowed theme', () => {
  const issues = themeIssues('makeplot <- function() { theme_set(class.theme() + theme_bw()); ggplot(d) }; makeplot()')
  assert.ok(issues.some(issue => issue.kind === 'violation'))
})

test('an allowed theme_set inside a plot helper remains accepted', () => {
  const issues = themeIssues('makeplot <- function() { theme_set(class.theme()); ggplot(d) }; makeplot()')
  assert.deepEqual(issues, [])
})

test('a later complete theme override is not hidden by an allowed modifier', () => {
  const issues = themeIssues('ggplot(d) + class.theme() + theme_bw()')
  assert.ok(issues.some(issue => issue.kind === 'violation'))
})

test('an unclassified complete theme stays missing-proof instead of adding a style ban', () => {
  const issues = themeIssues('ggplot(d) + theme_void()')
  assert.ok(issues.some(issue => issue.kind === 'missing-proof'))
  assert.ok(!issues.some(issue => issue.kind === 'violation'))
})

test('a direct prohibited plot modifier remains a source violation', () => {
  const issues = themeIssues('ggplot(d) + whitebg.theme()')
  assert.ok(issues.some(issue => issue.kind === 'violation'))
})

test('a conditional theme_set cannot certify a later plot', () => {
  const issues = themeIssues('if (useFancy) theme_set(class.theme()); ggplot(d)')
  assert.ok(issues.some(issue => issue.kind === 'missing-proof'))
})

test('a conditional plot modifier is reported as uncertain instead of a definite violation', () => {
  const allowed = themeIssues('ggplot(d) + if (useFancy) class.theme()')
  const disallowed = themeIssues('ggplot(d) + if (useFancy) theme_bw()')
  assert.ok(allowed.some(issue => issue.kind === 'missing-proof'))
  assert.ok(disallowed.some(issue => issue.kind === 'missing-proof'))
  assert.ok(!disallowed.some(issue => issue.kind === 'violation'))
})

test('an unrecognized theme helper in theme_set remains unproven beside an allowed helper', () => {
  const issues = themeIssues('theme_set(class.theme() + custom.theme()); ggplot(d)')
  assert.ok(issues.some(issue => issue.kind === 'missing-proof'))
})

test('a narrow standalone picture is included in the width rule', () => {
  const result = checkDeckStates({
    slides: [{ index: 0, frames: 1 }],
    states: [state(1, [picture('picture', 1, 100, 100, 200, 150)])],
  })
  assert.ok(result.issues.some(issue => issue.rule === 'figure-width' && issue.kind === 'violation'))
})

test('measured equation text inside a figure fragment fails the figure-only rule', () => {
  const result = checkDeckStates({
    slides: [{ index: 0, frames: 1 }],
    states: [state(1, [picture('figure', 1, 50, 50, 900, 200)], [{ index: '1', text: 'x = 2' }])],
  })
  assert.ok(result.issues.some(issue => issue.rule === 'figure-fragments' && issue.kind === 'violation'))
})

test('an existing rendered picture-order warning fails every affected replacement state', () => {
  const visual = picture('figure', 1, 50, 140, 900, 240, 22)
  const warning = pictureOrderWarnings([{ top: 10, bottom: 20 }], [visual])[0]
  assert.equal(warning, 'WARNING: Picture 1 is not above all text on this slide.')
  const result = checkDeckStates({
    slides: [{ index: 0, frames: 2 }],
    states: [
      state(1, [visual], [], { warnings: [warning], visibleTextFragments: [{ index: 'index:0', tag: 'p', text: 'First explanation' }] }),
      state(2, [visual], [], { warnings: [warning], visibleTextFragments: [{ index: 'index:1', tag: 'p', text: 'Replacement explanation' }] }),
    ],
  })
  const findings = result.issues.filter(issue => issue.rule === 'figure-order')
  assert.deepEqual(findings.map(issue => issue.where), ['slide 1 frame 1', 'slide 1 frame 2'])
  assert.ok(findings.every(issue => issue.kind === 'violation'
    && issue.message.includes(warning)
    && issue.message.includes('an identified Reveal slide title and text intrinsic to SVG or canvas graphics are excluded')
    && issue.message.split('\n').at(-1) === 'See guidance reference bad-slide-gallery.md.'))
})

test('correctly ordered replacement text can share a stable figure without a position finding', () => {
  const visual = picture('figure', 1, 50, 40, 900, 240, 22)
  const firstWarnings = pictureOrderWarnings([{ top: 300, bottom: 320 }], [visual])
  const secondWarnings = pictureOrderWarnings([{ top: 340, bottom: 360 }], [visual])
  assert.deepEqual(firstWarnings, [])
  assert.deepEqual(secondWarnings, [])
  const result = checkDeckStates({
    slides: [{ index: 0, frames: 2 }],
    states: [
      state(1, [visual], [], { warnings: firstWarnings, visibleTextFragments: [{ index: 'index:0', tag: 'p', text: 'First explanation' }] }),
      state(2, [visual], [], { warnings: secondWarnings, visibleTextFragments: [{ index: 'index:1', tag: 'p', text: 'Replacement explanation' }] }),
    ],
  })
  assert.deepEqual(result.issues.filter(issue => issue.rule === 'figure-order' || issue.rule === 'figure-geometry'), [])
})

test('missing picture-order evidence cannot produce a clean rendered-measurement result', () => {
  const missingWarningEvidence = state(1, [picture('figure', 1, 50, 40, 900, 240)])
  delete missingWarningEvidence.ruleEvidence.warnings
  const result = checkDeckStates({ slides: [{ index: 0, frames: 1 }], states: [missingWarningEvidence] })
  assert.ok(result.issues.some(issue => issue.kind === 'missing-proof' && issue.rule === 'rendered-measurements'))
  assert.equal(result.observations.measuredStates, 0)
})

test('standalone path-only math evidence fails the figure-only rule', () => {
  const marker = '[visible standalone math; rendered glyph text unavailable]'
  const result = checkDeckStates({
    slides: [{ index: 0, frames: 1 }],
    states: [state(1, [picture('figure', 1, 50, 50, 900, 200)], [{ index: '1', text: marker }])],
  })
  assert.ok(result.issues.some(issue => issue.rule === 'figure-fragments' && issue.kind === 'violation' && issue.message.includes(marker)))
})

test('different identities at the same row and slot produce missing proof, not a movement violation', () => {
  const result = checkStates(
    [picture('figure', 1, 50, 40, 900, 200)],
    [picture('figure', 2, 50, 340, 900, 200)],
  )
  assert.ok(result.issues.some(issue => issue.rule === 'figure-geometry' && issue.kind === 'missing-proof'))
  assert.ok(!result.issues.some(issue => issue.rule === 'figure-geometry' && issue.kind === 'violation'))
})

test('the same figure identity is compared for geometry across states', () => {
  const stable = checkStates(
    [picture('figure', 4, 50, 40, 900, 200, 22)],
    [picture('figure', 9, 50, 40, 900, 200, 22)],
  )
  assert.deepEqual(stable.issues.filter(issue => issue.rule === 'figure-geometry'), [])

  const moved = checkStates(
    [picture('figure', 4, 50, 40, 900, 200, 22)],
    [picture('figure', 9, 80, 40, 850, 200, 22)],
  )
  assert.ok(moved.issues.some(issue => issue.rule === 'figure-geometry' && issue.kind === 'violation'))
})

test('independent one-sided visual additions and removals remain allowed', () => {
  const base = picture('figure', 4, 50, 40, 550, 200)
  const independent = picture('figure', 9, 600, 40, 350, 200)
  const added = checkStates([base], [base, independent])
  const removed = checkStates([base, independent], [base])
  assert.deepEqual(added.issues.filter(issue => issue.rule === 'figure-geometry'), [])
  assert.deepEqual(removed.issues.filter(issue => issue.rule === 'figure-geometry'), [])
})

test('the report names the static limits of plot-theme source analysis', () => {
  const report = formatDeckDeliveryCheck({
    identity: { project: 'control', deckFile: 'deck.html', sourceRevision: 'r', buildId: 'b', artifactId: 'a' },
    issues: [],
    observations: { expectedStates: 1, measuredStates: 1, wrappedBlocks: [], bulletCounts: [] },
    selection: { slides: [{}], stateCount: 1, fullDeck: true },
    totalSlides: 1,
  })
  assert.match(report, /R plot-theme source analysis is static/)
  assert.match(report, /computed final ggplot theme is not proved/)
})

test('the report does not claim wrapping was checked when no state was measured', () => {
  const report = formatDeckDeliveryCheck({
    identity: { project: 'control', deckFile: 'deck.html', sourceRevision: 'r', buildId: 'b', artifactId: 'a' },
    issues: [{ kind: 'missing-proof', rule: 'rendered-measurements', where: 'slide 1 frame 1', message: 'measurements unavailable' }],
    observations: { expectedStates: 1, measuredStates: 0, wrappedBlocks: [], bulletCounts: [] },
    selection: { slides: [{}], stateCount: 1, fullDeck: true },
    totalSlides: 1,
  })
  assert.match(report, /Rendered wrapping: not measured/)
  assert.doesNotMatch(report, /no text block wraps/i)
})

function blockState(blocks) {
  return {
    slideIndex: 1,
    frame: 1,
    box: { x: 0, w: 1000 },
    ruleEvidence: {
      complete: true,
      blocks,
      warnings: [],
      pictures: [],
      visibleTextFragments: [],
      figureFragmentText: [],
      boldText: [],
      overflowPx: 0,
      overflowXPx: 0,
    },
  }
}

function blockCheck(blocks) {
  return checkDeckStates({ slides: [{ index: 0, frames: 1 }], states: [blockState(blocks)] })
}

test('a bullet that wraps fails and the failure names the words on each rendered line', () => {
  const { issues } = blockCheck([
    { tag: 'li', id: null, text: 'The sampling distribution of the sample mean is approximately normal', lines: ['The sampling distribution of the', 'sample mean is approximately normal'], reflowLines: [1] },
  ])
  const wrap = issues.filter(issue => issue.rule === 'text-wrapping')
  assert.equal(wrap.length, 1)
  assert.equal(wrap[0].kind, 'violation')
  assert.match(wrap[0].message, /line 1 "The sampling distribution of the"/)
  assert.match(wrap[0].message, /line 2 "sample mean is approximately normal"/)
  assert.equal(wrap[0].message.split('\n').at(-1), 'See storyboarding, "For every slide and its text": check line breaks from the rendered text, not by eye.')
})

test('a bullet on one rendered line produces no wrapping failure', () => {
  const { issues } = blockCheck([
    { tag: 'li', id: null, text: 'Averages vary less than observations', lines: ['Averages vary less than observations'], reflowLines: [] },
  ])
  assert.deepEqual(issues.filter(issue => issue.rule === 'text-wrapping'), [])
})

test('a slide heading that wraps fails like a bullet', () => {
  const { issues } = blockCheck([
    { tag: 'h2', id: null, text: 'Why the bootstrap interval covers', lines: ['Why the bootstrap', 'interval covers'], reflowLines: [1] },
  ])
  assert.equal(issues.filter(issue => issue.rule === 'text-wrapping' && issue.kind === 'violation').length, 1)
})

test('a wrapped paragraph fails: the measurement already excludes display-math baselines, so a multi-line block wrapped', () => {
  const { issues } = blockCheck([
    { tag: 'p', id: null, text: 'We estimate the treatment effect by comparing group averages', lines: ['We estimate the treatment effect', 'by comparing group averages'], reflowLines: [1] },
  ])
  const wrap = issues.filter(issue => issue.rule === 'text-wrapping')
  assert.equal(wrap.length, 1)
  assert.equal(wrap[0].kind, 'violation')
  assert.match(wrap[0].message, /line 2 "by comparing group averages"/)
})

test('a display-math paragraph reaches the check with no lines at all and raises nothing', () => {
  // The browser measurement drops a display equation's baselines and emits no
  // block for an equation-only paragraph; this is the shape the check sees.
  const { issues } = blockCheck([
    { tag: 'li', id: null, text: 'Parent point', lines: ['Parent point'], reflowLines: [] },
  ])
  assert.deepEqual(issues.filter(issue => issue.rule === 'text-wrapping'), [])
})

test('the wrapping report carries the break point rather than only a count', () => {
  const { issues, observations } = blockCheck([
    { tag: 'li', id: null, text: 'One two three four five', lines: ['One two three', 'four five'], reflowLines: [1] },
  ])
  const report = formatDeckDeliveryCheck({
    identity: { project: 'p', deckFile: 'd.qmd', sourceRevision: 'r', buildId: 'b', artifactId: 'a' },
    issues,
    observations,
    selection: { slides: [1], stateCount: 1, fullDeck: true },
    totalSlides: 1,
  })
  assert.match(report, /view check: FAIL/)
  assert.match(report, /line 1 "One two three" ran on to line 2 "four five"/)
})

test("an author's own line break is not wrapping", () => {
  const { issues } = blockCheck([
    { tag: 'p', id: null, text: 'Does n = 185 treated men give us enough power? No. Only 64% of intervals lie entirely above orange.',
      lines: ['Does n = 185 treated men give us enough power?', 'No. Only 64% of intervals lie entirely above orange.'], reflowLines: [] },
  ])
  assert.deepEqual(issues.filter(issue => issue.rule === 'text-wrapping'), [])
})

test('a segment that breaks and also wraps reports the wrap and not the authored break', () => {
  const { issues } = blockCheck([
    { tag: 'p', id: null, text: 'Question here? Answer that is long enough to run past the edge of the slide',
      lines: ['Question here?', 'Answer that is long enough to run', 'past the edge of the slide'], reflowLines: [2] },
  ])
  const wrap = issues.filter(issue => issue.rule === 'text-wrapping')
  assert.equal(wrap.length, 1)
  assert.equal(wrap[0].kind, 'violation')
  assert.match(wrap[0].message, /line 2 "Answer that is long enough to run" ran on to line 3 "past the edge of the slide"/)
  assert.doesNotMatch(wrap[0].message, /Question here\?/)
})

test('a reader that does not report reflow cannot pass a multi-line block as unwrapped', () => {
  const { issues } = blockCheck([
    { tag: 'p', id: null, text: 'Does n = 185 treated men give us enough power? No.',
      lines: ['Does n = 185 treated men give us enough power?', 'No.'] },
  ])
  const found = issues.filter(issue => issue.rule === 'text-wrapping')
  assert.equal(found.length, 1)
  assert.equal(found[0].kind, 'missing-proof')
  assert.match(found[0].message, /cannot be told from wrapping/)
})

test('the report separates wrapped blocks from blocks the author broke', () => {
  const { issues, observations } = blockCheck([
    { tag: 'p', id: null, text: 'Question? Answer.', lines: ['Question?', 'Answer.'], reflowLines: [] },
    { tag: 'li', id: null, text: 'One two three four five', lines: ['One two three', 'four five'], reflowLines: [1] },
  ])
  const report = formatDeckDeliveryCheck({
    identity: { project: 'p', deckFile: 'd.qmd', sourceRevision: 'r', buildId: 'b', artifactId: 'a' },
    issues,
    observations,
    selection: { slides: [1], stateCount: 1, fullDeck: true },
    totalSlides: 1,
  })
  assert.match(report, /1 text block\(s\) wrap past the edge/)
  assert.match(report, /1 further multi-line block\(s\) break only where the author wrote a break/)
  assert.match(report, /line 1 "Question\?" \+ line 2 "Answer\."/)
})

test('the summary names unclassified blocks instead of implying a measured zero', () => {
  const { issues, observations } = blockCheck([
    { tag: 'p', id: null, text: 'Question? Answer.', lines: ['Question?', 'Answer.'] },
  ])
  const report = formatDeckDeliveryCheck({
    identity: { project: 'p', deckFile: 'd.qmd', sourceRevision: 'r', buildId: 'b', artifactId: 'a' },
    issues,
    observations,
    selection: { slides: [1], stateCount: 1, fullDeck: true },
    totalSlides: 1,
  })
  assert.match(report, /1 multi-line block\(s\) carry no reflow evidence so their wrapping is unknown/)
  assert.doesNotMatch(report, /no text block occupies more than one rendered line/)
})

test('a partial check separates the selected slides\' rendered findings from source-wide ones', () => {
  const report = formatDeckDeliveryCheck({
    identity: { project: 'p', deckFile: 'd.qmd', sourceRevision: 'r', buildId: 'b', artifactId: 'a' },
    issues: [
      { kind: 'violation', rule: 'aside', where: 'd.qmd:404', message: 'aside', origin: 'source' },
      { kind: 'violation', rule: 'text-wrapping', where: 'slide 17 frame 1 <li>', message: 'wraps', origin: 'rendered' },
    ],
    observations: {},
    selection: { slides: [{ index: 16, frames: 1 }], stateCount: 1, fullDeck: false },
    totalSlides: 17,
  })
  const rendered = report.indexOf('Failures in the rendered states of the selected slide(s) 17:\n- violation: slide 17 frame 1 <li> — wraps')
  const sourceWide = report.indexOf('Failures from source-wide rules (the whole deck source and course config, not limited to the selected slides):\n- violation: d.qmd:404 — aside')
  assert.ok(rendered > 0, report)
  assert.ok(sourceWide > rendered, report)
  assert.doesNotMatch(report, /^Failures:$/m)
})
