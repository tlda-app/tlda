/**
 * Where a slide link's place is in a deck page, read from the page itself:
 * the element its slide id or source line names, the slide holding it, and
 * the fragment step it names. SlideIframePreview shows the slide this finds.
 */
import { htmlIframeElements, htmlIframeLayoutReady } from './htmlIframeRegistry'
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
      return doc.querySelector('.reveal .slides > section, .reveal .slides .scroll-page section')
    }
    const byId = doc.getElementById(place.slideId)
    if (byId) return byId
    const numMatch = place.slideId.match(/^slide-(\d+)$/i)
    if (numMatch) {
      const idx = Math.max(0, Number(numMatch[1]) - 1)
      const scrollMatch = doc.querySelector(`.scroll-page section[data-index-h="${idx}"]`)
      if (scrollMatch) return scrollMatch
      const top = Array.from(doc.querySelectorAll('.reveal .slides > section'))
        .filter(section => section.getAttribute('data-visibility') !== 'hidden')
      return top[idx] || null
    }
    return null
  }
  // '' as the page's file: a block with no `data-source-file` is the page's own.
  return htmlMarkedElementNear(doc, '', place.file || '', place.line)
}

/**
 * Show a line place in a loaded page: its block scrolled to the top and, when
 * the place names a range N-M, every block that starts in it marked the way
 * the file preview marks its lines. Returns the block scrolled to.
 */
export function showLinePlace(doc: Document, place: Place): Element | null {
  if (place.kind !== 'line') return null
  const first = placeElement(doc, place)
  if (place.endLine && place.endLine > place.line) {
    const blocks = new Set<Element>(first ? [first] : [])
    for (const el of Array.from(doc.querySelectorAll<HTMLElement>('[id^="line-"], [data-source-line]'))) {
      const line = Number(el.id.match(/^line-(\d+)$/)?.[1] ?? el.getAttribute('data-source-line'))
      if (line >= place.line && line <= place.endLine) blocks.add(el)
    }
    for (const el of blocks) {
      // A block inside a marked block is already shown marked.
      if (Array.from(blocks).some(other => other !== el && other.contains(el))) continue
      ;(el as HTMLElement).style.background = 'rgba(250, 204, 21, 0.18)'
    }
  }
  first?.scrollIntoView({ block: 'start' })
  return first
}

function isLibrarySection(slide: Element | null): boolean {
  if (!slide) return false
  if (slide.classList.contains('library')) return true
  const parentStack = slide.parentElement?.closest('section')
  if (!parentStack) return false
  return Array.from(parentStack.children).some(
    child => child.tagName === 'SECTION' && child.classList.contains('level1') && child.classList.contains('library'),
  )
}

function slideVisibleInMode(section: Element, includeLibrary: boolean): boolean {
  if (section.getAttribute('data-visibility') !== 'hidden') return true
  if (!includeLibrary) return false
  if (isLibrarySection(section)) return section.innerHTML.trim() !== ''
  const children = Array.from(section.children).filter(child => child.tagName === 'SECTION')
  return children.some(child => slideVisibleInMode(child, true))
}

/** Reveal's address of the slide holding `el`, from the page's own sections. */
export function sectionAddress(doc: Document, el: Element, includeLibrary = false): Address | null {
  const slide = el.closest('section')
  if (!slide) return null
  const stampedH = slide.getAttribute('data-index-h')
  if (!includeLibrary && stampedH !== null && stampedH !== '') {
    return {
      indexh: Number(stampedH),
      indexv: Number(slide.getAttribute('data-index-v') || 0),
    }
  }
  const top = Array.from(doc.querySelectorAll('.reveal .slides > section'))
    .filter(section => slideVisibleInMode(section, includeLibrary))
  const indexh = top.findIndex(section => section === slide || section.contains(slide))
  if (indexh < 0) return null
  const stack = top[indexh]
  if (stack === slide) return { indexh, indexv: 0 }
  const children = Array.from(stack.children)
    .filter(child => child.tagName === 'SECTION' && slideVisibleInMode(child, includeLibrary))
  const indexv = children.findIndex(section => section === slide || section.contains(slide))
  return { indexh, indexv: Math.max(0, indexv) }
}

/** How many fragment steps the place names: a frame's, or the line's fragment. */
export function placeStep(place: Place, el: Element | null): number {
  if (place.kind === 'slide') return Math.max(0, (place.frame || 1) - 1)
  const index = el?.closest('.fragment')?.getAttribute('data-fragment-index')
  return index == null ? 0 : Number(index) + 1
}

export type SlideFrameResolution =
  | { deck: true; at: Address | null; library?: boolean; problem?: string }
  | { deck: false; section: boolean; problem: string }

function sameDeckDocumentPath(loadedUrl: string, requestedPath: string): boolean {
  const bare = (url: string) => String(url || '').split('#', 1)[0].split('?', 1)[0]
  const rawLoaded = bare(loadedUrl)
  const rawRequested = bare(requestedPath)
  if (!rawLoaded || !rawRequested) return false
  try {
    const loaded = new URL(loadedUrl, 'https://html-page.invalid')
    const requested = new URL(requestedPath, 'https://html-page.invalid')
    if (loaded.pathname !== requested.pathname) return false
    const token = requested.searchParams.get('_tldaReload')
    return !token || loaded.searchParams.get('_tldaReload') === token
  } catch {
    return rawLoaded === rawRequested
  }
}

