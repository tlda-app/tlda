/**
 * One slide of a deck page shown in a frame, for a slide link whose deck is
 * not on this canvas: another project's, a past build's, or a deck nobody has
 * open. The annotation viewer shows it in place of its canvas view. A heading
 * link into a page that is not a deck shows that page at the heading.
 *
 * The page is loaded the way a per-slide frame always was: with `_tldaH` and
 * `_tldaV` the injected bridge (server/lib/html-injector.mjs) holds reveal on
 * that slide, with its own navigation, controls and keys off. Which slide that
 * is comes from the page itself (resolveSlideFrame, src/slideFramePlace.ts): the section the link's
 * slide id or source line is in. Once the frame says it is ready, the place is
 * read again from the live document, where reveal has numbered its fragments,
 * and the frame is stepped to the fragment the link names.
 */
import { useEffect, useRef, useState } from 'react'
import { frameSrc, initialSrc, placeElement, placeStep, showLinePlace, slidePlaceLabel } from '../slideFramePlace'
import { readCompanion, type PaperLink } from '../leanReading'
import { requestReading } from '../leanReadingRequest'
import type { AnnotationViewerSlideFrame } from '../wm/annotation-viewer-surface'
import { applyIframeDarkMode } from '../iframeTheme'
import { beginMarkdownFenceDrag, markdownFenceWheelX, scrollMarkdownFenceInFrame } from '../../shared/markdown-fence-wheel.mjs'

type RevealInFrame = { getIndices?: (slide?: Element) => { h: number; v?: number } }

function ReadingPreview({ link }: { link: PaperLink }) {
  const [text, setText] = useState('Opening file…')
  useEffect(() => {
    const abort = new AbortController()
    void readCompanion(link, requestReading, abort.signal).then(result => {
      if (!abort.signal.aborted) setText(result.block.text)
    }, error => { if (!abort.signal.aborted) setText(error.message) })
    return () => abort.abort()
  }, [link])
  return <pre style={{ margin: 0, padding: 8, height: '100%', boxSizing: 'border-box', overflow: 'auto', whiteSpace: 'pre-wrap' }}>{text}</pre>
}

type PreviewProps = { frame: AnnotationViewerSlideFrame; width: number; height: number }
function previewDocument(iframe: HTMLIFrameElement | null) {
  try { return iframe?.contentDocument ?? null } catch { return null }
}

function markdownSectionDocument(doc: Document | null, frame: AnnotationViewerSlideFrame) {
  return frame.mode === 'section' && !!doc
    && (frame.srcDoc ? !!frame.markdownSource : doc.body?.hasAttribute('data-tlda-markdown'))
}

