import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { applyDeckDepths, clearDeckDepths, dependencyChangeNotice } from '../src/deck-display-depth'
import { deckLayout } from '../src/loaders/deckLayout'
import { sourceAtDepth } from '../shared/deck-workflow.mjs'

test('presentation depth hides only explicit bullet levels and keeps source/figures/descriptions', () => {
  const dom = new JSDOM('<div class="reveal"><section class="slide" id="s"><h2>Title</h2><div class="figure-description"><ul><li id="description">Authored description</li></ul></div><figure id="figure"><img src="plot.svg"></figure><ul id="main"><li>Main<ul id="sub"><li>Sub</li></ul></li></ul></section></div>')
  const doc = dom.window.document
  const display = (id: string) => dom.window.getComputedStyle(doc.getElementById(id)!).display
  try {
    applyDeckDepths(doc, {})
    assert.notEqual(display('main'), 'none')
    assert.notEqual(display('sub'), 'none')
    applyDeckDepths(doc, { global: { depth: 2, source: {} } })
    assert.equal(display('main'), 'none')
    assert.notEqual(display('figure'), 'none')
    assert.notEqual(display('description'), 'none')
    applyDeckDepths(doc, { global: { depth: 2, source: {} }, slides: { s: { depth: 3, source: {} } } })
    assert.notEqual(display('main'), 'none')
    assert.equal(display('sub'), 'none')
    assert.equal(doc.getElementById('sub')!.textContent, 'Sub')
    clearDeckDepths(doc)
    assert.notEqual(display('sub'), 'none')
    assert.equal(doc.querySelectorAll('[data-tlda-depth]').length, 0)
    const reader = new JSDOM('<main><ul><li>Reader sub-bullets stay</li></ul></main>')
    const before = reader.serialize()
    applyDeckDepths(reader.window.document, { global: { depth: 2, source: {} } })
    assert.equal(reader.serialize(), before)
    reader.window.close()
  } finally { dom.window.close() }
})

test('a long above-slide walkthrough expands only the writing gap without overlapping the previous slide', () => {
  const slides = [
    { index: 0, indexh: 0, indexv: 0 },
    { index: 1, indexh: 1, indexv: 0, walkthroughHeight: 2000 },
  ]
  const writing = deckLayout(slides, { width: 1290, height: 1000, mode: 'vertical', gap: 1 })
  assert.ok(writing.rects[1].y - 32 - 2000 > writing.rects[0].height)
  const preview = deckLayout(slides, { width: 1290, height: 1000 })
  assert.deepEqual(preview.rects.map(rect => rect.y), [0, 0])
})

test('dependency edits surface a notice while a root-only below-depth edit stays quiet', () => {
  const root = 'decks/lesson.qmd'
  const source = '## Figure\n{{< include plot.qmd >}}\n![plot](plot.svg)\n\n- Main\n  - Detail\n'
  const changedDependencies = dependencyChangeNotice(root, [{ changed: ['plot.qmd', 'plot.svg'], deleted: [] }])
  assert.match(changedDependencies, /Source dependencies changed since your depth selection: plot.qmd, plot.svg/)
  assert.match(changedDependencies, /slide attribution is unavailable/)
  assert.equal(sourceAtDepth(source, 3), sourceAtDepth(source.replace('Detail', 'New detail'), 3))
  assert.equal(dependencyChangeNotice(root, [{ changed: [root], deleted: [] }]), '')
  assert.match(dependencyChangeNotice(root, [{ changed: [], deleted: ['plot.svg'] }]), /plot.svg/)
})
