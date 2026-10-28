import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { applyDeckDepths, clearDeckDepths, dependencyChangeNotice, depthSelections, depthSequenceNotices, type DeckDepthChoice } from '../src/deck-display-depth'
import { deckLayout } from '../src/loaders/deckLayout'
import { slideSources, sourceAtDepth, sourceSlideOrder } from '../shared/deck-workflow.mjs'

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

test('reviewed slide deletion/reorder notices survive source edits and a reloaded slide manifest', () => {
  const blocks = ['A', 'B', 'C'].map(title => `## ${title} {#${title.toLowerCase()}}\n\n- ${title} body\n`)
  const source = blocks.join('\n')
  const slides = ['A', 'B', 'C'].map(title => ({ id: title.toLowerCase(), title }))
  const selected = {
    depth: 3 as const,
    revision: '1'.repeat(40),
    order: sourceSlideOrder(source, slides),
    source: Object.fromEntries(Object.entries(slideSources(source, slides)).map(([id, text]) => [id, sourceAtDepth(text, 3)])),
  }
  const choice: DeckDepthChoice = JSON.parse(JSON.stringify({ global: selected }))
  assert.deepEqual(depthSequenceNotices(choice, source, slides), [])
  const deleted = [blocks[0], blocks[2]].join('\n')
  const reordered = [blocks[1], blocks[0], blocks[2]].join('\n')
  assert.match(depthSequenceNotices(choice, deleted, slides).join(' '), /Reviewed slides removed.*B/)
  assert.match(depthSequenceNotices(choice, reordered, slides).join(' '), /Reviewed slide order changed/)
  // Reloaded current manifests no longer contain the removed slide, and now
  // carry the reordered sequence. The saved human baseline must still win.
  assert.match(depthSequenceNotices(choice, deleted, [slides[0], slides[2]]).join(' '), /Reviewed slides removed.*B/)
  assert.match(depthSequenceNotices(choice, reordered, [slides[1], slides[0], slides[2]]).join(' '), /Reviewed slide order changed/)
  const perSlide: DeckDepthChoice = JSON.parse(JSON.stringify({ slides: { b: selected } }))
  assert.equal(depthSelections(perSlide).length, 1)
  assert.match(depthSequenceNotices(perSlide, deleted, [slides[0], slides[2]]).join(' '), /Reviewed slides removed.*B/)
  const below = source.replace('B body', 'B body\n  - New detail')
  assert.deepEqual(depthSequenceNotices(choice, below, slides), [])
  assert.deepEqual(choice.global?.order, ['a', 'b', 'c'])
})
