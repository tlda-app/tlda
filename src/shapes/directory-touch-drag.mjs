// The fleet's capture-phase TouchEvent handler owns multi-finger gestures.
// Cancel only the initiating directory's claim; never release a later owner.
export function watchDirectoryTouchGesture(cancelClaim, target = window) {
  const pointer = event => {
    if (event.pointerType === 'touch' && event.isPrimary === false) cancelClaim()
  }
  const touch = event => { if (event.touches.length > 1) cancelClaim() }
  const gesture = event => { if (event.detail?.active) cancelClaim() }
  target.addEventListener('pointerdown', pointer, { capture: true })
  target.addEventListener('touchstart', touch, { capture: true })
  target.addEventListener('fleet-gesture-active-change', gesture, { capture: true })
  return () => {
    target.removeEventListener('pointerdown', pointer, { capture: true })
    target.removeEventListener('touchstart', touch, { capture: true })
    target.removeEventListener('fleet-gesture-active-change', gesture, { capture: true })
  }
}