function loadedIframeUrl(iframe: HTMLIFrameElement): string {
  try {
    return iframe.contentWindow?.location?.href || iframe.src || ''
  } catch {
    return iframe.src || ''
  }
}

function resolveFromLiveDeckDocument(path: string, place: Place): SlideFrameResolution | null {
  for (const iframe of htmlIframeElements.values()) {
    const doc = iframe?.contentDocument
    if (!doc || !sameDeckDocumentPath(loadedIframeUrl(iframe), path)) continue
    if (!htmlIframeLayoutReady(iframe) || !doc.querySelector('.reveal .slides')) continue
    const el = placeElement(doc, place)
    const slide = el?.closest('section') || null
    const library = isLibrarySection(slide)
    const at = el ? sectionAddress(doc, el, library) : null
    if (at) {
      return { deck: true, at, ...(library ? { library: true } : {}) }
    }
  }
  return null
}

type FetchedSlideDocument =
  | { ok: true; html: string }
  | { ok: false; problem: string }

const inFlightSlideFetches = new Map<string, { fetcher: typeof fetch; promise: Promise<FetchedSlideDocument> }>()

function fetchSlideDocumentHtml(path: string, fetcher: typeof fetch): Promise<FetchedSlideDocument> {
  const existing = inFlightSlideFetches.get(path)
  if (existing && existing.fetcher === fetcher) return existing.promise
  const promise = (async (): Promise<FetchedSlideDocument> => {
    let response: Response
    try {
      response = await fetcher(path, { credentials: 'same-origin', redirect: 'error' })
    } catch (error) {
      return { ok: false, problem: `${path} could not be loaded: ${(error as Error)?.message || 'network request failed'}.` }
    }
    if (!response.ok) return { ok: false, problem: `${path} answered HTTP ${response.status}.` }
    return { ok: true, html: await response.text() }
  })().finally(() => {
    if (inFlightSlideFetches.get(path)?.promise === promise) {
      inFlightSlideFetches.delete(path)
    }
  })
  inFlightSlideFetches.set(path, { fetcher, promise })
  return promise
}

/**
 * Whether the page at `path` (same origin) is a slide deck, and the address
 * of the slide the place names in it as it is served now. For a page that is
 * not a deck, `section` says whether it has the heading id the place names.
 */
export async function resolveSlideFrame(path: string, place: Place, fetcher: typeof fetch = fetch): Promise<SlideFrameResolution> {
  const live = resolveFromLiveDeckDocument(path, place)
  if (live) return live
  const fetched = await fetchSlideDocumentHtml(path, fetcher)
  if (!fetched.ok) return { deck: false, section: false, problem: fetched.problem }
  const doc = new DOMParser().parseFromString(fetched.html, 'text/html')
  if (!doc.querySelector('.reveal .slides')) {
    const section = place.kind === 'slide'
      ? (!place.slideId || !!doc.getElementById(place.slideId))
      : !!placeElement(doc, place)
    return { deck: false, section, problem: `${path} is not a slide deck.` }
  }
  const el = placeElement(doc, place)
  const slide = el?.closest('section') || null
  const library = isLibrarySection(slide)
  const at = el ? sectionAddress(doc, el, library) : null
  return at
    ? { deck: true, at, ...(library ? { library: true } : {}) }
    : { deck: true, at: null, problem: `No ${slidePlaceLabel(place)} in ${path} as served now.` }
}

export const frameSrc = (path: string, at: Address, library?: boolean) => {
  const sep = path.includes('?') ? '&' : '?'
  return `${path}${sep}${library ? '_tldaLibrary=1&' : ''}_tldaH=${at.indexh}&_tldaV=${at.indexv}`
}
// A section: the page itself, at its heading, source line, or top when fragmentless.
export const sectionSrc = (frame: AnnotationViewerSlideFrame) => {
  if (frame.place.kind === 'slide' && frame.place.slideId) {
    return `${frame.path}#${encodeURIComponent(frame.place.slideId)}`
  }
  if (frame.place.kind === 'line' && frame.place.line > 0) {
    const sep = frame.path.includes('?') ? '&' : '?'
    const fileParam = frame.place.file ? `&_tldaLineFile=${encodeURIComponent(frame.place.file)}` : ''
    const hashPrefix = frame.place.file ? `${encodeURIComponent(frame.place.file)}:` : ''
    return `${frame.path}${sep}_tldaLine=${frame.place.line}${fileParam}#${hashPrefix}L${frame.place.line}`
  }
  return frame.path
}
// A Markdown chip's preview is its own rendered page (srcDoc), never a route.
export const initialSrc = (frame: AnnotationViewerSlideFrame) =>
  frame.markdownSource ? null
    : frame.mode === 'section' ? sectionSrc(frame) : frame.at ? frameSrc(frame.path, frame.at, frame.library) : null
