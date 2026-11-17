import { useEffect, useState, type RefObject } from 'react'
import type { AnnotationViewerDeckPlace, AnnotationViewerSlideFrame } from '../wm/annotation-viewer-surface'
import { liveFrameAddress } from '../deckFramePlace'

export interface ViewerPicture {
  documentPath: string
  slideId: string
}

/**
 * The slide picture a viewer shows while its live deck frame loads: a deck
 * frame's slide, or a canvas deck's slide by the deck shape's page. Null for
 * anything that is not a known slide.
 */
export function viewerPictureFor(
  data: { frame?: AnnotationViewerSlideFrame; deckPlace?: AnnotationViewerDeckPlace } | null,
  deckUrl: (shapeId: string) => unknown,
  base: string,
): ViewerPicture | null {
  if (!data) return null
  if (data.frame?.mode === 'slide' && data.frame.place.kind === 'slide' && data.frame.place.slideId) {
    return { documentPath: data.frame.path.split('?')[0], slideId: data.frame.place.slideId }
  }
  const shapeId = data.deckPlace?.shapeId
  const slideId = data.deckPlace?.slideId
  const url = shapeId ? deckUrl(shapeId) : undefined
  if (!slideId || typeof url !== 'string') return null
  return { documentPath: new URL(url, base).pathname, slideId }
}

/**
 * Whether a live deck frame inside `wrap` shows its slide yet. The canvas deck
 * reports under the same shape id, so only a frame inside the viewer counts. A
 * frame can be ready before this listens (a cached page, or a frame mounted in
 * the same commit): its one `tlda-slide-ready` is then gone, so the frames are
 * also read directly, on mount and whenever one inside loads.
 */
export function useLiveFrameReady(picture: ViewerPicture | null, wrap: RefObject<HTMLElement | null>): boolean {
  const [ready, setReady] = useState(false)
  const documentPath = picture?.documentPath
  const slideId = picture?.slideId
  useEffect(() => {
    setReady(false)
    if (!documentPath || !slideId) return
    const frames = () => Array.from(wrap.current?.querySelectorAll('iframe') || [])
    const showing = () => {
      if (frames().some(frame => frameDocumentComplete(frame) && liveFrameAddress(frame) !== null)) setReady(true)
    }
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type !== 'tlda-slide-ready' || !event.source) return
      if (frames().some(frame => frame.contentWindow === event.source)) setReady(true)
    }
    const element = wrap.current
    window.addEventListener('message', onMessage)
    // `load` does not bubble; a capturing listener on an ancestor still sees it.
    element?.addEventListener('load', showing, true)
    showing()
    return () => {
      window.removeEventListener('message', onMessage)
      element?.removeEventListener('load', showing, true)
    }
  }, [documentPath, slideId, wrap])
  return ready
}

function frameDocumentComplete(frame: HTMLIFrameElement) {
  try { return frame.contentDocument?.readyState === 'complete' } catch { return false /* another origin: its message is the only signal */ }
}
