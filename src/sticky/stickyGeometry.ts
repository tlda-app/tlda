/**
 * Where a wrapped sticky sits and how big it is.
 *
 * The frame is the bounding box of everything that was ever on the sticky
 * layer, not only what is left at the end: an erased stroke still plays, and a
 * player sized to the final ink would clip it while it is on screen.
 */

export interface Box {
  x: number
  y: number
  w: number
  h: number
}

/** Room around the ink, so a stroke at the edge is not drawn against it. */
export const STICKY_PADDING = 16
/** The transport strip under the ink: play, scrub, time. */
export const STICKY_TRANSPORT_H = 32
/** Narrow enough for a tick mark, wide enough that the transport fits. */
export const STICKY_MIN_W = 180
/** The ink area of a sticky with no ink at all, which is voice alone. */
export const STICKY_EMPTY_INK_H = 48

export function unionBox(a: Box | null, b: Box): Box {
  if (!a) return { ...b }
  const x = Math.min(a.x, b.x)
  const y = Math.min(a.y, b.y)
  return {
    x,
    y,
    w: Math.max(a.x + a.w, b.x + b.w) - x,
    h: Math.max(a.y + a.h, b.y + b.h) - y,
  }
}

/**
 * The sticky's page box, transport included.
 *
 * Its top-left is where the ink was written, so the sticky lands on the page
 * exactly over the work it was written on. With no ink it is placed in the
 * middle of what the writer was looking at.
 */
export function stickyFrame(written: Box | null, viewport: Box): Box {
  if (!written) {
    const w = STICKY_MIN_W
    const h = STICKY_EMPTY_INK_H + STICKY_TRANSPORT_H
    return { x: viewport.x + (viewport.w - w) / 2, y: viewport.y + (viewport.h - h) / 2, w, h }
  }
  return {
    x: written.x - STICKY_PADDING,
    y: written.y - STICKY_PADDING,
    w: Math.max(STICKY_MIN_W, written.w + 2 * STICKY_PADDING),
    h: written.h + 2 * STICKY_PADDING + STICKY_TRANSPORT_H,
  }
}
