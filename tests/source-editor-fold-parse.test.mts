import assert from 'node:assert/strict'
import test from 'node:test'

// A deck longer than the parser's synchronous init window: the installed
// state tree is deterministically incomplete (no background parse has run —
// nothing is awaited), while a full-budget ensure completes it. The fold
// command must fold the late heading anyway, from one current parse state.
const filler = Array.from({ length: 120 }, (_, i) => `filler line ${i} with enough words to take space`).join('\n')
const doc = `# Early section\n\n${filler}\n\n# Late section beyond init\n\nlate body\n`

test('folding folds a heading past the initial parse', async t => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="host"></div>', { pretendToBeVisual: true })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, MutationObserver: dom.window.MutationObserver,
    Window: dom.window.Window,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window) })
  // jsdom ranges have no layout; the fold's cursor scroll only needs them not
  // to crash. Coordinates are irrelevant here — this test asserts ranges.
  if (!dom.window.Range.prototype.getClientRects) dom.window.Range.prototype.getClientRects = function () { return [new dom.window.DOMRect(0, 0, 0, 0)] }
  const { EditorState } = await import('@codemirror/state')
  const { EditorView } = await import('@codemirror/view')
  const { markdown, markdownLanguage } = await import('@codemirror/lang-markdown')
  const { ensureSyntaxTree, foldEffect, syntaxTree } = await import('@codemirror/language')
  const { foldToDepth } = await import('../src/shapes/source-editor-fold')
  const folded: Array<{ from: number; to: number }> = []
  const view = new EditorView({
    parent: document.getElementById('host')!,
    state: EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage }),
      EditorView.updateListener.of(update => {
        for (const tr of update.transactions) for (const e of tr.effects) if (e.is(foldEffect)) folded.push(e.value)
      })] }),
  })
  t.after(() => { view.destroy(); dom.window.close() })
  assert.ok(syntaxTree(view.state).length < doc.length, 'the installed tree is incomplete before any background parse')
  assert.equal(ensureSyntaxTree(view.state, doc.length, 1000)?.length, doc.length, 'a full parse reaches the late heading')
  foldToDepth(view, 1)
  const lateLine = view.state.doc.lineAt(doc.indexOf('# Late section')).number
  const foldedLines = folded.map(r => view.state.doc.lineAt(r.from).number)
  assert.ok(foldedLines.includes(1), 'the early section folds')
  assert.ok(foldedLines.includes(lateLine), 'the late section folds from the same current parse')
})
