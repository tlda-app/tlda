import { useCallback, useEffect, useRef, useState } from 'react'
import type { Editor, TLRecord, TLShapeId } from 'tldraw'
import { DeckNavControls } from '../DeckNavControls'
import { deckNavContainerStyle } from '../deckNavStyle'
import { postDeckNavActive, setDeckNavActive, slideIframe } from '../deckNavHandshake'
import { DECK_FRAME_OUTSET, deckLayout, slideCamera, withMeasuredHeights, type DeckSlideRect } from '../loaders/deckLayout'
import { buildDeckOutlineSlides, postFragmentGoto, postFragmentStep, postSlideGoto, readStoredSlide, storeSlide, useDeckKeys } from '../deckProtocol'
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
    postSlideGoto(shapeId, rect)
  }, [editor, shapeId])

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
          const start = byAnchor >= 0 ? byAnchor : resolveInitialSlide(null, readStoredSlide(positionKey), layout.rects.length)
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
    if (rect) postFragmentStep(shapeId, direction, rect)
  }
  const goTo = (index: number) => {
    if (!deck || index < 0 || index >= deck.rects.length || index === current) return
    // The slide being left starts from its first fragment next time, as on testing.
    const leaving = deck.rects[current]
    if (leaving && (fragments.get(keyAt(current))?.current || 0) > 0)
      postFragmentGoto(shapeId, leaving, 0)
    setCurrent(index)
    storeSlide(positionKey, index)
    // Reveal's own address form, so the Static link and a copied URL open this slide.
    const at = deck.ids[index] ? `#/${deck.ids[index]}` : `#/${deck.rects[index].indexh}${deck.rects[index].indexv ? `/${deck.rects[index].indexv}` : ''}`
    history.replaceState(history.state, '', at)
    show(index, deck.rects, deck, true)
  }
  const selectSlide = (index: number) => {
    if (!deck || index < 0 || index >= deck.rects.length) return
    if (index === current) {
      const rect = deck.rects[current]
      const key = keyAt(current)
      const fs = fragments.get(key)
      if (rect && fs && fs.current > 0) {
        postFragmentGoto(shapeId, rect, 0)
        setFragments(previous => new Map(previous).set(key, { ...fs, current: 0 }))
      }
      return
    }
    goTo(index)
  }
  const selectFragment = (index: number, fragmentStep: number) => {
    if (!deck || index < 0 || index >= deck.rects.length) return
    const rect = deck.rects[index]
    if (!rect) return
    if (index !== current) goTo(index)
    const key = keyAt(index)
    const prevCounts = fragments.get(key)
    const total = Math.max(prevCounts?.total ?? 0, rect.fragments?.length ?? 0, fragmentStep)
    const clamped = Math.max(0, Math.min(fragmentStep, total))
    postFragmentGoto(shapeId, rect, clamped)
    setFragments(previous => new Map(previous).set(key, { current: clamped, total }))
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
  // Keyboard and presenter clicker, on this window and inside the deck's own
  // document (useDeckKeys): a tap on the slide focuses the frame, and the deck
  // runs with Reveal's keyboard off once this navigator claims it. `deck` is
  // replaced on every extent, which is once per frame load.
  useDeckKeys({ advance, retreat }, () => deck ? shapeId : null, deck)

  if (!deck) return null
  const outlineSlides = buildDeckOutlineSlides(
    deck.rects.length,
    deck.rects,
    index => fragments.get(keyAt(index))?.total ?? 0,
  )
  const currentRect = deck.rects[current]
  const currentFragment = fragments.get(keyAt(current))
    ?? (currentRect?.fragments?.length ? { current: 0, total: currentRect.fragments.length } : null)
  return <div className="slides-navigator" style={deckNavContainerStyle}>
    <DeckNavControls
      currentSlide={current}
      totalSlides={deck.rects.length}
      fragment={currentFragment}
      slides={outlineSlides}
      onPrevSlide={() => goTo(current - 1)}
      onNextSlide={() => goTo(current + 1)}
      onAdvance={advance}
      onPrevFragment={() => step(current, 'prev')}
      onSelectSlide={selectSlide}
      onSelectFragment={selectFragment}
    />
  </div>
}
