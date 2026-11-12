import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { applyDeckDepths, clearDeckDepths, dependencyChangeNotice, depthContentNotices, depthSelections, depthSequenceNotices, type DeckDepthChoice } from '../src/deck-display-depth'
import { injectSlidesBridge } from '../server/lib/html-injector.mjs'
import { deckLayout } from '../src/loaders/deckLayout'
import { slideSources, sourceAtDepth, sourceSlideOrder } from '../shared/deck-workflow.mjs'
import { parseRevealSlides } from '../server/lib/slides-parser.mjs'

test('generated title metadata compares without a persistent notice at every review depth', () => {
  const source = '---\ntitle: Lesson\n---\n\n## A {#a}\n\n- Main\n  - Detail\n'
  const { slides } = parseRevealSlides('<div class="reveal"><div class="slides"><section id="title-slide" class="quarto-title-block"><h1>Lesson</h1></section><section id="a" class="slide level2"><h2>A</h2></section></div></div>')
  const sources = slideSources(source, slides)
  assert.match(sources['title-slide'], /Lesson/)
  for (const depth of [2, 3, 4] as const) {
    const selected = { depth, revision: 'old', order: sourceSlideOrder(source, slides), source: Object.fromEntries(Object.entries(sources).map(([id, text]) => [id, text == null ? null : sourceAtDepth(text, depth)])) }
    // Preferences survive relink/reload; a different revision ID is not content.
    const choice: DeckDepthChoice = JSON.parse(JSON.stringify({ global: selected }))
    const notices = depthContentNotices(choice, slideSources(source, slides), slides)
    assert.deepEqual(notices, [])
    const titleChanged = slideSources(source.replace('title: Lesson', 'title: Changed lesson'), slides)
    assert.match(depthContentNotices(choice, titleChanged, slides).join(' '), /Content changed.*slide 1/)
    const changed = slideSources(source.replace('## A', '## Changed'), slides)
    assert.match(depthContentNotices(choice, changed, slides).join(' '), /Content changed.*slide 2/)
    const accepted = { ...selected, revision: 'new', source: Object.fromEntries(Object.entries(changed).map(([id, text]) => [id, text == null ? null : sourceAtDepth(text, depth)])) }
    assert.doesNotMatch(depthContentNotices({ global: accepted }, changed, slides).join(' '), /Content changed/)
    // A slide override accepts only that slide, never an unrelated baseline.
    assert.doesNotMatch(depthContentNotices({ global: selected, slides: { a: accepted } }, changed, slides).join(' '), /Content changed/)
    assert.match(depthContentNotices({ global: selected, slides: { 'title-slide': accepted } }, changed, slides).join(' '), /Content changed.*slide 2/)
    const details = slideSources(source.replace('Detail', 'Edited detail'), slides)
    assert.equal(depthContentNotices(choice, details, slides).some(text => text.startsWith('Content changed')), depth === 4)
  }
})

test('title metadata keeps all inputs visible at every depth and ignores YAML presentation changes', () => {
  const slides = [{ id: 'generated', sourceKind: 'title-metadata' }]
  const source = '---\ntitle: "<!-- literal title -->"\nauthor:\n  - First\n  - Second\nsubtitle: Subtitle\ndate: 2026-10-31\n---\n\n## Body\n'
  const baseline = slideSources(source, slides).generated
  for (const depth of [2, 3, 4] as const) {
    for (const value of ['literal title', 'First', 'Second', 'Subtitle', '2026-10-31']) {
      assert.notEqual(sourceAtDepth(baseline, depth), sourceAtDepth(slideSources(source.replace(value, 'Changed'), slides).generated, depth))
    }
    assert.equal(sourceAtDepth(baseline, depth), sourceAtDepth(slideSources(source.replace('subtitle: Subtitle', 'subtitle: "Subtitle" # formatting only'), slides).generated, depth))
  }
  assert.equal(slideSources('---\ntitle: [invalid\n---\n', slides).generated, null)
  assert.equal(slideSources('---\ntitle: unclosed', slides).generated, null)
  assert.equal(slideSources('## Body\n', slides).generated, '```json\n{}\n```')
  assert.equal(slideSources('---\n---\n## Body\n', slides).generated, '```json\n{}\n```')
  // Neither a familiar ID nor missing source stamps identify a title block.
  assert.equal(slideSources('## Body\n', [{ id: 'title-slide', sourceLine: null }])['title-slide'], null)
  assert.equal(slideSources('## Authored {#title-slide}\n', [{ id: 'title-slide' }])['title-slide'], '## Authored {#title-slide}\n')
})

