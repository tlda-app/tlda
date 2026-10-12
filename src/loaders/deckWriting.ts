import type { Editor, TLShapeId } from 'tldraw'
import type { SvgDocument } from './types'
import { deckLayout, type DeckLayout } from './deckLayout'
import { sameDocumentIgnoringReloadToken } from '../html-page-navigation-helpers'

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
