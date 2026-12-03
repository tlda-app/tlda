import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { stopEventPropagation } from 'tldraw'
import { buildDeckOutlineSlides, type DeckOutlineSlideInput } from './deckProtocol'

/**
 * The deck clicker: previous slide, slide counter, previous fragment, advance
 * (fragments first), next slide, and the scrollable outline wheel under the
 * forward cluster. One component for every surface a deck is presented on --
 * testing's navigator and the Classroom front end -- so the presenter finds
 * the same controls in the same places on both.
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

// Buttons and the outline wheel stop pointer/touch/wheel propagation (the
// chrome convention -- RecognizeButton, DocumentPanel buttons): tldraw does not
// ignore button targets, so without this an arrow tap or wheel scroll under the
// pen tool would start a pen mark or pan the canvas.
const swallow = {
  onPointerDown: stopEventPropagation,
  onPointerUp: stopEventPropagation,
  onTouchStart: stopEventPropagation,
  onTouchEnd: stopEventPropagation,
}

const swallowWheel = {
  onPointerDown: stopEventPropagation,
  onPointerMove: stopEventPropagation,
  onPointerUp: stopEventPropagation,
  onTouchStart: stopEventPropagation,
  onTouchMove: stopEventPropagation,
  onTouchEnd: stopEventPropagation,
  onWheel: stopEventPropagation,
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

export interface SlideLintIndicator {
  severity: 'forbidden' | 'discouraged'
  color: string
  tooltip: string
}

export function DeckNavControls({
  currentSlide,
  totalSlides,
  fragment,
  slides,
  slideLintIndicators,
  onPrevSlide,
  onNextSlide,
  onAdvance,
  onPrevFragment,
  onSelectSlide,
  onSelectFragment,
  counterNote,
}: {
  currentSlide: number
  totalSlides: number
  fragment: { current: number; total: number } | null
  slides?: ReadonlyArray<DeckOutlineSlideInput | undefined>
  slideLintIndicators?: ReadonlyMap<number, SlideLintIndicator>
  onPrevSlide: () => void
  onNextSlide: () => void
  onAdvance: () => void
  onPrevFragment: () => void
  onSelectSlide?: (slideIndex: number) => void
  onSelectFragment?: (slideIndex: number, step: number) => void
  /** Shown beside the slide counter, e.g. a slide-list disagreement. */
  counterNote?: ReactNode
}) {
  const { hasPrevFragment, hasFragments, isFirst, isLastSlide, advanceDisabled } = clickerState(currentSlide, totalSlides, fragment)
  const outlineSlides = buildDeckOutlineSlides(
    totalSlides,
    slides ?? [],
    index => (index === currentSlide ? (fragment?.total ?? 0) : 0),
  )
  const wheelRef = useRef<HTMLDivElement>(null)
  const activeFragmentStep = fragment?.current ?? 0

  // Center the active outline row after paint rather than inside useLayoutEffect
  // so slide/fragment changes never force synchronous layout during React commit.
  useEffect(() => {
    const rafId = requestAnimationFrame(() => {
      const wheel = wheelRef.current
      if (!wheel) return
      const activeRow = wheel.querySelector<HTMLElement>('[data-active="true"]')
      if (!activeRow) return
      const nextTop = Math.max(0, activeRow.offsetTop - (wheel.clientHeight - activeRow.offsetHeight) / 2)
      if (Math.abs(wheel.scrollTop - nextTop) <= 1) return
      if (typeof wheel.scrollTo === 'function') {
        try {
          wheel.scrollTo({ top: nextTop, behavior: 'smooth' })
          return
        } catch {
          // Headless DOM fallback below.
        }
      }
      wheel.scrollTop = nextTop
    })
    return () => cancelAnimationFrame(rafId)
  }, [currentSlide, activeFragmentStep, totalSlides])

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
    {/* The forward cluster keeps <, >, and >| in stable slots so > does not
        move between slides with and without fragments. Beneath it sits the
        scrollable outline wheel with a thumb (›) on the active slide or
        fragment step. */}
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
      {outlineSlides.length > 0 && (
        <div
          ref={wheelRef}
          className="slides-outline-wheel"
          data-testid="slides-outline-wheel"
          role="navigation"
          aria-label="Slide outline"
          {...swallowWheel}
        >
          {outlineSlides.map(slide => {
            const isCurrent = slide.index === currentSlide
            const clampedStep = isCurrent
              ? Math.max(0, Math.min(activeFragmentStep, slide.fragments.length))
              : -1
            const slideActive = isCurrent && clampedStep === 0
            const lint = slideLintIndicators?.get(slide.index)
            return (
              <div key={slide.index} className="slides-outline-group" data-slide-group={slide.index}>
                {slide.isSection && slide.index > 0 && (
                  <div
                    className="slides-outline-section-bar"
                    role="separator"
                    data-section-slide={slide.index}
                  />
                )}
                <div className="slides-outline-slide-line">
                  <button
                    type="button"
                    className={`slides-outline-row slides-outline-row--slide${slideActive ? ' is-active' : ''}${isCurrent ? ' is-current-slide' : ''}${slide.isSection ? ' is-section' : ''}`}
                    data-outline-kind="slide"
                    data-slide-index={slide.index}
                    data-depth="0"
                    data-active={slideActive ? 'true' : 'false'}
                    data-section={slide.isSection ? 'true' : undefined}
                    aria-current={slideActive ? 'step' : isCurrent ? 'location' : undefined}
                    title={lint?.tooltip}
                    onClick={() => onSelectSlide?.(slide.index)}
                    {...swallow}
                  >
                    <span className="slides-outline-thumb" aria-hidden="true">{slideActive ? '›' : ''}</span>
                    <span className="slides-outline-label">{slide.title}</span>
                  </button>
                  {lint && (
                    <span
                      className="slides-outline-lint-dot"
                      data-outline-lint-dot={slide.index}
                      data-severity={lint.severity}
                      title={lint.tooltip}
                      aria-label={`Lint flag (${lint.severity}): ${lint.tooltip}`}
                      style={{ backgroundColor: lint.color }}
                      onClick={() => onSelectSlide?.(slide.index)}
                      {...swallow}
                    />
                  )}
                </div>
                {slide.fragments.map(frag => {
                  const fragActive = isCurrent && clampedStep === frag.step
                  const fragPast = isCurrent && clampedStep > frag.step
                  const fragLabel = frag.title || `step ${frag.step}`
                  return (
                    <button
                      type="button"
                      key={frag.step}
                      className={`slides-outline-row slides-outline-row--fragment${fragActive ? ' is-active' : ''}${fragPast ? ' is-past' : ''}`}
                      data-outline-kind="fragment"
                      data-slide-index={slide.index}
                      data-fragment-step={frag.step}
                      data-depth="1"
                      data-active={fragActive ? 'true' : 'false'}
                      aria-current={fragActive ? 'step' : undefined}
                      onClick={() => {
                        if (onSelectFragment) onSelectFragment(slide.index, frag.step)
                        else onSelectSlide?.(slide.index)
                      }}
                      {...swallow}
                    >
                      <span className="slides-outline-thumb" aria-hidden="true">{fragActive ? '›' : ''}</span>
                      <span className="slides-outline-label">{fragLabel}</span>
                    </button>
                  )
                })}
              </div>
            )
          })}
        </div>
      )}
    </div>
    <style>{DECK_NAV_CSS}</style>
  </>
}