test('missing saved or current mapping stays explicitly unavailable, while mapped baselines still detect changes', () => {
  const slides = [{ id: 'a' }, { id: 'b' }]
  const source = { a: '## A', b: '## B' }
  const choice: DeckDepthChoice = { global: { depth: 4, revision: 'retained-build', source: { a: null, b: '## Earlier B' } } }
  assert.match(depthContentNotices(choice, source, slides).join(' '), /Content changed.*slide 2/)
  assert.match(depthContentNotices(choice, source, slides).join(' '), /comparison unavailable: slide 1/)
  assert.match(depthContentNotices({ global: { depth: 4, source: {} } }, source, slides).join(' '), /comparison unavailable/)
  assert.match(depthContentNotices(choice, { a: null, b: null }, slides).join(' '), /comparison unavailable/)
  assert.deepEqual(depthContentNotices({}, source, slides), [])
})

test('unavailable comparison identifies current mapping, saved baseline, or both without blaming depth', () => {
  const slides = [{ id: 'a' }]
  const selected = { depth: 3 as const, source: { a: '## A' } }
  assert.deepEqual(depthContentNotices({ global: selected }, { a: null }, slides), [
    'Slide source comparison unavailable: slide 1 (depth 3): current source mapping missing.',
  ])
  const missingBaseline = { ...selected, source: { a: null } }
  assert.deepEqual(depthContentNotices({ global: missingBaseline }, { a: '## A' }, slides), [
    'Slide source comparison unavailable: slide 1 (depth 3): saved baseline missing.',
  ])
  assert.deepEqual(depthContentNotices({ global: missingBaseline }, { a: null }, slides), [
    'Slide source comparison unavailable: slide 1 (depth 3): current source mapping and saved baseline missing.',
  ])
})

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

