import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

// These tests run the component's own Follow logic: handleWheel and
// handleSourceScroll are extracted from FleetSourceEditorShape.tsx and
// executed against a real mounted editor, with document navigation observed,
// not inferred from a counter. Folds run through the real controls — depth
// commands, gutter chevrons, placeholders, CodeMirror's own shortcuts, R
// chunks — and the view-only tests mount the real view-only extension
// configuration evaluated from the component source.

const componentSource = readFileSync(new URL('../src/shapes/FleetSourceEditorShape.tsx', import.meta.url), 'utf8')

function sliced(from: string, to: string) {
  const start = componentSource.indexOf(from)
  const end = componentSource.indexOf(to, start)
  assert.ok(start >= 0 && end > start, `component still holds ${from.trim()} before ${to.trim()}`)
  return ts.transpileModule(componentSource.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
}

const wheelSrc = sliced('  const handleWheel = (e: any) => {', '  const handleSourceScroll = (e: any) => {')
const scrollSrc = sliced('  const handleSourceScroll = (e: any) => {', '  const currentFileConflicted =')
const cancelSrc = sliced('  const cancelFollowForFold = () => {', '  useEffect(() => {')

// The view-only extensions array, evaluated for real in the tests below.
const viewOnlyDocAnchor = componentSource.indexOf('              doc: text,')
const viewOnlyArrayStart = componentSource.indexOf('extensions: [', viewOnlyDocAnchor) + 'extensions: ['.length
const viewOnlyArrayEnd = componentSource.indexOf('\n              ],', viewOnlyArrayStart)
assert.ok(viewOnlyDocAnchor >= 0 && viewOnlyArrayStart > viewOnlyDocAnchor && viewOnlyArrayEnd > viewOnlyArrayStart,
  'the view-only extensions array is found')
const viewOnlyArraySrc = ts.transpileModule(
  `return [${componentSource.slice(viewOnlyArrayStart, viewOnlyArrayEnd)}]`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText
const themeSrc = sliced('const sourceEditorTheme = EditorView.theme({', 'function normalizeFile(file: string) {')
const highlightSrc = sliced('const sourceHighlightStyle = HighlightStyle.define([', '// The LaTeX language (and its checker) only for LaTeX files.')
const langFnStart = componentSource.indexOf('function sourceLanguageFor(file: string | null | undefined) {')
const langFnEnd = componentSource.indexOf('\n}\n', langFnStart) + 2
assert.ok(langFnStart >= 0 && langFnEnd > langFnStart, 'sourceLanguageFor is found')
const langFnSrc = ts.transpileModule(componentSource.slice(langFnStart, langFnEnd), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText

const deck = ['# Section one', '', '## Slide A', '', '- top a', '  - nested a1', '', '## Slide B', '', '# Section two'].join('\n')
const rDeck = ['# Section one', '', '```{r}', 'plot(1)', '```', '', '## Slide A', '', 'text'].join('\n')

async function jsdomGlobals() {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="host"></div>', { url: 'https://example.com/', pretendToBeVisual: true })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, MutationObserver: dom.window.MutationObserver,
    Window: dom.window.Window, localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage,
    location: dom.window.location,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window) })
  dom.window.__TLDA_CONFIG__ = { name: 'test', database: { http: '', ws: '' }, store: { http: '', ws: '' }, licenseKey: '', pages: 'files', basePath: '/' }
  if (!dom.window.Range.prototype.getClientRects) dom.window.Range.prototype.getClientRects = function () { return [new dom.window.DOMRect(0, 0, 0, 0)] }
  return dom
}

