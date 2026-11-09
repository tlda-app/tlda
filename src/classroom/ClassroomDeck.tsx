import { useCallback, useEffect, useRef, useState } from 'react'
import type { Editor, TLRecord, TLShapeId } from 'tldraw'
import { DeckNavControls } from '../DeckNavControls'
import { deckNavContainerStyle } from '../deckNavStyle'
import { postDeckNavActive, setDeckNavActive, slideIframe } from '../deckNavHandshake'
import { DECK_FRAME_OUTSET, deckLayout, slideCamera, withMeasuredHeights, type DeckSlideRect } from '../loaders/deckLayout'
import { deckPositionKey, fragmentKeyForSlide, nextSlideAction, prevSlideAction, resolveInitialSlide, type FragmentCounts } from '../slidesFragmentState'

/**
 * Presenting a reveal deck in the Classroom front end.
 *
 * The posted deck carries the same bridge testing frames, so this speaks the
 * same protocol: the deck reports its address space (`tlda-deck-extent`), this
 * answers with the shared `deckLayout` (`tlda-deck-layout`) and sizes the page
 * shape to the strip, and the clicker steps fragments and slides with the
 * bridge's own `tlda-fragment-*` / `tlda-slide-goto` messages. Nothing here is
 * a second layout: a tall slide grows its own rect exactly as on testing.
 *
 * The camera is testing's (slideCamera), by Skip's rule that slides never clip
 * and never rescale (2026-11-11): the zoom comes from the deck's AUTHORED slide
 * size, never from a slide's measured height. A slide that fits is centred; a
 * taller one opens at its top at the same zoom and the reader pans down it.
 *
 * Mounted for every Classroom page. A page that is not a deck never reports an
 * extent, so this renders nothing for it.
 */
/**
 * The slide a page address names: reveal's own forms (`/slide-id`, `/h`,
 * `/h/v`), as a posted deck's App link carries them, or a bare slide id.
 */