export function SlideIframePreview(props: PreviewProps) {
  const reading = props.frame.reading
  return reading ? <ReadingPreview key={props.frame.href + ':' + reading.link.entry.startLine} link={reading.link} /> : <DocumentFrame {...props} />
}
function DocumentFrame({ frame, width, height }: PreviewProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const staticMarkdown = frame.mode === 'section' && !!frame.srcDoc && !!frame.markdownSource
  const [src, setSrc] = useState<string | null>(initialSrc(frame))
  const [shown, setShown] = useState(false)
  // The frame is reloaded on a corrected slide at most once. A new place is a
  // new component (the viewer keys it by its surface), so nothing here resets.
  const correctedRef = useRef(false)

  // The fast Markdown preview has no document bridge script. Give it the
  // same theme as the live document without enabling scripts in shared HTML.
  useEffect(() => {
    if (!staticMarkdown) return
    const syncTheme = () => {
      if (iframeRef.current) applyIframeDarkMode(iframeRef.current, document.documentElement.dataset.theme === 'dark')
    }
    syncTheme()
    const observer = new window.MutationObserver(syncTheme)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [staticMarkdown])

  // Keep clicks on the viewer (including clicks over links) so they still pin
  // it. Forward scrolling to the document underneath that click surface.
  useEffect(() => {
    const container = containerRef.current
    if (frame.mode !== 'section' || !container) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      event.stopPropagation()
      const iframe = iframeRef.current
      const doc = previewDocument(iframe)
      const scroller = doc?.scrollingElement
      if (!iframe || !doc || !scroller) return
      const lineHeight = event.deltaMode === 1
        ? Number.parseFloat(doc.defaultView?.getComputedStyle(doc.body || doc.documentElement).lineHeight || '') || 16
        : 1
      const unitX = event.deltaMode === 2 ? iframe.clientWidth : event.deltaMode === 1 ? lineHeight : 1
      const unitY = event.deltaMode === 2 ? iframe.clientHeight : event.deltaMode === 1 ? lineHeight : 1
      // The preview owns the pointer, so the browser cannot scroll a fence
      // inside its iframe. Route sideways gestures to the fence under it.
      if (markdownSectionDocument(doc, frame) && scrollMarkdownFenceInFrame(iframe, event, markdownFenceWheelX(event))) {
        if (!event.shiftKey) scroller.scrollTop += event.deltaY * unitY
        return
      }
      scroller.scrollLeft += event.deltaX * unitX
      scroller.scrollTop += event.deltaY * unitY
    }
    container.addEventListener('wheel', onWheel, { passive: false })
    return () => container.removeEventListener('wheel', onWheel)
  }, [frame])

  useEffect(() => {
    const host = containerRef.current
    const iframe = iframeRef.current
    if (frame.mode !== 'section' || !host || !iframe) return
    let lastY: number | null = null
    let dragFence: ReturnType<typeof beginMarkdownFenceDrag> = null
    const end = () => { lastY = null; dragFence = null }
    const start = (event: TouchEvent) => {
      end()
      if (event.touches.length !== 1 || !markdownSectionDocument(previewDocument(iframe), frame)) return
      const touch = event.touches[0]
      lastY = touch.clientY
      dragFence = beginMarkdownFenceDrag(iframe, touch)
    }
    const move = (event: TouchEvent) => {
      if (lastY === null || event.touches.length !== 1) return
      const scroller = previewDocument(iframe)?.scrollingElement
      if (!scroller) return
      const touch = event.touches[0]
      if (!dragFence?.(touch)) scroller.scrollTop += lastY - touch.clientY
      lastY = touch.clientY
      event.preventDefault()
    }
    host.addEventListener('touchstart', start, { passive: true })
    host.addEventListener('touchmove', move, { passive: false })
    host.addEventListener('touchend', end)
    host.addEventListener('touchcancel', end)
    return () => {
      host.removeEventListener('touchstart', start)
      host.removeEventListener('touchmove', move)
      host.removeEventListener('touchend', end)
      host.removeEventListener('touchcancel', end)
    }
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
        setSrc(frameSrc(frame.path, { indexh: live.h, indexv: live.v || 0 }, frame.library))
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
    <div ref={containerRef} className="annotation-viewer-slide-frame" style={{ position: 'relative', width, height,
      background: frame.markdownSource ? 'var(--tlda-canvas-background, var(--color-background, var(--tl-color-background, #f8fafb)))' : '#fff' }}>
      {(src || frame.srcDoc) && (
        <iframe
          ref={iframeRef}
          key={src}
          src={src || undefined}
          srcDoc={frame.srcDoc}
          // Static Markdown needs parent scroll access, never script execution.
          // Its raw HTML and nested frames retain all other sandbox restrictions.
          sandbox={frame.srcDoc ? (staticMarkdown ? 'allow-same-origin' : '') : undefined}
          title={slidePlaceLabel(frame.place)}
          tabIndex={-1}
          // A section is shown once its page has loaded at its heading or source line.
          onLoad={frame.mode === 'section' ? () => {
            if (staticMarkdown && iframeRef.current) {
              applyIframeDarkMode(iframeRef.current, document.documentElement.dataset.theme === 'dark')
            }
            if (frame.place.kind === 'line') {
              try {
                const doc = iframeRef.current?.contentDocument
                if (doc) showLinePlace(doc, frame.place)
              } catch { /* same-origin best effort */ }
            }
            setShown(true)
          } : undefined}
          style={{ border: 0, width, height, pointerEvents: 'none', opacity: shown ? 1 : 0, transition: 'opacity 120ms' }}
        />
      )}
      {!shown && (
        <div className="annotation-viewer-slide-frame-status" style={{ position: 'absolute', inset: 0, display: 'flex',
          alignItems: 'center', justifyContent: 'center', padding: 16, textAlign: 'center', font: '13px system-ui, sans-serif',
          color: frame.markdownSource ? 'var(--color-text, var(--tl-color-text, #555))' : '#555' }}>
          {status}
        </div>
      )}
    </div>
  )
}
