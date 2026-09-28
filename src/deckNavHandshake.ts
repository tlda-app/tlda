/**
 * The handshake that keeps a deck navigable.
 *
 * A deck-mode iframe hides Reveal's native controls — but only once tlda's
 * own navigator is up to replace them. The default state of a deck is native
 * controls visible; hiding them is an action the navigator takes on mount (and
 * re-asserts whenever the iframe reports ready, which covers rebuilds and
 * late loads), and unmounting restores them. A page where both are hidden is
 * unnavigable, and that state is unreachable by construction rather than by a
 * condition someone can regress: no navigator, no hiding.
 */

const navActiveDecks = new Set<string>()

export function setDeckNavActive(shapeId: string, active: boolean): void {
  if (!shapeId) return
  if (active) navActiveDecks.add(shapeId)
  else navActiveDecks.delete(shapeId)
}

export function isDeckNavActive(shapeId: string): boolean {
  return navActiveDecks.has(shapeId)
}

export function slideIframe(shapeId: string): HTMLIFrameElement | null {
  if (!shapeId) return null
  // The main canvas's copy, not a clip panel's. The same page shape can be
  // rendered again inside a fleet-docview or an annotation viewer — each is its
  // own viewport over the same store — and then this shape id matches more than
  // one iframe. `querySelector` would take whichever came first in document
  // order, and posting a fragment step into a panel's copy fails silently:
  // `.fleet-hud-wrap iframe` is `pointer-events: none`, but a `contentWindow` is
  // still perfectly drivable, so the deck the reader is looking at simply does
  // not advance.
  //
  // A clip panel puts `data-viewport-id` on its container (`CanvasClipPanel`),
  // so the main canvas is the copy with no such ancestor. Returning null when
  // only a panel's copy exists is the honest answer: the navigator drives the
  // deck on the canvas, and there isn't one.
  const candidates = window.document.querySelectorAll<HTMLIFrameElement>(`[data-shape-id="${shapeId}"] iframe`)
  for (const el of candidates) {
    if (!el.closest('[data-viewport-id]')) return el
  }
  return null
}

/** Tell a deck iframe whether tlda's navigator is driving it. No-op when the iframe isn't mounted. */
export function postDeckNavActive(shapeId: string, active: boolean): void {
  slideIframe(shapeId)?.contentWindow?.postMessage({ type: 'tlda-nav-active', active }, '*')
}
