/**
 * Where a slide link's place is in a deck page, read from the page itself:
 * the element its slide id or source line names, the slide holding it, and
 * the fragment step it names. SlideIframePreview shows the slide this finds.
 */
import { htmlMarkedElementNear } from './htmlSourceAnchors'
import type { AnnotationViewerSlideFrame } from './wm/annotation-viewer-surface'

export type Address = { indexh: number; indexv: number }
type Place = AnnotationViewerSlideFrame['place']

export function slidePlaceLabel(place: Place) {
  if (place.kind === 'slide') return place.slideId ? `slide #${place.slideId}` : 'top'
  return `line ${place.line}${place.file ? ` of ${place.file}` : ''}`
}

/** The element the place names in a deck page. */
export function placeElement(doc: Document, place: Place): Element | null {
  if (place.kind === 'slide') {
    if (!place.slideId) {
      return doc.querySelector('.reveal .slides > section')
    }
    const byId = doc.getElementById(place.slideId)
    if (byId) return byId
    const numMatch = place.slideId.match(/^slide-(\d+)$/i)
    if (numMatch) {
      const idx = Math.max(0, Number(numMatch[1]) - 1)
      const top = Array.from(doc.querySelectorAll('.reveal .slides > section'))
        .filter(section => section.getAttribute('data-visibility') !== 'hidden')
      return top[idx] || null
    }
    return null
  }
  // '' as the page's file: a block with no `data-source-file` is the page's own.
  return htmlMarkedElementNear(doc, '', place.file || '', place.line)
}

/** Reveal's address of the slide holding `el`, from the page's own sections. */
function sectionAddress(doc: Document, el: Element): Address | null {
  const slide = el.closest('section')
  if (!slide) return null
  const top = Array.from(doc.querySelectorAll('.reveal .slides > section'))
    .filter(section => section.getAttribute('data-visibility') !== 'hidden')
  const indexh = top.findIndex(section => section === slide || section.contains(slide))
  if (indexh < 0) return null
  const stack = top[indexh]
  if (stack === slide) return { indexh, indexv: 0 }
  const indexv = Array.from(stack.children).filter(child => child.tagName === 'SECTION')
    .findIndex(section => section === slide || section.contains(slide))
  return { indexh, indexv: Math.max(0, indexv) }
}

/** How many fragment steps the place names: a frame's, or the line's fragment. */
export function placeStep(place: Place, el: Element | null): number {
  if (place.kind === 'slide') return Math.max(0, (place.frame || 1) - 1)
  const index = el?.closest('.fragment')?.getAttribute('data-fragment-index')
  return index == null ? 0 : Number(index) + 1
}

export type SlideFrameResolution =
  | { deck: true; at: Address | null; problem?: string }
  | { deck: false; section: boolean; problem: string }

/**
 * Whether the page at `path` (same origin) is a slide deck, and the address
 * of the slide the place names in it as it is served now. For a page that is
 * not a deck, `section` says whether it has the heading id the place names.
 */
export async function resolveSlideFrame(path: string, place: Place, fetcher: typeof fetch = fetch): Promise<SlideFrameResolution> {
  let response: Response
  try {
    response = await fetcher(path, { credentials: 'same-origin', redirect: 'error' })
  } catch (error) {
    return { deck: false, section: false, problem: `${path} could not be loaded: ${(error as Error)?.message || 'network request failed'}.` }
  }
  if (!response.ok) return { deck: false, section: false, problem: `${path} answered HTTP ${response.status}.` }
  const doc = new DOMParser().parseFromString(await response.text(), 'text/html')
  if (!doc.querySelector('.reveal .slides')) {
    const section = place.kind === 'slide'
      ? (!place.slideId || !!doc.getElementById(place.slideId))
      : !!placeElement(doc, place)
    return { deck: false, section, problem: `${path} is not a slide deck.` }
  }
  const el = placeElement(doc, place)
  const at = el ? sectionAddress(doc, el) : null
  return at ? { deck: true, at } : { deck: true, at: null, problem: `No ${slidePlaceLabel(place)} in ${path} as served now.` }
}

export const frameSrc = (path: string, at: Address) => `${path}?_tldaH=${at.indexh}&_tldaV=${at.indexv}`
// A section: the page itself, at its heading (or top when fragmentless).
const sectionSrc = (frame: AnnotationViewerSlideFrame) =>
  frame.place.kind === 'slide' && frame.place.slideId
    ? `${frame.path}#${encodeURIComponent(frame.place.slideId)}`
    : frame.path
export const initialSrc = (frame: AnnotationViewerSlideFrame) =>
  frame.mode === 'section' ? sectionSrc(frame) : frame.at ? frameSrc(frame.path, frame.at) : null
