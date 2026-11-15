import test from 'node:test'
import assert from 'node:assert/strict'
import {
  activeDeckLintFlags,
  flagDismissKey,
  lintExceptionMessage,
  lintFlagsSurfaceAllowed,
  placeFlagsOnSlides,
  slideAtPoint,
  slideLintIndicator,
  slugifySlideKey,
} from './deck-lint-flags.mjs'

const OWNER = 'fleet:skip'

function card(id, hash, flags, { at = 1000, to = 'fleet:deck-worker', project = 'week03-slides' } = {}) {
  return {
    id,
    type: 'chat',
    timestamp: new Date(at).toISOString(),
    from_id: 'fleet:grammar',
    recipients: [to],
    metadata: { type: 'lint_card', linter: 'slides', project, hash, buildHash: hash, flags },
  }
}

function exception(meta, { from = OWNER, at = 2000 } = {}) {
  return {
    id: 9000 + at,
    type: 'chat',
    timestamp: new Date(at).toISOString(),
    from_id: from,
    recipients: ['fleet:deck-worker'],
    metadata: { type: 'lint_exception', linter: 'slides', project: 'week03-slides', ...meta },
  }
}

const TITLE_WRAP = { slideKey: 'weak-overlap', slideIndex: 4, slideNumber: 4, title: 'Weak Overlap', line: 84, rule: 'title-wrap', severity: 'forbidden', summary: 'title wraps' }
const LOW_PCFG = { slideKey: 'variance-bound', slideIndex: 7, slideNumber: 7, title: 'Variance Bound', line: null, rule: 'low-pcfg-logprob', severity: 'discouraged', rank: 1, summary: 'ranks #1' }

test('only the card for the build on screen is active', () => {
  const events = [
    card(1, 'aaaaaaa', [TITLE_WRAP], { at: 1000 }),
    card(2, 'bbbbbbb', [LOW_PCFG], { at: 2000 }),
  ]
  const atB = activeDeckLintFlags({ events, project: 'week03-slides', buildHash: 'bbbbbbb1234567890' })
  assert.deepEqual(atB.map(f => [f.rule, f.lintCardId, f.recipient, f.buildHash]), [['low-pcfg-logprob', 2, 'fleet:deck-worker', 'bbbbbbb']])
  const named = activeDeckLintFlags({ events: events.map(e => ({ ...e, toNames: ['deck-worker'] })), project: 'week03-slides', buildHash: 'bbbbbbb' })
  assert.equal(named[0].recipientName, 'deck-worker')

  const atA = activeDeckLintFlags({ events, project: 'week03-slides', buildHash: 'aaaaaaa' })
  assert.deepEqual(atA.map(f => f.rule), ['title-wrap'])

  // A newer clean build has no card at all: the older cards are superseded.
  assert.deepEqual(activeDeckLintFlags({ events, project: 'week03-slides', buildHash: 'ccccccc' }), [])
  // No known build: nothing can be placed.
  assert.deepEqual(activeDeckLintFlags({ events, project: 'week03-slides', buildHash: null }), [])
  // History rows carry metadata as a JSON string.
  const stringified = events.map(e => ({ ...e, metadata: JSON.stringify(e.metadata) }))
  assert.deepEqual(activeDeckLintFlags({ events: stringified, project: 'week03-slides', buildHash: 'bbbbbbb' }).map(f => f.rule), ['low-pcfg-logprob'])
  // Another project's card never shows here.
  assert.deepEqual(activeDeckLintFlags({ events, project: 'other', buildHash: 'bbbbbbb' }), [])
})

test('owner exceptions hide a flag by slide key, and by number only without a key', () => {
  const events = [card(1, 'aaaaaaa', [TITLE_WRAP, LOW_PCFG])]
  const base = { project: 'week03-slides', buildHash: 'aaaaaaa', ownerId: OWNER }

  const keyed = activeDeckLintFlags({ ...base, events: [...events, exception({ slideKey: 'weak-overlap', slideNumber: 4, rule: 'title-wrap' })] })
  assert.deepEqual(keyed.map(f => f.rule), ['low-pcfg-logprob'])

  // A keyed exception for a different slide at the same number silences nothing.
  const otherKey = activeDeckLintFlags({ ...base, events: [...events, exception({ slideKey: 'moved-slide', slideNumber: 4, rule: 'title-wrap' })] })
  assert.equal(otherKey.length, 2)

  const byNumber = activeDeckLintFlags({ ...base, events: [...events, exception({ slideNumber: 7, rule: 'low-pcfg-logprob' })] })
  assert.deepEqual(byNumber.map(f => f.rule), ['title-wrap'])

  // An exception from anyone but the owner is ignored, as the bot ignores it.
  const fromAgent = activeDeckLintFlags({ ...base, events: [...events, exception({ slideKey: 'weak-overlap', rule: 'title-wrap' }, { from: 'fleet:deck-worker' })] })
  assert.equal(fromAgent.length, 2)
})

