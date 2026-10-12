import test from 'node:test'
import assert from 'node:assert/strict'

import { assembleLinearHtml, pictureOrderWarnings } from '../src/linearizeDeckExport.ts'

const textBlock = (top, bottom) => ({
  tag: 'p',
  id: null,
  text: 'Slide text',
  lines: ['Slide', 'text'],
  layoutRect: { top, bottom },
})

const picture = (top, bottom) => ({
  tag: 'img',
  id: null,
  alt: null,
  layoutRect: { top, bottom },
})

test('a picture above every measured text block has no warning', () => {
  assert.deepEqual(
    pictureOrderWarnings(
      [textBlock(40, 55), textBlock(80, 100)],
      [picture(10, 30)],
    ),
    [],
  )
})

test('a picture below any measured text block warns without dropping wrapped lines', () => {
  const warnings = pictureOrderWarnings(
    [textBlock(10, 25), textBlock(80, 100)],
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
