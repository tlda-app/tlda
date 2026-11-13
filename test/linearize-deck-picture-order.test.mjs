import test from 'node:test'
import assert from 'node:assert/strict'

import { assembleLinearHtml, hasCompleteRuleEvidence, pictureOrderWarnings } from '../src/linearizeDeckExport.ts'

const textRange = (top, bottom) => ({ top, bottom })

const picture = (top, bottom) => ({
  tag: 'img',
  id: null,
  alt: null,
  layoutRect: { top, bottom },
})

test('rule measurements are incomplete when visible text rectangles are absent', () => {
  const measurement = {
    blocks: [],
    visibleTextRects: [],
    pictures: [],
    visibleTextFragments: [],
    figureFragmentText: [],
    boldText: [],
    overflowXPx: 0,
  }
  assert.equal(hasCompleteRuleEvidence(measurement), true)
  const withoutOverflowX = { ...measurement }
  delete withoutOverflowX.overflowXPx
  assert.equal(hasCompleteRuleEvidence(withoutOverflowX), false)
  const withoutTextRects = { ...measurement }
  delete withoutTextRects.visibleTextRects
  assert.equal(hasCompleteRuleEvidence(withoutTextRects), false)
})

test('a picture above every visible text range has no warning', () => {
  assert.deepEqual(
    pictureOrderWarnings(
      [textRange(40, 55), textRange(80, 100)],
      [picture(10, 30)],
    ),
    [],
  )
})

test('a picture below any visible text range warns without dropping wrapped lines', () => {
  const warnings = pictureOrderWarnings(
    [textRange(10, 25), textRange(80, 100)],
    [picture(40, 70)],
  )
  assert.deepEqual(warnings, [
    'WARNING: Picture 1 is not above all text on this slide.',
  ])

  const html = assembleLinearHtml({
    title: 'Deck',
    deckUrl: 'https://example.test/deck.html',
    collectedAt: '2026-10-11T00:00:00.000Z',
    frames: [{
      slideIndex: 1,
      indexh: 0,
      indexv: 0,
      slideId: 'slide-1',
      frame: 1,
      totalFrames: 1,
      blocks: [{ tag: 'p', id: null, text: 'first second', lines: ['first', 'second'] }],
      figures: [],
      slideBox: null,
      warnings,
    }],
  })
  assert.match(html, /WARNING: Picture 1 is not above all text on this slide\./)
  assert.match(html, /first<br>second/)
})
