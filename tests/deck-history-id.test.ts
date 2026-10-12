import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { JSDOM } from 'jsdom'
import type { Editor } from 'tldraw'

const handlesBefore = new Set(process._getActiveHandles())
const { deckSlidesById, deckAlignmentX, diffHtmlPages } = await import('../src/htmlCompare')
const { htmlIframeElements } = await import('../src/htmlIframeRegistry')
const handles = process._getActiveHandles().filter(handle => !handlesBefore.has(handle))
after(() => {
  htmlIframeElements.clear()
  for (const handle of handles) {
    if (handle.constructor?.name === 'MessagePort' && 'close' in handle) (handle as { close(): void }).close()
  }
})

function deck(shapeId: string, slides: Array<[string, string]>) {
  const dom = new JSDOM(`<div class="reveal"><div class="slides">${slides.map(([id, text]) => `<div class="scroll-page"><section id="${id}">${text}</section></div>`).join('')}</div></div>`)
  const doc = dom.window.document
  globalThis.NodeFilter = dom.window.NodeFilter
  Object.defineProperty(doc.documentElement, 'scrollWidth', { value: 1000 })
  dom.window.Element.prototype.getClientRects = () => [{ width: 100, height: 20 }] as unknown as DOMRectList
  dom.window.Element.prototype.getBoundingClientRect = function () {
    const index = slides.findIndex(([id]) => id === this.id)
    return { left: index * 200, top: 0, width: 100, height: 100 } as DOMRect
  }
  dom.window.Range.prototype.getClientRects = function () {
    const section = this.startContainer.parentElement?.closest('section')
    return [{ left: slides.findIndex(([id]) => id === section?.id) * 200, top: 0, width: 100, height: 20 }] as unknown as DOMRectList
  }
  htmlIframeElements.set(shapeId, { contentDocument: doc } as HTMLIFrameElement)
  return doc
}

const editor = { getShape(id: string) { return { id, x: id === 'current' ? 0 : 500, y: id === 'current' ? 0 : 200, props: { w: 1000 } } } } as unknown as Editor
const compare = () => diffHtmlPages(editor, 'current', 'old', 'whole-doc:test', null)

test('reordered slides compare against their own IDs without false word changes', () => {
  deck('old', [['a', 'Alpha'], ['b', 'Beta']])
  deck('current', [['b', 'Beta'], ['a', 'Alpha']])
  assert.deepEqual(compare(), [])
  assert.equal(deckAlignmentX(editor, 'current', 'old', 50), -200)
  assert.equal(deckAlignmentX(editor, 'current', 'old', 250), 200)
})

test('words moved between different slide IDs are not matched across slides', () => {
  deck('old', [['a', 'Repeated'], ['b', 'Other']])
  deck('current', [['a', 'Other'], ['b', 'Repeated']])
  const shapes = compare()
  assert.equal(shapes.filter(s => s.meta.diffType === 'addition').length, 2)
  assert.equal(shapes.filter(s => s.meta.diffType === 'deletion').length, 2)
})

test('added and removed slides remain changes even when their words are identical', () => {
  deck('old', [['removed', 'Same'], ['kept', 'Kept']])
  deck('current', [['added', 'Same'], ['kept', 'Kept']])
  assert.deepEqual(compare().map(s => s.meta.diffType).sort(), ['addition', 'deletion'])
  assert.equal(deckAlignmentX(editor, 'current', 'old', 50), null)
  assert.equal(deckAlignmentX(editor, 'current', 'old', 250), 0)
})

test('inactive Reveal slides still compare in the spatial deck without hidden duplicate text', () => {
  const old = deck('old', [['kept', 'Same'], ['removed', 'Removed slide']])
  const current = deck('current', [['added', 'Added slide'], ['kept', 'Same']])
  for (const doc of [old, current]) {
    for (const section of doc.querySelectorAll('section')) section.setAttribute('aria-hidden', 'true')
  }
  current.querySelector('#kept')!.insertAdjacentHTML('beforeend', '<span aria-hidden="true">Hidden duplicate</span>')
  const changes = compare()
  assert.deepEqual(changes.map(s => s.meta.diffType).sort(), ['addition', 'deletion'])
  assert.equal(changes.find(s => s.meta.diffType === 'addition')!.x, 0)
  assert.equal(changes.find(s => s.meta.diffType === 'deletion')!.x, 700)
})

test('missing and duplicate IDs refuse comparison instead of positional fallback', () => {
  assert.throws(() => deckSlidesById(deck('old', [['', 'No ID']])), /no stable ID/)
  assert.throws(() => deckSlidesById(deck('old', [['a', 'One'], ['a', 'Two']])), /duplicate slide ID a/)
})