async function harness(t: import('node:test').TestContext, { observer, doc = deck }: { observer: boolean; doc?: string }) {
  const dom = await jsdomGlobals()
  const { EditorState } = await import('@codemirror/state')
  const { EditorView, keymap } = await import('@codemirror/view')
  const { markdown, markdownLanguage } = await import('@codemirror/lang-markdown')
  const language = await import('@codemirror/language')
  const { foldDepthKeymap, foldStillness, foldToDepth, unfoldToFull } = await import('../src/shapes/source-editor-fold')

  // The component's refs and mode, as mutable boxes the extracted handlers share.
  const mode = { current: 'follow' }
  const refs = {
    sourceScrollUntilRef: { current: 0 },
    sourceScrollRafRef: { current: null as number | null },
    cmViewRef: { current: null as import('@codemirror/view').EditorView | null },
    statusRef: { current: 'ready' },
    trackedAnchorRef: { current: { shapeId: undefined as string | undefined } },
    followedSlideRef: { current: null as string | null },
    sourceDrivenPositionRef: { current: null as string | null },
    sourceWindowRef: { current: { targetLine: 1 } },
    lookupRef: { current: null },
  }
  const navCalls: unknown[][] = []
  // Deterministic frames: queued callbacks run only when the test flushes.
  let rafId = 0
  const rafQueue = new Map<number, () => void>()
  const requestAnimationFrame = (cb: () => void) => { const id = ++rafId; rafQueue.set(id, cb); return id }
  const cancelAnimationFrame = (id: number) => { rafQueue.delete(id) }
  const flush = () => { const cbs = [...rafQueue.values()]; rafQueue.clear(); cbs.forEach(cb => cb()) }

  const cancelFollowForFold = new Function('sourceScrollUntilRef', 'sourceScrollRafRef', 'cancelAnimationFrame',
    `${cancelSrc}; return cancelFollowForFold()`)
  const cancel = () => cancelFollowForFold(refs.sourceScrollUntilRef, refs.sourceScrollRafRef, cancelAnimationFrame)
  let updateCount = 0
  const view = new EditorView({
    parent: document.getElementById('host')!,
    state: EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage }), language.foldGutter(),
      keymap.of(language.foldKeymap), keymap.of(foldDepthKeymap),
      EditorView.updateListener.of(() => { updateCount++ }),
      ...(observer ? [foldStillness(cancel)] : [])] }),
  })
  refs.cmViewRef.current = view
  t.after(() => { view.destroy(); dom.window.close() })

  const wheelFn = new Function('e', 'stopEventPropagation', 'followSource', 'window', 'editor', 'trackedAnchor',
    'sourceWindowRef', 'shape', 'centerDocumentOnSourceLine', 'lookupRef', 'file', 'editorWheelLineDelta',
    'setTrackedAnchor', 'sourceScrollUntilRef', `const isQmd = true, qmdFace = 'raw'; ${wheelSrc}; return handleWheel(e)`)
  const scrollFn = new Function('e', 'followSource', 'cmViewRef', 'sourceScrollUntilRef', 'sourceScrollRafRef',
    'cancelAnimationFrame', 'requestAnimationFrame', 'getPref', 'statusRef', 'window', 'editor',
    'htmlSourceAnchorForViewport', 'trackedAnchorRef', 'file', 'centerDocumentOnHtmlSourceLine', 'followedSlideRef',
    'sourceDrivenPositionRef', 'readerPositionKey', `${scrollSrc}; return handleSourceScroll(e)`)
  const followSource = () => mode.current === 'follow'
  ;(dom.window as unknown as { __tldraw_editor__: unknown }).__tldraw_editor__ = {}
  const wheel = (deltaY = 120) => wheelFn({ deltaY }, () => {}, followSource(), dom.window, {},
    { line: 1 }, refs.sourceWindowRef, { props: { line: 1 } }, () => null, refs.lookupRef, 'deck.qmd', () => 1,
    () => {}, refs.sourceScrollUntilRef)
  const scroll = () => scrollFn({ target: view.scrollDOM }, followSource(), refs.cmViewRef, refs.sourceScrollUntilRef,
    refs.sourceScrollRafRef, cancelAnimationFrame, requestAnimationFrame, () => mode.current, refs.statusRef, dom.window, {},
    () => undefined, refs.trackedAnchorRef, 'deck.qmd',
    (...args: unknown[]) => { navCalls.push(args); return { anchored: true } },
    refs.followedSlideRef, refs.sourceDrivenPositionRef, () => 'key')
  const foldedNow = () => {
    const out: Array<{ from: number; to: number }> = []
    language.foldedRanges(view.state).between(0, view.state.doc.length, (from, to) => { out.push({ from, to }) })
    return out
  }
  return {
    refs, navCalls, rafQueue, flush, view, dom, language, foldedNow,
    updates: () => updateCount,
    setMode: (next: string) => { mode.current = next },
    wheel, scroll,
    foldDepth: (depth: 1 | 2 | 3) => foldToDepth(view, depth),
    unfoldAll: () => unfoldToFull(view),
  }
}

