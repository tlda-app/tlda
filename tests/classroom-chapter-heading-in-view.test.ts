import assert from 'node:assert/strict'
import test from 'node:test'
import { chapterHeadingInView } from '../src/classroom/chapterHeadingInView'

// Shaped as Preview's chapter-point-and-interval-estimates bridge reports them
// (tlda-headings, 2026-11-14): every element id with its offset in frame CSS px,
// hidden ones at 0, and the outline naming each heading's owning section.
const positions = { 'toc-title': 0, 'toc-sampling-review': 0, 'quarto-document-content': 17, 'title-block-header': 30,
  'sampling-review': 130, 'fig-viz-sampling-dist': 1284, cb1: 9327, 'sampling-distributions': 7996, 'interval-estimation': 11772 }
const outline = [{ id: 'title-block-header' }, { id: 'toc-title' }, { id: 'sampling-review' }, { id: 'sampling-distributions' }, { id: 'interval-estimation' }]
const place = { pageTop: 16, scale: 1 }
const at = (y: number, h = 800) => chapterHeadingInView(positions, outline, place, { y, h })

test('above the first section there is none', () => {
  assert.equal(at(-400), '')
})

test('the section is the last heading the reader has scrolled past, never a figure, code line or hidden entry', () => {
  assert.equal(at(-100), 'title-block-header')
  assert.equal(at(1300), 'sampling-review')
  assert.equal(at(9300), 'sampling-distributions')
  assert.equal(at(20000), 'interval-estimation')
})

test('a section the reader was sent to (placed 15% down) is the current one', () => {
  assert.equal(at(16 + 11772 - 0.15 * 900, 900), 'interval-estimation')
})

test('the canvas scale applies to frame offsets', () => {
  const scaled = { pageTop: 16, scale: 2 }
  assert.equal(chapterHeadingInView(positions, outline, scaled, { y: 16 + 7996 * 2 - 100, h: 800 }), 'sampling-distributions')
  assert.equal(chapterHeadingInView(positions, outline, scaled, { y: 7996, h: 800 }), 'sampling-review')
})

test('without an outline there is no section to name', () => {
  assert.equal(chapterHeadingInView(positions, [], place, { y: 9300, h: 800 }), '')
})
