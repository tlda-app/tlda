/**
 * Comparing two renders of an HTML document: the current page and an old
 * version shown beside it.
 *
 * The TeX compare view diffs source through SyncTeX. An HTML page has a
 * better handle on what the reader sees: its own words, laid out. So this
 * diffs the words of the two rendered pages and puts the highlights on those
 * words, which also covers text the source mapping cannot reach (included
 * files, lists, callouts, tables). The same word alignment says which old
 * position corresponds to a current one, which is what keeps the two columns
 * level as the reader scrolls.
 */
import { b64Vecs, createShapeId } from 'tldraw'
import type { Editor, TLShapeId } from 'tldraw'
import { htmlIframeElements } from './htmlIframeRegistry'
import { diffTokens } from '../shared/word-diff.mjs'

export type PageToken = { text: string; node: Text; start: number; end: number }

// Chrome the SERVER injects is not the document's text, and comparing it
// reports changes nobody made. `.chapter-number` was already here for that
// reason; `.tlda-chapter-title` and `.tlda-chapter-nav` belong with it.
//
// They matter because the two columns do not both get them. A live Markdown
// page is sent through `injectChapterTitle`, which puts the title card
// straight after `<body>` and the previous/next footer before `</body>`; a
// historical page is sent with the bridge alone. A Quarto chapter is spared
// only by accident -- its tokenizer root is `main#quarto-document-content`,
// which both injections sit outside of -- while a Markdown page is tokenized
// from `body`, so its title and both neighbour titles read as added words on
// every comparison of a document nobody had edited.
//
// Skipping them is the symmetric fix: neither column contributes server
// chrome, whichever column happens to carry it.
const SKIP_SELECTOR = 'script, style, noscript, .katex-mathml, .chapter-number, .tlda-chapter-title, .tlda-chapter-nav, [hidden]'

/** The words of a rendered page in reading order, each with where it sits. */
export function pageTokens(doc: Document, root?: Element): PageToken[] {
  const tokens: PageToken[] = []
  // Chapter comparison excludes Quarto's generated navigation and numbering.
  const body = root ?? doc.querySelector('main#quarto-document-content') ?? doc.body
  if (!body) return tokens
  // Reveal leaves aria-hidden on inactive slides even when the spatial deck
  // lays them all out. Compare that slide's words, while still excluding its
  // genuinely hidden descendants (for example duplicate accessible math).
  const spatialSlide = root?.matches('.reveal .scroll-page section') ? root : null
  const walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const parent = node.parentElement
    if (!parent || parent.closest(SKIP_SELECTOR)) continue
    const ariaHidden = parent.closest('[aria-hidden="true"]')
    if (ariaHidden && ariaHidden !== spatialSlide) continue
    if (parent.getClientRects().length === 0) continue
    for (const match of node.data.matchAll(/\S+/g)) {
      const start = match.index ?? 0
      tokens.push({ text: match[0], node, start, end: start + match[0].length })
    }
  }
  return tokens
}

type ShapeBox = { id: string; x: number; y: number; w: number }

function shapeBox(editor: Editor, shapeId: string): ShapeBox | null {
  const shape = editor.getShape(shapeId as TLShapeId) as { id: string; x: number; y: number; props?: { w?: number } } | undefined
  if (!shape) return null
  return { id: shape.id, x: shape.x, y: shape.y, w: Number(shape.props?.w) || 0 }
}

/** The page's document, when the frame holds it. */
export function shapeDocument(shapeId: string): Document | null {
  return htmlIframeElements.get(shapeId)?.contentDocument ?? null
}

function docWidth(doc: Document): number {
  const body = doc.body
  const root = doc.documentElement
  return Math.max(body?.scrollWidth || 0, body?.offsetWidth || 0, root?.scrollWidth || 0, root?.offsetWidth || 0, 1)
}

/**
 * Where tokens sit on the canvas, one rectangle per line they occupy. The same
 * conversion the highlighter uses: client rects plus the frame's scroll, scaled
 * by the shape's width over the document's.
 */
export function tokenCanvasRects(editor: Editor, shapeId: string, doc: Document, tokens: PageToken[]) {
  const box = shapeBox(editor, shapeId)
  if (!box || !box.w) return []
  const win = doc.defaultView
  const scale = box.w / docWidth(doc)
  const scrollX = win?.scrollX || 0
  const scrollY = win?.scrollY || 0
  const out: Array<{ x: number; y: number; w: number; h: number }> = []
  const range = doc.createRange()
  for (const token of tokens) {
    range.setStart(token.node, token.start)
    range.setEnd(token.node, token.end)
    for (const rect of Array.from(range.getClientRects())) {
      if (rect.width <= 0 || rect.height <= 0) continue
      out.push({
        x: box.x + (rect.left + scrollX) * scale,
        y: box.y + (rect.top + scrollY) * scale,
        w: rect.width * scale,
        h: rect.height * scale,
      })
    }
  }
  return out
}

