// Used in the page bridge as well as in viewers whose iframes ignore pointers.
export function markdownFenceWheelX(event) {
  if (event.ctrlKey || event.metaKey || event.altKey) return 0
  if (event.shiftKey) return event.deltaX || event.deltaY
  return Math.abs(event.deltaX) >= Math.abs(event.deltaY) ? event.deltaX : 0
}

export function scrollMarkdownFence(target, deltaX, deltaMode) {
  if (!deltaX) return false
  const fence = target?.closest?.('pre')
  if (fence?.firstElementChild?.tagName !== 'CODE' || fence.scrollWidth <= fence.clientWidth) return false
  let unit = 1
  if (deltaMode === 1) unit = parseFloat(fence.ownerDocument.defaultView.getComputedStyle(fence).lineHeight) || 16
  if (deltaMode === 2) unit = fence.clientWidth
  const before = fence.scrollLeft
  fence.scrollLeft += deltaX * unit
  return fence.scrollLeft !== before
}

export function scrollMarkdownFenceInFrame(frame, event, deltaX) {
  if (!deltaX || !frame) return false
  const rect = frame.getBoundingClientRect()
  if (!rect.width || !rect.height || event.clientX < rect.left || event.clientX >= rect.right
    || event.clientY < rect.top || event.clientY >= rect.bottom) return false
  // The pinned column can be zoomed independently of the app.
  const x = (event.clientX - rect.left) * frame.clientWidth / rect.width
  const y = (event.clientY - rect.top) * frame.clientHeight / rect.height
  return scrollMarkdownFence(frame.contentDocument?.elementFromPoint(x, y), deltaX, event.deltaMode)
}
