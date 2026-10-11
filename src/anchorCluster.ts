/**
 * Temporal clustering for annotation persistence.
 *
 * When the user draws shapes (pen strokes, highlights, arrows, etc.), this module
 * anchors them to source lines via synctex. Shapes created in rapid succession
 * (within CLUSTER_GAP ms) on the same page share one anchor and move as a unit
 * when the document rebuilds and content shifts.
 *
 * The cluster anchor comes from the first shape's position — where you started writing.
 */

import { embeddedCopyAt } from './renderedPageRef'
import type { Editor, JsonObject, TLShape } from 'tldraw'
import { currentDocumentInfo } from './svgDocumentLoader'
import { annotationSourceAnchorAtCanvasPoint, type AnnotationSourceAnchor } from './annotationSourceAnchor'
import { deckSlideInView } from './loaders/bookDeckInView'

const CLUSTER_GAP = 5000 // ms — shapes within this window share an anchor

/** Shape types that should be auto-anchored. Math notes are excluded — every
 *  path that creates one anchors it at creation, through
 *  `noteSourceAnchorMeta`, so a note's anchor is where it landed rather than
 *  whichever cluster happened to be open. */
const ANCHORABLE_TYPES = new Set(['draw', 'highlight', 'arrow', 'geo', 'text', 'line'])

/** System shape ID prefixes to skip (deterministic IDs from overlays). */
const SYSTEM_PREFIXES = ['diff-', 'proof-', 'hist-']

interface ActiveCluster {
  anchor: AnnotationSourceAnchor
  anchorCanvasX: number
  anchorCanvasY: number
  clusterId: string
  lastShapeTime: number
  page: number  // 1-indexed
}

let activeCluster: ActiveCluster | null = null
let clusterCounter = 0

function isSystemShape(shapeId: string): boolean {
  // TLDraw shape IDs have a 'shape:' prefix
  const id = shapeId.startsWith('shape:') ? shapeId.slice(6) : shapeId
  return SYSTEM_PREFIXES.some(p => id.startsWith(p))
}

function annotationAnchorLabel(anchor: AnnotationSourceAnchor): string {
  if (anchor.anchored === false) return anchor.reason
  return `${anchor.file}:${anchor.line}`
}

/** Determine which page (1-indexed) a shape falls on by its y coordinate. */
function getShapePage(
  shapeY: number,
  pages: Array<{ bounds: { x: number, y: number, width: number, height: number } }>
): number | null {
  for (let i = 0; i < pages.length; i++) {
    const b = pages[i].bounds
    if (shapeY >= b.y && shapeY < b.y + b.height) {
      return i + 1
    }
  }
  return null
}

/**
 * Anchor a newly created shape to a source line via temporal clustering.
 * Called from the afterCreate handler — async but fire-and-forget.
 */
export async function anchorShape(
  editor: Editor,
  shape: TLShape,
): Promise<void> {
  if (!ANCHORABLE_TYPES.has(shape.type)) return
  if (isSystemShape(shape.id)) return
  // Outline notes set their own source anchor (the selected span); don't
  // re-anchor them by their drop position.
  if ((shape.meta as any)?.anchorLocked) return

  const doc = currentDocumentInfo
  if (!doc) return

  // A mark on an embedded copy of another document (a card) is about that
  // document, not this one: record which copy, file and line, so agents read
  // it as a mark on the practice final, not on a line of the homework. Not a
  // source anchor -- the rebuild remap moves anchored shapes, and the copy is
  // pinned, so the mark stays where it was made.
  const embedded = embeddedCopyAt(editor, shape.x, shape.y)
  if (embedded) {
    editor.updateShape({ id: shape.id, type: shape.type, meta: { ...shape.meta, onEmbedded: embedded as unknown as JsonObject } })
    // A mark made while the copy is still laying out gets its line once the
    // page can say (measured: a stroke right after load had none; 3s later, 420).
    if (!('line' in embedded)) {
      let tries = 0
      const fill = () => {
        const current = editor.getShape(shape.id)
        if (!current) return
        const again = embeddedCopyAt(editor, shape.x, shape.y)
        if (again && 'line' in again) {
          editor.updateShape({ id: shape.id, type: shape.type, meta: { ...current.meta, onEmbedded: again as unknown as JsonObject } })
        } else if (++tries < 20) {
          window.setTimeout(fill, 500)
        }
      }
      window.setTimeout(fill, 500)
    }
    return
  }

  // A deck is one page, so the page says nothing; record the slide the mark
  // is on (or just beside, marked near) for agents reading annotations.
  let deckSlide: JsonObject | null = null
  const deckPage = doc.deckLayout && doc.pages.length === 1 ? doc.pages[0] : null
  const markBounds = deckPage ? editor.getShapePageBounds(shape.id) : null
  if (deckPage && doc.deckLayout && markBounds) {
    const b = deckPage.bounds
    const slide = deckSlideInView(
      { x: b.x, y: b.y, w: b.width, h: b.height },
      doc.deckLayout,
      doc.slideInfo?.[0]?.slides ?? [],
      { minX: markBounds.minX, minY: markBounds.minY, maxX: markBounds.maxX, maxY: markBounds.maxY },
    )
    if (slide) {
      deckSlide = {
        n: slide.index + 1, h: slide.indexh, v: slide.indexv,
        ...(slide.title ? { title: slide.title } : {}),
        ...(slide.id ? { id: slide.id } : {}),
        ...(slide.near ? { near: true } : {}),
      }
      editor.updateShape({ id: shape.id, type: shape.type, meta: { ...shape.meta, deckSlide } })
    }
  }

  const now = Date.now()
  const shapePage = getShapePage(shape.y, doc.pages)
  if (!shapePage) return

  // Join existing cluster if within time window and same page
  if (activeCluster &&
      now - activeCluster.lastShapeTime < CLUSTER_GAP &&
      activeCluster.page === shapePage) {
    activeCluster.lastShapeTime = now

    editor.updateShape({
      id: shape.id,
      type: shape.type,
      meta: {
        ...shape.meta,
        ...(deckSlide ? { deckSlide } : {}),
        sourceAnchor: activeCluster.anchor as unknown as JsonObject,
        clusterId: activeCluster.clusterId,
        anchorCanvasX: activeCluster.anchorCanvasX,
        anchorCanvasY: activeCluster.anchorCanvasY,
      },
    })
    return
  }

  // New cluster — look up source anchor for this position
  const anchor = await annotationSourceAnchorAtCanvasPoint(editor, doc, shape.x, shape.y)
  if (!anchor) return

  const clusterId = `cluster-${++clusterCounter}-${now}`

  activeCluster = {
    anchor,
    anchorCanvasX: shape.x,
    anchorCanvasY: shape.y,
    clusterId,
    lastShapeTime: now,
    page: shapePage,
  }

  // Verify shape still exists after async gap
  if (!editor.getShape(shape.id)) return

  editor.updateShape({
    id: shape.id,
    type: shape.type,
    meta: {
      ...shape.meta,
      ...(deckSlide ? { deckSlide } : {}),
      sourceAnchor: anchor as unknown as JsonObject,
      clusterId,
      anchorCanvasX: shape.x,
      anchorCanvasY: shape.y,
    },
  })

  console.log(`[Anchor] New cluster ${clusterId} at ${annotationAnchorLabel(anchor)}`)
}