/** Join rectangles on the same line that touch, so a changed phrase is one stroke. */
export function mergeLineRects(rects: Array<{ x: number; y: number; w: number; h: number }>) {
  const sorted = [...rects].sort((a, b) => (Math.abs(a.y - b.y) < a.h / 2 ? a.x - b.x : a.y - b.y))
  const merged: typeof rects = []
  for (const r of sorted) {
    const last = merged[merged.length - 1]
    if (last && Math.abs(last.y - r.y) < Math.min(last.h, r.h) / 2 && r.x - (last.x + last.w) < r.h) {
      const right = Math.max(last.x + last.w, r.x + r.w)
      last.y = Math.min(last.y, r.y)
      last.h = Math.max(last.h, r.h)
      last.w = right - last.x
    } else {
      merged.push({ ...r })
    }
  }
  return merged
}

/**
 * Highlight records for changed text, the same kind of shape the TeX diff
 * writes: a horizontal highlighter stroke across each changed run, green on
 * the current page for what was added and red on the old one for what was
 * removed, tagged with the trigger that produced it so erasing the trigger
 * takes its results with it.
 */
export function diffHighlightShapes(
  rects: Array<{ x: number; y: number; w: number; h: number }>,
  color: 'light-green' | 'light-red',
  triggerId: string,
) {
  return mergeLineRects(rects).map((r) => ({
    id: createShapeId(`diff-${triggerId.replace(/[^A-Za-z0-9-]/g, '')}-${color}-${Math.round(r.x)}-${Math.round(r.y)}`),
    type: 'highlight' as const,
    x: r.x,
    y: r.y + r.h / 2,
    opacity: 0.5,
    isLocked: false,
    props: {
      segments: [{ type: 'free' as const, path: b64Vecs.encodePoints([{ x: 0, y: 0, z: 0.5 }, { x: Math.max(r.w, 4), y: 0, z: 0.5 }]) }],
      color,
      size: 's' as const,
      isComplete: true,
      isPen: false,
      scale: Math.max(0.5, r.h / 18),
      scaleX: 1,
      scaleY: 1,
    },
    meta: { diffTrigger: triggerId, diffType: color === 'light-green' ? 'addition' : 'deletion' },
  }))
}

function inRegion(r: { y: number; h: number }, region: { minY: number; maxY: number } | null) {
  return !region || (r.y + r.h > region.minY && r.y < region.maxY)
}

/** Each render supplies its own slide identities. Never pair slides by order. */
export function deckSlidesById(doc: Document): Map<string, Element> {
  const slides = new Map<string, Element>()
  const pages = Array.from(doc.querySelectorAll('.reveal .scroll-page'))
  if (!pages.length) throw new Error('compare: the deck has not laid out its slides yet')
  for (const page of pages) {
    const section = page.querySelector('section')
    if (!section?.id) throw new Error('compare: a slide has no stable ID')
    if (slides.has(section.id)) throw new Error(`compare: duplicate slide ID ${section.id}`)
    slides.set(section.id, section)
  }
  return slides
}

/** Align the reading slide by ID while retaining both decks' original order. */
export function deckAlignmentX(editor: Editor, currentShapeId: string, oldShapeId: string, canvasX: number): number | null {
  const currentDoc = shapeDocument(currentShapeId)
  const oldDoc = shapeDocument(oldShapeId)
  const currentBox = shapeBox(editor, currentShapeId)
  if (!currentDoc || !oldDoc || !currentBox) return null
  if (!currentDoc.querySelector('.scroll-page') || !oldDoc.querySelector('.scroll-page')) return null
  const currentSlides = deckSlidesById(currentDoc)
  const oldSlides = deckSlidesById(oldDoc)
  const currentScale = currentBox.w / docWidth(currentDoc)
  const oldBox = shapeBox(editor, oldShapeId)
  if (!oldBox) return null
  const oldScale = oldBox.w / docWidth(oldDoc)
  let reading: { id: string; x: number; distance: number } | null = null
  for (const [id, section] of currentSlides) {
    const rect = section.getBoundingClientRect()
    const x = currentBox.x + (rect.left + (currentDoc.defaultView?.scrollX || 0)) * currentScale
    const right = x + rect.width * currentScale
    const distance = Math.max(x - canvasX, canvasX - right, 0)
    if (!reading || distance < reading.distance) reading = { id, x, distance }
  }
  const oldSlide = reading && oldSlides.get(reading.id)
  if (!reading || !oldSlide) return null
  const oldRect = oldSlide.getBoundingClientRect()
  return reading.x - (oldRect.left + (oldDoc.defaultView?.scrollX || 0)) * oldScale
}

