import test from 'node:test'
import assert from 'node:assert/strict'

import { assembleLinearHtml, hasCompleteVisibleTextRectEvidence, pictureOrderWarnings } from '../src/linearizeDeckExport.ts'

const textRange = (top, bottom) => ({ top, bottom })

const picture = (top, bottom) => ({
  tag: 'img',
  id: null,
  alt: null,
  layoutRect: { top, bottom },
})

test('text-position evidence must be present and contain usable vertical bounds', () => {
  assert.equal(hasCompleteVisibleTextRectEvidence(undefined), false)
  assert.equal(hasCompleteVisibleTextRectEvidence([{ top: 12, bottom: 20 }]), true)
  assert.equal(hasCompleteVisibleTextRectEvidence([]), true)
  assert.equal(hasCompleteVisibleTextRectEvidence([{ top: 20, bottom: 12 }]), false)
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