type Harness = Awaited<ReturnType<typeof harness>>

function gutterClick(h: Harness) {
  const markers = h.view.dom.querySelectorAll('.cm-foldGutter .cm-gutterElement')
  assert.ok(markers.length > 0, 'gutter markers render')
  markers[0].dispatchEvent(new h.dom.window.MouseEvent('click', { bubbles: true, cancelable: true }))
}

function placeholderClick(h: Harness) {
  const placeholder = h.view.dom.querySelector('.cm-foldPlaceholder')
  assert.ok(placeholder, 'a placeholder renders after folding')
  placeholder.dispatchEvent(new h.dom.window.MouseEvent('click', { bubbles: true, cancelable: true }))
}

function nativeShortcut(h: Harness, fold: boolean) {
  h.view.dispatch({ selection: { anchor: h.view.state.doc.line(1).from } })
  // CodeMirror picks the mac or the default binding by platform; exactly one handles.
  const attempts = fold
    ? [{ key: '[', code: 'BracketLeft', ctrlKey: true, shiftKey: true }, { key: '[', code: 'BracketLeft', metaKey: true, altKey: true }]
    : [{ key: ']', code: 'BracketRight', ctrlKey: true, shiftKey: true }, { key: ']', code: 'BracketRight', metaKey: true, altKey: true }]
  const handled = attempts.some(a => !h.view.contentDOM.dispatchEvent(new h.dom.window.KeyboardEvent('keydown', { ...a, bubbles: true, cancelable: true })))
  assert.ok(handled, `CodeMirror's own ${fold ? 'fold' : 'unfold'} shortcut is handled`)
}

test('a fold with the window open and a frame queued never navigates', async t => {
  const h = await harness(t, { observer: true })
  h.wheel()
  h.scroll()
  assert.equal(h.rafQueue.size, 1, 'the reader scroll queues one follow')
  h.foldDepth(2)
  assert.equal(h.rafQueue.size, 0, 'the fold drops the queued follow during dispatch')
  assert.ok(Date.now() >= h.refs.sourceScrollUntilRef.current, 'the fold closes the wheel window during dispatch')
  h.scroll()
  h.flush()
  h.flush()
  assert.equal(h.navCalls.length, 0, 'neither the queued frame nor the fold’s scroll navigates')
})

test('without the fold observation the same run navigates', async t => {
  const h = await harness(t, { observer: false })
  h.wheel()
  h.scroll()
  h.foldDepth(2)
  h.scroll()
  h.flush()
  h.flush()
  assert.equal(h.navCalls.length, 1, 'the instrument sees navigation when the fix is absent')
})

test('native folds with a window open and a frame queued never navigate', async t => {
  const cases = {
    gutter: async (h: Harness) => { gutterClick(h); assert.ok(h.foldedNow().length > 0, 'the gutter fold folded') },
    placeholder: async (h: Harness) => {
      h.foldDepth(1)
      assert.ok(h.foldedNow().length > 0, 'a fold is in place to unfold')
      h.wheel(); h.scroll()
      assert.equal(h.rafQueue.size, 1, 'the reader scroll queues one follow')
      placeholderClick(h)
      assert.equal(h.foldedNow().length, 0, 'the placeholder click unfolded')
    },
    shortcut: async (h: Harness) => { nativeShortcut(h, true); assert.ok(h.foldedNow().length > 0, 'the shortcut folded') },
    rchunks: async (h: Harness) => {
      const { foldRChunks } = await import('../src/shapes/source-editor-quarto')
      foldRChunks(h.view)
      assert.ok(h.foldedNow().length > 0, 'the R chunks folded')
    },
  } as const
  for (const [name, act] of Object.entries(cases)) {
    await t.test(name, async st => {
      const h = await harness(st, { observer: true, doc: name === 'rchunks' ? rDeck : deck })
      if (name !== 'placeholder') {
        h.wheel()
        h.scroll()
        assert.equal(h.rafQueue.size, 1, 'the reader scroll queues one follow')
      }
      await act(h)
      assert.equal(h.rafQueue.size, 0, 'the fold drops the queued follow during dispatch')
      assert.ok(Date.now() >= h.refs.sourceScrollUntilRef.current, 'the fold closes the wheel window during dispatch')
      h.scroll()
      h.flush()
      h.flush()
      assert.equal(h.navCalls.length, 0, `a ${name} fold never navigates`)
    })
  }
})

