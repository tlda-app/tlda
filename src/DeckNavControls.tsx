import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { stopEventPropagation } from 'tldraw'

/**
 * The deck clicker: previous slide, slide counter, previous fragment, advance
 * (fragments first) and next slide. One component for every surface a deck is
 * presented on -- testing's navigator and the Classroom front end -- so the
 * presenter finds the same controls in the same places on both.
 *
 * Presentational only. The caller owns the deck state and what each press does.
 * The variables carry fallbacks because the Classroom entry does not load the
 * writing app's stylesheet that defines them.
 */
const btnStyle: CSSProperties = {
  width: 48,
  height: 72,
  borderRadius: 999,
  border: 'none',
  background: 'transparent',
  boxShadow: 'none',
  cursor: 'pointer',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  fontSize: 20,
  color: 'var(--tl-color-text)',
  transition: 'background 0.15s, opacity 0.15s',
  WebkitTapHighlightColor: 'transparent',
  pointerEvents: 'auto',
  position: 'fixed',
  top: '50%',
  transform: 'translateY(-50%)',
  opacity: 0.14,
}

const disabledBtnStyle: CSSProperties = {
  ...btnStyle,
  opacity: 0.1,
  cursor: 'default',
}

/** A button laid out by the forward cluster's row rather than placed on its own. */
const inCluster: CSSProperties = { position: 'static', top: 'auto', transform: 'none' }
/** >|: glyph close beside >, hit zone running to the screen edge. */
const edgeButton: CSSProperties = {
  width: 'auto', justifyContent: 'flex-start', paddingLeft: 0,
  paddingRight: 'max(12px, calc(env(safe-area-inset-right) + 12px))',
}

// Buttons stop pointer/touch propagation (the chrome convention --
// RecognizeButton, DocumentPanel buttons): tldraw does not ignore button
// targets, so without this an arrow tap under the pen tool would start a
// pen mark. The container itself is pointer-events none.
const swallow = {
  onPointerDown: stopEventPropagation,
  onPointerUp: stopEventPropagation,
  onTouchStart: stopEventPropagation,
  onTouchEnd: stopEventPropagation,
}

/** The clicker's glyphs, shared by the deck clicker, the pen wheel's holes and
 * the ghost set it leaves behind. */
