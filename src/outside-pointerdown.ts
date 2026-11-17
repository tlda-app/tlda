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
import type { Editor } from 'tldraw'

/** A press inside a document iframe, as its bridge reports it, with that iframe. */
export function onFramePointerDown(onFrame: (frame: HTMLIFrameElement) => void): () => void {
  function onMessage(event: MessageEvent) {
    if (event.data?.type !== 'tlda-pointerdown' || !event.source) return
    const frame = Array.from(document.querySelectorAll('iframe')).find(item => item.contentWindow === event.source)
    if (frame) onFrame(frame)
  }
  window.addEventListener('message', onMessage)
  return () => window.removeEventListener('message', onMessage)
}

export function onOutsidePointerDown(inside: (target: EventTarget | null) => boolean, onOutside: () => void): () => void {
  function onPointerDown(event: PointerEvent) {
    if (!inside(event.target)) onOutside()
  }
  window.addEventListener('pointerdown', onPointerDown, true)
  const stopFrames = onFramePointerDown(frame => { if (!inside(frame)) onOutside() })
  return () => {
    window.removeEventListener('pointerdown', onPointerDown, true)
    stopFrames()
  }
}

/**
 * A press on a slide or document page ends editing a shape, as a press on the
 * canvas does. tldraw ends editing on its own pointer events, and a press in a
 * document iframe never reaches it: a sticky written on a deck stayed in
 * editing however often the person clicked the slide beside it (Skip on
 * conditioning-nov12, 2026-11-17).
 */
export function endEditingOnFramePointerDown(editor: Editor): () => void {
  return onFramePointerDown(frame => {
    const editing = editor.getEditingShapeId()
    if (!editing || document.getElementById(editing)?.contains(frame)) return
    editor.setCurrentTool('select.idle')
    editor.selectNone()
  })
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