test('fragment stacks containing outline bullets obey the same depth as unstacked bullets', () => {
  // Georgia uses separate r-stacks for its picture sequence and its outline
  // sequence. Being in a fragment stack does not make an outline a figure.
  const dom = new JSDOM(`<div class="reveal"><section class="slide" id="s">
    <h2>Title</h2>
    <div class="r-stack"><div class="fragment"><figure><img id="plot" src="plot.svg"><ul id="figure-list"><li>Figure label</li></ul></figure></div></div>
    <div class="figure-description"><ul id="description"><li>Whole sequence description</li></ul></div>
    <div class="r-stack" role="figure"><div class="fragment fade-out"><ul id="main"><li>Main<ul id="sub"><li>Detail</li></ul></li></ul></div>
      <div class="fragment fade-in"><ol id="next"><li>Next point<ol id="next-sub"><li>Next detail</li></ol></li></ol></div></div>
  </section></div>`)
  const doc = dom.window.document
  const display = (id: string) => dom.window.getComputedStyle(doc.getElementById(id)!).display
  const preserved = () => {
    for (const id of ['plot', 'figure-list', 'description']) assert.notEqual(display(id), 'none', id)
    assert.equal(doc.getElementById('sub')!.textContent, 'Detail')
    assert.equal(doc.getElementById('next-sub')!.textContent, 'Next detail')
  }
  try {
    applyDeckDepths(doc, {})
    for (const id of ['main', 'sub', 'next', 'next-sub']) assert.notEqual(display(id), 'none', id)
    applyDeckDepths(doc, { global: { depth: 2, source: {} } })
    for (const id of ['main', 'next']) assert.equal(display(id), 'none', id)
    preserved()
    applyDeckDepths(doc, { global: { depth: 3, source: {} } })
    for (const id of ['main', 'next']) assert.notEqual(display(id), 'none', id)
    for (const id of ['sub', 'next-sub']) assert.equal(display(id), 'none', id)
    preserved()
    applyDeckDepths(doc, { global: { depth: 2, source: {} }, slides: { s: { depth: 4, source: {} } } })
    for (const id of ['main', 'sub', 'next', 'next-sub']) assert.notEqual(display(id), 'none', id)
    clearDeckDepths(doc)
    assert.equal(doc.querySelectorAll('[data-tlda-depth]').length, 0)
    preserved()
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

test('speaker notes inside <aside class="notes"> stay hidden until toggled on via postMessage, independent of layout, and preserve lists at depth 2', () => {
  const html = injectSlidesBridge(
    '<!doctype html><html><head><style>.reveal aside.notes{display:none}</style></head><body class="reveal-viewport"><div class="reveal"><div class="slides"><div class="scroll-page"><section class="slide" id="s"><h2>Slide</h2><ul id="body-list"><li>Body bullet</li></ul><aside class="notes"><p>Note text</p><ul id="notes-list"><li>Note bullet</li></ul></aside></section></div></div></div></body></html>',
  )

  const writerDom = new JSDOM(html, {
    url: 'https://tlda.test/docs/demo/deck.html?_tldaDeck=1&_tldaWriting=1&_tldaShape=shape:deck-writing',
    runScripts: 'dangerously',
  })
  const previewDom = new JSDOM(html, {
    url: 'https://tlda.test/docs/demo/deck.html?_tldaDeck=1&_tldaShape=shape:deck',
    runScripts: 'dangerously',
  })

  try {
    const extents: Array<{ type: string; shapeId: string }> = []
    Object.defineProperty(writerDom.window, 'parent', {
      value: { postMessage: (msg: { type: string; shapeId: string }) => extents.push(msg) },
    })
    ;(writerDom.window as unknown as Record<string, unknown>).Reveal = {
      isReady: () => true,
      getIndices: () => ({ h: 0, v: 0 }),
      getConfig: () => ({ width: 960, height: 700 }),
      getScale: () => 1,
    }

    // Hidden by default in both views until the toggle enables speaker notes
    assert.equal(writerDom.window.document.documentElement.getAttribute('data-tlda-notes'), 'hide')
    assert.equal(previewDom.window.document.documentElement.getAttribute('data-tlda-notes'), 'hide')

    const writerAside = writerDom.window.document.querySelector('aside.notes')!
    const previewAside = previewDom.window.document.querySelector('aside.notes')!
    assert.equal(writerDom.window.getComputedStyle(writerAside).display, 'none')
    assert.equal(previewDom.window.getComputedStyle(previewAside).display, 'none')

    // Toggling speaker notes on displays <aside class="notes"> below the slide in both views and reports deck extent
    for (const [dom, aside] of [[writerDom, writerAside], [previewDom, previewAside]] as const) {
      dom.window.dispatchEvent(new dom.window.MessageEvent('message', {
        data: { type: 'tlda-speaker-notes', show: true },
      }))
      assert.equal(dom.window.document.documentElement.getAttribute('data-tlda-notes'), 'show')
      assert.equal(dom.window.getComputedStyle(aside).display, 'block')
      assert.equal(dom.window.getComputedStyle(aside).position, 'static')
    }
    assert.equal(extents.filter(msg => msg.type === 'tlda-deck-extent').length, 1)

    // Depth 2 hides slide body bullets but preserves lists inside speaker notes
    applyDeckDepths(writerDom.window.document, { global: { depth: 2, source: {} } })
    assert.equal(writerDom.window.getComputedStyle(writerDom.window.document.getElementById('body-list')!).display, 'none')
    assert.notEqual(writerDom.window.getComputedStyle(writerDom.window.document.getElementById('notes-list')!).display, 'none')

    // Toggling speaker notes off hides <aside class="notes"> again and reports deck extent
    writerDom.window.dispatchEvent(new writerDom.window.MessageEvent('message', {
      data: { type: 'tlda-speaker-notes', show: false },
    }))
    assert.equal(writerDom.window.document.documentElement.getAttribute('data-tlda-notes'), 'hide')
    assert.equal(writerDom.window.getComputedStyle(writerAside).display, 'none')
    assert.equal(extents.filter(msg => msg.type === 'tlda-deck-extent').length, 2)
  } finally {
    writerDom.window.close()
    previewDom.window.close()
  }
})
