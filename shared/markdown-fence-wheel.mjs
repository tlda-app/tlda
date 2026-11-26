// Used in the page bridge as well as in viewers whose iframes ignore pointers.
export function markdownFenceWheelX(event) {
  if (event.ctrlKey || event.metaKey || event.altKey) return 0
  if (event.shiftKey) return event.deltaX || event.deltaY
  return Math.abs(event.deltaX) >= Math.abs(event.deltaY) ? event.deltaX : 0
}

export function overflowingCodeFence(target) {
  const fence = target?.closest?.('pre')
  return fence?.firstElementChild?.tagName === 'CODE' && fence.scrollWidth > fence.clientWidth ? fence : null
}

// Go preserves the canvas zoom. When the fence itself is wider than the
// screen, include its obscured edges in the scroll range so both ends of
// a line can pass through the visible part of the fence.
export function fitMarkdownFenceScrollRange(fence) {
  const frame = fence.ownerDocument.defaultView.frameElement
  if (!frame?.clientWidth) return
  const frameBox = frame.getBoundingClientRect()
  const scale = frameBox.width / frame.clientWidth
  if (!scale) return
  const box = fence.getBoundingClientRect()
  const viewport = frame.ownerDocument.documentElement.clientWidth
  const overwide = box.width * scale > viewport
  const left = overwide ? Math.max(0, -(frameBox.left / scale + box.left)) : 0
  const right = overwide ? Math.max(0, frameBox.left / scale + box.right - viewport / scale) : 0
  const priorLeft = parseFloat(fence.style.getPropertyValue('--tlda-fence-hidden-left')) || 0
  const priorRight = parseFloat(fence.style.getPropertyValue('--tlda-fence-hidden-right')) || 0
  if (left === priorLeft && right === priorRight) return
  const position = fence.scrollLeft
  fence.style.setProperty('--tlda-fence-hidden-left', left + 'px')
  fence.style.setProperty('--tlda-fence-hidden-right', right + 'px')
  // Adding leading space must not move the text currently on screen.
  fence.scrollLeft = position + left - priorLeft
}

export function scrollMarkdownFence(fence, deltaX, deltaMode) {
  let unit = 1
  if (deltaMode === 1) unit = parseFloat(fence.ownerDocument.defaultView.getComputedStyle(fence).lineHeight) || 16
  if (deltaMode === 2) unit = fence.clientWidth
  fence.scrollLeft += deltaX * unit
  // Wheel momentum at either end still belongs to the code being read.
  return true
}

export function targetInFrame(frame, point) {
  if (!frame) return null
  const rect = frame.getBoundingClientRect()
  if (!rect.width || !rect.height || point.clientX < rect.left || point.clientX >= rect.right
    || point.clientY < rect.top || point.clientY >= rect.bottom) return null
  // The pinned column can be zoomed independently of the app.
  const x = (point.clientX - rect.left) * frame.clientWidth / rect.width
  const y = (point.clientY - rect.top) * frame.clientHeight / rect.height
  return frame.contentDocument?.elementFromPoint(x, y)
}

export function scrollMarkdownFenceInFrame(frame, event, deltaX) {
  const fence = deltaX && overflowingCodeFence(targetInFrame(frame, event))
  return !!fence && scrollMarkdownFence(fence, deltaX, event.deltaMode)
}

// The static and pinned readers intercept pointers above their iframes.
// Follow the original fence for the whole drag, even if the finger leaves it.
export function beginMarkdownFenceDrag(frame, start) {
  const fence = overflowingCodeFence(targetInFrame(frame, start))
  if (!fence) return null
  const startX = start.clientX, startY = start.clientY
  const initial = fence.scrollLeft
  const scale = frame.clientWidth / frame.getBoundingClientRect().width
  let horizontal
  return point => {
    if (!fence.isConnected || frame.contentDocument !== fence.ownerDocument) return false
    const dx = startX - point.clientX, dy = startY - point.clientY
    if (horizontal === undefined && (dx || dy)) horizontal = Math.abs(dx) > Math.abs(dy)
    if (!horizontal) return false
    fence.scrollLeft = initial + dx * scale
    return true
  }
}
