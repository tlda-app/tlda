// The index page's visual-viewport scale, recorded while the page is open.
//
// Skip, 2026-12-02 (chat#11032809): his phone got "stuck in some weird zoom
// state" on the index and he had to close the app. Nothing on the index page
// read the scale unless the chat was Maximized, so the logs could not say
// whether iOS had zoomed the page or our layout had changed. One row when the
// scale leaves 1 and one when it returns, each with the viewport's size and
// place; nothing while it stays either way.
//
// The same watch keeps the page at scroll 0. html, body and #root are
// overflow: hidden, so the window is never meant to scroll, but after a
// rotation or a Safari toolbar change Skip's phone was left at scrollY 50
// (visualViewport.offsetTop 50) with the keyboard closed. In that state the
// page hit-tests as scrolled while the screen shows it unscrolled, so every
// touch lands about 50px above what is drawn: the Maximized chat's Restore
// tap hit the filter button below it (index-chat-viewport rows, 2026-12-04).
// The keyboard is the one legitimate scroll: iOS scrolls to the focused field,
// so nothing is reset while an editable element has focus or the page is zoomed.

export type ViewportScaleReading = {
  scale: number
  width: number
  height: number
  offsetTop: number
  offsetLeft: number
}

type PageLike = {
  scrollY: number
  scrollTo(x: number, y: number): void
  document: { activeElement: Element | null }
}

type ViewportLike = Pick<VisualViewport, 'scale' | 'width' | 'height' | 'offsetTop' | 'offsetLeft' | 'addEventListener' | 'removeEventListener'>

// A pinch that settles a hair off 1 is still unzoomed.
const UNZOOMED = 0.01
const round = (value: number) => Math.round(value * 1000) / 1000

export function readViewportScale(viewport: ViewportLike | null | undefined): ViewportScaleReading | null {
  if (!viewport) return null
  return {
    scale: round(viewport.scale),
    width: round(viewport.width),
    height: round(viewport.height),
    offsetTop: round(viewport.offsetTop),
    offsetLeft: round(viewport.offsetLeft),
  }
}

function editableFocused(page: PageLike): boolean {
  const el = page.document.activeElement as (Element & { isContentEditable?: boolean }) | null
  return !!el && (el.isContentEditable === true || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))
}

/**
 * Calls `record` when the scale leaves 1 and when it returns, and returns an
 * unzoomed page with no focused field to scroll 0 (recording that too).
 * Returns the detach.
 */
export function watchViewportScale(
  viewport: ViewportLike | null | undefined,
  record: (msg: string, reading: ViewportScaleReading) => void,
  page: PageLike | undefined = typeof window === 'undefined' ? undefined : window,
): () => void {
  if (!viewport) return () => {}
  let zoomed = Math.abs(viewport.scale - 1) > UNZOOMED
  if (zoomed) record('index page opened zoomed', readViewportScale(viewport)!)
  const unscroll = () => {
    if (!page || zoomed || page.scrollY === 0 || editableFocused(page)) return
    record(`index page left scrolled to ${page.scrollY}; returned to 0`, readViewportScale(viewport)!)
    page.scrollTo(0, 0)
  }
  const check = () => {
    const now = Math.abs(viewport.scale - 1) > UNZOOMED
    if (now !== zoomed) {
      zoomed = now
      record(now ? 'index page zoomed' : 'index page back to scale 1', readViewportScale(viewport)!)
    }
    unscroll()
  }
  unscroll()
  viewport.addEventListener('resize', check)
  viewport.addEventListener('scroll', check)
  return () => {
    viewport.removeEventListener('resize', check)
    viewport.removeEventListener('scroll', check)
  }
}
