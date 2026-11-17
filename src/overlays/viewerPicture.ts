import { useEffect, useState, type RefObject } from 'react'
import type { AnnotationViewerDeckPlace, AnnotationViewerSlideFrame } from '../wm/annotation-viewer-surface'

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
 * Whether a live deck frame inside `wrap` has reported its slide ready since
 * `picture` was set. The canvas deck reports under the same shape id, so only a
 * frame inside the viewer counts.
 */
export function useLiveFrameReady(picture: ViewerPicture | null, wrap: RefObject<HTMLElement | null>): boolean {
  const [ready, setReady] = useState(false)
  useEffect(() => {
    setReady(false)
    if (!picture) return
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type !== 'tlda-slide-ready' || !event.source) return
      const frames = wrap.current?.querySelectorAll('iframe') || []
      if (Array.from(frames).some(frame => frame.contentWindow === event.source)) setReady(true)
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [picture, wrap])
  return ready
}
