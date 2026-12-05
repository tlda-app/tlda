import { getPref } from './preferences'

export type CueFormat = 'slides' | 'chapters'

/** What steps a cue for this viewer in this format: a click, or a hover. */
export function cueTrigger(format: CueFormat): 'click' | 'hover' {
  const value = getPref(format === 'slides' ? 'cue-trigger-slides' : 'cue-trigger-chapters')
  return value === 'hover' ? 'hover' : 'click'
}

/**
 * Tell a rendered page how its cues step, as `data-cue-trigger` on its
 * `<html>`: the deck cue runtime reads it on slides, and the course's own
 * sequence script on chapters. Rendered documents are same-origin in the
 * supported app route, so the attribute is set directly, as the dark-mode
 * class is (src/iframeTheme.ts).
 */
export function applyIframeCueTrigger(iframe: HTMLIFrameElement, format: CueFormat | 'from-document') {
  try {
    const doc = iframe.contentDocument
    if (!doc) return
    // A frame that holds either kind (the Classroom reader's) reads it off the
    // loaded page: a Reveal deck is slides, anything else a chapter.
    const kind = format === 'from-document' ? (doc.querySelector('.reveal .slides') ? 'slides' : 'chapters') : format
    doc.documentElement.setAttribute('data-cue-trigger', cueTrigger(kind))
  } catch {
    // A cross-origin document keeps its own default.
  }
}
