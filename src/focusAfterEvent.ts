// Focus requested inside an input event can be undone by that event's default
// action: a note created by a pointerdown on the canvas enters editing during
// the pointerdown, and the browser then focuses tldraw's container, so keys
// typed at once went nowhere. This focuses now and, if focus has moved by the
// next frame, once more. Returns a function that cancels the second focus.
export function focusNowAndAfterEvent(focus: () => void, hasFocus: () => boolean, win: Window = window): () => void {
  focus()
  const frame = win.requestAnimationFrame(() => { if (!hasFocus()) focus() })
  return () => win.cancelAnimationFrame(frame)
}