function slideAtAnchor(anchor: string | undefined, rects: DeckSlideRect[], ids: string[]): number {
  if (!anchor) return -1
  const path = anchor.replace(/^\//, '')
  const byId = ids.indexOf(decodeURIComponent(path))
  if (byId >= 0) return byId
  const address = path.match(/^(\d+)(?:\/(\d+))?$/)
  if (!address) return -1
  const h = Number(address[1]), v = Number(address[2] || 0)
  return rects.findIndex(rect => rect.indexh === h && rect.indexv === v)
}

export function ClassroomDeckNavigator({ editor, shapeId, anchor, documentKey }: {
  editor: Editor; shapeId: TLShapeId; anchor?: string; documentKey: string
}) {
  const [deck, setDeck] = useState<{ rects: DeckSlideRect[]; ids: string[]; width: number; height: number } | null>(null)
  const [current, setCurrent] = useState(0)
  const [fragments, setFragments] = useState<ReadonlyMap<string, FragmentCounts>>(new Map())
  const placed = useRef(false)
  const positionKey = deckPositionKey(`classroom:${documentKey}:${shapeId}`)

  const frameWindow = useCallback(() => slideIframe(shapeId)?.contentWindow ?? null, [shapeId])

  const show = useCallback((index: number, rects: DeckSlideRect[], authored: { width: number; height: number }, animate: boolean) => {
    const rect = rects[index]
    const page = editor.getShape(shapeId)
    if (!rect || !page) return
    const box = { x: page.x + rect.x, y: page.y + rect.y, width: rect.width, height: rect.height }
    // The same camera rule testing's navigator uses (slideCamera), so the two surfaces cannot drift.
    editor.setCamera(slideCamera(editor.getViewportScreenBounds(), box, authored.height, DECK_FRAME_OUTSET), animate ? { animation: { duration: 350 } } : undefined)
    frameWindow()?.postMessage({ type: 'tlda-slide-goto', indexh: rect.indexh, indexv: rect.indexv }, '*')
  }, [editor, shapeId, frameWindow])

  useEffect(() => {
    const receive = (event: MessageEvent) => {
      const data = event.data
      if (!data || data.shapeId !== shapeId || !event.source || event.source !== frameWindow()) return
      if (data.type === 'tlda-deck-extent' && Array.isArray(data.slides) && data.slides.length) {
        const authored = { width: data.width, height: data.height }
        const layout = deckLayout(withMeasuredHeights(data.slides), authored)
        ;(event.source as Window).postMessage({ type: 'tlda-deck-layout', layout }, '*')
        setDeckNavActive(shapeId, true)
        postDeckNavActive(shapeId, true)
        const shape = editor.getShape(shapeId) as (TLRecord & { props: { w: number; h: number } }) | undefined
        if (shape && (Math.abs(shape.props.w - layout.stripWidth) > 5 || Math.abs(shape.props.h - layout.stripHeight) > 5))
          editor.store.put([{ ...shape, props: { ...shape.props, w: layout.stripWidth, h: layout.stripHeight } } as TLRecord])
        const ids: string[] = data.slides.map((slide: { id?: string }) => slide.id || '')
        setDeck({ rects: layout.rects, ids, ...authored })
        if (!placed.current) {
          placed.current = true
          const byAnchor = slideAtAnchor(anchor, layout.rects, ids)
          let stored: string | null = null
          try { stored = sessionStorage.getItem(positionKey) } catch { /* private window: start at the top */ }
          const start = byAnchor >= 0 ? byAnchor : resolveInitialSlide(null, stored, layout.rects.length)
          setCurrent(start)
          show(start, layout.rects, authored, false)
        } else setCurrent(index => Math.min(index, layout.rects.length - 1))
      }
      if (data.type === 'tlda-slide-ready') postDeckNavActive(shapeId, true)
      if (data.type === 'tlda-fragment-state' && Number.isFinite(data.indexh)) {
        const key = fragmentKeyForSlide(shapeId, data.indexh, data.indexv || 0)
        setFragments(previous => new Map(previous).set(key, { current: data.current || 0, total: data.total || 0 }))
      }
    }
    window.addEventListener('message', receive)
    return () => {
      window.removeEventListener('message', receive)
      setDeckNavActive(shapeId, false)
      postDeckNavActive(shapeId, false)
    }
  }, [editor, shapeId, anchor, positionKey, frameWindow, show])

  const keyAt = (index: number) => {
    const rect = deck?.rects[index]
    return rect ? fragmentKeyForSlide(shapeId, rect.indexh, rect.indexv) : ''
  }
  const step = (index: number, direction: 'next' | 'prev') => {
    const rect = deck?.rects[index]
    if (rect) frameWindow()?.postMessage({ type: direction === 'next' ? 'tlda-fragment-next' : 'tlda-fragment-prev', indexh: rect.indexh, indexv: rect.indexv }, '*')
  }
  const goTo = (index: number) => {
    if (!deck || index < 0 || index >= deck.rects.length || index === current) return
    // The slide being left starts from its first fragment next time, as on testing.
    const leaving = deck.rects[current]
    if (leaving && (fragments.get(keyAt(current))?.current || 0) > 0)
      frameWindow()?.postMessage({ type: 'tlda-fragment-goto', indexh: leaving.indexh, indexv: leaving.indexv, current: 0 }, '*')
    setCurrent(index)
    try { sessionStorage.setItem(positionKey, String(index)) } catch { /* resume is a convenience */ }
    // Reveal's own address form, so the Static link and a copied URL open this slide.
    const at = deck.ids[index] ? `#/${deck.ids[index]}` : `#/${deck.rects[index].indexh}${deck.rects[index].indexv ? `/${deck.rects[index].indexv}` : ''}`
    history.replaceState(history.state, '', at)
    show(index, deck.rects, deck, true)
  }
  const advance = () => {
    if (!deck) return
    const action = nextSlideAction(fragments as Map<string, FragmentCounts>, keyAt(current), current, deck.rects.length)
    if (action === 'step-fragment') step(current, 'next')
    else if (action === 'advance-slide') goTo(current + 1)
  }
  const retreat = () => {
    if (!deck) return
    const action = prevSlideAction(fragments as Map<string, FragmentCounts>, keyAt(current), current)
    if (action === 'step-fragment') step(current, 'prev')
    else if (action === 'retreat-slide') goTo(current - 1)
  }
  const keys = useRef({ advance, retreat })
  useEffect(() => { keys.current = { advance, retreat } })

  // Keyboard and presenter clicker. Also on the deck's own document: a tap on
  // the slide focuses the frame, and the deck runs with Reveal's keyboard off
  // once this navigator claims it. Same-origin on every Classroom site (the
  // app page sits beside the posted pages); a cross-origin frame has no
  // document to listen on and the window listener still serves.
  useEffect(() => {
    if (!deck) return
    const handler = (event: KeyboardEvent) => {
      if ((event.target as HTMLElement | null)?.closest?.('input, textarea, select, [contenteditable="true"]')) return
      if (event.key === 'ArrowRight' || event.key === ' ' || event.key === 'PageDown') { event.preventDefault(); keys.current.advance() }
      else if (event.key === 'ArrowLeft' || event.key === 'PageUp') { event.preventDefault(); keys.current.retreat() }
    }
    let frameDocument: Document | null = null
    try { frameDocument = slideIframe(shapeId)?.contentDocument ?? null } catch { frameDocument = null }
    window.addEventListener('keydown', handler)
    frameDocument?.addEventListener('keydown', handler)
    return () => { window.removeEventListener('keydown', handler); frameDocument?.removeEventListener('keydown', handler) }
  }, [deck, shapeId])

  if (!deck) return null
  return <div className="slides-navigator" style={deckNavContainerStyle}>
    <DeckNavControls currentSlide={current} totalSlides={deck.rects.length} fragment={fragments.get(keyAt(current)) ?? null}
      onPrevSlide={() => goTo(current - 1)} onNextSlide={() => goTo(current + 1)} onAdvance={advance} onPrevFragment={() => step(current, 'prev')} />
  </div>
}
