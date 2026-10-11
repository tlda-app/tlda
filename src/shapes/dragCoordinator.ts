/**
 * Shared drag coordinator for fleet shapes.
 *
 * Eliminates the capture-phase listener registration race between
 * FleetAgentsShape, FleetChatShape, and FleetPillShape. One global
 * capture-phase listener pair (pointermove + pointerup) dispatches
 * to whichever drag handler is currently active.
 *
 * Usage:
 *   // In component:
 *   dragCoordinator.claim(onMove, onUp)   // start of drag
 *   dragCoordinator.release()             // end of drag (also called by coordinator on pointerup)
 */

interface DragHandlers {
  onMove: (e: PointerEvent) => void
  onUp: (e: PointerEvent) => void
  onCancel?: () => void
}

let active: DragHandlers | null = null
let installed = false

// While a drag is live, rendered pages (iframes) must not take the pointer: a
// move or release over a page goes to the page's own document, so the drag
// froze where it entered the page and never dropped. Measured: an annotation
// chip dragged onto HW4's page left its pill stuck at the page's edge and
// created nothing.
function setActive(next: DragHandlers | null) {
  active = next
  if (typeof document !== 'undefined') document.body.classList.toggle('tlda-fleet-drag', !!next)
}

function installListeners() {
  if (installed) return
  installed = true

  document.addEventListener('pointermove', (e: PointerEvent) => {
    if (!active) return
    e.stopImmediatePropagation()
    e.preventDefault()
    active.onMove(e)
  }, { capture: true })

  document.addEventListener('pointerup', (e: PointerEvent) => {
    if (!active) return
    e.stopImmediatePropagation()
    const handlers = active
    setActive(null)
    handlers.onUp(e)
  }, { capture: true })

  const cancelActive = () => {
    if (!active) return
    const handlers = active
    setActive(null)
    handlers.onCancel?.()
  }
  document.addEventListener('pointercancel', cancelActive, { capture: true })
  // NOT lostpointercapture. Touch pointers are *implicitly* captured by the
  // browser to the element that received pointerdown; that capture is released
  // — firing lostpointercapture — as a normal part of a touch drag, e.g. when
  // the origin element re-renders or the finger leaves it. Cancelling on it
  // deleted the drag pill the instant a finger started moving, so a touch drag
  // produced a pill that immediately vanished and the filter overlay (which is
  // gated on the pill's bounds reaching the chat shape) never opened. Mouse was
  // unaffected because mouse pointers are not implicitly captured.
  // pointercancel already covers genuine interruption.
  document.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Escape') cancelActive()
  }, { capture: true })
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) cancelActive()
  })
  // NOT capture. blur does not bubble, but a capture-phase listener on window
  // still receives it from every element in the document, so `true` here meant
  // "anything lost focus" rather than "the window lost focus". Starting a drag
  // blurs whatever held the caret, which cancelled the drag immediately: the
  // pill was deleted under the pointer and, with no pill on the page, the chat
  // filter overlay lost its preview and the drop silently did nothing. Only the
  // window losing focus should cancel — same form as the reclaimer's own blur
  // listener in fleet-pill-reclaimer.
  window.addEventListener('blur', cancelActive)
  window.addEventListener('pagehide', cancelActive, true)
}

export const dragCoordinator = {
  /** Claim the drag — only one drag can be active at a time. */
  claim(onMove: (e: PointerEvent) => void, onUp: (e: PointerEvent) => void, onCancel?: () => void) {
    installListeners()
    active?.onCancel?.()
    const handlers = { onMove, onUp, onCancel }
    setActive(handlers)
    return () => {
      if (active !== handlers) return
      setActive(null)
      handlers.onCancel?.()
    }
  },

  /** Release the active drag (idempotent). */
  release() {
    setActive(null)
  },

  /** Check if a drag is currently active. */
  get isActive() {
    return active !== null
  },
}