/** The ghost set's enabled controls at rest. */
const GHOST_REST_OPACITY = 0.45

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
  // Stronger than the deck clicker's 0.14 rest tone: over slide text that was
  // close to invisible. Hover and press still lift it as on the deck clicker.
  const ghostButton: CSSProperties = { ...btnStyle, ...inCluster, opacity: GHOST_REST_OPACITY }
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
  .slides-navigator .slides-nav-button:active {
    background: transparent !important;
    opacity: 0.7 !important;
  }
  .slides-navigator .slides-nav-button:hover {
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
  .slides-outline-wheel {
    position: absolute;
    top: 100%;
    right: max(12px, calc(env(safe-area-inset-right) + 12px));
    margin-top: 2px;
    width: max-content;
    max-width: 168px;
    max-height: 108px;
    overflow-y: auto;
    overflow-x: hidden;
    scrollbar-width: none;
    -ms-overflow-style: none;
    pointer-events: auto;
    background: transparent;
    border: none;
    box-shadow: none;
    padding: 36px 0;
    box-sizing: border-box;
    mask-image: linear-gradient(to bottom, transparent, black 20%, black 80%, transparent);
    -webkit-mask-image: linear-gradient(to bottom, transparent, black 20%, black 80%, transparent);
    user-select: none;
    -webkit-user-select: none;
  }
  .slides-outline-wheel::-webkit-scrollbar {
    display: none;
  }
  .slides-outline-group {
    display: flex;
    flex-direction: column;
  }
  .slides-outline-slide-line {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
  }
  .slides-outline-slide-line > .slides-outline-row {
    width: auto;
    flex: 0 1 auto;
    min-width: 0;
  }
  .slides-outline-lint-dot {
    width: 6px;
    height: 6px;
    flex: 0 0 6px;
    border-radius: 999px;
    opacity: 0.78;
    cursor: pointer;
    pointer-events: auto;
    transition: opacity 0.14s ease, transform 0.14s ease;
  }
  .slides-outline-lint-dot:hover {
    opacity: 1;
    transform: scale(1.2);
  }
  .slides-outline-section-bar {
    height: 1px;
    margin: 4px 0 4px 10px;
    background: currentColor;
    opacity: 0.16;
    pointer-events: none;
  }
  .slides-outline-row {
    display: flex;
    align-items: center;
    width: 100%;
    margin: 0;
    padding: 1px 2px;
    border: none;
    background: transparent !important;
    box-shadow: none;
    color: var(--tl-color-text);
    font-family: inherit;
    font-size: 10.5px;
    line-height: 15px;
    text-align: left;
    white-space: nowrap;
    cursor: pointer;
    opacity: 0.14;
    transition: opacity 0.14s ease;
    pointer-events: auto;
    -webkit-tap-highlight-color: transparent;
  }
  .slides-outline-row.is-active {
    opacity: 0.28;
    font-weight: 500;
  }
  .slides-outline-wheel:hover .slides-outline-row {
    opacity: 0.26;
  }
  .slides-outline-wheel:hover .slides-outline-row.is-active {
    opacity: 0.52;
  }
  .slides-outline-row:hover {
    opacity: 0.72 !important;
  }
  .slides-outline-row:active {
    opacity: 0.85 !important;
  }
  .slides-outline-thumb {
    display: inline-block;
    width: 10px;
    flex: 0 0 10px;
    text-align: center;
    font-size: 11px;
    line-height: 1;
  }
  .slides-outline-label {
    display: inline-block;
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 148px;
  }
  .slides-outline-row--fragment .slides-outline-label {
    padding-left: 10px;
    font-size: 10px;
    max-width: 138px;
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
