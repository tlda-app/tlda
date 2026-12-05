/**
 * The navigator's half of the deck protocol, shared by testing's
 * SlidesNavigator and Classroom's ClassroomDeckNavigator.
 *
 * A deck frame carries the slides bridge; a navigator steers it with
 * `tlda-slide-goto` and `tlda-fragment-*` messages, keeps the reader's place in
 * session storage, and takes the presenter's keys on the page and inside the
 * deck's own document. Both navigators did each of these on their own and had
 * already drifted once, so each is defined here once.
 *
 * Classroom loads none of the writing app's services, so nothing here may
 * import fleet layout, sync or viewer roles.
 */
import { useEffect, useRef } from 'react'
import { slideIframe } from './deckNavHandshake'
import type { DeckFragmentStep } from './loaders/deckLayout'

/** A slide's reveal address. */
export type DeckAddress = { indexh?: number; indexv?: number }

export interface DeckOutlineSlide {
  index: number
  title: string
  isSection: boolean
  fragments: DeckFragmentStep[]
}

export interface DeckOutlineSlideInput {
  index?: number
  indexh?: number
  indexv?: number
  title?: string
  isSection?: boolean
  fragments?: ReadonlyArray<DeckFragmentStep>
  fragmentSteps?: number
}

/**
 * Build the flat deck outline list for the clicker's scrollable outline wheel.
 * Combines `tlda-deck-extent` metadata (`title`, `isSection`, `fragments`) with
 * fallback slide titles and known `fragmentState` step counts.
 */
export function buildDeckOutlineSlides(
  totalSlides: number,
  slides: ReadonlyArray<DeckOutlineSlideInput | undefined>,
  fragmentTotalAt?: (index: number) => number,
): DeckOutlineSlide[] {
  const count = Math.max(0, totalSlides)
  const result: DeckOutlineSlide[] = []
  for (let i = 0; i < count; i++) {
    const source = slides[i]
    const rawTitle = typeof source?.title === 'string' ? source.title.trim() : ''
    const title = rawTitle || `Slide ${i + 1}`
    const isSection = i > 0 && Boolean(source?.isSection)
    const explicit = Array.isArray(source?.fragments) ? source.fragments : []
    const fallbackTotal = Math.max(
      explicit.length,
      typeof source?.fragmentSteps === 'number' && Number.isFinite(source.fragmentSteps) ? source.fragmentSteps : 0,
      fragmentTotalAt ? (fragmentTotalAt(i) || 0) : 0,
    )
    const fragments: DeckFragmentStep[] = []
    for (let step = 1; step <= fallbackTotal; step++) {
      const match = explicit.find(f => f && f.step === step) ?? explicit[step - 1]
      const cleanTitle = typeof match?.title === 'string' && match.title.trim().length > 0 ? match.title.trim() : null
      fragments.push({ step, title: cleanTitle })
    }
    result.push({ index: i, title, isSection, fragments })
  }
  return result
}

export function readStoredSlide(key: string): string | null {
  try {
    return window.sessionStorage.getItem(key)
  } catch {
    return null
  }
}

export function storeSlide(key: string, index: number): void {
  try {
    window.sessionStorage.setItem(key, String(index))
  } catch {
    // Private mode etc: resume is a convenience, never a requirement.
  }
}

/** Put the deck's own reveal address on a slide. */
export function postSlideGoto(shapeId: string, at: DeckAddress): void {
  slideIframe(shapeId)?.contentWindow?.postMessage(
    { type: 'tlda-slide-goto', indexh: at.indexh, indexv: at.indexv ?? 0 }, '*',
  )
}

/**
 * Step one fragment on a slide.
 *
 * The address travels with the command. In a deck strip reveal derives its
 * active page from scroll position, which is structurally 0 because nothing
 * scrolls, so `getCurrentSlide()` reverts to the first slide after any layout
 * pass. A command that means "this slide's next fragment" therefore has to say
 * which slide it means; the deck cannot be relied on to still know.
 */
export function postFragmentStep(shapeId: string, direction: 'next' | 'prev', at?: DeckAddress): boolean {
  const target = slideIframe(shapeId)?.contentWindow
  if (!target) return false
  target.postMessage({
    type: direction === 'next' ? 'tlda-fragment-next' : 'tlda-fragment-prev',
    indexh: at?.indexh,
    indexv: at?.indexv ?? 0,
  }, '*')
  return true
}

/** Show exactly `current` fragments on a slide. Absolute, so repeating it is harmless. */
export function postFragmentGoto(shapeId: string, at: DeckAddress, current: number): void {
  slideIframe(shapeId)?.contentWindow?.postMessage(
    { type: 'tlda-fragment-goto', indexh: at.indexh, indexv: at.indexv ?? 0, current }, '*',
  )
}

