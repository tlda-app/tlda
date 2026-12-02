// validity-full-audit-dec02.md §4.4: each body-wrap is `discouraged`, so decks with
// wraps on more than half their slides reported ok. Heavy wrapping is a deck-level
// forbidden finding, counted over the whole deck.
import assert from 'node:assert/strict'
import test from 'node:test'
import { HEAVY_BODY_WRAP_SHARE, heavyBodyWrapIssue } from './tlda-slide-check.mjs'

const geometry = n => ({ slides: Array.from({ length: n }, (_, i) => ({ slideIndex: i + 1 })) })
const wraps = slides => slides.flatMap(s => [{ rule: 'body-wrap', severity: 'discouraged', slideIndex: s }, { rule: 'body-wrap', severity: 'discouraged', slideIndex: s }])

test('wraps on more than 40% of slides are one forbidden deck finding naming the slides', () => {
  const issue = heavyBodyWrapIssue(geometry(32), wraps([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]))
  assert.equal(issue.severity, 'forbidden')
  assert.equal(issue.rule, 'heavy-body-wrap')
  assert.deepEqual(issue.wrappedSlides.length, 18)
  assert.match(issue.message, /18 of 32 slides \(56%/)
  assert.match(issue.message, /whole deck/)
})

test('the taught decks\' share of wrapped slides stays a pass', () => {
  assert.equal(HEAVY_BODY_WRAP_SHARE, 0.4)
  assert.equal(heavyBodyWrapIssue(geometry(17), wraps([1, 2, 3, 4, 5])), null, 'candy-oct27: 5 of 17')
  assert.equal(heavyBodyWrapIssue(geometry(54), wraps([1, 2, 3, 4, 5, 6, 7])), null, 'ordinary-sampling-ii-nov17: 7 of 54')
  assert.equal(heavyBodyWrapIssue(null, wraps([1])), null, 'no geometry, no deck finding')
})
