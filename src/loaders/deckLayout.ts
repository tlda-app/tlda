/**
 * Where a deck's slides sit on the canvas.
 *
 * Skip, 2026-09-01, working it out from the interface rather than the code:
 *
 *   "I guess it's they're not spatially laid out. That's a good point. The
 *    controls are semantic ... time to fix fucking reveal's layout bullshit.
 *    And we can do it"
 *
 * In reveal, `h`/`v` are navigation structure — addresses — and only the current
 * slide has a box. Nothing is spatially anywhere. So there is no reveal layout
 * to inherit or fight:
 *
 *   reveal  gives  existence + address  (h, v, f)
 *   tlda    gives  position
 *
 * This module is the whole of "position", and it is deliberately pure: it takes
 * addresses and returns rectangles. It runs on the client, and the rectangles
 * are POSTED to the deck's bridge, which only applies numbers. That keeps one
 * implementation of the rule rather than one on each side of the iframe, and it
 * means changing the layout does not touch the injector.
 *
 * The gap is a fraction of a slide rather than a constant, because what it
 * separates is slides — the same reasoning the old per-slide loader used, from
 * Skip: "maybe the slides should be half a slide. Apart."
 */

import type { SvgDocument } from './types'
import { DEFAULT_DECK_GAP, deckColumnStride } from '../../shared/deck-strip.mjs'

export type DeckLayoutMode = 'horizontal' | 'vertical'

export interface DeckFragmentStep {
  step: number
  title: string | null
}

export interface DeckSlide {
  index: number
  indexh: number
  indexv: number
  title?: string
  isSection?: boolean
  fragments?: DeckFragmentStep[]
  fragmentSteps?: number
  id?: string
  sourceLine?: number
  /** Generated title slides use document metadata rather than a source heading. */
  sourceKind?: 'title-metadata'
  /** Testing writing view only: room above this slide for its exact walkthrough. */
  walkthroughHeight?: number
  /**
   * Measured content height in authored px, posted by the bridge once the
   * slide has settled (fonts, figures). Absent until then. The layout never
   * shrinks below the authored height: a fitting slide keeps byte-identical
   * geometry, and only overflowing slides grow.
   */
  measuredHeight?: number
  /**
   * Measured content width in authored px, posted by the bridge when content
   * (such as wide display math) extends past the authored slide width. Slide
   * rects and column stride stay at the authored width so prose never reflows
   * and the camera never zooms out; only stripWidth widens to prevent the
   * transparent iframe container from clipping the right edge.
   */
  measuredWidth?: number
}

export interface DeckLayoutOptions {
  /** Authored slide size, from the deck's own Reveal.initialize({width, height}). */
  width: number
  height: number
  /**
   * Skip: "I'm happy to have fucking slide layout be, like, configurable, like,
   * as an attribute of the deck." Horizontal is the default, not the only one.
   */
  mode?: DeckLayoutMode
  /** Gap between neighbours, as a fraction of a slide. */
  gap?: number
}

export interface DeckSlideRect {
  index: number
  indexh: number
  indexv: number
  x: number
  y: number
  width: number
  height: number
  title?: string
  isSection?: boolean
  fragments?: DeckFragmentStep[]
}

export interface DeckLayout {
  rects: DeckSlideRect[]
  stripWidth: number
  stripHeight: number
  /** The deck's authored slide height, which a grown rect's height exceeds. */
  slideHeight?: number
}

export { DEFAULT_DECK_GAP }

/** The writing view changes placement only; ordinary deck URLs keep preview geometry. */
export function deckArrangementOptions(url: string): Pick<DeckLayoutOptions, 'mode' | 'gap'> {
  const query = new URLSearchParams(url.split('?')[1]?.split('#')[0] || '')
  return query.get('_tldaWriting') === '1' ? { mode: 'vertical', gap: 1 } : {}
}

/**
 * Breathing room between slide content and its frame, in authored px.
 *
 * Each slide's frame is drawn by the PARENT as canvas overlay divs
 * (HtmlPageShape), outset from the slide rect by this much. It cannot be an
 * outline inside the deck: the iframe viewport is exactly strip-sized, so an
 * outline on .scroll-page falls outside the viewport and clips on every
 * outer edge — measured, only the interior verticals landing in the slide
 * gaps survived. Drawing it outside keeps every slide's canvas coordinates
 * byte-identical, so annotations, highlights, and source mapping stay
 * aligned with nothing to remap.
 */
