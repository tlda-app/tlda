import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { assertNoWalkthrough, bindWalkthroughs, effectiveDepth, mayWriteDeckDepth, readWalkthroughs, slideSources, sourceAtDepth, stripWalkthroughs, walkthroughComment } from '../shared/deck-workflow.mjs'
import { associateFigureDescriptions } from '../server/lib/deck-workflow-output.mjs'

test('existing positional carrier preserves exact selected words and paragraph breaks', () => {
  const text = '  These are his exact words.\n\nNo tidying.  '
  const source = `${walkthroughComment(text)}\n\n## First {#first}\n\n- main\n  - sub\n`
  assert.equal(readWalkthroughs(source).blocks[0].text, text)
  const slides = [{ id: 'first' }]
  assert.equal(bindWalkthroughs(source, slides)[0].slide, 'first')
  assert.equal(slideSources(source, slides).first.includes('No tidying'), false)
  assert.deepEqual(bindWalkthroughs(source, [{ id: 'other' }]).map(block => block.slide), [undefined])
})

test('render stripping removes new and known legacy carriers, preserving source lines and ordinary comments', () => {
  const source = `${walkthroughComment('PRIVATE_SENTINEL')}\n## One\n<!--tlda:2-->\n<!-- author decision -->\n<!-- Verbatim working spec, Skip to candy-writer, chat#9801268, date:\nLEGACY_SENTINEL\n-->\n- visible\n`
  const stripped = stripWalkthroughs(source)
  assert.equal(stripped.split('\n').length, source.split('\n').length)
  assert.ok(stripped.includes('<!--tlda:2-->'))
  assert.ok(stripped.includes('<!-- author decision -->'))
  assert.ok(stripped.includes('- visible'))
  assert.equal(stripped.includes('PRIVATE_SENTINEL'), false)
  assert.equal(stripped.includes('LEGACY_SENTINEL'), false)
  assert.throws(() => assertNoWalkthrough(source), /private slide walkthrough/)
  assert.doesNotThrow(() => assertNoWalkthrough(stripped, ['PRIVATE_SENTINEL', 'LEGACY_SENTINEL']))
  assert.throws(() => stripWalkthroughs('<!-- working-spec\nunclosed'), /Unclosed/)
})

test('source stripping preserves literal code examples instead of deleting lesson code', () => {
  const source = '```html\n<!-- working-spec\nexample\n-->\n```\n'
  assert.equal(stripWalkthroughs(source), source)
  assert.equal(readWalkthroughs(source).blocks.length, 0)
})

test('depth fingerprints retain visible fenced/inline comment examples and ignore actual comments', () => {
  for (const source of [
    '## Example\n\n```html\n<!-- OLD visible example -->\n```\n',
    '## Example\n\nExample `<!-- OLD visible example -->`.\n',
    '## Example\n\nExample ``a ` <!-- OLD visible example -->``.\n',
  ]) {
    assert.ok(sourceAtDepth(source, 4).includes('OLD visible example'))
    assert.notEqual(sourceAtDepth(source, 4), sourceAtDepth(source.replace('OLD', 'NEW'), 4))
    assert.notEqual(sourceAtDepth(source, 3), sourceAtDepth(source.replace('OLD', 'NEW'), 3))
  }
  for (const source of [
    '## Example\n\n<!-- OLD nonrendered comment -->\n\n- Main\n  - Detail\n',
    '## Example\n\nVisible <!-- OLD nonrendered comment --> text.\n',
  ]) {
    assert.equal(sourceAtDepth(source, 4), sourceAtDepth(source.replace('OLD', 'NEW'), 4))
  }
  const below = '## Example\n\n- Main\n  - `<!-- OLD hidden example -->`\n'
  assert.equal(sourceAtDepth(below, 3), sourceAtDepth(below.replace('OLD', 'NEW'), 3))
})