test('a native fold without the observation navigates', async t => {
  const h = await harness(t, { observer: false })
  h.wheel()
  h.scroll()
  gutterClick(h)
  assert.ok(h.foldedNow().length > 0, 'the gutter fold folded')
  h.scroll()
  h.flush()
  h.flush()
  assert.ok(h.navCalls.length >= 1, 'the instrument sees navigation when native folds are unobserved')
})

test('a wheel after any fold follows', async t => {
  for (const setup of ['plain', 'noop', 'elastic'] as const) {
    await t.test(setup, async st => {
      const h = await harness(st, { observer: true })
      if (setup === 'elastic') {
        h.setMode('elastic')
        h.foldDepth(2)
        h.setMode('follow')
      } else if (setup === 'noop') {
        h.unfoldAll()
        h.unfoldAll()
      } else {
        h.foldDepth(2)
      }
      h.wheel()
      h.scroll()
      h.flush()
      assert.equal(h.navCalls.length, 1, `one wheel increment after a ${setup} fold follows`)
    })
  }
})

test('a scroll with no wheel after a fold still follows nothing', async t => {
  const h = await harness(t, { observer: true })
  h.foldDepth(2)
  h.scroll()
  h.flush()
  assert.equal(h.navCalls.length, 0, 'following needs the reader’s wheel, not the fold’s scroll')
})

test('an empty replacement with follow pending dispatches nothing', async t => {
  const cases = {
    'unfold-all': async (h: Harness) => { h.unfoldAll(); h.unfoldAll() },
    'depth-without-folds': async (h: Harness) => { h.foldDepth(1) },
  } as const
  for (const [name, act] of Object.entries(cases)) {
    await t.test(name, async st => {
      const h = await harness(st, { observer: true, doc: name === 'unfold-all' ? deck : 'just\nsome\nplain\nlines' })
      h.view.dispatch({ selection: { anchor: h.view.state.doc.length } })
      h.wheel()
      h.scroll()
      assert.equal(h.rafQueue.size, 1, 'the reader scroll queues one follow')
      const before = h.updates()
      await act(h)
      assert.equal(h.updates(), before, 'the empty replacement dispatches no transaction, so it scrolls nothing')
      assert.equal(h.rafQueue.size, 1, 'the no-op leaves the reader’s queued follow alone')
      assert.ok(Date.now() < h.refs.sourceScrollUntilRef.current, 'the no-op leaves the wheel window open')
      h.flush()
      assert.equal(h.navCalls.length, 1, 'only the reader’s own scroll navigates')
    })
  }
})

test('a selection unfolding a fold with follow pending never navigates', async t => {
  const h = await harness(t, { observer: true })
  h.foldDepth(1)
  const target = h.foldedNow()[0]
  assert.ok(target, 'a fold is in place')
  h.view.dispatch({ selection: { anchor: 0 } })
  assert.ok(h.foldedNow().some(r => r.from === target.from), 'the caret outside leaves the fold shut')
  h.wheel()
  h.scroll()
  assert.equal(h.rafQueue.size, 1, 'the reader scroll queues one follow')
  h.view.dispatch({ selection: { anchor: target.from + 1 } })
  assert.ok(!h.foldedNow().some(r => r.from === target.from), 'moving the head inside unfolds without a fold effect')
  assert.equal(h.rafQueue.size, 0, 'the unfold drops the queued follow')
  assert.ok(Date.now() >= h.refs.sourceScrollUntilRef.current, 'the unfold closes the wheel window')
  h.scroll()
  h.flush()
  h.flush()
  assert.equal(h.navCalls.length, 0, 'the selection unfold never navigates')
})

