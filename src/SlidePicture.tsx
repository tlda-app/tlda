import { useEffect, useRef, useState, type ReactNode } from 'react'
import { deckPagePath } from './deckOutlineSources'
import { onBuildProgressSignal } from './useYjsSync'
import { cachedSlidePicture, loadPictureDeck, pictureKey, requestSlidePicture, type PictureDeck, type SlidePictureResult } from './slidePictures'
import './SlidePicture.css'

export interface SlidePictureProps {
  project: string
  file: string
  slideId: string
  title?: string
  /** Existing live or historical /docs route, when the caller has resolved it. */
  documentPath?: string
  /** Library can share its already resolved build/address list. */
  deck?: PictureDeck | null
  onClick?: () => void
  /** Native image load, not an exact first-pixel timestamp. */
  onLoad?: (picture: SlidePictureResult, image: HTMLImageElement) => void
  children?: (picture: SlidePictureResult, current: boolean) => ReactNode
}

/** A one-shot PNG, never a retained interactive deck frame. */
export function SlidePicture({ project, file, slideId, title, documentPath, deck: supplied, onClick, onLoad, children }: SlidePictureProps) {
  const box = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)
  const [pageVisible, setPageVisible] = useState(() => document.visibilityState === 'visible')
  const [pixels, setPixels] = useState(0)
  const [epoch, setEpoch] = useState(0)
  const [ownDeck, setOwnDeck] = useState<{ scope: string; deck: PictureDeck } | null>(null)
  const [pictureState, setPicture] = useState<{ slide: string; result: SlidePictureResult } | null>(null)
  const [failure, setFailure] = useState<{ scope: string; message: string } | null>(null)
  const path = documentPath || supplied?.url.split('?')[0] || `/docs/${encodeURIComponent(project)}/${deckPagePath(file).split('/').map(encodeURIComponent).join('/')}`
  const slideKey = JSON.stringify([project, file, documentPath, slideId])
  const picture = pictureState?.slide === slideKey ? pictureState.result : cachedSlidePicture(path, slideId)
  const scope = JSON.stringify([project, file, documentPath, epoch])
  const deck = supplied === undefined ? (ownDeck?.scope === scope ? ownDeck.deck : null) : supplied
  const slide = deck?.slides.find(slide => slide.id === slideId)
  const expected = deck && slide && pixels ? pictureKey(deck, slide, pixels) : null
  const current = !!picture && picture.key === expected
  const workKey = JSON.stringify([scope, expected])
  const absent = deck && !slide ? `The built deck at ${deck.url.split('?')[0]} has no slide with id "${slideId}".` : null
  const error = failure?.scope === workKey || failure?.scope === scope ? failure.message : absent
  const active = visible && pageVisible

  useEffect(() => {
    const update = () => setPageVisible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', update)
    return () => document.removeEventListener('visibilitychange', update)
  }, [])

  useEffect(() => {
    const element = box.current
    if (!element) return
    const size = () => {
      const width = element.getBoundingClientRect().width
      if (width > 0) setPixels(Math.max(32, Math.ceil(width * 2 / 16) * 16))
    }
    const resize = new ResizeObserver(size)
    resize.observe(element)
    const intersection = new IntersectionObserver(entries => setVisible(entries.some(e => e.isIntersecting)))
    intersection.observe(element)
    return () => { resize.disconnect(); intersection.disconnect() }
  }, [])

  useEffect(() => supplied === undefined ? onBuildProgressSignal(signal => {
    if (signal.phase === 'done' || signal.phase === 'hot') setEpoch(n => n + 1)
  }) : undefined, [supplied])

  useEffect(() => {
    if (supplied !== undefined || !active) return
    let cancelled = false
    void loadPictureDeck(path, epoch)
      .then(deck => { if (!cancelled) setOwnDeck({ scope, deck }) })
      .catch(error => { if (!cancelled) setFailure({ scope, message: String(error.message || error) }) })
    return () => { cancelled = true }
  }, [path, epoch, active, supplied, scope])

  useEffect(() => {
    if (!active || !deck || !slide || !pixels) return
    let cancelled = false
    const request = requestSlidePicture(deck, slide.id, pixels)
    void request.promise.then(result => { if (!cancelled) setPicture({ slide: slideKey, result }) })
      .catch(error => { if (!cancelled) setFailure({ scope: workKey, message: String(error.message || error) }) })
    return () => { cancelled = true; request.release() }
  }, [active, deck, slide, pixels, epoch, workKey, slideKey])

  return <div ref={box} className="slide-picture" style={{ aspectRatio: picture ? `${picture.width}/${picture.height}` : `${deck?.width || 1290}/${deck?.height || 1000}` }} onClick={onClick || (() => {
      window.postMessage({ type: 'tlda-slide-activate', projectName: project, slideId }, window.location.origin)
    })}>
    <button type="button" className="slide-picture-jump" aria-label={`Go to ${title || slideId}`}>
      {picture && <img src={picture.src} alt={title || slideId} width={picture.width} height={picture.height} draggable={false}
        data-picture-key={picture.key} data-picture-current={current}
        onLoad={event => onLoad?.(picture, event.currentTarget)} />}
    </button>
    {picture && children?.(picture, current)}
    {/* Until the picture arrives its slide is named, so a tile never reads blank. */}
    {!picture && title && <span className="slide-picture-placeholder-title">{title}</span>}
    {!current && <span className="slide-picture-status" role="status">{absent && !picture ? 'Not in the built deck' : error ? (picture ? 'Update unavailable' : 'Picture unavailable') : picture ? 'Updating…' : 'Loading picture…'}</span>}
    {error && <button type="button" className="slide-picture-retry" title={error} onClick={event => { event.stopPropagation(); setEpoch(n => n + 1) }}>Retry</button>}
  </div>
}
