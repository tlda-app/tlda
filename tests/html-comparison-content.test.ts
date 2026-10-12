import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { JSDOM } from 'jsdom'
import { diffTokens } from '../shared/word-diff.mjs'

const handlesBefore = new Set(process._getActiveHandles())
const { pageTokens } = await import('../src/htmlCompare')
const handles = process._getActiveHandles().filter(handle => !handlesBefore.has(handle))
after(() => {
  for (const handle of handles) {
    if (handle.constructor?.name === 'MessagePort' && 'close' in handle) (handle as { close(): void }).close()
  }
})

function words(html: string) {
  const dom = new JSDOM(html)
  // Tokenization reads visibility. jsdom has no layout; give these visible
  // text containers a rectangle without substituting the tokenizer.
  dom.window.Element.prototype.getClientRects = () => [{ width: 100, height: 20 }] as unknown as DOMRectList
  globalThis.NodeFilter = dom.window.NodeFilter
  return pageTokens(dom.window.document).map(token => token.text)
}

test('Quarto comparison reports a chapter edit without generated numbering or navigation changes', () => {
  const old = words('<nav>Old book contents</nav><main id="quarto-document-content"><h1><span class="chapter-number">37</span> Chapter</h1><p>Same text.</p></main><footer>Previous page</footer>')
  const current = words('<nav>New book contents</nav><main id="quarto-document-content"><h1>Chapter</h1><p>Same text.</p><p>Added sentence.</p></main><footer>Next page</footer>')
  const { added, deleted } = diffTokens(old, current)
  assert.deepEqual(added.map(index => current[index]), ['Added', 'sentence.'])
  assert.deepEqual(deleted, [])
})

test('numbers in the statistical text remain meaningful comparison changes', () => {
  const old = words('<main id="quarto-document-content"><p>The sample contains 37 observations.</p></main>')
  const current = words('<main id="quarto-document-content"><p>The sample contains 38 observations.</p></main>')
  const { added, deleted } = diffTokens(old, current)
  assert.deepEqual(added.map(index => current[index]), ['38'])
  assert.deepEqual(deleted.map(index => old[index]), ['37'])
})

test('HTML without Quarto content keeps its ordinary body words', () => {
  assert.deepEqual(words('<p>Plain document.</p><ul><li>One item.</li></ul>'), ['Plain', 'document.', 'One', 'item.'])
})
