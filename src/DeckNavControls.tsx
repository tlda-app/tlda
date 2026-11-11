import type { CSSProperties, ReactNode } from 'react'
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
  const hasNextFragment = !!fragment && fragment.current < fragment.total
  const hasPrevFragment = !!fragment && fragment.current > 0
  const hasFragments = !!fragment && fragment.total > 0
  const isFirst = currentSlide === 0
  const isLastSlide = currentSlide === totalSlides - 1
  const advanceDisabled = isLastSlide && !hasNextFragment
  return <>
    <button
      className="slides-nav-button slides-nav-button--prev"
      style={{ ...(isFirst ? disabledBtnStyle : btnStyle), left: 'max(72px, calc(env(safe-area-inset-left) + 72px))' }}
      onClick={onPrevSlide}
      {...swallow}
      disabled={isFirst}
      aria-label="Previous slide"
    >
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <g transform="rotate(180 12 12)">
          <polyline points="7 6 13 12 7 18" />
          <line x1="17" y1="6" x2="17" y2="18" />
        </g>
      </svg>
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
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="15 18 9 12 15 6" />
        </svg>
      </button>
      <span className="slides-fragment-counter" style={{ visibility: hasFragments ? 'visible' : 'hidden' }}>
        {hasFragments ? `${fragment.current} / ${fragment.total}` : '0 / 0'}
      </span>
      <button
        className="slides-nav-button slides-nav-button--next"
        style={{ ...(advanceDisabled ? disabledBtnStyle : btnStyle), ...inCluster }}
        onClick={onAdvance}
        {...swallow}
        disabled={advanceDisabled}
        aria-label="Advance"
      >
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="9 6 15 12 9 18" />
        </svg>
      </button>
      <button
        className="slides-nav-button slides-nav-button--next-slide"
        style={{ ...(isLastSlide ? disabledBtnStyle : btnStyle), ...inCluster, ...edgeButton, visibility: hasFragments ? 'visible' : 'hidden' }}
        onClick={onNextSlide}
        {...swallow}
        disabled={isLastSlide || !hasFragments}
        aria-label="Next slide"
      >
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="7 6 13 12 7 18" />
          <line x1="17" y1="6" x2="17" y2="18" />
        </svg>
      </button>
    </div>
    <style>{DECK_NAV_CSS}</style>
  </>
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