export const DECK_FRAME_OUTSET = 12

/**
 * Lay a deck's addresses out in the plane.
 *
 * `horizontal` is Skip's rule: horizontals across, verticals down under their
 * own column. It is the deck's own structure made spatial — a column per `h`,
 * and a slide per `v` beneath it — so a deck with no verticals is one row and
 * needs no special case.
 */
export function deckLayout(slides: DeckSlide[], options: DeckLayoutOptions): DeckLayout {
  const { width, height, mode = 'horizontal', gap = DEFAULT_DECK_GAP } = options
  const colStride = deckColumnStride(width, gap)
  // A slide's box is as tall as its content. tlda is an infinite canvas:
  // "content exceeds the slide box" must not be a failure state, so an
  // overflowing slide grows its own rect instead of being cropped by it
  // (measured: 9 of 21 slides over 1000px on one deck, worst 2000). Widths
  // stay authored -- only heights vary, so nothing reflows sideways.
  const heights = slides.map(slide =>
    slide.measuredHeight !== undefined &&
    Number.isFinite(slide.measuredHeight) &&
    slide.measuredHeight > height
      ? slide.measuredHeight
      : height,
  )
  const widths = slides.map(slide =>
    slide.measuredWidth !== undefined &&
    Number.isFinite(slide.measuredWidth) &&
    slide.measuredWidth > width
      ? slide.measuredWidth
      : width,
  )

  // ONE LINE, in reading order. Not a grid.
  //
  // Laying verticals DOWN made the deck a plane -- measured on his deck,
  // 7095 x 31000 -- and a plane is what let the camera come to rest between
  // slide boundaries, so a slide clipped vertically. Skip, on his own tab:
  // slides must not clip, and that is why the layout has to be horizontal.
  //
  // A single row cannot clip vertically: there is only ever one slide on the
  // vertical axis, so any camera that fits a slide's height fits every slide.
  // The deck's `v` addresses still exist and still travel in the rect -- they
  // are how up/down navigation works -- they just do not consume a second
  // spatial axis.
  // Vertical stacks accumulate: with per-slide heights a shared stride would
  // overlap a tall slide into its neighbour. Horizontal keeps y = 0 -- the
  // single row cannot clip vertically, and that invariant is unchanged.
  let stacked = 0
  const rects = slides.map((slide, i) => {
    const slideHeight = heights[i]
    const along = mode === 'horizontal' ? i * colStride : 0
    const down = mode === 'horizontal' ? 0 : stacked
    const nextWalkthrough = slides[i + 1]?.walkthroughHeight || 0
    stacked += slideHeight + (nextWalkthrough > 0 ? Math.max(height * gap, nextWalkthrough + 48) : height * gap)
    return {
      index: slide.index,
      indexh: slide.indexh,
      indexv: slide.indexv,
      x: along,
      y: down,
      width,
      height: slideHeight,
      ...(slide.title !== undefined ? { title: slide.title } : {}),
      ...(slide.isSection !== undefined ? { isSection: slide.isSection } : {}),
      ...(slide.fragments !== undefined ? { fragments: slide.fragments } : {}),
    }
  })

  // The extent is the slides' own, not a count: a deck whose columns are uneven
  // has no rectangular grid, and asking max() of what is actually there avoids
  // inventing empty space under the short columns.
  const right = rects.reduce((max, r, i) => Math.max(max, r.x + Math.max(r.width, widths[i])), width)
  const bottom = rects.reduce((max, r) => Math.max(max, r.y + r.height), height)

  return { rects, stripWidth: right, stripHeight: bottom, slideHeight: height }
}

/**
 * A slide as the deck bridge reports it: address plus content height once
 * measured. The layout reads `measuredHeight`, so this is the translation.
 */
export interface DeckExtentSlide {
  index: number
  indexh: number
  indexv: number
  id?: string
  title?: string
  isSection?: boolean
  fragments?: DeckFragmentStep[]
  sourceLine?: number
  walkthroughHeight?: number
  contentHeight?: number
  contentWidth?: number
}

/**
 * Bridge extent slides as layout input. Shared by the shape (frame rects +
 * strip geometry) and the navigator (camera fit) so both fit the same
 * rectangles; two inline copies of this mapping would drift into fitting
 * different boxes.
 */
