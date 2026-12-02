import type { Box } from 'tldraw'
import type { SvgPage } from './types'

// A part whose role is to be read beside the paper (the paper's Lean) goes on
// the paper's own canvas page, to the right of it, instead of on a page of its
// own. Every other part keeps its own page. The column starts past the slot
// the version comparison uses (one page width and its gap), so the two never
// overlap, and never at x = 0, where an iframe would lie over the paper and
// take its pointer events.
export const BESIDE_PAPER_ROLE = 'paper-lean'
export const BESIDE_PAPER_GAP = 48

export function placeBesidePaper(parts: SvgPage[], paper: SvgPage[], paperPageId: string | null): SvgPage[] {
  if (!paperPageId || !paper.length) return parts
  const first = paper[0].bounds
  const right = Math.max(...paper.map(page => page.bounds.x + page.bounds.w))
  const x = right + BESIDE_PAPER_GAP + first.w + BESIDE_PAPER_GAP
  let y = first.y
  return parts.map(part => {
    if (part.tldaRole !== BESIDE_PAPER_ROLE) return part
    // The bounds' own class: this module stays free of tldraw at runtime.
    const BoundsOf = part.bounds.constructor as new (x: number, y: number, w: number, h: number) => Box
    const placed = { ...part, tldrawPageId: paperPageId, bounds: new BoundsOf(x, y, part.bounds.w, part.bounds.h) }
    y += part.bounds.h + BESIDE_PAPER_GAP
    return placed
  })
}
