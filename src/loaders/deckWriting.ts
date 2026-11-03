import type { Editor, TLShapeId } from 'tldraw'
import type { SvgDocument } from './types'
import { deckLayout, type DeckLayout } from './deckLayout'
import { sameDocumentIgnoringReloadToken } from '../html-page-navigation-helpers'
import { deckPresentation } from '../deckNavHandshake'
import type { SpatialLodLevel } from '../spatialDocumentWorld'

export const DECK_WRITING_KIND = 'deck-writing'

export type DeckWritingShape = {
  id: TLShapeId
  type: 'html-page'
  parentId: string
  x: number
  y: number
  isLocked: boolean
  props: { w: number; h: number; url: string; source: string }
  meta: { managedKind: typeof DECK_WRITING_KIND; canonicalDeckShapeId: string }
}

export function isDeckWritingShape(shape: unknown): shape is DeckWritingShape {
  const candidate = shape as Partial<DeckWritingShape> | null
  return candidate?.type === 'html-page' && candidate.meta?.managedKind === DECK_WRITING_KIND
}

export function deckWritingShapeId(canonicalId: string): TLShapeId {
  return `${canonicalId}-writing` as TLShapeId
}

type PageBox = { id: string; type?: string; x: number; y: number; props: { w: number; h: number }; meta?: unknown }

/** The deck's other arrangement, when it exists. */
function deckArrangementPartner(editor: Editor, shape: PageBox): PageBox | null {
  if (isDeckWritingShape(shape)) return (editor.getShape(shape.meta.canonicalDeckShapeId as TLShapeId) as unknown as PageBox) || null
  const writing: unknown = editor.getShape(deckWritingShapeId(shape.id))
  return isDeckWritingShape(writing) && writing.meta.canonicalDeckShapeId === shape.id ? writing as unknown as PageBox : null
}

/**
 * Within `pages` page-sizes of the viewport on both axes -- or, for a deck,
 * its other arrangement is. Preview and Writing sit far apart on the canvas;
 * gating each alone unmounted the frame being left, so every switch reloaded
 * the whole deck (blank for seconds) and lost its fragment step.
 */
export function pageOrArrangementNearViewport(editor: Editor, shape: PageBox, pages: number): boolean {
  const viewport = editor.getViewportPageBounds()
  const near = (page: PageBox) => {
    const marginX = page.props.w * pages
    const marginY = page.props.h * pages
    return page.x + page.props.w > viewport.minX - marginX && page.x < viewport.maxX + marginX
      && page.y + page.props.h > viewport.minY - marginY && page.y < viewport.maxY + marginY
  }
  if (near(shape)) return true
  const partner = deckArrangementPartner(editor, shape)
  return !!partner && near(partner)
}

/**
 * The presented deck, or its other arrangement. Either keeps a live frame at
 * map zoom (a tall slide's fit): otherwise the partner renders the map
 * placeholder, drops its frame, and the next switch reloads the deck. Any
 * other deck still unloads at map zoom.
 */
export function deckArrangementPresented(editor: Editor, shape: PageBox): boolean {
  const presented = deckPresentation(editor)?.shapeId
  if (!presented) return false
  if (presented === shape.id) return true
  if (isDeckWritingShape(shape)) return shape.meta.canonicalDeckShapeId === presented
  return presented === deckWritingShapeId(shape.id)
}

/**
 * Canvas detail for a page. The presented shape stays full detail, as before.
 * Its other arrangement keeps the ordinary zoom level -- the mid-zoom sketch
 * stays a sketch -- except that map zoom draws the sketch, which keeps the
 * frame, instead of the placeholder, which drops it.
 */
export function deckArrangementLevel(editor: Editor, shape: PageBox, zoomLevel: SpatialLodLevel): SpatialLodLevel {
  if (deckPresentation(editor)?.shapeId === shape.id) return 'full'
  return zoomLevel === 'map' && deckArrangementPresented(editor, shape) ? 'mid' : zoomLevel
}

export function deckWritingUrl(url: string): string {
  const parsed = new URL(url, 'http://tlda.invalid')
  parsed.searchParams.set('_tldaWriting', '1')
  return /^https?:/.test(url) ? parsed.href : parsed.pathname + parsed.search + parsed.hash
}

export function writingLayoutForDocument(document: SvgDocument): DeckLayout | null {
  const info = document.slideInfo?.[0]
  if (!info?.slides?.length) return null
  return deckLayout(info.slides, { width: info.width, height: info.height, mode: 'vertical', gap: 1 })
}

/** A second view of the same published deck; never a second source/manifest. */
export function reconcileDeckWritingShape(
  editor: Editor,
  document: SvgDocument,
  create = false,
): DeckWritingShape | null {
  const page = document.pages[0]
  const layout = writingLayoutForDocument(document)
  if (!page || !layout) return null
  const id = deckWritingShapeId(page.shapeId)
  const existing = editor.getShape(id) as unknown as DeckWritingShape | undefined
  if (!existing && (!create || editor.getIsReadonly())) return null
  const primary = editor.getShape(page.shapeId)
  if (!primary) return null
  const source = page.source?.file || ''
  const url = deckWritingUrl(page.src)
  if (existing) {
    const keepUrl = sameDocumentIgnoringReloadToken(existing.props.url, url)
    if (existing.props.source === source && keepUrl && existing.parentId === primary.parentId) return existing
    const updated = {
      ...existing, parentId: primary.parentId,
      props: { ...existing.props, source, url: keepUrl ? existing.props.url : url },
    }
    editor.store.put([updated as unknown as Parameters<Editor['store']['put']>[0][number]])
    return updated
  }
  const shape = {
    id, type: 'html-page' as const, parentId: primary.parentId,
    // Keep the two arrangements disjoint even when a preview slide grows tall.
    // Two authored slide-widths between views also leave room for margin HUDs.
    x: primary.x - layout.stripWidth * 3, y: primary.y,
    isLocked: true,
    props: { w: layout.stripWidth, h: layout.stripHeight, url, source },
    meta: { managedKind: DECK_WRITING_KIND, canonicalDeckShapeId: page.shapeId },
  }
  editor.createShapes([shape as unknown as Parameters<Editor['createShapes']>[0][number]])
  return (editor.getShape(id) as unknown as DeckWritingShape | undefined) || null
}
