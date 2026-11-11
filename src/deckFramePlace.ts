/**
 * Where a deck frame is, and who puts a reloaded frame back there.
 *
 * A deck reload rewrites only `_tldaReload`: the slide address survives, but
 * which step of the slide is showing does not, so a fresh document starts at
 * step zero. There are two ways a reloaded deck gets back to the reader's
 * place, and exactly one of them acts on any given load:
 *
 * - The frame controller (src/htmlFrameUpdate.ts) prepares a replacement
 *   behind the visible frame and settles it at the place it reads here,
 *   straight from the visible frame (liveFrameAddress), before revealing it.
 *   Such a load is the controller's ("swapped"), whether its settling was
 *   confirmed or ran out at its bound: nothing is replayed into it afterwards.
 * - A frame of the shape's own (the one registered in htmlIframeElements)
 *   mounted afresh, with no visible frame to read from (the shape was torn
 *   down off screen and remounted after a build), is sent the remembered
 *   place once, as one fragment goto, on the bridge's start-up report (cause
 *   tlda-frame-load, server/lib/html-injector.mjs). The bridge listens for
 *   the reader before that report goes out, so any other report from the
 *   frame first is the reader's, and cancels the send. Either way nothing is
 *   left waiting: whatever the reader does next is theirs.
 *
 * The remembered place is the last one the shape's own frame reported, zero
 * included: a reader who stepped back to zero is at zero.
 *
 * Module scope, not component refs: the remount above gives the shape fresh
 * refs, and the place has to survive it.
 */
import { isSameDocumentReload, withoutReloadToken } from './html-page-navigation-helpers'
import type { FrameAddress } from './htmlFrameUpdate'

type RevealLike = {
  getCurrentSlide?: () => Element | null
  getIndices?: (slide?: Element) => { h: number; v?: number }
}

const remembered = new Map<string, FrameAddress>()
const lastLoads = new Map<string, { token: string | null; document: string }>()
// A remounted frame (its window) and the place to send it once, on its start-up report.
const sendOnce = new WeakMap<object, FrameAddress>()
// The cause the bridge gives its start-up report.
const FRAME_LOAD = 'tlda-frame-load'

/**
 * The slide a deck frame is on, by its own address, and how many of its
 * fragment steps are showing, read from the frame itself (same origin): a
 * step the reader has just taken counts even while its report is in flight.
 */
export function liveFrameAddress(frame: HTMLIFrameElement | null): FrameAddress | null {
  try {
    const reveal = (frame?.contentWindow as (Window & { Reveal?: RevealLike }) | null)?.Reveal
    const slide = reveal?.getCurrentSlide?.()
    const at = slide ? reveal?.getIndices?.(slide) : null
    if (!slide || !at || !Number.isFinite(at.h)) return null
    const shown = new Set<string>()
    slide.querySelectorAll('.fragment').forEach((el, i) => {
      if (el.classList.contains('visible')) shown.add(el.getAttribute('data-fragment-index') ?? `auto-${i}`)
    })
    return { indexh: at.h, indexv: at.v || 0, current: shown.size }
  } catch {
    return null
  }
}

/**
 * Where to settle a replacement for `frame` loading `nextUrl`: the visible
 * frame's own place, when the replacement is a reload of the document it
 * shows. A different document starts where it starts.
 */
export function deckReloadAddress(shapeId: string, frame: HTMLIFrameElement | null, nextUrl: string): FrameAddress | null {
  const last = lastLoads.get(shapeId)
  if (!last || last.document !== withoutReloadToken(nextUrl)) return null
  // A same-origin deck is read live. A deck served from another origin (asset
  // URLs on STORE_HTTP, which resolveShapeUrlForServeBase preserves) cannot be
  // read from here, and then the remembered place is used: it can lag a step
  // whose report is still in flight. A page that is not a deck has no Reveal
  // and no remembered place: null, nothing to settle.
  return liveFrameAddress(frame) ?? remembered.get(shapeId) ?? null
}

/**
 * A frame of this shape loaded `src`. `swapped`: the load was the frame
 * controller's swap, which brought it to the reader's place itself. `owns`:
 * the frame is the shape's own (registered) one.
 */
export function noteDeckFrameLoaded(shapeId: string, frame: Window | null, src: string, swapped: boolean, owns: boolean) {
  const token = src.match(/_tldaReload=(\d+)/)?.[1] || null
  const previous = lastLoads.get(shapeId)
  if (owns) lastLoads.set(shapeId, { token, document: withoutReloadToken(src) })
  const at = remembered.get(shapeId)
  if (frame && owns && !swapped && at && at.current > 0 && isSameDocumentReload(previous, token, src)) sendOnce.set(frame, at)
}

/**
 * A frame of this shape reported its place, under `cause` (the bridge's;
 * undefined when the report has no cause at all). Returns the place to send
 * a remounted frame to, once; null otherwise. Only the shape's own frame's
 * reports are its place.
 *
 * A bridge that names causes sends the restore on its start-up report, and
 * any other report first cancels it. A bridge from before causes (no `cause`
 * key) keeps the earlier trigger: the first report on the remembered slide.
 * A published page carries the bridge it was published with and cannot be
 * rebuilt, so both stand for good.
 */
export function noteDeckFragmentReport(shapeId: string, frame: Window | null, report: FrameAddress, owns: boolean, cause?: string | null): FrameAddress | null {
  const once = frame ? sendOnce.get(frame) : undefined
  if (owns) remembered.set(shapeId, { ...report })
  if (!frame || !once) return null
  if (cause === undefined) {
    if (report.indexh !== once.indexh || report.indexv !== once.indexv) return null
    sendOnce.delete(frame)
    return owns && report.current < once.current ? once : null
  }
  sendOnce.delete(frame)
  return owns && cause === FRAME_LOAD ? once : null
}
