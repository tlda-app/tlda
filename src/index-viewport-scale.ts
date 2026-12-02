// The index page's visual-viewport scale, recorded while the page is open.
//
// Skip, 2026-12-02 (chat#11032809): his phone got "stuck in some weird zoom
// state" on the index and he had to close the app. Nothing on the index page
// read the scale unless the chat was Maximized, so the logs could not say
// whether iOS had zoomed the page or our layout had changed. One row when the
// scale leaves 1 and one when it returns, each with the viewport's size and
// place; nothing while it stays either way.

export type ViewportScaleReading = {
  scale: number
  width: number
  height: number
  offsetTop: number
  offsetLeft: number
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

/** Calls `record` when the scale leaves 1 and when it returns; returns the detach. */
export function watchViewportScale(
  viewport: ViewportLike | null | undefined,
  record: (msg: string, reading: ViewportScaleReading) => void,
): () => void {
  if (!viewport) return () => {}
  let zoomed = Math.abs(viewport.scale - 1) > UNZOOMED
  if (zoomed) record('index page opened zoomed', readViewportScale(viewport)!)
  const check = () => {
    const now = Math.abs(viewport.scale - 1) > UNZOOMED
    if (now === zoomed) return
    zoomed = now
    record(now ? 'index page zoomed' : 'index page back to scale 1', readViewportScale(viewport)!)
  }
  viewport.addEventListener('resize', check)
  viewport.addEventListener('scroll', check)
  return () => {
    viewport.removeEventListener('resize', check)
    viewport.removeEventListener('scroll', check)
  }
}
