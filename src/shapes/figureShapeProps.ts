// Creation props for svg-figure records: absent optionals are OMITTED,
// never present-undefined.
//
// Why: tldraw's diff codec cannot represent a present-undefined value. A
// retire (store.remove) plus recreate of the same deterministic figure id
// squashes to updated[before, after]; diffRecord then emits ['put',
// undefined] for a key the after-state holds as undefined, and the JSON
// wire turns that tuple into ["put",null]. The server stores the literal
// null and its T.optional(...) validators reject it (INVALID_RECORD,
// socket 4099), kicking the pushing client. Incident 2026-10-06,
// Figure 14.1: caption carried a string while group/paneId/figureIdx
// arrived null — and every JSON read of the pushing record showed those
// keys absent, because JSON drops undefined object values, so the poison
// is invisible to any getter. The update path already deletes absent keys
// for the same reason (HtmlPageShape tlda-figures handler); creation must
// omit them too.

export interface FigureReportEntry {
  w: number
  h: number
  svgUrl: string
  offsetY: number
  caption?: string | null
  group?: string | null
  pane?: string | null
  inline?: boolean
  index: number
}

// Same carried/absent semantics as the creation site always had — falsy
// caption/group/pane stay out, figureIdx rides only inline figures —
// except absent keys are left out of the object instead of being set to
// undefined.
export function figureShapeProps(
  parentShapeId: string,
  fig: FigureReportEntry,
): Record<string, unknown> {
  const props: Record<string, unknown> = {
    w: fig.w,
    h: fig.h,
    svgUrl: fig.svgUrl,
    parentShapeId,
    offsetY: fig.offsetY,
  }
  if (fig.caption) props.caption = fig.caption
  if (fig.group) props.group = fig.group
  if (fig.pane) props.paneId = fig.pane
  if (fig.inline) props.figureIdx = fig.index
  return props
}