test('a selection unfold without the observation navigates', async t => {
  const h = await harness(t, { observer: false })
  h.foldDepth(1)
  const target = h.foldedNow()[0]
  assert.ok(target, 'a fold is in place')
  h.view.dispatch({ selection: { anchor: 0 } })
  h.wheel()
  h.scroll()
  h.view.dispatch({ selection: { anchor: target.from + 1 } })
  assert.ok(!h.foldedNow().some(r => r.from === target.from), 'moving the head inside unfolds without a fold effect')
  h.scroll()
  h.flush()
  h.flush()
  assert.ok(h.navCalls.length >= 1, 'the instrument sees navigation when selection unfolds are unobserved')
})

test('a selection that unfolds nothing leaves follow alone', async t => {
  const h = await harness(t, { observer: true })
  h.foldDepth(1)
  assert.ok(h.foldedNow().length > 0, 'a fold is in place')
  h.view.dispatch({ selection: { anchor: 0 } })
  h.wheel()
  h.scroll()
  h.view.dispatch({ selection: { anchor: 5 } })
  assert.ok(h.foldedNow().length > 0, 'the selection unfolds nothing')
  assert.equal(h.rafQueue.size, 1, 'an update that folds nothing drops nothing')
  h.flush()
  assert.equal(h.navCalls.length, 1, 'the reader’s scroll is still followed')
})

test('a document change before an untouched closed fold leaves follow alone', async t => {
  const cases = {
    insertion: { from: 0, to: 0, insert: 'x' },
    deletion: { from: 0, to: 1, insert: '' },
    // An incoming collaborative edit arrives as a bare transaction, with no
    // user event on it.
    remote: { from: 2, to: 9, insert: 'Part' },
  } as const
  for (const [name, change] of Object.entries(cases)) {
    await t.test(name, async st => {
      const h = await harness(st, { observer: true })
      h.foldDepth(1)
      assert.equal(h.foldedNow().length, 1, 'one fold is in place')
      h.view.dispatch({ selection: { anchor: 0 } })
      h.wheel()
      h.scroll()
      assert.equal(h.rafQueue.size, 1, 'the reader scroll queues one follow')
      h.view.dispatch({ changes: { from: change.from, to: change.to, insert: change.insert } })
      assert.equal(h.foldedNow().length, 1, 'the fold stays shut, mapped through the change')
      assert.equal(h.rafQueue.size, 1, 'a change that folds nothing drops nothing')
      assert.ok(Date.now() < h.refs.sourceScrollUntilRef.current, 'the wheel window stays open')
      h.flush()
      assert.equal(h.navCalls.length, 1, 'the reader’s own scroll still navigates')
    })
  }
})

test('a deletion that removes a folded range drops follow', async t => {
  const h = await harness(t, { observer: true })
  h.foldDepth(1)
  const target = h.foldedNow()[0]
  assert.ok(target, 'a fold is in place')
  h.view.dispatch({ selection: { anchor: 0 } })
  h.wheel()
  h.scroll()
  assert.equal(h.rafQueue.size, 1, 'the reader scroll queues one follow')
  h.view.dispatch({ changes: { from: target.from, to: target.to }, userEvent: 'delete' })
  assert.equal(h.foldedNow().length, 0, 'the deletion removes the folded range')
  assert.equal(h.rafQueue.size, 0, 'the removal drops the queued follow')
  assert.ok(Date.now() >= h.refs.sourceScrollUntilRef.current, 'the removal closes the wheel window')
  h.scroll()
  h.flush()
  h.flush()
  assert.equal(h.navCalls.length, 0, 'the removal never navigates')
})

test('a deletion removing a fold without the observation navigates', async t => {
  const h = await harness(t, { observer: false })
  h.foldDepth(1)
  const target = h.foldedNow()[0]
  assert.ok(target, 'a fold is in place')
  h.view.dispatch({ selection: { anchor: 0 } })
  h.wheel()
  h.scroll()
  h.view.dispatch({ changes: { from: target.from, to: target.to }, userEvent: 'delete' })
  assert.equal(h.foldedNow().length, 0, 'the deletion removes the folded range')
  h.scroll()
  h.flush()
  h.flush()
  assert.ok(h.navCalls.length >= 1, 'the instrument sees navigation when fold removal is unobserved')
})

