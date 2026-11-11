import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { EditorState } from '@codemirror/state'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'

type FoldModule = typeof import('../src/shapes/source-editor-fold') & {
  consumeFoldScroll?: (scrollDOM: object, scrollTop: number) => boolean
  foldSequence?: (scrollDOM: object) => number
}

// The superseded rule (7ca7dc5ba): every annotated fold bumped a counter and
// the Follow handler discarded the next scroller event on any count
// difference, whatever caused it. It discarded reader scrolls after no-op
// folds. The position-attributed mark must not.
const supersededDiscardsNext = (foldsObserved: number, scrollsSeen: number) => foldsObserved !== scrollsSeen

async function foldModule(): Promise<FoldModule> {
  const mod: FoldModule = await import('../src/shapes/source-editor-fold')
  assert.equal(typeof mod.consumeFoldScroll, 'function', 'the fold module attributes its actual scroll position')
  assert.equal(typeof mod.foldSequence, 'function', 'the fold module versions its scrolls per scroller')
  return mod
}

function fakeScroller() {
  return { scrollTop: 100, getBoundingClientRect: () => ({ top: 0, height: 600 }) }
}

// appliedScrollTop is the scrollTop the fold's own scroll application leaves
// behind, or null when the fold moves no scroll (nothing folded, caret
// already still). coordsAtPos stands in for CodeMirror applying the scroll
// and reporting geometry, as it does when a real view flushes measurement.
function foldWith(mod: FoldModule, op: 'fold' | 'unfold', appliedScrollTop: number | null, scrollDOM = fakeScroller()) {
  const state = EditorState.create({
    doc: '# Section one\n\n## Slide A\n\ntext\n',
    selection: { anchor: 5 },
    extensions: [markdown({ base: markdownLanguage })],
  })
  const view = {
    state,
    scrollDOM,
    documentTop: 0,
    lineBlockAt: () => ({ top: 10 }),
    coordsAtPos: () => {
      if (appliedScrollTop !== null) scrollDOM.scrollTop = appliedScrollTop
      return { top: 10, bottom: 32, left: 0, right: 0 }
    },
    dispatch: () => {},
  }
  if (op === 'fold') mod.foldToDepth(view as never, 1)
  else mod.unfoldToFull(view as never)
  return scrollDOM
}

test('a fold’s own scroll position is the app’s', async () => {
  const mod = await foldModule()
  const scrollDOM = foldWith(mod, 'fold', 160)
  assert.equal(mod.consumeFoldScroll!(scrollDOM, 160), true)
})

test('no-op fold then one reader scroll: the scroll must follow', async () => {
  const mod = await foldModule()
  assert.equal(supersededDiscardsNext(1, 0), true, 'the old rule discarded it')
  for (const op of ['fold', 'unfold'] as const) {
    const scrollDOM = foldWith(mod, op, null)
    assert.equal(mod.consumeFoldScroll!(scrollDOM, 120), false, `${op} moved no scroll, so a later scroll to 120 is the reader’s`)
  }
})

test('a fold’s mark never discards a different reader movement', async () => {
  const mod = await foldModule()
  const scrollDOM = foldWith(mod, 'fold', 160)
  assert.equal(mod.consumeFoldScroll!(scrollDOM, 190), false, 'the reader moved past the fold’s 160')
  assert.equal(mod.consumeFoldScroll!(scrollDOM, 160), false, 'the expired mark does not catch a return to 160 either')
})

test('a stale mark from another mode expires on the reader’s scroll', async () => {
  const mod = await foldModule()
  // The fold moved the scroller to 160 while nothing consumed it (as in
  // Elastic, which never follows); after the switch to Follow the reader
  // scrolls from 160 to 210.
  const scrollDOM = foldWith(mod, 'fold', 160)
  assert.equal(mod.consumeFoldScroll!(scrollDOM, 210), false)
})

test('replacing the view invalidates the mark with it', async () => {
  const mod = await foldModule()
  const before = foldWith(mod, 'fold', 160)
  const after = fakeScroller()
  after.scrollTop = 160
  assert.equal(mod.foldSequence!(after), 0, 'the new scroller has no fold generation')
  assert.equal(mod.consumeFoldScroll!(after, 160), false, 'even at the same position')
  assert.equal(mod.consumeFoldScroll!(before, 160), true, 'while the old scroller still owns its scroll')
})

test('only a fold that moves scroll supersedes a queued follow', async () => {
  const mod = await foldModule()
  const scrollDOM = fakeScroller()
  const queued = mod.foldSequence!(scrollDOM)
  foldWith(mod, 'fold', null, scrollDOM)
  assert.equal(mod.foldSequence!(scrollDOM), queued, 'a no-op fold changes no layout the follow read')
  foldWith(mod, 'fold', 160, scrollDOM)
  assert.notEqual(mod.foldSequence!(scrollDOM), queued, 'a moving fold retires the queued follow')
})

// Wiring only: the decision above is tested for real; this pins that the
// mounted handler calls it, so its removal fails here. Behavior is observed
// on testing by app-qc-reviewer.
test('the Follow scroll handler consumes the attributed scroll', () => {
  const source = readFileSync(new URL('../src/shapes/FleetSourceEditorShape.tsx', import.meta.url), 'utf8')
  assert.match(source, /consumeFoldScroll\(view\.scrollDOM, view\.scrollDOM\.scrollTop\)/, 'the handler checks the fold’s actual position')
  assert.match(source, /foldSequence\(view\.scrollDOM\) !== queuedFoldCount/, 'a queued follow yields to a later fold')
})
