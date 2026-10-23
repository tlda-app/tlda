/**
 * Let a right-click on one of our own links show the browser's menu.
 *
 * tldraw wraps the whole canvas in a Radix `ContextMenu.Trigger`, whose
 * contextmenu handler calls `event.preventDefault()` unconditionally for any
 * descendant target — it has no notion of a link. Fleet panels render inside
 * that subtree, so a real `<a href>` in chat loses "Copy Link" and "Open in
 * New Tab" to a canvas menu that cannot act on it.
 *
 * Stopping propagation from inside the panel, in the bubble phase, keeps the
 * event from reaching the trigger's handler while the target's own handlers
 * still run. A document-level capture listener would also be enough to beat
 * the trigger, but capture-phase `stopPropagation` never delivers the event to
 * the target at all, which would break anything else listening on the link.
 *
 * It must NOT call preventDefault: the browser's default action for a
 * contextmenu event IS the native menu, which is the thing being restored.
 */

/** The anchor a right-click should surrender to the browser, or null. */
export function nativeLinkTarget(target: unknown): HTMLAnchorElement | null {
  // `closest` lives on Element; a right-click can land on a text node's parent,
  // an SVG child inside a link, or (in a synthetic event) something that is not
  // an Element at all, so this is a capability check rather than a cast.
  if (!target || typeof (target as Element).closest !== 'function') return null
  const anchor = (target as Element).closest('a')
  if (!anchor) return null
  // This tests the RESOLVED href, not the attribute text. The property is ''
  // only when the attribute is absent altogether; `href=""` resolves against
  // the document and yields the current URL, so it qualifies — which matches
  // the browser, since an empty href is a link to the current page and does
  // get the native link menu. What this excludes is an `<a>` with no href at
  // all, used purely as a click target, which has no link menu to restore.
  if (!(anchor as HTMLAnchorElement).href) return null
  return anchor as HTMLAnchorElement
}

/**
 * Handle a contextmenu event on a panel we own. Returns true when the event
 * was surrendered to the browser, so a caller can tell the two cases apart.
 */
export function allowNativeLinkContextMenu(event: {
  target: unknown
  stopPropagation: () => void
}): boolean {
  if (!nativeLinkTarget(event.target)) return false
  event.stopPropagation()
  return true
}
