/**
 * A shrinking document must not leave its surplus page frames behind.
 *
 * Page shapes are created locked. tldraw's `deleteShapes` filters locked ids
 * through `_getUnlockedShapeIds` unless the call runs under
 * `{ ignoreShapeLock: true }`, so a sweep that just calls `deleteShapes` on
 * them removes nothing and reports nothing. The surviving frames render blank,
 * because the page assets behind them no longer exist.
 *
 * The editor double below reproduces that filtering deliberately: without it a
 * test passes against the broken sweep. Measured on a 34-page document holding
 * 88 page shapes, 54 of them past the end of the manuscript.
 */
import type { Editor } from 'tldraw'
import type { SvgDocument } from './types'
import { createSvgShapes } from './createShapes'

function equal(actual: unknown, expected: unknown, label: string) {
  if (actual !== expected) throw new Error(`${label}: expected ${String(expected)}, got ${String(actual)}`)
}

type Rec = { id: string; type: string; x: number; y: number; isLocked?: boolean; props: Record<string, unknown> }

function makeEditor(shapes: Rec[]) {
  const byId = new Map<string, Rec>(shapes.map(s => [s.id, { ...s, props: { ...s.props } }]))
  let ignoreShapeLock = false
  const editor = {
    getCurrentPageShapes: () => [...byId.values()],
    getShape: (id: string) => byId.get(id),
    createShapes: (news: Rec[]) => { for (const s of news) byId.set(s.id, { ...s, props: { ...(s.props || {}) } }) },
    // tldraw's own behavior, not a convenience: locked ids are dropped unless
    // the caller opted out of the lock for this run.
    deleteShapes: (ids: string[]) => {
      for (const id of ids) {
        if (!ignoreShapeLock && byId.get(id)?.isLocked) continue
        byId.delete(id)
      }
    },
    run: (fn: () => void, options?: { ignoreShapeLock?: boolean }) => {
      const previous = ignoreShapeLock
      ignoreShapeLock = options?.ignoreShapeLock ?? previous
      try { fn() } finally { ignoreShapeLock = previous }
    },
    sendToBack: () => {},
    store: { update: (id: string, fn: (s: Rec) => Rec) => { const s = byId.get(id); if (s) byId.set(id, fn(s)) } },
  }
  return { editor: editor as unknown as Editor, byId }
}

function page(name: string, i: number) {
  return { shapeId: `shape:${name}-page-${i}`, bounds: { x: 0, y: i * 1100, w: 800, h: 1035 } }
}

function lockedShape(name: string, i: number): Rec {
  return { id: `shape:${name}-page-${i}`, type: 'svg-page', x: 0, y: i * 1100, isLocked: true, props: { w: 800, h: 1035, pageIndex: i } }
}

// A document that was 8 pages and is now 3: the five frames past the end are
// locked, and must still go.
const existing = Array.from({ length: 8 }, (_, i) => lockedShape('doc', i))
const { editor, byId } = makeEditor(existing)
const document = { name: 'doc', pages: Array.from({ length: 3 }, (_, i) => page('doc', i)) } as unknown as SvgDocument

createSvgShapes(editor, document)

const remaining = [...byId.values()].filter(s => s.type === 'svg-page')
equal(remaining.length, 3, 'surplus locked page frames are removed when the document shrinks')
equal(remaining.some(s => (s.props.pageIndex as number) >= 3), false, 'no frame survives past the end of the document')

// Counterfactual: an unlocked stale shape was already being removed, so this
// passing alone would not prove the lock bypass works.
const { editor: e2, byId: b2 } = makeEditor([
  ...Array.from({ length: 3 }, (_, i) => lockedShape('d2', i)),
  { id: 'shape:d2-page-9', type: 'svg-page', x: 0, y: 9900, isLocked: false, props: { w: 800, h: 1035, pageIndex: 9 } },
])
createSvgShapes(e2, { name: 'd2', pages: Array.from({ length: 3 }, (_, i) => page('d2', i)) } as unknown as SvgDocument)
equal([...b2.values()].filter(s => s.type === 'svg-page').length, 3, 'unlocked stale frames are removed too')

console.log('createShapes.svg-stale-frames: 3 assertions passed')
