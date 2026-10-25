// Focus requested inside an input event can be undone by that event's default
// action: a note created by a pointerdown on the canvas enters editing during
// the pointerdown, and the browser then focuses tldraw's container, so keys
// typed at once went nowhere. This focuses now and, on the next frame, once
// more if focus is where that default action puts it: tldraw's container or
// nowhere. Focus the user moved anywhere else in between is left alone.
// Returns a function that cancels the second focus.
export function focusNowAndAfterEvent(focus: () => void, hasFocus: () => boolean, win: Window = window): () => void {
  focus()
  const frame = win.requestAnimationFrame(() => {
    if (hasFocus()) return
    const active = win.document.activeElement
    if (!active || active === win.document.body || active.classList.contains('tl-container')) focus()
  })
  return () => win.cancelAnimationFrame(frame)
}
