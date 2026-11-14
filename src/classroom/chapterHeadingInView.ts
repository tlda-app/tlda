/**
 * The heading a chapter reader is at: the last heading whose top has passed a
 * line a fifth of the way down the viewport. A heading the reader is sent to
 * (`ClassroomPageShape`'s move) lands at 15% from the top, so it reads as the
 * current one immediately. Above the first heading there is none: ''.
 *
 * `positions` are the bridge's `tlda-headings` offsets, in frame CSS pixels,
 * for every element id on the page; only the ids its `outline` names (the
 * element owning each h1-h4) are sections. One at offset 0 is not laid out
 * (the hidden table-of-contents title). `pageTop` and `scale` place the frame
 * on the canvas.
 */
export function chapterHeadingInView(positions: Record<string, number>, outline: readonly { id?: string }[],
  { pageTop, scale }: { pageTop: number; scale: number }, viewport: { y: number; h: number }): string {
  const sections = new Set(outline.map(entry => entry?.id).filter(Boolean))
  const line = viewport.y + viewport.h * 0.2
  let at = '', atY = -Infinity
  for (const [anchor, y] of Object.entries(positions)) {
    if (!sections.has(anchor) || !(y > 0)) continue
    const top = pageTop + y * scale
    if (Number.isFinite(top) && top <= line && top > atY) { at = anchor; atY = top }
  }
  return at
}