/**
 * Diff the current page against the old one shown beside it, over a band of
 * the canvas (the divider diff) or the whole page (Show diff). Both sides are
 * read in the band as it appears on screen, which is what the reader is
 * comparing. Returns the highlight records; the caller publishes them.
 */
export function diffHtmlPages(
  editor: Editor,
  currentShapeId: string,
  oldShapeId: string,
  triggerId: string,
  region: { minY: number; maxY: number } | null,
) {
  const currentDoc = shapeDocument(currentShapeId)
  const oldDoc = shapeDocument(oldShapeId)
  if (!currentDoc || !oldDoc) throw new Error('compare: a page in the comparison has not loaded')
  const pick = (shapeId: string, doc: Document, root?: Element) => pageTokens(doc, root).filter((token) => {
    const rects = tokenCanvasRects(editor, shapeId, doc, [token])
    return rects.length > 0 && rects.some(r => inRegion(r, region))
  })
  const addedTokens: PageToken[] = []
  const deletedTokens: PageToken[] = []
  const compare = (current: PageToken[], old: PageToken[]) => {
    const { added, deleted } = diffTokens(old.map(t => t.text), current.map(t => t.text))
    addedTokens.push(...added.map(j => current[j]))
    deletedTokens.push(...deleted.map(i => old[i]))
  }
  if (currentDoc.querySelector('.reveal .slides') || oldDoc.querySelector('.reveal .slides')) {
    const currentSlides = deckSlidesById(currentDoc)
    const oldSlides = deckSlidesById(oldDoc)
    for (const [id, section] of currentSlides) {
      const oldSection = oldSlides.get(id)
      compare(pick(currentShapeId, currentDoc, section), oldSection ? pick(oldShapeId, oldDoc, oldSection) : [])
    }
    for (const [id, section] of oldSlides) {
      if (!currentSlides.has(id)) compare([], pick(oldShapeId, oldDoc, section))
    }
  } else {
    compare(pick(currentShapeId, currentDoc), pick(oldShapeId, oldDoc))
  }
  const addedRects = tokenCanvasRects(editor, currentShapeId, currentDoc, addedTokens)
  const deletedRects = tokenCanvasRects(editor, oldShapeId, oldDoc, deletedTokens)
  return [
    ...diffHighlightShapes(addedRects, 'light-green', triggerId),
    ...diffHighlightShapes(deletedRects, 'light-red', triggerId),
  ]
}

/**
 * How far to move the old column so the text at `canvasY` on the current page
 * sits level with the same text on the old one. Null when either page has not
 * loaded or nothing near that point matched.
 */
export function htmlAlignmentOffset(
  editor: Editor,
  currentShapeId: string,
  oldShapeId: string,
  canvasY: number,
  oldColumnOffset: number,
): number | null {
  const currentDoc = shapeDocument(currentShapeId)
  const oldDoc = shapeDocument(oldShapeId)
  if (!currentDoc || !oldDoc) return null
  const current = pageTokens(currentDoc)
  const old = pageTokens(oldDoc)
  if (!current.length || !old.length) return null
  const { matches } = diffTokens(old.map(t => t.text), current.map(t => t.text))
  if (!matches.length) return null
  // The matched word nearest the point, on the current page.
  let best: { i: number; j: number; dy: number; y: number } | null = null
  for (const [i, j] of matches) {
    const rect = tokenCanvasRects(editor, currentShapeId, currentDoc, [current[j]])[0]
    if (!rect) continue
    const dy = Math.abs(rect.y - canvasY)
    if (!best || dy < best.dy) best = { i, j, dy, y: rect.y }
    else if (rect.y > canvasY && dy > best.dy) break
  }
  if (!best) return null
  const oldRect = tokenCanvasRects(editor, oldShapeId, oldDoc, [old[best.i]])[0]
  if (!oldRect) return null
  // The old rect already includes the column's current offset; remove it to
  // get the offset that puts the old word level with the current one.
  return best.y - (oldRect.y - oldColumnOffset)
}
