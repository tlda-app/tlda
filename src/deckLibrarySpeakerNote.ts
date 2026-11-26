/** Map Reveal's current speaker note to the author's note block. A slide may
 * have several default asides, or a fragment may supply only data-notes text.
 * Neither identifies a single source card. */
export function currentSpeakerNoteLine(slide: Element, file: string): number | null {
  const fragment = slide.querySelector('.current-fragment')
  let note = fragment?.querySelector('aside.notes')
  if (!note) {
    if (fragment?.hasAttribute('data-notes')) return null
    const defaults = Array.from(slide.querySelectorAll('aside.notes')).filter(
      el => !el.closest('.fragment') && el.closest('section') === slide,
    )
    if (defaults.length !== 1) return null
    note = defaults[0]
  }
  const marker = note.querySelector('[data-source-line]')
  if (!marker || (marker.getAttribute('data-source-file') || file) !== file) return null
  const line = Number(marker.getAttribute('data-source-line'))
  return Number.isInteger(line) && line > 0 ? line : null
}