export function withMeasuredHeights(slides: DeckExtentSlide[]): DeckSlide[] {
  return slides.map(slide => ({
    ...slide,
    ...(typeof slide.contentHeight === 'number' ? { measuredHeight: slide.contentHeight } : {}),
    ...(typeof slide.contentWidth === 'number' ? { measuredWidth: slide.contentWidth } : {}),
  }))
}

/**
 * The zoom that fits a slide box in a viewport, with frame breathing room.
 * Width and height both bind: width-only fitting clips decks whose authored
 * aspect is taller than the browser. Never above 1 -- a small slide is shown
 * at authored size, not blown up.
 */
export function fitZoomForBox(
  viewport: { width: number; height: number },
  box: { width: number; height: number },
  pad: number,
): number {
  return Math.min(1, viewport.width / (box.width + pad * 2), viewport.height / (box.height + pad * 2))
}

/**
 * The camera that shows a slide. The zoom comes from the slide's authored
 * box, never from its measured height: a slide is not rescaled because its
 * content grew (Skip, 2026-11-11: slides have unbounded height and nothing
 * resizes to fit). A slide that fits its authored box is centred, as before;
 * a grown one is placed with its top at the top of the view and runs on
 * below it, for the reader to scroll down, as Classroom presents it.
 *
 * This used to fit the grown box, so every line added to a slide, and every
 * figure that finished loading on it, zoomed the whole slide out on screen.
 * Without an authored height (a document laid out before this field existed)
 * the box is its own authored size.
 */
export function slideCamera(
  viewport: { width: number; height: number },
  box: { x: number; y: number; width: number; height: number },
  authoredHeight: number | undefined,
  pad: number,
): { x: number; y: number; z: number } {
  const authored = authoredHeight !== undefined && authoredHeight > 0 ? Math.min(box.height, authoredHeight) : box.height
  const z = fitZoomForBox(viewport, { width: box.width, height: authored }, pad)
  return {
    x: -box.x + (viewport.width / z - box.width) / 2,
    y: box.height > authored ? -box.y + pad : -box.y + (viewport.height / z - box.height) / 2,
    z,
  }
}

/**
 * The document laid out on the slide list the DECK reported, which is the one
 * source of slide rects. Same object back before the deck has reported, so
 * callers use it unconditionally and the parsed layout from the build seeds
 * the geometry until then.
 *
 * No length gate. The reported list is `.scroll-page` enumerated in the frame
 * (html-injector `reportDeckExtent`), and the injector positions page `p` with
 * the rect whose index is `p` -- so those rects ARE where the slides physically
 * are. The parsed list from `slides-parser` is a prediction of that list made
 * from the built HTML, and when the two disagree the prediction is the wrong
 * one. Returning the parsed document on a mismatch, which this used to do,
 * silently fitted authored heights against boxes laid out somewhere else:
 * measured on nsw-identification-nov03 on 2026-11-05, 31 parsed against 32
 * reported, the camera flew to parsed rect i while reported page i sat a page
 * to the right, and every tall slide was cut off at the authored height.
 * Callers report the disagreement instead of absorbing it.
 *
 * What an index MEANS after this call: a position in the deck's reported
 * list. The two lists are not merged and nothing is aligned between them, so
 * the two ways their lengths can differ have one answer each.
 *
 * - Reported longer than parsed (the hidden-include case): every reported
 *   page gets a rect and the extra slides become reachable, because the
 *   navigator's total is this array's length. Anything still keyed by the
 *   parsed list -- slide titles, the per-slide depth control -- finds no
 *   entry for the extra positions and shows its own empty state; it does not
 *   silently borrow a neighbour's.
 * - Reported shorter than parsed: the positions past the end simply do not
 *   exist. The navigator clamps its current index into this array's range
 *   when the extent arrives, rather than leaving a selected index that every
 *   box lookup answers `undefined` for.
 *
 * Both are reported to the viewer by the caller. Neither is absorbed here:
 * this function swaps the array and nothing else, so there is no place in it
 * for a length to be quietly reconciled.
 */
export function documentForFit(document: SvgDocument, reportedRects: DeckSlideRect[] | null): SvgDocument {
  if (!reportedRects || !document.deckLayout) return document
  return { ...document, deckLayout: { ...document.deckLayout, rects: reportedRects } }
}
