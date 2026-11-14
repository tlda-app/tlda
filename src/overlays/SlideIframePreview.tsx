/**
 * One slide of a deck page shown in a frame, for a slide link whose deck is
 * not on this canvas: another project's, a past build's, or a deck nobody has
 * open. The annotation viewer shows it in place of its canvas view. A heading
 * link into a page that is not a deck shows that page at the heading.
 *
 * The page is loaded the way a per-slide frame always was: with `_tldaH` and
 * `_tldaV` the injected bridge (server/lib/html-injector.mjs) holds reveal on
 * that slide, with its own navigation, controls and keys off. Which slide that
 * is comes from the page itself (resolveSlideFrame): the section the link's
 * slide id or source line is in. Once the frame says it is ready, the place is
 * read again from the live document, where reveal has numbered its fragments,
 * and the frame is stepped to the fragment the link names.
 */
import { useEffect, useRef, useState } from 'react'
import { htmlMarkedElementNear } from '../htmlSourceAnchors'
import type { AnnotationViewerSlideFrame } from '../wm/annotation-viewer-surface'

type Address = { indexh: number; indexv: number }
type Place = AnnotationViewerSlideFrame['place']

export function slidePlaceLabel(place: Place) {
  return place.kind === 'slide' ? `slide #${place.slideId}` : `line ${place.line}${place.file ? ` of ${place.file}` : ''}`
}

/** The element the place names in a deck page. */
function placeElement(doc: Document, place: Place): Element | null {
  if (place.kind === 'slide') return doc.getElementById(place.slideId)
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
function placeStep(place: Place, el: Element | null): number {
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
    const section = place.kind === 'slide' && !!doc.getElementById(place.slideId)
    return { deck: false, section, problem: `${path} is not a slide deck.` }
  }
  const el = placeElement(doc, place)
  const at = el ? sectionAddress(doc, el) : null
  return at ? { deck: true, at } : { deck: true, at: null, problem: `No ${slidePlaceLabel(place)} in ${path} as served now.` }
}

const frameSrc = (path: string, at: Address) => `${path}?_tldaH=${at.indexh}&_tldaV=${at.indexv}`
// A section: the page itself, at its heading.
const sectionSrc = (frame: AnnotationViewerSlideFrame) =>
  frame.place.kind === 'slide' ? `${frame.path}#${encodeURIComponent(frame.place.slideId)}` : frame.path
const initialSrc = (frame: AnnotationViewerSlideFrame) =>
  frame.mode === 'section' ? sectionSrc(frame) : frame.at ? frameSrc(frame.path, frame.at) : null

type RevealInFrame = { getIndices?: (slide?: Element) => { h: number; v?: number } }

export function SlideIframePreview({ frame, width, height }: { frame: AnnotationViewerSlideFrame; width: number; height: number }) {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const [src, setSrc] = useState<string | null>(initialSrc(frame))
  const [shown, setShown] = useState(false)
  // The frame is reloaded on a corrected slide at most once per place.
  const correctedRef = useRef(false)

  useEffect(() => {
    setSrc(initialSrc(frame))
    setShown(false)
    correctedRef.current = false
  }, [frame])

  // Once the frame is ready, check its slide against the live page and step it
  // to the fragment the place names.
  useEffect(() => {
    if (!src || frame.mode === 'section') return
    const reveal = () => {
      const iframe = iframeRef.current
      let doc: Document | null = null
      try { doc = iframe?.contentDocument || null } catch { doc = null }
      if (!iframe || !doc) { setShown(true); return }
      const el = placeElement(doc, frame.place)
      const slide = el?.closest('section') || null
      const live = slide ? (iframe.contentWindow as (Window & { Reveal?: RevealInFrame }) | null)?.Reveal?.getIndices?.(slide) : null
      const loaded = new URL(src, window.location.href).searchParams
      if (live && !correctedRef.current && (live.h !== Number(loaded.get('_tldaH')) || (live.v || 0) !== Number(loaded.get('_tldaV')))) {
        // Reveal numbered the slides differently from the served sections.
        correctedRef.current = true
        setSrc(frameSrc(frame.path, { indexh: live.h, indexv: live.v || 0 }))
        return
      }
      const step = placeStep(frame.place, el)
      if (step > 0 && live) {
        iframe.contentWindow?.postMessage({ type: 'tlda-fragment-goto', indexh: live.h, indexv: live.v || 0, current: step }, '*')
      }
      setShown(true)
    }
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type !== 'tlda-slide-ready' || event.source !== iframeRef.current?.contentWindow) return
      reveal()
    }
    window.addEventListener('message', onMessage)
    // A page without the bridge never says it is ready; show what loaded.
    const fallback = window.setTimeout(() => setShown(true), 6000)
    return () => {
      window.removeEventListener('message', onMessage)
      window.clearTimeout(fallback)
    }
  }, [src, frame])

  const status = frame.problem || `Loading ${frame.mode === 'section' ? `section #${frame.place.kind === 'slide' ? frame.place.slideId : ''}` : slidePlaceLabel(frame.place)}…`
  return (
    <div className="annotation-viewer-slide-frame" style={{ position: 'relative', width, height, background: '#fff' }}>
      {src && (
        <iframe
          ref={iframeRef}
          key={src}
          src={src}
          title={slidePlaceLabel(frame.place)}
          tabIndex={-1}
          // A section is shown once its page has loaded at its heading.
          onLoad={frame.mode === 'section' ? () => setShown(true) : undefined}
          style={{ border: 0, width, height, pointerEvents: 'none', opacity: shown ? 1 : 0, transition: 'opacity 120ms' }}
        />
      )}
      {!shown && (
        <div className="annotation-viewer-slide-frame-status" style={{ position: 'absolute', inset: 0, display: 'flex',
          alignItems: 'center', justifyContent: 'center', padding: 16, textAlign: 'center', font: '13px system-ui, sans-serif', color: '#555' }}>
          {status}
        </div>
      )}
    </div>
  )
}
