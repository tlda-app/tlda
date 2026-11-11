import assert from 'node:assert/strict'
import test from 'node:test'

// A deck longer than the parser's synchronous init window: the installed
// state tree is deterministically incomplete (no background parse has run —
// nothing is awaited), while a full-budget ensure completes it.
const filler = Array.from({ length: 120 }, (_, i) => `filler line ${i} with enough words to take space`).join('\n')
const doc = `# Early section\n\n${filler}\n\n# Late section beyond init\n\nlate body\n`

async function mounted(t: import('node:test').TestContext, language: 'markdown' | 'none') {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="host"></div>', { pretendToBeVisual: true })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, MutationObserver: dom.window.MutationObserver,
    Window: dom.window.Window,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window) })
  // jsdom ranges have no layout; the fold's cursor scroll only needs them not
  // to crash. Coordinates are irrelevant here — these tests assert ranges.
  if (!dom.window.Range.prototype.getClientRects) dom.window.Range.prototype.getClientRects = function () { return [new dom.window.DOMRect(0, 0, 0, 0)] }
  const { EditorState } = await import('@codemirror/state')
  const { EditorView } = await import('@codemirror/view')
  const { markdown, markdownLanguage } = await import('@codemirror/lang-markdown')
  const cmLanguage = await import('@codemirror/language')
  const { depthFoldRanges, foldToDepth } = await import('../src/shapes/source-editor-fold')
  const folded: Array<{ from: number; to: number }> = []
  const view = new EditorView({
    parent: document.getElementById('host')!,
    state: EditorState.create({ doc, extensions: [
      ...(language === 'markdown' ? [markdown({ base: markdownLanguage })] : []),
      cmLanguage.foldGutter(),
      EditorView.updateListener.of(update => {
        for (const tr of update.transactions) for (const e of tr.effects) if (e.is(cmLanguage.foldEffect)) folded.push(e.value)
      })] }),
  })
  t.after(() => { view.destroy(); dom.window.close() })
  const foldedNow = () => {
    const out: Array<{ from: number; to: number }> = []
    cmLanguage.foldedRanges(view.state).between(0, view.state.doc.length, (from, to) => { out.push({ from, to }) })
    return out
  }
  return { view, folded, foldedNow, language: cmLanguage, depthFoldRanges, foldToDepth }
}

test('folding folds a heading past the initial parse', async t => {
  const { view, folded, language, foldToDepth } = await mounted(t, 'markdown')
  assert.ok(language.syntaxTree(view.state).length < doc.length, 'the installed tree is incomplete before any background parse')
  assert.equal(language.ensureSyntaxTree(view.state, doc.length, 1000)?.length, doc.length, 'a full parse reaches the late heading')
  foldToDepth(view, 1)
  const lateLine = view.state.doc.lineAt(doc.indexOf('# Late section')).number
  const foldedLines = folded.map(r => view.state.doc.lineAt(r.from).number)
  assert.ok(foldedLines.includes(1), 'the early section folds')
  assert.ok(foldedLines.includes(lateLine), 'the late section folds from the same current parse')
})

test('an incomplete parse leaves existing folds untouched', async t => {
  // No language, so no parse can exist however long anything waits: the
  // incompleteness is structural, not a timing race.
  const { view, foldedNow, language, depthFoldRanges, foldToDepth } = await mounted(t, 'none')
  assert.equal(language.syntaxTreeAvailable(view.state, doc.length), false, 'no parse is available')
  assert.equal(depthFoldRanges(view.state, 1).complete, false, 'the ranges report themselves incomplete')
  const early = view.state.doc.line(1)
  view.dispatch({ effects: language.foldEffect.of({ from: early.from, to: view.state.doc.line(3).to }) })
  const before = foldedNow()
  assert.equal(before.length, 1, 'one pre-existing fold is in place')
  assert.equal(foldToDepth(view, 1), false, 'the command refuses')
  assert.deepEqual(foldedNow(), before, 'the refusal dispatches nothing and keeps the fold')
})

test('the same setup folds once the parse completes', async t => {
  const { view, foldedNow, foldToDepth } = await mounted(t, 'markdown')
  assert.equal(foldToDepth(view, 1), true)
  const lateLine = view.state.doc.lineAt(doc.indexOf('# Late section')).number
  assert.ok(foldedNow().some(r => view.state.doc.lineAt(r.from).number === lateLine), 'the refusal above is incompleteness-caused, not a broken command')
})