test('the live extensions list observes folds', () => {
  const liveStart = componentSource.indexOf('            sourceEditorHistoryKeymap,')
  const liveEnd = componentSource.indexOf('keymap.of([...defaultKeymap, ...historyKeymap])', liveStart)
  assert.ok(liveStart >= 0 && liveEnd > liveStart, 'the live extensions list is found')
  assert.ok(componentSource.slice(liveStart, liveEnd).includes('foldStillness(cancelFollowForFold)'),
    'the live primary view closes the window on folds')
})

// The view-only historical version mounts the component's real extension
// configuration, evaluated from its source: if the observer is ever missing
// from that list, the folds below navigate and these tests fail.
async function viewOnlyHarness(t: import('node:test').TestContext) {
  const dom = await jsdomGlobals()
  const { EditorState } = await import('@codemirror/state')
  const { EditorView, lineNumbers } = await import('@codemirror/view')
  const { HighlightStyle, syntaxHighlighting } = await import('@codemirror/language')
  const language = await import('@codemirror/language')
  const { tags } = await import('@lezer/highlight')
  const { latex } = await import('codemirror-lang-latex')
  const { quartoEditing } = await import('../src/shapes/source-editor-quarto')
  const { foldStillness, foldToDepth } = await import('../src/shapes/source-editor-fold')
  const { quartoLockExtension } = await import('../src/shapes/source-editor-lock')

  const mode = { current: 'follow' }
  const refs = {
    sourceScrollUntilRef: { current: 0 },
    sourceScrollRafRef: { current: null as number | null },
    cmViewRef: { current: null as import('@codemirror/view').EditorView | null },
    statusRef: { current: 'ready' },
    trackedAnchorRef: { current: { shapeId: undefined as string | undefined } },
    followedSlideRef: { current: null as string | null },
    sourceDrivenPositionRef: { current: null as string | null },
    sourceWindowRef: { current: { targetLine: 1 } },
    lookupRef: { current: null },
  }
  const navCalls: unknown[][] = []
  let rafId = 0
  const rafQueue = new Map<number, () => void>()
  const requestAnimationFrame = (cb: () => void) => { const id = ++rafId; rafQueue.set(id, cb); return id }
  const cancelAnimationFrame = (id: number) => { rafQueue.delete(id) }
  const flush = () => { const cbs = [...rafQueue.values()]; rafQueue.clear(); cbs.forEach(cb => cb()) }
  const cancelFollowForFold = new Function('sourceScrollUntilRef', 'sourceScrollRafRef', 'cancelAnimationFrame',
    `${cancelSrc}; return cancelFollowForFold()`)
  const cancel = () => cancelFollowForFold(refs.sourceScrollUntilRef, refs.sourceScrollRafRef, cancelAnimationFrame)

  const theme = new Function('EditorView', `${themeSrc}; return sourceEditorTheme`)(EditorView)
  const highlight = new Function('HighlightStyle', 'tags', `${highlightSrc}; return sourceHighlightStyle`)(HighlightStyle, tags)
  const sourceLanguageFor = new Function('latex', 'quartoEditing', 'syntaxHighlighting', 'sourceHighlightStyle', 'file',
    `${langFnSrc}; return sourceLanguageFor(file)`)
  const extensions = new Function('lineNumbers', 'sourceLanguageFor', 'EditorState', 'EditorView', 'sourceEditorTheme',
    'foldStillness', 'cancelFollowForFold', 'file', 'quartoLockExtension', 'fileRef', 'showLockNotice', 'readingCompartment', viewOnlyArraySrc)(
    lineNumbers, (file: string) => sourceLanguageFor(latex, quartoEditing, syntaxHighlighting, highlight, file),
    EditorState, EditorView, theme, foldStillness, cancel, 'deck.qmd', quartoLockExtension, { current: 'deck.qmd' }, () => {},
    { current: new (await import('@codemirror/state')).Compartment() })
  const view = new EditorView({
    parent: document.getElementById('host')!,
    state: EditorState.create({ doc: deck, extensions }),
  })
  refs.cmViewRef.current = view
  t.after(() => { view.destroy(); dom.window.close() })

  const wheelFn = new Function('e', 'stopEventPropagation', 'followSource', 'window', 'editor', 'trackedAnchor',
    'sourceWindowRef', 'shape', 'centerDocumentOnSourceLine', 'lookupRef', 'file', 'editorWheelLineDelta',
    'setTrackedAnchor', 'sourceScrollUntilRef', `const isQmd = true, qmdFace = 'raw'; ${wheelSrc}; return handleWheel(e)`)
  const scrollFn = new Function('e', 'followSource', 'cmViewRef', 'sourceScrollUntilRef', 'sourceScrollRafRef',
    'cancelAnimationFrame', 'requestAnimationFrame', 'getPref', 'statusRef', 'window', 'editor',
    'htmlSourceAnchorForViewport', 'trackedAnchorRef', 'file', 'centerDocumentOnHtmlSourceLine', 'followedSlideRef',
    'sourceDrivenPositionRef', 'readerPositionKey', `${scrollSrc}; return handleSourceScroll(e)`)
  ;(dom.window as unknown as { __tldraw_editor__: unknown }).__tldraw_editor__ = {}
  const wheel = (deltaY = 120) => wheelFn({ deltaY }, () => {}, true, dom.window, {},
    { line: 1 }, refs.sourceWindowRef, { props: { line: 1 } }, () => null, refs.lookupRef, 'deck.qmd', () => 1,
    () => {}, refs.sourceScrollUntilRef)
  const scroll = () => scrollFn({ target: view.scrollDOM }, true, refs.cmViewRef, refs.sourceScrollUntilRef,
    refs.sourceScrollRafRef, cancelAnimationFrame, requestAnimationFrame, () => 'follow', refs.statusRef, dom.window, {},
    () => undefined, refs.trackedAnchorRef, 'deck.qmd',
    (...args: unknown[]) => { navCalls.push(args); return { anchored: true } },
    refs.followedSlideRef, refs.sourceDrivenPositionRef, () => 'key')
  const foldedNow = () => {
    const out: Array<{ from: number; to: number }> = []
    language.foldedRanges(view.state).between(0, view.state.doc.length, (from, to) => { out.push({ from, to }) })
    return out
  }
  return { refs, navCalls, rafQueue, flush, view, dom, foldedNow, wheel, scroll, foldDepth: (depth: 1 | 2 | 3) => foldToDepth(view, depth) }
}

