import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

// These tests run the component's own Follow logic: handleWheel and
// handleSourceScroll are extracted from FleetSourceEditorShape.tsx and
// executed against a real mounted editor, with document navigation observed,
// not inferred from a counter. The fold observation runs through a real
// update, during dispatch, before any scroll event.

const componentSource = readFileSync(new URL('../src/shapes/FleetSourceEditorShape.tsx', import.meta.url), 'utf8')

function sliced(from: string, to: string) {
  const start = componentSource.indexOf(from)
  const end = componentSource.indexOf(to, start)
  assert.ok(start >= 0 && end > start, `component still holds ${from.trim()} before ${to.trim()}`)
  return ts.transpileModule(componentSource.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
}

const wheelSrc = sliced('  const handleWheel = (e: any) => {', '  const handleSourceScroll = (e: any) => {')
const scrollSrc = sliced('  const handleSourceScroll = (e: any) => {', '  const currentFileConflicted =')
const observeSrc = sliced(
  'for (const tr of update.transactions) if (tr.annotation(foldAppScroll)) {',
  'if ((update.viewportChanged',
)

const deck = ['# Section one', '', '## Slide A', '', '- top a', '  - nested a1', '', '## Slide B', '', '# Section two'].join('\n')

async function harness(t: import('node:test').TestContext, { observeFold }: { observeFold: boolean }) {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><div id="host"></div>', { pretendToBeVisual: true })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, MutationObserver: dom.window.MutationObserver,
    Window: dom.window.Window,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window) })
  if (!dom.window.Range.prototype.getClientRects) dom.window.Range.prototype.getClientRects = function () { return [new dom.window.DOMRect(0, 0, 0, 0)] }
  const { EditorState } = await import('@codemirror/state')
  const { EditorView } = await import('@codemirror/view')
  const { markdown, markdownLanguage } = await import('@codemirror/lang-markdown')
  const { foldGutter } = await import('@codemirror/language')
  const { foldAppScroll, foldToDepth, unfoldToFull } = await import('../src/shapes/source-editor-fold')
  assert.equal(typeof foldAppScroll, 'object', 'the fold module marks its transactions for the scroll handler')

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
  const mainEditor = {}
  ;(dom.window as unknown as { __tldraw_editor__: unknown }).__tldraw_editor__ = mainEditor
  // Deterministic frames: queued callbacks run only when the test flushes.
  let rafId = 0
  const rafQueue = new Map<number, () => void>()
  const requestAnimationFrame = (cb: () => void) => { const id = ++rafId; rafQueue.set(id, cb); return id }
  const cancelAnimationFrame = (id: number) => { rafQueue.delete(id) }
  const flush = () => { const cbs = [...rafQueue.values()]; rafQueue.clear(); cbs.forEach(cb => cb()) }

  const observeFoldUpdate = new Function('update', 'foldAppScroll', 'sourceScrollUntilRef', 'sourceScrollRafRef', 'cancelAnimationFrame', observeSrc)
  const view = new EditorView({
    parent: document.getElementById('host')!,
    state: EditorState.create({ doc: deck, extensions: [markdown({ base: markdownLanguage }), foldGutter(),
      ...(observeFold ? [EditorView.updateListener.of(update => {
        observeFoldUpdate(update, foldAppScroll, refs.sourceScrollUntilRef, refs.sourceScrollRafRef, cancelAnimationFrame)
      })] : [])] }),
  })
  refs.cmViewRef.current = view
  t.after(() => { view.destroy(); dom.window.close() })

  const wheelFn = new Function('e', 'stopEventPropagation', 'followSource', 'window', 'editor', 'trackedAnchor',
    'sourceWindowRef', 'shape', 'centerDocumentOnSourceLine', 'lookupRef', 'file', 'editorWheelLineDelta',
    'setTrackedAnchor', 'sourceScrollUntilRef', `${wheelSrc}; return handleWheel(e)`)
  const scrollFn = new Function('e', 'followSource', 'cmViewRef', 'sourceScrollUntilRef', 'sourceScrollRafRef',
    'cancelAnimationFrame', 'requestAnimationFrame', 'getPref', 'statusRef', 'window', 'editor',
    'htmlSourceAnchorForViewport', 'trackedAnchorRef', 'file', 'centerDocumentOnHtmlSourceLine', 'followedSlideRef',
    'sourceDrivenPositionRef', 'readerPositionKey', `${scrollSrc}; return handleSourceScroll(e)`)
  const followSource = () => mode.current === 'follow'
  const wheel = (deltaY = 120) => wheelFn({ deltaY }, () => {}, followSource(), dom.window, {},
    { line: 1 }, refs.sourceWindowRef, { props: { line: 1 } }, () => null, refs.lookupRef, 'deck.qmd', () => 1,
    () => {}, refs.sourceScrollUntilRef)
  const scroll = () => scrollFn({ target: view.scrollDOM }, followSource(), refs.cmViewRef, refs.sourceScrollUntilRef,
    refs.sourceScrollRafRef, cancelAnimationFrame, requestAnimationFrame, () => mode.current, refs.statusRef, dom.window, {},
    () => undefined, refs.trackedAnchorRef, 'deck.qmd',
    (...args: unknown[]) => { navCalls.push(args); return { anchored: true } },
    refs.followedSlideRef, refs.sourceDrivenPositionRef, () => 'key')
  return {
    refs, navCalls, rafQueue, flush,
    setMode: (next: string) => { mode.current = next },
    wheel, scroll,
    foldDepth: (depth: 1 | 2 | 3) => foldToDepth(view, depth),
    unfoldAll: () => unfoldToFull(view),
  }
}

test('a fold with the window open and a frame queued never navigates', async t => {
  const h = await harness(t, { observeFold: true })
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
  const h = await harness(t, { observeFold: false })
  h.wheel()
  h.scroll()
  h.foldDepth(2)
  h.scroll()
  h.flush()
  h.flush()
  assert.equal(h.navCalls.length, 1, 'the instrument sees navigation when the fix is absent')
})

test('a wheel after any fold follows', async t => {
  for (const setup of ['plain', 'noop', 'elastic'] as const) {
    await t.test(setup, async st => {
      const h = await harness(st, { observeFold: true })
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
  const h = await harness(t, { observeFold: true })
  h.foldDepth(2)
  h.scroll()
  h.flush()
  assert.equal(h.navCalls.length, 0, 'following needs the reader’s wheel, not the fold’s scroll')
})
