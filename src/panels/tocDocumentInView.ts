/**
 * Which document's outline the table of contents shows, when a project lays
 * out a deck and other documents on one canvas.
 *
 * `documents` names the canvas's documents in page order; `underCentre` is the
 * 1-based page whose shape spans the viewport's centre, or 0 over a gap; `held`
 * names the document last seen under the centre. Over a gap the held document
 * stays in view, found by its name rather than its old position, so a page set
 * that was reordered, shortened or replaced meanwhile cannot leave the outline
 * on some other document. When the held document is gone, the first document
 * (the deck) is in view.
 *
 * Pure: no editor, tested directly.
 */
export function documentInView(
  documents: ReadonlyArray<string>,
  underCentre: number,
  held: string | null,
): { page: number; held: string | null } {
  const centred = underCentre > 0 ? documents[underCentre - 1] : undefined
  if (centred !== undefined) return { page: underCentre, held: centred }
  const index = held === null ? -1 : documents.indexOf(held)
  if (index >= 0) return { page: index + 1, held }
  return { page: 1, held: documents[0] ?? null }
}

export type CanvasDocumentShape = {
  id: string
  type: string
  url: string
  bounds: { minX: number; minY: number; maxX: number; maxY: number }
  /** A deck's Writing arrangement, which belongs to the deck. */
  deckWriting?: boolean
}

/**
 * The document under the viewport's centre that is not one of the project's
 * own pages: a note, chapter or other root opened on the canvas beside the
 * deck (from the Projects list or an app link). Its outline is what the table
 * of contents shows while it is in view. A deck strip or a deck's per-slide
 * shape is never one; the project's own pages are left to `documentInView`.
 *
 * Pure: no editor, tested directly.
 */
export function foreignDocumentUnderCentre(
  centre: { x: number; y: number },
  shapes: ReadonlyArray<CanvasDocumentShape>,
  ownShapeIds: ReadonlySet<string>,
): string | null {
  for (const shape of shapes) {
    if (shape.type !== 'html-page' && shape.type !== 'svg-page') continue
    if (ownShapeIds.has(shape.id) || shape.deckWriting) continue
    if (!shape.url || shape.url.includes('_tldaDeck=1') || shape.url.includes('_tldaH=')) continue
    const b = shape.bounds
    if (centre.x >= b.minX && centre.x <= b.maxX && centre.y >= b.minY && centre.y <= b.maxY) return shape.id
  }
  return null
}