test('a depth fold in the view-only configuration never navigates', async t => {
  const h = await viewOnlyHarness(t)
  h.wheel()
  h.scroll()
  assert.equal(h.rafQueue.size, 1, 'the reader scroll queues one follow')
  h.foldDepth(2)
  assert.ok(h.foldedNow().length > 0, 'read-only still folds')
  assert.equal(h.rafQueue.size, 0, 'the fold drops the queued follow during dispatch')
  assert.ok(Date.now() >= h.refs.sourceScrollUntilRef.current, 'the fold closes the wheel window during dispatch')
  h.scroll()
  h.flush()
  h.flush()
  assert.equal(h.navCalls.length, 0, 'neither the queued frame nor the fold’s scroll navigates')
})

test('a gutter fold in the view-only configuration never navigates', async t => {
  const h = await viewOnlyHarness(t)
  h.wheel()
  h.scroll()
  assert.equal(h.rafQueue.size, 1, 'the reader scroll queues one follow')
  const markers = h.view.dom.querySelectorAll('.cm-foldGutter .cm-gutterElement')
  assert.ok(markers.length > 0, 'gutter markers render')
  markers[0].dispatchEvent(new h.dom.window.MouseEvent('click', { bubbles: true, cancelable: true }))
  assert.ok(h.foldedNow().length > 0, 'the gutter fold folded')
  assert.equal(h.rafQueue.size, 0, 'the fold drops the queued follow during dispatch')
  h.scroll()
  h.flush()
  h.flush()
  assert.equal(h.navCalls.length, 0, 'a native gutter fold never navigates')
})