test('a dismissed flag stays hidden before its exception echo arrives', () => {
  const events = [card(1, 'aaaaaaa', [TITLE_WRAP, LOW_PCFG])]
  const [flag] = activeDeckLintFlags({ events, project: 'week03-slides', buildHash: 'aaaaaaa' })
  const flags = activeDeckLintFlags({ events, project: 'week03-slides', buildHash: 'aaaaaaa', dismissed: [flagDismissKey(flag)] })
  assert.deepEqual(flags.map(f => f.rule), ['low-pcfg-logprob'])
})

test('lint_exception message carries the wire contract of §2.3', () => {
  const [flag] = activeDeckLintFlags({ events: [card(1234, 'aaaaaaa', [TITLE_WRAP])], project: 'week03-slides', buildHash: 'aaaaaaa' })
  assert.deepEqual(lintExceptionMessage(flag), {
    to: 'fleet:deck-worker',
    text: 'The reviewer marked an exception for `title-wrap` on Slide 4 ("Weak Overlap") in `week03-slides` (lint card 1234) — leave this as is.',
    metadata: {
      type: 'lint_exception',
      linter: 'slides',
      project: 'week03-slides',
      slideKey: 'weak-overlap',
      slideNumber: 4,
      title: 'Weak Overlap',
      rule: 'title-wrap',
      lintCardId: 1234,
      reply_to: 1234,
    },
  })
  // The exception the browser sends is one this module itself honours.
  const msg = lintExceptionMessage(flag)
  const after = activeDeckLintFlags({
    events: [card(1234, 'aaaaaaa', [TITLE_WRAP]), { id: 5, timestamp: 5000, from_id: OWNER, recipients: [msg.to], metadata: msg.metadata }],
    project: 'week03-slides',
    buildHash: 'aaaaaaa',
    ownerId: OWNER,
  })
  assert.deepEqual(after, [])
})

test('flags are placed by slide title key, falling back to slide number', () => {
  const rects = [
    { index: 0, title: 'Intro', x: 0, y: 0, width: 100, height: 50 },
    { index: 3, title: 'Weak Overlap', x: 0, y: 200, width: 100, height: 50 },
    { index: 6, title: 'Renamed Bound', x: 0, y: 400, width: 100, height: 50 },
  ]
  const placed = placeFlagsOnSlides([TITLE_WRAP, LOW_PCFG, { ...LOW_PCFG, slideKey: 'gone', slideNumber: 99 }], rects)
  assert.deepEqual([...placed.keys()].sort(), [3, 6])
  assert.equal(placed.get(3)[0].rule, 'title-wrap')
  assert.equal(placed.get(6)[0].rule, 'low-pcfg-logprob')
  assert.equal(slideAtPoint(rects, { x: 50, y: 220 }), 3)
  assert.equal(slideAtPoint(rects, { x: 50, y: 300 }), null)
  assert.equal(slugifySlideKey('Weak Overlap (alt)', 2), 'weak-overlap-alt')
  assert.equal(slugifySlideKey('', 5), 'slide-5')
})

test('flags show only on the authoring surface', () => {
  assert.equal(lintFlagsSurfaceAllowed({ search: '?doc=week03-slides' }), true)
  assert.equal(lintFlagsSurfaceAllowed({ search: '?doc=week03-slides&preview=1' }), false)
  assert.equal(lintFlagsSurfaceAllowed({ search: '', classroom: true }), false)
  assert.equal(lintFlagsSurfaceAllowed({ search: '', exporting: true }), false)
})

test('slideLintIndicator derives 6px dot severity, color, and tooltip for SlidesNavigator (§3.2)', () => {
  assert.equal(slideLintIndicator([]), null)
  assert.equal(slideLintIndicator(null), null)
  assert.deepEqual(slideLintIndicator([LOW_PCFG]), {
    severity: 'discouraged',
    color: '#64748b',
    tooltip: 'low-pcfg-logprob: ranks #1',
  })
  assert.deepEqual(slideLintIndicator([LOW_PCFG, TITLE_WRAP]), {
    severity: 'forbidden',
    color: '#d97706',
    tooltip: 'low-pcfg-logprob: ranks #1\ntitle-wrap: title wraps',
  })
})