export type DeckKeys = {
  advance: () => void
  retreat: () => void
  /** Up/Down within a vertical column; return false to leave the key alone. */
  column?: (step: 1 | -1) => boolean
  /** A step cue's own place: its slide at that fragment step. */
  cue?: (at: DeckAddress, step: number) => void
}

/**
 * The presenter's keys: Right, Space and PageDown advance; Left and PageUp
 * retreat; Up and Down move within a column when the navigator has columns.
 *
 * Listened for on this window and also inside the deck, because a click on the
 * slide focuses the iframe and key events then go to its document instead of
 * this one. Measured: with ambient focus ArrowRight steps (0/7) -> (1/7); after
 * a click on the canvas, focus reads IFRAME and the same key does nothing,
 * while the buttons keep working because a click is routed by hit-testing
 * rather than focus. The deck itself runs with Reveal keyboard:false once a
 * navigator claims it, so nothing there handles the key either.
 *
 * The deck is same-origin, so this is the same handler on a second document
 * rather than a forwarding protocol. A cross-origin frame has no document to
 * listen on and the window listener still serves.
 *
 * `deckShapeId` names the frame whose document is listened to; it is read
 * when the listeners attach, so it may read refs. `frame` must change whenever
 * that answer may change or that frame loads: a reloaded frame carries a NEW
 * document, and a listener on the old one is attached to nothing. The deck's
 * extent is emitted once per frame load, so a value that changes with each
 * extent re-attaches exactly when needed. `deckShapeId` answering `null`
 * listens to nothing.
 *
 * Inline step cues go to their own place through the navigator (`cue`), or
 * take the Advance action when they have none. Capture their click before the
 * standalone cue listener moves Reveal itself: native scroll navigation cannot
 * move the app's fixed strip or maintain its camera and slide state.
 */
export function useDeckKeys(keys: DeckKeys, deckShapeId: () => string | null, frame: unknown): void {
  const current = useRef({ keys, deckShapeId })
  useEffect(() => { current.current = { keys, deckShapeId } })
  useEffect(() => {
    const shapeId = current.current.deckShapeId()
    if (shapeId === null) return
    const handler = (event: KeyboardEvent) => {
      if ((event.target as HTMLElement | null)?.closest?.('input, textarea, select, [contenteditable="true"], .cm-editor')) return
      if (event.key === 'ArrowRight' || event.key === ' ' || event.key === 'PageDown') {
        event.preventDefault()
        current.current.keys.advance()
      } else if (event.key === 'ArrowLeft' || event.key === 'PageUp') {
        event.preventDefault()
        current.current.keys.retreat()
      } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && current.current.keys.column) {
        if (current.current.keys.column(event.key === 'ArrowDown' ? 1 : -1)) event.preventDefault()
      }
    }
    let deckDocument: Document | null = null
    try { deckDocument = slideIframe(shapeId)?.contentDocument ?? null } catch { deckDocument = null }
    const cueClick = (event: MouseEvent) => {
      // A cue's label, off the slide to the right, stands for its cue.
      const hit = (event.target as Element | null)?.closest?.('.step-cue, .step-cue-margin-label') as (Element & { __tldaCue?: Element }) | null
      const cue = hit?.__tldaCue ?? hit
      if (!cue || cue.getAttribute('data-cue-satisfied') === 'true') return
      event.preventDefault()
      event.stopPropagation()
      // Where the cue goes now, asked of the deck's own cue runtime at the
      // moment of the click (a cycling cue's next step depends on the steps
      // shown); its stamped place when the page predates that. A cue with
      // none -- no fragments on its slide -- still means the next step.
      type CueTarget = { indexh: number | null; indexv: number; step: number }
      const view = cue.ownerDocument?.defaultView as (Window & { __tldaStepCueTarget?: (cue: Element) => CueTarget | null }) | null
      const live = view?.__tldaStepCueTarget?.(cue)
      const indexh = live ? live.indexh : cue.hasAttribute('data-cue-indexh') ? Number(cue.getAttribute('data-cue-indexh')) : null
      const step = live ? live.step : cue.hasAttribute('data-cue-step') ? Number(cue.getAttribute('data-cue-step')) : NaN
      const indexv = live ? live.indexv : Number(cue.getAttribute('data-cue-indexv')) || 0
      const { keys } = current.current
      if (keys.cue && indexh !== null && Number.isInteger(indexh) && Number.isInteger(step) && step >= 0) {
        keys.cue({ indexh, indexv }, step)
      } else {
        keys.advance()
      }
    }
    window.addEventListener('keydown', handler)
    deckDocument?.addEventListener('keydown', handler)
    deckDocument?.addEventListener('click', cueClick, true)
    return () => {
      window.removeEventListener('keydown', handler)
      deckDocument?.removeEventListener('keydown', handler)
      deckDocument?.removeEventListener('click', cueClick, true)
    }
  }, [frame])
}
