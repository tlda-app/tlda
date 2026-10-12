/**
 * Slide-shape reconcile must not rewrite a URL that differs only by the
 * reload token. The served shape URL carries the last reload's token while
 * the loader's page src is canonical; rewriting it navigates the frame to a
 * URL the reloader immediately supersedes. Bounds, document, view, and
 * coordinate changes must still land; new and stale shapes stay handled.
 *
 * Production createSlidesShapes driven through an editor/store double — no
 * browser, no tldraw runtime (the import chain is type-only plus the pure
 * navigation helpers).
 */
import type { Editor } from 'tldraw'
import type { SvgDocument } from './types'
import { createSlidesShapes } from './createShapes'

function equal(actual: unknown, expected: unknown, label: string) {
  if (actual !== expected) throw new Error(`${label}: expected ${String(expected)}, got ${String(actual)}`)
}

type Rec = {
  id: string
  type: string
  x: number
  y: number
  isLocked?: boolean
  props: { w: number; h: number; url?: string; source?: string }
}

function makeEditor(shapes: Rec[]) {
  const byId = new Map<string, Rec>(shapes.map(s => [s.id, { ...s, props: { ...s.props } }]))
  const puts: Rec[][] = []
  const removed: string[][] = []
  let ignoreShapeLock = false
  const editor = {
    getCurrentPageShapes: () => [...byId.values()],
    getShape: (id: string) => byId.get(id),
    createShapes: (news: Rec[]) => {
      for (const s of news) byId.set(s.id, { ...s, props: { ...(s.props || {}) } })
    },
    deleteShapes: (ids: string[]) => { for (const id of ids) byId.delete(id) },
    run: (fn: () => void, options?: { ignoreShapeLock?: boolean }) => {
      const previous = ignoreShapeLock
      ignoreShapeLock = options?.ignoreShapeLock ?? previous
      try { fn() } finally { ignoreShapeLock = previous }
    },
    sendToBack: (ids: string[]) => {
      for (const id of ids) {
        if (byId.get(id)?.isLocked) {
          equal(ignoreShapeLock, true, 'locked document can be ordered below annotations')
        }
      }
    },
    store: {
      remove: (ids: string[]) => { removed.push(ids); for (const id of ids) byId.delete(id) },
      put: (recs: Rec[]) => { puts.push(recs); for (const r of recs) byId.set(r.id, r) },
    },
  }
  return { editor: editor as unknown as Editor, byId, puts, removed }
}

const DECK_ID = 'shape:deck-deck'
const CANONICAL = '/docs/deck/decks/deck.html?_tldaDeck=1&view=scroll'
const TOKENED = `${CANONICAL}&_tldaReload=1791487438493`

function page(shapeId: string, src: string, w = 36120, h = 1000) {
  return {
    shapeId, src, width: w, height: h,
    assetId: 'asset:deck',
    bounds: { x: 0, y: 0, w, h },
  }
}

function doc(pages: ReturnType<typeof page>[]) {
  return { name: 'deck', pages, basePath: '/docs/deck/', format: 'slides' } as unknown as SvgDocument
}

function deckShape(url: string, w = 36120, h = 1000): Rec {
  return { id: DECK_ID, type: 'html-page', x: 0, y: 0, isLocked: true, props: { w, h, url, source: '' } }
}

// 1. TOKEN-ONLY — the regression. Same bounds, served URL tokened: no put,
// URL untouched. The reloader owns the next navigation, not the reconcile.
{
  const { editor, byId, puts } = makeEditor([deckShape(TOKENED)])
  createSlidesShapes(editor, doc([page(DECK_ID, CANONICAL)]))
  equal(puts.length, 0, 'token-only: no shape write')
  equal(byId.get(DECK_ID)?.props.url, TOKENED, 'token-only: served URL kept')
}

// 2. GROWN BOUNDS + tokened URL — bounds land, token kept.
{
  const { editor, byId, puts } = makeEditor([deckShape(TOKENED)])
  createSlidesShapes(editor, doc([page(DECK_ID, CANONICAL, 39990, 1000)]))
  equal(puts.length, 1, 'grown bounds: one write')
  equal(puts[0][0].props.w, 39990, 'grown bounds: new width lands')
  equal(puts[0][0].props.url, TOKENED, 'grown bounds: tokened URL retained')
  equal(byId.get(DECK_ID)?.props.url, TOKENED, 'grown bounds: store keeps token')
}

// 3. NEW DOCUMENT — renamed file rewrites to the canonical src.
{
  const next = '/docs/deck/decks/renamed.html?_tldaDeck=1&view=scroll'
  const { editor, puts } = makeEditor([deckShape(TOKENED)])
  createSlidesShapes(editor, doc([page(DECK_ID, next)]))
  equal(puts.length, 1, 'new document: one write')
  equal(puts[0][0].props.url, next, 'new document: URL follows page src')
}

// 4. VIEW CHANGE — same file, different view rewrites.
{
  const print = '/docs/deck/decks/deck.html?_tldaDeck=1&view=print'
  const { editor, puts } = makeEditor([deckShape(TOKENED)])
  createSlidesShapes(editor, doc([page(DECK_ID, print)]))
  equal(puts.length, 1, 'view change: one write')
  equal(puts[0][0].props.url, print, 'view change: URL follows page src')
}

// 5. COORDINATE RESIDUE — a shape carrying slide coordinates against a
// coordinate-free src rewrites (coords are document addressing, not nonce).
{
  const withCoords = `${CANONICAL}&_tldaH=2`
  const { editor, puts } = makeEditor([deckShape(withCoords)])
  createSlidesShapes(editor, doc([page(DECK_ID, CANONICAL)]))
  equal(puts.length, 1, 'coordinate residue: one write')
  equal(puts[0][0].props.url, CANONICAL, 'coordinate residue: canonical src restored')
}

// 6. NEW SHAPE — a missing deck shape is created with the canonical src.
{
  const { editor, byId, puts } = makeEditor([])
  createSlidesShapes(editor, doc([page(DECK_ID, CANONICAL)]))
  equal(puts.length, 0, 'new shape: created, not put')
  equal(byId.get(DECK_ID)?.props.url, CANONICAL, 'new shape: canonical src')
}

// 7. STALE SHAPE — an unowned deck shape is removed.
{
  const stale: Rec = {
    id: 'shape:deck-old', type: 'html-page', x: 0, y: 0,
    props: { w: 100, h: 100, url: `${CANONICAL}&_tldaReload=1` },
  }
  const { editor, byId, removed } = makeEditor([deckShape(TOKENED), stale])
  createSlidesShapes(editor, doc([page(DECK_ID, CANONICAL)]))
  equal(byId.has('shape:deck-old'), false, 'stale shape: removed')
  equal(removed.length, 1, 'stale shape: one removal')
  equal(byId.get(DECK_ID)?.props.url, TOKENED, 'stale shape: owned URL kept')
}
