// Which figure records a new document version retires (pure part of the
// tlda-figures reconcile in HtmlPageShape).
//
// Figure shapes are addressed by doc-order index, which a rebuild can
// reassign; skipped inactive-pane indices are never re-reported. When the
// reported membership key changes, every svg-figure record parented to the
// page is suspect — including ones the new report skips — so the handler
// removes this app-managed set and rebuilds from the report. Explicitly
// unlocked records retain the user's placement. Records of other pages
// and other shape types are never touched.
//
// Takes unknown records and narrows internally, so the call site passes the
// store's own record array with no cast.

type NarrowedFigureRecord = {
  id: string
  isLocked?: unknown
  typeName: unknown
  type: unknown
  props: { parentShapeId?: unknown } | null | undefined
}

function asFigureRecord(record: unknown): NarrowedFigureRecord | null {
  if (typeof record !== 'object' || record === null) return null
  const { id, isLocked, typeName, type, props } = record as {
    id?: unknown
    isLocked?: unknown
    typeName?: unknown
    type?: unknown
    props?: unknown
  }
  if (typeof id !== 'string') return null
  if (props !== null && props !== undefined && typeof props !== 'object') return null
  return { id, isLocked, typeName, type, props: props as NarrowedFigureRecord['props'] }
}

export function staleFigureShapeIds(
  records: Iterable<unknown>,
  pageShapeId: string,
): string[] {
  const stale: string[] = []
  for (const record of records) {
    const narrowed = asFigureRecord(record)
    if (!narrowed) continue
    if (narrowed.typeName !== 'shape' || narrowed.type !== 'svg-figure') continue
    if (narrowed.props?.parentShapeId !== pageShapeId) continue
    if (narrowed.isLocked === false) continue
    stale.push(narrowed.id)
  }
  return stale
}
