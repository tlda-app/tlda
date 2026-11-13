/**
 * One rule for every popup that closes when the person presses elsewhere.
 *
 * Each popup listened on `document` in the capture phase, and two kinds of
 * press never reached it (app-qc-reviewer on testing, 2026-11-11; the same
 * class as Skip's #10327932 on the Agents menu, "clicking off doesn't make it
 * go away"):
 *
 *  - a press on a slide or its transparent bleed lands inside a document
 *    iframe, whose events stay in that iframe's own document; the iframe's
 *    bridge reports it to this window as a `tlda-pointerdown` message;
 *  - tldraw's own capture handlers on `document` stop immediate propagation,
 *    so a later capture listener on the same `document` never runs. A
 *    capture listener on `window` runs before any listener on `document`.
 *
 * `inside(target)` says whether a press belongs to the popup (its own panel,
 * its toggle button); every other press calls `onOutside`.
 */
import { useEffect, useRef } from 'react'

export function onOutsidePointerDown(inside: (target: EventTarget | null) => boolean, onOutside: () => void): () => void {
  function onPointerDown(event: PointerEvent) {
    if (!inside(event.target)) onOutside()
  }
  function onFramePointerDown(event: MessageEvent) {
    if (event.data?.type !== 'tlda-pointerdown' || !event.source) return
    const frame = Array.from(document.querySelectorAll('iframe')).find(item => item.contentWindow === event.source)
    if (frame && !inside(frame)) onOutside()
  }
  window.addEventListener('pointerdown', onPointerDown, true)
  window.addEventListener('message', onFramePointerDown)
  return () => {
    window.removeEventListener('pointerdown', onPointerDown, true)
    window.removeEventListener('message', onFramePointerDown)
  }
}

/** While `active`, close on any press outside what `inside` accepts. */
export function useOutsidePointerDown(active: boolean, inside: (target: EventTarget | null) => boolean, onOutside: () => void) {
  const latest = useRef({ inside, onOutside })
  latest.current = { inside, onOutside }
  useEffect(() => {
    if (!active) return
    return onOutsidePointerDown(target => latest.current.inside(target), () => latest.current.onOutside())
  }, [active])
}

/** The common `inside`: the press is within one of these elements. */
export function within(...elements: Array<{ current: Element | null } | Element | null>) {
  return (target: EventTarget | null) => Boolean(target && typeof (target as Node).nodeType === 'number') && elements.some(element => {
    const node = element && 'current' in element ? element.current : element
    return !!node && node.contains(target as Node)
  })
}