export function SlideJumpGlyph({ previous = false, size = 24 }: { previous?: boolean; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <g transform={previous ? 'rotate(180 12 12)' : undefined}>
      <polyline points="7 6 13 12 7 18" />
      <line x1="17" y1="6" x2="17" y2="18" />
    </g>
  </svg>
}

export function ChevronGlyph({ previous = false, size = 24 }: { previous?: boolean; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <polyline points={previous ? '15 18 9 12 15 6' : '9 6 15 12 9 18'} />
  </svg>
}

/** Which controls show and which are disabled: one rule for the deck clicker
 * and its ghost set. */
function clickerState(currentSlide: number, totalSlides: number, fragment: { current: number; total: number } | null) {
  const hasNextFragment = !!fragment && fragment.current < fragment.total
  const isLastSlide = currentSlide === totalSlides - 1
  return {
    hasPrevFragment: !!fragment && fragment.current > 0,
    hasFragments: !!fragment && fragment.total > 0,
    isFirst: currentSlide === 0,
    isLastSlide,
    advanceDisabled: isLastSlide && !hasNextFragment,
  }
}

export function DeckNavControls({ currentSlide, totalSlides, fragment, onPrevSlide, onNextSlide, onAdvance, onPrevFragment, counterNote }: {
  currentSlide: number
  totalSlides: number
  fragment: { current: number; total: number } | null
  onPrevSlide: () => void
  onNextSlide: () => void
  onAdvance: () => void
  onPrevFragment: () => void
  /** Shown beside the slide counter, e.g. a slide-list disagreement. */
  counterNote?: ReactNode
}) {
  const { hasPrevFragment, hasFragments, isFirst, isLastSlide, advanceDisabled } = clickerState(currentSlide, totalSlides, fragment)
  return <>
    <button
      className="slides-nav-button slides-nav-button--prev"
      style={{ ...(isFirst ? disabledBtnStyle : btnStyle), left: 'max(72px, calc(env(safe-area-inset-left) + 72px))' }}
      onClick={onPrevSlide}
      {...swallow}
      disabled={isFirst}
      aria-label="Previous slide"
    >
      <SlideJumpGlyph previous />
    </button>
    <span className="slides-nav-counter">
      {currentSlide + 1} / {totalSlides}
      {counterNote}
    </span>
    {/* The forward cluster reads as one control, Skip's "< 3/4 > >|": the
        fragment count sits between its two arrows, and >| is close beside >.
        > keeps a full finger target; >| is rare, so it is narrow on the >
        side and its hit zone runs out to the screen edge instead. Slots are
        reserved, so > does not move between slides with and without
        fragments. */}
    <div className="slides-nav-cluster">
      <button
        className="slides-nav-button slides-nav-button--prev-fragment"
        style={{ ...btnStyle, ...inCluster, visibility: hasPrevFragment ? 'visible' : 'hidden' }}
        onClick={onPrevFragment}
        {...swallow}
        disabled={!hasPrevFragment}
        aria-label="Previous fragment"
      >
        <ChevronGlyph previous size={20} />
      </button>
      <span className="slides-fragment-counter" style={{ visibility: hasFragments ? 'visible' : 'hidden' }}>
        {fragment && hasFragments ? `${fragment.current} / ${fragment.total}` : '0 / 0'}
      </span>
      <button
        className="slides-nav-button slides-nav-button--next"
        style={{ ...(advanceDisabled ? disabledBtnStyle : btnStyle), ...inCluster }}
        onClick={onAdvance}
        {...swallow}
        disabled={advanceDisabled}
        aria-label="Advance"
      >
        <ChevronGlyph />
      </button>
      <button
        className="slides-nav-button slides-nav-button--next-slide"
        style={{ ...(isLastSlide ? disabledBtnStyle : btnStyle), ...inCluster, ...edgeButton, visibility: hasFragments ? 'visible' : 'hidden' }}
        onClick={onNextSlide}
        {...swallow}
        disabled={isLastSlide || !hasFragments}
        aria-label="Next slide"
      >
        <SlideJumpGlyph />
      </button>
    </div>
    <style>{DECK_NAV_CSS}</style>
  </>
}

export type GhostClickerAnchor = 'prev-slide' | 'prev-fragment' | 'advance' | 'next-slide'

/** The ghost set the pen wheel leaves at its lift point: the deck clicker's
 * complete set in its own left-to-right order, drawn and behaving as the deck
 * clicker does, with no background. The control named by `anchor` sits under
 * (`x`, `y`), measured from its reserved slot, so a repeat tap lands where the
 * pen already is. The caller owns the state and what each press does. */
export function GhostDeckClicker({ x, y, anchor, currentSlide, totalSlides, fragment, onPrevSlide, onNextSlide, onAdvance, onPrevFragment }: {
  x: number
  y: number
  anchor: GhostClickerAnchor
  currentSlide: number
  totalSlides: number
  fragment: { current: number; total: number } | null
  onPrevSlide: () => void
  onNextSlide: () => void
  onAdvance: () => void
  onPrevFragment: () => void
}) {
  const { hasPrevFragment, hasFragments, isFirst, isLastSlide, advanceDisabled } = clickerState(currentSlide, totalSlides, fragment)
  const row = useRef<HTMLDivElement>(null)
  const [offset, setOffset] = useState<{ x: number; y: number } | null>(null)
  useLayoutEffect(() => {
    const slot = row.current?.querySelector<HTMLElement>(`[data-ghost-anchor="${anchor}"]`)
    if (!row.current || !slot) return
    const next = { x: slot.offsetLeft + slot.offsetWidth / 2, y: row.current.offsetHeight / 2 }
    setOffset(prev => prev && prev.x === next.x && prev.y === next.y ? prev : next)
  })
  const ghostButton: CSSProperties = { ...btnStyle, ...inCluster }
  const ghostDisabled: CSSProperties = { ...disabledBtnStyle, ...inCluster }
  return <div ref={row} className="slides-nav-ghost" style={{
    position: 'fixed', left: x - (offset?.x ?? 0), top: y - (offset?.y ?? 0),
    display: 'flex', alignItems: 'center', pointerEvents: 'none',
    visibility: offset ? 'visible' : 'hidden',
  }}>
    <button className="slides-nav-button slides-nav-button--prev" data-ghost-anchor="prev-slide"
      style={isFirst ? ghostDisabled : ghostButton} onClick={onPrevSlide} {...swallow} disabled={isFirst} aria-label="Previous slide">
      <SlideJumpGlyph previous />
    </button>
    <button className="slides-nav-button slides-nav-button--prev-fragment" data-ghost-anchor="prev-fragment"
      style={{ ...ghostButton, visibility: hasPrevFragment ? 'visible' : 'hidden' }}
      onClick={onPrevFragment} {...swallow} disabled={!hasPrevFragment} aria-label="Previous fragment">
      <ChevronGlyph previous size={20} />
    </button>
    <span className="slides-fragment-counter" style={{ visibility: hasFragments ? 'visible' : 'hidden' }}>
      {fragment && hasFragments ? `${fragment.current} / ${fragment.total}` : '0 / 0'}
    </span>
    <button className="slides-nav-button slides-nav-button--next" data-ghost-anchor="advance"
      style={advanceDisabled ? ghostDisabled : ghostButton} onClick={onAdvance} {...swallow} disabled={advanceDisabled} aria-label="Advance">
      <ChevronGlyph />
    </button>
    <button className="slides-nav-button slides-nav-button--next-slide" data-ghost-anchor="next-slide"
      style={{ ...(isLastSlide ? ghostDisabled : ghostButton), visibility: hasFragments ? 'visible' : 'hidden' }}
      onClick={onNextSlide} {...swallow} disabled={isLastSlide || !hasFragments} aria-label="Next slide">
      <SlideJumpGlyph />
    </button>
  </div>
}

const DECK_NAV_CSS = `
  .slides-navigator button:active {
    background: transparent !important;
    opacity: 0.7 !important;
  }
  .slides-navigator button:hover {
    opacity: 0.6 !important;
  }
  /* Skip: "just text plz--no background. and place lower so it's under
     the voicehud---we no bg it should fit". #voice-hud is fixed at
     bottom: 20px and is 19px tall, so 3px clears it with the counter in
     the strip underneath. Same offset at every width -- the voice HUD it
     sits under has one too. */
  .slides-nav-counter {
    position: fixed;
    left: 50%;
    bottom: 3px;
    transform: translateX(-50%);
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--tl-color-text);
    pointer-events: none;
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    opacity: var(--ui-tone-dormant, 0.2);
  }
  .slides-nav-cluster {
    position: fixed;
    right: 0;
    top: 50%;
    transform: translateY(-50%);
    display: flex;
    align-items: center;
    pointer-events: none;
  }
  .slides-fragment-counter {
    white-space: nowrap;
    font-size: 10px;
    font-variant-numeric: tabular-nums;
    color: var(--tl-color-text);
    opacity: 0.14;
    pointer-events: none;
  }
  .tl-theme__dark .slides-navigator {
    color: #e0e0e0 !important;
  }
  .tl-theme__dark .slides-navigator button {
    color: #e0e0e0 !important;
    background: transparent !important;
  }
  .tl-theme__dark .slides-navigator button:active {
    background: transparent !important;
  }
  @media (max-width: 900px), (pointer: coarse) {
    .slides-nav-button {
      height: 84px !important;
    }
    .slides-nav-button:not(.slides-nav-button--next-slide) {
      width: 44px !important;
    }
  }
`