test('depth is show-all unless human explicitly folds, with per-slide inheritance', () => {
  assert.equal(effectiveDepth({}, 'a'), 4)
  const choice = { global: { depth: 3 }, slides: { b: { depth: 2 }, c: { depth: 4 } } }
  assert.equal(effectiveDepth(choice, 'a'), 3)
  assert.equal(effectiveDepth(choice, 'b'), 2)
  assert.equal(effectiveDepth(choice, 'c'), 4)
  const source = '## Title\n\n![figure](figure.svg)\n\n- main\n  - deeper\n'
  const copy = source.slice()
  assert.equal(sourceAtDepth(source, 2).includes('main'), false)
  assert.equal(sourceAtDepth(source, 3).includes('main'), true)
  assert.equal(sourceAtDepth(source, 3).includes('deeper'), false)
  assert.equal(sourceAtDepth(source, 4).includes('deeper'), true)
  assert.equal(sourceAtDepth(source, 3), sourceAtDepth(source.replace('deeper', 'changed below'), 3))
  assert.notEqual(sourceAtDepth(source, 3), sourceAtDepth(source.replace('main', 'changed above'), 3))
  assert.equal(source, copy)
  const described = '::: {.figure-description}\n- visible description\n:::\n\n- main\n'
  assert.ok(sourceAtDepth(described, 2).includes('visible description'))
})

test('agent sockets and mismatched humans cannot write another human depth', () => {
  assert.equal(mayWriteDeckDepth({ _tldaHumanId: 'h' }, 'h'), true)
  assert.equal(mayWriteDeckDepth({ _tldaAgentId: 'agent' }, 'h'), false)
  assert.equal(mayWriteDeckDepth({ _tldaHumanId: 'other' }, 'h'), false)
  assert.equal(mayWriteDeckDepth({ _tldaHumanId: 'h', _tldaAgentId: 'agent' }, 'h'), false)
})

test('realized whole sequence retains description text as nonvisual accessibility content', () => {
  const html = '<div class="reveal"><div class="slides"><section id="s" class="slide"><h2>Title</h2><div id="description" class="figure-description"><p>Exact whole-sequence description.</p></div><div class="r-stack" aria-describedby="existing"><img src="a.svg"><img class="fragment" src="b.svg"></div><ul><li>Lesson meaning stays here.</li></ul></section></div></div>'
  const output = associateFigureDescriptions(html)
  const dom = new JSDOM(output)
  try {
    const description = dom.window.document.getElementById('description')
    assert.equal(description.innerHTML, '<p>Exact whole-sequence description.</p>')
    assert.equal(description.className, 'figure-description')
    assert.equal(description.style.position, 'absolute')
    assert.equal(description.style.clipPath, 'inset(50%)')
    assert.equal(description.style.display, '', 'the accessibility description is not display:none')
    assert.equal(dom.window.document.querySelector('[data-tip]'), null)
    assert.equal(dom.window.document.querySelector('.r-stack').getAttribute('aria-describedby'), 'existing description')
    assert.equal(dom.window.document.querySelector('.r-stack').getAttribute('role'), 'figure')
    assert.ok(output.includes('<ul><li>Lesson meaning stays here.</li></ul>'))
    assert.equal(associateFigureDescriptions(output), output)
    assert.equal(associateFigureDescriptions('<main><div class="figure-description">Reader unchanged</div></main>'), '<main><div class="figure-description">Reader unchanged</div></main>')
  } finally { dom.window.close() }
})

test('walkthrough and depth helpers preserve behavior and avoid redundant parses on large comment-free decks', () => {
  const slides = Array.from({ length: 60 }, (_, i) => ({ id: `slide-${i + 1}`, title: `Slide ${i + 1}` }))
  const large = slides.map(s => `## ${s.title} {#${s.id}}\n\n${'- Main point\n  - Sub detail\n'.repeat(20)}\n`).join('\n')
  const t0 = performance.now()
  assert.deepEqual(readWalkthroughs(large).blocks, [])
  assert.equal(stripWalkthroughs(large), large)
  assert.deepEqual(bindWalkthroughs(large, slides), [])
  assert.equal(sourceAtDepth(large, 4), large)
  const fastMs = performance.now() - t0
  assert.ok(fastMs < 250, `comment-free walkthrough/depth fast path took ${fastMs.toFixed(1)}ms`)

  const withComment = `${large}\n<!-- working-spec\nKeep this note\n-->\n## Final {#final}\n\n- Visible <!-- inline note --> text\n`
  const allSlides = [...slides, { id: 'final', title: 'Final' }]
  assert.equal(readWalkthroughs(withComment).blocks.length, 1)
  assert.equal(bindWalkthroughs(withComment, allSlides)[0].slide, 'final')
  assert.equal(slideSources(withComment, allSlides).final.includes('Keep this note'), false)
  assert.equal(sourceAtDepth(slideSources(withComment, allSlides).final, 4).includes('inline note'), false)
})
