/**
 * Client-side deck linearizer — the reader export Skip accepted 2026-09-29.
 *
 * The normal deck URL with `?linearize=1` walks the deck in a hidden cloned
 * iframe (so the reader never sees slides flip), collects measured text plus
 * figure PNGs per fragment frame, and hands over one self-contained file.
 * No route, no cache, no server browser, no executor work, no deck chrome:
 * whoever opens the URL pays the compute on their own machine, one deck at
 * a time. Linearization is for writing agents; the file downloads for a
 * human opener and lands on `window.__tldaLinearizeResult` for an agent.
 *
 * It reuses the shipped iframe contracts rather than inventing any: the clone
 * loads in deck mode, announces `tlda-deck-extent` (readiness plus the slide
 * address list), steps through `tlda-slide-goto` / `tlda-fragment-next` /
 * `tlda-fragment-goto`, reports `tlda-fragment-state`, answers
 * `tlda-measure-rendered-lines` with settled line partitions, and answers
 * `tlda-serialize-figures` with in-frame PNG data. The parent never touches
 * the clone's DOM — the app and its decks are routinely cross-origin, so
 * every byte crosses by postMessage.
 *
 * webR cells are NOT waited on: text and static figures are in the DOM once
 * Reveal is ready, and an interactive cell can run for minutes. The export
 * captures outputs as rendered and says so in its header.
 *
 * Capture hold (MCP deck reading): `?linearize=1&captureHold=1` additionally
 * stashes each frame's metadata on `window.__tldaLinearizeFrames` and waits
 * for `window.__tldaLinearizeRelease` before stepping on, so a headless
 * invoker can natively screenshot each addressed slide in the clone. Same
 * states in the same order — the hold paces the walk, it never re-walks.
 * The clone is resized to the tallest slide so every state fits the viewport
 * whole; the invoker asserts the reported slide box is contained before
 * capturing, so a clipped state errors instead of shipping.
 */

/**
 * Walk identity for capture reuse. Bump on ANY change that can move a
 * captured pixel or frame boundary (walk order, settle, measure, figures,
 * hold protocol, clone sizing): a capture manifest records the version that
 * ran, and reuse refuses a manifest whose version differs. Review discipline,
 * enforced by reading the diff — there is no automated staleness check.
 */
export const WALK_VERSION = 25

/** State read synchronously with the PNG's DOM/geometry snapshot. */
export interface CopiedSlideState {
  slideId: string
  indexh: number
  indexv: number
  current: number
  total: number
}

export interface LinearLayoutRect {
  left: number
  right: number
  top: number
  bottom: number
}

export interface LinearPictureLayoutRect extends LinearLayoutRect {
  /** Bounds relative to the addressed slide, used to compare states. */
  x: number
  y: number
  width: number
  height: number
}

export interface LinearBlock {
  tag: string
  id: string | null
  text: string
  lines: string[]
  reflowLines?: number[]
}

/** Visible bounds of one rendered body-text range after title/graphic exclusions. */
export type LinearTextRect = LinearLayoutRect

export interface LinearPicture {
  tag: string
  id: string | null
  alt: string | null
  /** A figure/output box, or a standalone picture without figure semantics. */
  kind: 'figure' | 'picture'
  /** Stable document-order index for this figure box within the slide. */
  figureIndex: number | null
  /** Stable document-order index for this rendered image/svg/canvas element. */
  pictureIndex: number
  /** Same measured DOM element across states; different nodes are not replacements by position alone. */
  elementIdentity: number
  /** Visible bounds in the addressed slide frame, in clone viewport CSS px. */
  layoutRect?: LinearPictureLayoutRect | null
}

export interface LinearTextFragment {
  /** Reveal's shared fragment index; auto-indexed elements use a stable walk key. */
  index: string
  tag: string
  text: string
}

export interface LinearFigureFragmentText {
  index: string
  text: string
}

export interface LinearBoldText {
  tag: string
  text: string
  weight: number
}

export interface LinearFigure {
  kind: 'svg' | 'canvas' | 'img'
  png: string | null
  width: number
  height: number
  note: string | null
}

export interface LinearFrame {
  tabPane?: string
  tabLabel?: string
  slideIndex: number
  indexh: number
  indexv: number
  slideId: string
  frame: number
  totalFrames: number
  /** Time until this slide's matching fragment-reset reply, shared by its frames. */
  fragmentResetElapsedMs?: number
  blocks: LinearBlock[]
  warnings: string[]
  figures: LinearFigure[]
  pictures: LinearPicture[]
  visibleTextFragments: LinearTextFragment[]
  figureFragmentText: LinearFigureFragmentText[]
  boldText: LinearBoldText[]
  ruleEvidenceComplete: boolean
  /** Positive CSS px means visible content extends beyond the slide horizontally. */
  overflowXPx: number | null
  /** Addressed slide's box in clone-viewport CSS px at measure time, or null
   * when the bridge predates the field. A capture invoker clips to this box
   * and must refuse when it is not fully inside the viewport. */
  slideBox: {
    x: number; y: number; w: number; h: number
    /** Section rect dimensions in clone CSS px, before capture overflow expansion. */
    authoredWidth?: number
    authoredHeight?: number
    /** Unscaled section dimensions used by the bridge's expansion calculation. */
    offsetWidth?: number
    scrollWidth?: number
    offsetHeight?: number
    scrollHeight?: number
  } | null
  /** In-viewer rasterized PNG base64 when captureSlidePngs is enabled. */
  pngBase64?: string | null
  copiedState?: CopiedSlideState
  clip?: { x: number; y: number; width: number; height: number } | null
  ground?: string | null
  /** The canvas marks laid over this slide, as the bridge read them back. */
  marks?: unknown[] | null
  /** Source-stamped regions measured with this PNG, normalized to its full box. */
  sourceBoxes?: CaptureSourceBox[]
}

export interface CaptureSourceBox {
  file: string | null
  line: number
  endLine: number
  kind: string
  left: number
  top: number
  width: number
  height: number
}

export interface SlidePngOptions {
  viewportW?: number
  viewportH?: number
  dsf?: number
  /** Exact output width in pixels; authored layout is unchanged. */
  pixelWidth?: number
  sourceBoxes?: boolean
  ground?: string
}

/** Per-frame capture metadata stashed for a headless invoker (hold mode). */
export interface LinearizeCaptureFrame {
  tabPane?: string
  tabLabel?: string
  key: number
  /** Walk that enumerated this state (WALK_VERSION at run time). */
  walkVersion: number
  slideIndex: number
  indexh: number
  indexv: number
  slideId: string
  frame: number
  totalFrames: number
  fragmentResetElapsedMs?: number
  slideBox: LinearFrame['slideBox']
  cloneW: number
  cloneH: number
  /** Published only after capture release and the settled text remeasurement. */
  sample?: {
    blocks: LinearBlock[]
    warnings: string[]
    figureCount: number
    pictures: LinearPicture[]
    visibleTextFragments: LinearTextFragment[]
    figureFragmentText: LinearFigureFragmentText[]
    boldText: LinearBoldText[]
    ruleEvidenceComplete: boolean
    overflowXPx: number | null
  }
}

export interface LinearizeStage {
  stage: string
  slide: number
  frame: number
  startedAt: string
  elapsedMs: number
  state: 'running' | 'done' | 'error'
}

export interface LinearizeProgress {
  slide: number
  totalSlides: number
  frame: number
  totalFrames: number
}

/** A static deck slide selected for native capture, keyed to Reveal's address. */
export interface LinearizeCaptureSlideAddress {
  slideIndex: number
  indexh: number
  indexv: number
  id: string
}

interface ExtentSlide {
  index: number
  indexh: number
  indexv: number
  id: string
  contentHeight?: number
  contentWidth?: number
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function fail(message: string): never {
  throw new Error(`[linearize] ${message}`)
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string, signal?: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  let abort = () => {}
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`[linearize] timed out waiting for ${what}`)), ms)
    abort = () => reject(new Error('[linearize] cancelled'))
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  })
}

/**
 * The clone URL: the live deck's iframe src in deck mode AND scroll view.
 * Scroll view is not optional — Reveal only builds the .scroll-page wrappers
 * the extent enumerates when the URL carries view=scroll at initialize, so a
 * plain-slide-view clone never announces tlda-deck-extent and the export dies
 * at the 60s readiness timeout on every deck. Navigation still works: the
 * bridge's goto handler addresses scroll pages via setCurrentScrollPage, the
 * same live path the reader's own navigator drives. A distinct shape id keeps
 * the clone's reports out of the live navigator's fragment keys.
 */
export function linearizeCloneUrl(deckSrc: string, shapeId: string, captureHold = false): string {
  const url = new URL(deckSrc, window.location.href)
  url.searchParams.set('_tldaDeck', '1')
  url.searchParams.set('view', 'scroll')
  url.searchParams.set('_tldaShape', shapeId)
  if (captureHold) url.searchParams.set('_tldaCapture', '1')
  return url.toString()
}

function createHiddenClone(src: string): HTMLIFrameElement {
  const frame = document.createElement('iframe')
  // On-screen with real dimensions but fully transparent — and NOT offscreen,
  // and NOT visibility:hidden. Measured in the served topology: Chrome pauses
  // rAF for offscreen CROSS-origin iframes (0 frames vs 78 on-screen over 8s),
  // and the measure bridge gates its reply on rAF, so an offscreen clone never
  // answers. visibility:hidden is inherited into the clone document, which
  // would make the bridge skip every block. opacity:0 with pointer-events:none
  // is invisible and non-interactive while keeping frames, boxes, and styles.
  frame.style.position = 'fixed'
  frame.style.left = '0'
  frame.style.top = '0'
  frame.style.width = '1290px'
  frame.style.height = '1000px'
  frame.style.opacity = '0'
  frame.style.pointerEvents = 'none'
  frame.setAttribute('aria-hidden', 'true')
  frame.tabIndex = -1
  frame.src = src
  document.body.appendChild(frame)
  return frame
}

interface CloneDriver {
  frame: HTMLIFrameElement
  window: Window
  requestId: number
  nextMessage<T>(type: string, ms: number, accepts?: (data: T) => boolean): Promise<T>
  close(): void
}

function driveClone(frame: HTMLIFrameElement, signal?: AbortSignal): CloneDriver | null {
  // Only the window: the clone is often cross-origin (cross-origin asset
  // server is the shipped topology), so its document is unreadable by
  // design. Everything crosses by postMessage — navigation, measurement,
  // and figure PNGs alike.
  const win = frame.contentWindow
  if (!win) return null
  const driver: CloneDriver = {
    frame,
    window: win,
    requestId: 0,
    nextMessage<T>(type: string, ms: number, accepts?: (data: T) => boolean): Promise<T> {
      let cleanup = () => {}
      return withTimeout(new Promise<T>((resolve) => {
        const onMessage = (event: MessageEvent) => {
          if (event.source !== win) return
          if (event.data?.type !== type) return
          if (accepts && !accepts(event.data as T)) return
          window.removeEventListener('message', onMessage)
          resolve(event.data as T)
        }
        window.addEventListener('message', onMessage)
        cleanup = () => window.removeEventListener('message', onMessage)
      }), ms, `${type} from the linearize clone`, signal).finally(() => cleanup())
    },
    close() {
      frame.remove()
    },
  }
  return driver
}

function validLayoutRect(rect: LinearLayoutRect | null | undefined): rect is LinearLayoutRect {
  return !!rect && Number.isFinite(rect.top) && Number.isFinite(rect.bottom) && rect.bottom >= rect.top
}

/**
 * Pictures pass only when each picture box is above every measured body-text range.
 * The measurement excludes the slide title and text intrinsic to graphics.
 * The check deliberately uses vertical bounds alone: side-by-side or
 * overlapping pictures are not above all of the slide's text.
 */
export function pictureOrderWarnings(textRects: LinearTextRect[], pictures: LinearPicture[]): string[] {
  const textTops = textRects.filter(validLayoutRect).map(rect => rect.top)
  if (!textTops.length) return []

  return pictures.flatMap((picture, index) => {
    if (!validLayoutRect(picture.layoutRect)) return []
    if (!textTops.some(textTop => picture.layoutRect!.bottom > textTop)) return []
    return [`WARNING: Picture ${index + 1} is not above all text on this slide.`]
  })
}

export function hasCompleteRuleEvidence(measurement: {
  blocks?: LinearBlock[]
  visibleTextRects?: LinearTextRect[]
  pictures?: LinearPicture[]
  visibleTextFragments?: LinearTextFragment[]
  figureFragmentText?: LinearFigureFragmentText[]
  boldText?: LinearBoldText[]
  overflowXPx?: number
} | null | undefined): boolean {
  if (!measurement
    || !Array.isArray(measurement.blocks)
    || !Array.isArray(measurement.visibleTextRects)
    || !Array.isArray(measurement.pictures)
    || !Array.isArray(measurement.visibleTextFragments)
    || !Array.isArray(measurement.figureFragmentText)
    || !Array.isArray(measurement.boldText)
    || !Number.isFinite(measurement.overflowXPx)) return false
  return measurement.pictures.every(picture => picture && (
    Number.isInteger(picture.elementIdentity)
    && (picture.kind === 'figure' ? Number.isInteger(picture.figureIndex)
      : picture.kind === 'picture' && Number.isInteger(picture.pictureIndex))
  ))
}

async function measureFrame(driver: CloneDriver, includeDiagnostics = true): Promise<{
  blocks: LinearBlock[]
  warnings: string[]
  pictures: LinearPicture[]
  visibleTextFragments: LinearTextFragment[]
  figureFragmentText: LinearFigureFragmentText[]
  boldText: LinearBoldText[]
  ruleEvidenceComplete: boolean
  overflowXPx: number | null
}> {
  const requestId = `linearize-${++driver.requestId}`
  const answer = driver.nextMessage<{
    requestId?: string | null
    measurement?: {
      blocks?: LinearBlock[]
      visibleTextRects?: LinearTextRect[]
      pictures?: LinearPicture[]
      visibleTextFragments?: LinearTextFragment[]
      figureFragmentText?: LinearFigureFragmentText[]
      boldText?: LinearBoldText[]
      overflowXPx?: number
    } | null
  }>(
    'tlda-rendered-lines', 15_000,
  )
  driver.window.postMessage({ type: 'tlda-measure-rendered-lines', requestId, includePictureLayout: true,
    ...(includeDiagnostics ? {} : { includeDiagnostics: false }) }, '*')
  const data = await answer
  if (data.requestId !== requestId) fail(`measure roundtrip mismatch (want ${requestId})`)
  const blocks = Array.isArray(data.measurement?.blocks) ? data.measurement.blocks : []
  const textRects = Array.isArray(data.measurement?.visibleTextRects) ? data.measurement.visibleTextRects : []
  const pictures = Array.isArray(data.measurement?.pictures) ? data.measurement.pictures : []
  return {
    blocks,
    warnings: pictureOrderWarnings(textRects, pictures),
    pictures,
    visibleTextFragments: Array.isArray(data.measurement?.visibleTextFragments) ? data.measurement.visibleTextFragments : [],
    figureFragmentText: Array.isArray(data.measurement?.figureFragmentText) ? data.measurement.figureFragmentText : [],
    boldText: Array.isArray(data.measurement?.boldText) ? data.measurement.boldText : [],
    ruleEvidenceComplete: hasCompleteRuleEvidence(data.measurement),
    overflowXPx: Number.isFinite(data.measurement?.overflowXPx) ? Number(data.measurement?.overflowXPx) : null,
  }
}

function readSlideBox(data: { slideBox?: unknown }): LinearFrame['slideBox'] {
  const box = data.slideBox as Partial<Record<'x' | 'y' | 'w' | 'h' | 'authoredWidth' | 'authoredHeight' | 'offsetWidth' | 'scrollWidth' | 'offsetHeight' | 'scrollHeight', unknown>> | null | undefined
  if (!box || typeof box !== 'object') return null
  const nums = [box.x, box.y, box.w, box.h].map(Number)
  if (nums.some(n => !Number.isFinite(n))) return null
  const result: NonNullable<LinearFrame['slideBox']> = { x: nums[0], y: nums[1], w: nums[2], h: nums[3] }
  for (const key of ['authoredWidth', 'authoredHeight', 'offsetWidth', 'scrollWidth', 'offsetHeight', 'scrollHeight'] as const) {
    if (typeof box[key] === 'number' && Number.isFinite(box[key])) result[key] = box[key]
  }
  return result
}

// Capture replies can arrive late while the renderer is busy, including reset
// replies after the bridge's settle timers. Keep the matching-reply requirement
// and a finite bound, beyond both those delays and the bridge's 10 s image wait.
// This is a capture-walk deadline; it does not delay or change live navigation.
export const CLONE_NAVIGATION_TIMEOUT_MS = 10_000
export const CLONE_CAPTURE_NAVIGATION_TIMEOUT_MS = 60_000

async function navigateClone(driver: CloneDriver, slide: ExtentSlide, type: string, extra: Record<string, unknown> = {}, timeoutMs = CLONE_NAVIGATION_TIMEOUT_MS): Promise<{ current: number; total: number; slideBox: LinearFrame['slideBox']; elapsedMs: number }> {
  const started = performance.now()
  const requestId = `linearize-nav-${++driver.requestId}`
  const answer = driver.nextMessage<{ requestId?: string; indexh?: number; indexv?: number; current?: number; total?: number; slideBox?: unknown; error?: string }>(
    'tlda-fragment-state', timeoutMs, data => data.requestId === requestId,
  )
  postClone(driver, { type, indexh: slide.indexh, indexv: slide.indexv, ...extra, requestId })
  const data = await answer
  if (typeof data.error === 'string') fail(`navigation: ${data.error}`)
  if (data.indexh !== slide.indexh || data.indexv !== slide.indexv) fail(`navigation addressed ${data.indexh}/${data.indexv}, expected ${slide.indexh}/${slide.indexv}`)
  if (type === 'tlda-fragment-goto' && data.current !== extra.current) {
    fail(`navigation expected visible groups ${extra.current}, observed ${data.current}/${data.total}`)
  }
  return { current: Number(data.current) || 0, total: Number(data.total) || 0, slideBox: readSlideBox(data), elapsedMs: Math.round(performance.now() - started) }
}

function postClone(driver: CloneDriver, message: Record<string, unknown>): void {
  driver.window.postMessage(message, '*')
}

/**
 * Figures on the clone's current slide, serialized in-frame and posted back
 * as PNG data. The parent never touches the clone's DOM — same contract as
 * measurement, and for the same cross-origin reason.
 */
async function collectFigures(driver: CloneDriver): Promise<LinearFigure[]> {
  const requestId = `linearize-fig-${++driver.requestId}`
  const answer = driver.nextMessage<{ requestId?: string | null; figures?: LinearFigure[] }>(
    'tlda-figures', 30_000,
  )
  driver.window.postMessage({ type: 'tlda-serialize-figures', requestId }, '*')
  const data = await answer
  if (data.requestId !== requestId) fail(`figure roundtrip mismatch (want ${requestId})`)
  return Array.isArray(data.figures) ? data.figures : []
}

/**
 * The opaque color this viewer's canvas paints behind a deck: the deck
 * document is transparent in deck mode, so this is the color its slides are
 * seen on. The headless runner grounds its screenshots on the same two
 * elements (cli/lib/deck-capture.mjs), so both captures share a ground.
 */
export function viewerGround(): string | undefined {
  for (const selector of ['.tl-background', '.tl-container']) {
    const el = document.querySelector(selector)
    if (!el) continue
    const color = getComputedStyle(el).backgroundColor
    if (!color || color === 'transparent') continue
    const alpha = color.match(/^rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*([\d.]+)\s*\)$/)
    if (alpha && Number(alpha[1]) < 1) continue
    return color
  }
  return undefined
}

async function rasterSlideInClone(driver: CloneDriver, expectedState: CopiedSlideState | undefined, opts: SlidePngOptions = {}): Promise<{
  pngBase64: string
  clip: { x: number; y: number; width: number; height: number }
  ground: string
  marks: unknown[]
  sourceBoxes: CaptureSourceBox[]
  copiedState?: CopiedSlideState
}> {
  const requestId = `linearize-raster-${++driver.requestId}`
  const answer = driver.nextMessage<{
    requestId?: string | null
    ok?: boolean
    error?: string
    pngBase64?: string
    clip?: { x: number; y: number; width: number; height: number }
    ground?: string
    marks?: unknown[]
    sourceBoxes?: CaptureSourceBox[]
    copiedState?: CopiedSlideState
  }>('tlda-slide-png', 30_000, data => data.requestId === requestId)
  driver.window.postMessage({ type: 'tlda-raster-slide', requestId, ...opts,
    ...(expectedState ? { expectedState } : {}), ground: opts.ground ?? viewerGround() }, '*')
  const data = await answer
  if (!data.ok || !data.pngBase64) fail(`in-viewer slide raster failed: ${data.error || 'empty pngBase64'}`)
  const copied = data.copiedState
  if (expectedState && (!copied || copied.slideId !== expectedState.slideId
    || copied.indexh !== expectedState.indexh || copied.indexv !== expectedState.indexv
    || copied.current !== expectedState.current || copied.total !== expectedState.total
    || !Number.isInteger(copied.total) || copied.total < copied.current)) {
    fail(`PNG snapshot expected ${JSON.stringify(expectedState)}, observed ${JSON.stringify(copied) ?? 'missing copiedState'}`)
  }
  return {
    pngBase64: data.pngBase64,
    clip: data.clip || { x: 0, y: 0, width: 1290, height: 1000 },
    ground: data.ground || '#ffffff',
    marks: Array.isArray(data.marks) ? data.marks : [],
    sourceBoxes: Array.isArray(data.sourceBoxes) ? data.sourceBoxes : [],
    ...(expectedState ? { copiedState: copied } : {}),
  }
}

export interface LinearDeck {
  title: string
  deckUrl: string
  collectedAt: string
  frames: LinearFrame[]
}

/**
 * Walk every slide × fragment frame of the deck at `deckSrc` (a live deck
 * iframe src) in a hidden clone and collect measured text plus figure PNGs.
 * The reader's own deck is never touched: navigation happens only in the
 * clone, which is removed before this resolves or rejects.
 */
/**
 * Wait until a headless invoker releases frame `key` (hold mode only), so a
 * native screenshot can land before the walk steps on. The invoker owns this
 * headless page and the capture deadline. A separate per-frame deadline can
 * remove the clone while a slow screenshot is still using it.
 */
async function waitForRelease(key: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const poll = () => {
      if ((window.__tldaLinearizeRelease ?? 0) >= key) resolve()
      else setTimeout(poll, 100)
    }
    poll()
  })
}

export async function collectDeckLinear(
  deckSrc: string,
  opts: { onProgress?: (progress: LinearizeProgress) => void; onStage?: (stage: LinearizeStage) => void; onFrame?: (frame: LinearFrame) => void | Promise<void>; signal?: AbortSignal; captureHold?: boolean; captureSlidePngs?: SlidePngOptions; captureSlides?: number[]; captureFrames?: number[]; captureFinalFrame?: boolean; captureSlideMap?: LinearizeCaptureSlideAddress[]; captureOverlay?: CaptureOverlay | null; includeDiagnostics?: boolean; capturePanelTabs?: boolean } = {},
): Promise<LinearDeck> {
  if (opts.signal?.aborted) fail('cancelled')
  const shapeId = `linearize-${Date.now().toString(36)}`
  const hold = opts.captureHold === true
  const captureMode = hold || !!opts.captureSlidePngs
  const navigationTimeoutMs = captureMode ? CLONE_CAPTURE_NAVIGATION_TIMEOUT_MS : CLONE_NAVIGATION_TIMEOUT_MS
  const frame = createHiddenClone(linearizeCloneUrl(deckSrc, shapeId, captureMode))
  let slideNumber = 0
  let frameNumber = 0
  const stage = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    const started = performance.now()
    const progress: LinearizeStage = { stage: name, slide: slideNumber, frame: frameNumber,
      startedAt: new Date().toISOString(), elapsedMs: 0, state: 'running' }
    opts.onStage?.(progress)
    try {
      const result = await run()
      opts.onStage?.({ ...progress, state: 'done', elapsedMs: Math.round(performance.now() - started) })
      return result
    } catch (error) {
      const elapsedMs = Math.round(performance.now() - started)
      opts.onStage?.({ ...progress, state: 'error', elapsedMs })
      throw new Error(`${name} at slide ${slideNumber} frame ${frameNumber} after ${elapsedMs}ms: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  try {
    const driver = driveClone(frame, opts.signal)
    if (!driver) fail('clone iframe has no window')
    const checkAborted = () => {
      if (opts.signal?.aborted) fail('cancelled')
    }
    // The clone reports its extent once Reveal has built its pages. While the
    // server is building or publishing a deck it can answer slowly for minutes,
    // and on testing the clone then took 67-78s to get there, past the 60s this
    // wait used to allow, so a capture taken during or just after any rebuild
    // failed. The capture runner's own budget is 600s; allow most of it here.
    const extent = await stage('extent', () => driver.nextMessage<{ slides?: ExtentSlide[] }>('tlda-deck-extent', 300_000))
    const slides = Array.isArray(extent.slides) ? extent.slides : []
    if (slides.length === 0) fail('clone reported no slides')
    if (opts.captureOverlay) await stage('overlay', () => layCloneOverlay(driver, opts.captureOverlay as CaptureOverlay))
    const wantedSlides = captureMode && opts.captureSlides ? new Set(opts.captureSlides) : null
    const wantedFrames = captureMode && opts.captureFrames ? new Set(opts.captureFrames) : null
    const finalFrameOnly = captureMode && opts.captureFinalFrame === true
    if (finalFrameOnly && wantedFrames) fail('cannot select final frame and explicit frames together')
    const captureSlideByRuntimeIndex = new Map<number, LinearizeCaptureSlideAddress>()
    if (captureMode && opts.captureSlideMap) {
      const seenSlideIndices = new Set<number>()
      const seenAddresses = new Set<string>()
      for (const address of opts.captureSlideMap) {
        if (!Number.isInteger(address.slideIndex) || address.slideIndex < 1
          || !Number.isInteger(address.indexh) || address.indexh < 0
          || !Number.isInteger(address.indexv) || address.indexv < 0
          || typeof address.id !== 'string') {
          fail('capture slide map contains an invalid slide address')
        }
        const addressKey = `${address.indexh}:${address.indexv}`
        if (seenSlideIndices.has(address.slideIndex) || seenAddresses.has(addressKey)) {
          fail(`capture slide map repeats slide ${address.slideIndex} or Reveal address h${address.indexh}v${address.indexv}`)
        }
        seenSlideIndices.add(address.slideIndex)
        seenAddresses.add(addressKey)
        const atAddress = slides.flatMap((slide, runtimeIndex) =>
          slide.indexh === address.indexh && (slide.indexv || 0) === address.indexv
            ? [{ slide, runtimeIndex }]
            : [])
        if (atAddress.length === 0) {
          fail(`requested slide ${address.slideIndex} at Reveal address h${address.indexh}v${address.indexv} is absent from clone extent`)
        }
        if (atAddress.length > 1) {
          fail(`requested slide ${address.slideIndex} at Reveal address h${address.indexh}v${address.indexv} is ambiguous in clone extent`)
        }
        const match = atAddress[0]
        if (match.slide.id !== address.id) {
          fail(`requested slide ${address.slideIndex} at Reveal address h${address.indexh}v${address.indexv} has id ${JSON.stringify(address.id)}, but clone reported ${JSON.stringify(match.slide.id)}`)
        }
        captureSlideByRuntimeIndex.set(match.runtimeIndex, address)
      }
      if (wantedSlides && [...wantedSlides].some(n => !seenSlideIndices.has(n))) {
        fail('requested slide is absent from capture slide map')
      }
    }
    if (wantedSlides && !opts.captureSlideMap && [...wantedSlides].some(n => !Number.isInteger(n) || n < 1 || n > slides.length)) fail('requested slide is absent from clone extent')
    if (wantedFrames && [...wantedFrames].some(n => !Number.isInteger(n) || n < 1)) fail('invalid requested capture frame')
    // Hold mode only: size the clone to the tallest slide so every captured
    // state fits the viewport whole. Widths start at authored 1290px so
    // normal slides never shift, and grow on demand when a slide's content
    // (such as wide display math) extends past the right edge. The 4000x6000
    // ceiling bounds the raster; a larger slide fails the invoker's
    // containment assert honestly instead of clipping.
    let cloneW = 1290
    let cloneH = 1000
    if (captureMode) {
      const tallest = Math.max(1000, ...slides.map(s => Number(s.contentHeight) || 0))
      cloneH = Math.min(Math.ceil(tallest) + 64, 6000)
      frame.style.height = `${cloneH}px`
      // Let the native iframe resize/layout finish before addressing a slide.
      await stage('clone-resize', () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    }
    const frames: LinearFrame[] = []
    let title = ''
    for (let s = 0; s < slides.length; s++) {
      checkAborted()
      const address = captureMode && opts.captureSlideMap ? captureSlideByRuntimeIndex.get(s) : undefined
      if (captureMode && opts.captureSlideMap && !address) continue
      const captureSlideIndex = address?.slideIndex ?? s + 1
      if (wantedSlides && !wantedSlides.has(captureSlideIndex)) continue
      const slide = slides[s]
      slideNumber = captureSlideIndex
      frameNumber = 0
      // Hold mode only: ask the clone to scroll the addressed slide into its
      // own viewport (the flag is walk-only; the live navigator never sends
      // it, so reader scroll is untouched). The goto still addresses without
      // scrolling when the flag is absent.
      // Settle: the goto handler reports fragment state; that arrival proves
      // the address landed before anything is measured.
      await stage('slide-goto', () => captureMode
        ? navigateClone(driver, slide, 'tlda-slide-goto', { scrollIntoView: true }, navigationTimeoutMs)
        : navigateClone(driver, slide, 'tlda-slide-goto'))
      const reset = await stage('fragment-reset', () => navigateClone(driver, slide, 'tlda-fragment-goto', { current: 0 }, navigationTimeoutMs))
      let slideBox = reset.slideBox
      const totalFrames = reset.total + 1
      if (wantedFrames && [...wantedFrames].some(n => n > totalFrames)) fail(`requested frame absent from slide ${s + 1} (${totalFrames} frames)`)
      // MCP captures include non-default tabs at the final fragment. Pictures
      // does not opt in and keeps its existing final-frame-only behavior.
      const tabs = hold || opts.capturePanelTabs ? await stage('panel-tabs', async () => {
        const requestId = `linearize-tabs-${++driver.requestId}`
        const answer = driver.nextMessage<{ requestId: string; defaults: string[]; extra: { pane: string; label: string }[] }>('tlda-panel-tabs', navigationTimeoutMs, data => data.requestId === requestId)
        postClone(driver, { type: 'tlda-read-panel-tabs', requestId })
        return answer
      }) : { defaults: [], extra: [] }
      const states = [
        ...Array.from({ length: totalFrames }, (_, f) => ({ f, tab: null as { pane: string; label: string } | null })),
        ...tabs.extra.map(tab => ({ f: totalFrames - 1, tab })),
      ]
      for (const { f, tab } of states) {
        checkAborted()
        if (tab) slideBox = (await stage('panel-tab-goto', () => navigateClone(driver, slide, 'tlda-fragment-goto', { current: f, tabPanes: [...tabs.defaults, tab.pane] }, navigationTimeoutMs))).slideBox
        frameNumber = f + 1
        opts.onProgress?.({ slide: s + 1, totalSlides: slides.length, frame: f + 1, totalFrames })
        // Pictures need the final visible state. Keep the existing ordered
        // fragment walk and its settle replies, but do not measure or raster
        // the intermediate states that no picture consumer will display.
        const selected = finalFrameOnly ? f === totalFrames - 1 : !wantedFrames || wantedFrames.has(f + 1)
        if (selected) {
          if (captureMode && slideBox && (slideBox.x + slideBox.w > cloneW || slideBox.y + slideBox.h > cloneH)) {
            // Late-loaded pictures or wide display math can outgrow the initial
            // extent. Reveal centers the fixed section, so add room on both
            // sides of its overflow, then re-address the same fragment after
            // native resize.
            if (slideBox.x + slideBox.w > cloneW) {
              cloneW = Math.min(4000, Math.ceil(cloneW + 2 * (slideBox.x + slideBox.w - cloneW)) + 64)
              frame.style.width = `${cloneW}px`
            }
            if (slideBox.y + slideBox.h > cloneH) {
              cloneH = Math.min(6000, Math.ceil(cloneH + 2 * (slideBox.y + slideBox.h - cloneH)) + 64)
              frame.style.height = `${cloneH}px`
            }
            await stage('capture-resize', () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
            slideBox = (await stage('capture-readdress', () => navigateClone(driver, slide, 'tlda-fragment-goto', { current: f }, navigationTimeoutMs))).slideBox
          }
          // A native screenshot already includes rendered Quarto/knitr figures.
          // Export still serializes them; screenshot mode never rasterizes twice.
          // Only Pictures opts out of semantic traversal. Hold captures always
          // need full evidence, both before and after their native screenshot.
          const measured = await stage('measure', () => measureFrame(driver, hold || opts.includeDiagnostics !== false))
          if (!title && measured.blocks.length > 0) title = measured.blocks[0].text
          const figures = captureMode ? [] : await stage('figures', () => collectFigures(driver))
          // Only Pictures omits semantic evidence. Restoring fragments after
          // measurement on other exports would mismatch their text and PNG.
          const pictureState = !hold && finalFrameOnly && opts.includeDiagnostics === false
            ? { slideId: slide.id, indexh: slide.indexh, indexv: slide.indexv, current: f, total: reset.total }
            : undefined
          const rastered = opts.captureSlidePngs
            ? await stage('raster-slide', () => rasterSlideInClone(driver, pictureState, opts.captureSlidePngs))
            : null
          frames.push({
            ...(tab ? { tabPane: tab.pane, tabLabel: tab.label } : {}),
            slideIndex: captureSlideIndex,
            indexh: slide.indexh,
            indexv: slide.indexv,
            slideId: slide.id,
            frame: f + 1,
            totalFrames,
            fragmentResetElapsedMs: reset.elapsedMs,
            blocks: measured.blocks,
            warnings: measured.warnings,
            figures,
            pictures: measured.pictures,
            visibleTextFragments: measured.visibleTextFragments,
            figureFragmentText: measured.figureFragmentText,
            boldText: measured.boldText,
            ruleEvidenceComplete: measured.ruleEvidenceComplete,
            overflowXPx: measured.overflowXPx,
            slideBox,
            ...(rastered ? { pngBase64: rastered.pngBase64, clip: rastered.clip, ground: rastered.ground,
              ...(rastered.copiedState ? { copiedState: rastered.copiedState } : {}),
              ...(opts.captureSlidePngs?.sourceBoxes ? { sourceBoxes: rastered.sourceBoxes } : {}),
              ...(opts.captureOverlay ? { marks: rastered.marks } : {}) } : {}),
          })
          if (hold) {
            const entry: LinearizeCaptureFrame = {
              ...(tab ? { tabPane: tab.pane, tabLabel: tab.label } : {}),
              key: frames.length,
              walkVersion: WALK_VERSION,
              slideIndex: captureSlideIndex,
              indexh: slide.indexh,
              indexv: slide.indexv,
              slideId: slide.id,
              frame: f + 1,
              totalFrames,
              fragmentResetElapsedMs: reset.elapsedMs,
              slideBox,
              cloneW,
              cloneH,
            }
            window.__tldaLinearizeFrames = [...(window.__tldaLinearizeFrames ?? []), entry]
            await stage('capture-release', () => waitForRelease(entry.key))
            // The invoker screenshotted during the hold: re-measure text now so
            // the sidecar describes the screenshotted state. A caption commit
            // landing between the pre-hold measure and the screenshot otherwise
            // ships stale text with fresh pixels, one state behind.
            const remeasured = await stage('capture-remeasure', () => measureFrame(driver))
            Object.assign(frames[frames.length - 1], {
              blocks: remeasured.blocks,
              warnings: remeasured.warnings,
              pictures: remeasured.pictures,
              visibleTextFragments: remeasured.visibleTextFragments,
              figureFragmentText: remeasured.figureFragmentText,
              boldText: remeasured.boldText,
              ruleEvidenceComplete: remeasured.ruleEvidenceComplete,
              overflowXPx: remeasured.overflowXPx,
            })
            if (!title && remeasured.blocks.length > 0) title = remeasured.blocks[0].text
            entry.sample = {
              blocks: remeasured.blocks,
              warnings: remeasured.warnings,
              figureCount: Math.max(figures.length, remeasured.pictures.length),
              pictures: remeasured.pictures,
              visibleTextFragments: remeasured.visibleTextFragments,
              figureFragmentText: remeasured.figureFragmentText,
              boldText: remeasured.boldText,
              ruleEvidenceComplete: remeasured.ruleEvidenceComplete,
              overflowXPx: remeasured.overflowXPx,
            }
          }
          // Hold-mode remeasurement above is part of the final frame too.
          if (opts.onFrame) {
            checkAborted()
            await opts.onFrame(frames[frames.length - 1])
            checkAborted()
          }
        }
        if (wantedFrames && f + 1 >= Math.max(...wantedFrames) && !wantedFrames.has(totalFrames)) break
        if (!tab && f < totalFrames - 1) {
          slideBox = (await stage('fragment-next', () => navigateClone(driver, slide, 'tlda-fragment-next', {}, navigationTimeoutMs))).slideBox
        }
      }
      if (tabs.extra.length) await stage('panel-tabs-restore', () => navigateClone(driver, slide, 'tlda-fragment-goto', { current: totalFrames - 1, tabPanes: tabs.defaults }, navigationTimeoutMs))
    }
    return { title, deckUrl: deckSrc, collectedAt: new Date().toISOString(), frames }
  } finally {
    frame.remove()
  }
}

function blockHtml(block: LinearBlock): string {
  const body = block.lines.length > 0
    ? block.lines.map(escapeHtml).join('<br>')
    : escapeHtml(block.text)
  switch (block.tag) {
    case 'h1': return `<h3>${body}</h3>`
    case 'h2': return `<h4>${body}</h4>`
    case 'h3':
    case 'h4': return `<h5>${body}</h5>`
    case 'li': return `<ul><li>${body}</li></ul>`
    default: return `<p>${body}</p>`
  }
}

/**
 * One self-contained file: measured lines (wraps kept as breaks, so authored
 * hard breaks stay distinguishable), figures inline as PNG data URIs, and a
 * header naming the source deck, the collection time, and anything captured
 * partially. Deck writers edit from this; it is a working document, not a
 * pretty one, so it carries almost no styling of its own.
 */
export function assembleLinearHtml(linear: LinearDeck): string {
  const skipped = linear.frames.flatMap(frame => frame.figures.filter(figure => !figure.png))
  const sections = linear.frames.map(frame => {
    const heading = frame.totalFrames > 1
      ? `Slide ${frame.slideIndex} — frame ${frame.frame}/${frame.totalFrames}`
      : `Slide ${frame.slideIndex}`
    const blocks = frame.blocks.map(blockHtml).join('\n')
    const warnings = (frame.warnings ?? []).map(warning => (
      `<p class="warning" role="note">${escapeHtml(warning)}</p>`
    )).join('\n')
    const figures = frame.figures.map((figure, i) => (
      figure.png
        ? `<figure><img src="${figure.png}" width="${figure.width}" height="${figure.height}" alt="slide ${frame.slideIndex} figure ${i + 1}"><figcaption>slide ${frame.slideIndex} figure ${i + 1} (${figure.kind}, ${figure.width}×${figure.height})</figcaption></figure>`
        : `<p><em>slide ${frame.slideIndex} figure ${i + 1} not captured: ${escapeHtml(figure.note || 'unknown reason')}</em></p>`
    )).join('\n')
    return `<section>\n<h2>${escapeHtml(heading)}</h2>\n${warnings}\n${blocks}\n${figures}\n</section>`
  }).join('\n')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(linear.title || 'Linearized deck')}</title>
<style>body{font-family:system-ui,sans-serif;max-width:70ch;margin:2rem auto;padding:0 1rem;line-height:1.5}img{max-width:100%;height:auto}figure{margin:1rem 0}figcaption{font-size:.85em;opacity:.7}section{margin:2rem 0;border-top:1px solid #ccc;padding-top:1rem}header p{font-size:.9em;opacity:.8}</style>
</head>
<body>
<header>
<h1>${escapeHtml(linear.title || 'Linearized deck')}</h1>
<p>Linearized from <a href="${escapeHtml(linear.deckUrl)}">${escapeHtml(linear.deckUrl)}</a> at ${escapeHtml(linear.collectedAt)}. ${linear.frames.length} frames. Interactive cell outputs are captured as rendered; cells still running are not waited on.${skipped.length > 0 ? ` ${skipped.length} figure(s) not captured, noted inline.` : ''}</p>
</header>
${sections}
</body>
</html>
`
}

export function linearizeFilename(deckName: string): string {
  const safe = deckName.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'deck'
  return `${safe}-linear.html`
}

export interface LinearizeResult {
  filename: string
  html: string
  slideCount: number
  frameCount: number
}

export type LinearizeOutcome =
  | { state: 'running'; startedAt: string }
  | { state: 'done'; filename: string; html: string; slideCount: number; frameCount: number; finishedAt: string; frames: LinearFrame[] }
  | { state: 'error'; error: string; finishedAt: string }

declare global {
  interface Window {
    __tldaLinearizeResult?: LinearizeOutcome
    /** Hold-mode per-frame metadata for a headless capture invoker. */
    __tldaLinearizeFrames?: LinearizeCaptureFrame[]
    /** Highest released frame key (hold mode); the walk waits per frame. */
    __tldaLinearizeRelease?: number
    __tldaLinearizeProgress?: LinearizeStage
    /** Recent stage timings, bounded even for a long deck. */
    __tldaLinearizeTimings?: LinearizeStage[]
  }
}

/** The entry surface: the normal deck URL with `?linearize=1`. No chrome. */
export function isLinearizeRequested(): boolean {
  try {
    return new URLSearchParams(window.location.search).get('linearize') === '1'
  } catch {
    return false
  }
}

/** A capture uses only the walk's clone, so other HTML pages are unused. */
export function isLinearizeCaptureRequested(): boolean {
  try {
    const params = new URLSearchParams(window.location.search)
    return params.get('linearize') === '1' && params.get('captureHold') === '1'
  } catch {
    return false
  }
}

function captureSlideMapFromQuery(): LinearizeCaptureSlideAddress[] | undefined {
  const raw = new URLSearchParams(window.location.search).get('captureSlideMap')
  if (raw === null) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    fail('capture slide map is not valid JSON')
  }
  if (!Array.isArray(parsed)) fail('capture slide map is not an array')
  return parsed as LinearizeCaptureSlideAddress[]
}

/** Hand over the file: the blob-anchor download, Safari-safe revocation. */
export function downloadLinearFile(filename: string, html: string): void {
  const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

/**
 * Run the query-triggered export: collect in a hidden clone, download the
 * file (the human path), and stash the outcome on the window (the agent
 * path — an agent polls `window.__tldaLinearizeResult` from its client
 * tooling). Never throws; failure lands in the stash and the console.
 */
export async function runQueryTriggeredLinearize(deckSrc: string, deckName: string): Promise<void> {
  window.__tldaLinearizeResult = { state: 'running', startedAt: new Date().toISOString() }
  window.__tldaLinearizeTimings = []
  // Hold mode is URL-armed (deterministic before load, no race with mount):
  // a headless capture invoker loads ?linearize=1&captureHold=1.
  let captureHold = false
  try {
    captureHold = new URLSearchParams(window.location.search).get('captureHold') === '1'
  } catch { /* location unreadable: hold stays off */ }
  if (captureHold) {
    window.__tldaLinearizeFrames = []
    window.__tldaLinearizeRelease = 0
  }
  console.info(`[linearize] collecting ${deckName} in a hidden clone${captureHold ? ' (capture hold)' : ''}`)
  try {
    const linear = await collectDeckLinear(deckSrc, {
      onStage: (progress) => {
        window.__tldaLinearizeProgress = progress
        if (progress.state !== 'running') {
          window.__tldaLinearizeTimings = [...(window.__tldaLinearizeTimings ?? []).slice(-127), progress]
        }
      },
      onProgress: (progress) => {
        console.info(`[linearize] slide ${progress.slide}/${progress.totalSlides} frame ${progress.frame}/${progress.totalFrames}`)
      },
      captureHold,
      ...(captureHold ? {
        captureSlides: new URLSearchParams(window.location.search).get('captureSlides')?.split(',').map(Number),
        captureFrames: new URLSearchParams(window.location.search).get('captureFrames')?.split(',').map(Number),
        captureSlideMap: captureSlideMapFromQuery(),
      } : {}),
    })
    const filename = linearizeFilename(deckName)
    const html = assembleLinearHtml(linear)
    const slideCount = new Set(linear.frames.map(frame => frame.slideIndex)).size
    const warningCount = linear.frames.reduce((total, frame) => total + frame.warnings.length, 0)
    if (!captureHold) downloadLinearFile(filename, html)
    window.__tldaLinearizeResult = {
      state: 'done', filename, html, slideCount,
      frameCount: linear.frames.length, finishedAt: new Date().toISOString(),
      frames: linear.frames,
    }
    for (const frame of linear.frames) {
      for (const warning of frame.warnings) console.warn(`[linearize] slide ${frame.slideIndex}: ${warning}`)
    }
    console.info(`[linearize] done: ${filename}, ${slideCount} slides, ${linear.frames.length} frames, ${warningCount} warnings`)
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    window.__tldaLinearizeResult = { state: 'error', error, finishedAt: new Date().toISOString() }
    console.error(`[linearize] failed: ${error}`)
  }
}

/** Canvas marks as SVG per slide, in slide px (mcp-server/lib/deck-annotation-overlay.mjs). */
export interface CaptureOverlay {
  defs: string
  slides: Array<{ id: string | null; h?: number; v?: number; svg: string }>
}

/** Lay the marks into the clone's slides; the bridge answers once they are in. */
async function layCloneOverlay(driver: CloneDriver, overlay: CaptureOverlay): Promise<void> {
  const requestId = `linearize-overlay-${++driver.requestId}`
  const answer = driver.nextMessage<{ requestId?: string | null; laid?: number; error?: string | null }>(
    'tlda-overlay-laid', 10_000, data => data.requestId === requestId,
  )
  postClone(driver, { type: 'tlda-lay-overlay', requestId, overlay })
  const data = await answer
  if (data.error) fail(`laying the canvas marks into the slides failed: ${data.error}`)
}

export interface ViewerDeckCaptureRequest {
  requestId: string
  project: string
  deckFile: string
  slides?: number[]
  frames?: number[] | null
  slideMap?: LinearizeCaptureSlideAddress[]
  viewportW?: number
  viewportH?: number
  dsf?: number
  /** A recorded build (7-hex) to capture instead of the current one. */
  version?: string | null
  overlay?: CaptureOverlay | null
}

const activeViewerCaptures = new Set<string>()

export async function runViewerDeckCaptureRequest(req: ViewerDeckCaptureRequest): Promise<void> {
  if (!req?.requestId || !req?.project || !req?.deckFile) return
  if (activeViewerCaptures.has(req.requestId)) return
  activeViewerCaptures.add(req.requestId)
  const postUrl = `/api/projects/${encodeURIComponent(req.project)}/viewer-deck-capture-result`
  const deckPath = req.deckFile.split('/').map(encodeURIComponent).join('/')
  // A version is that build's history render of the same page.
  const deckSrc = req.version
    ? `/docs/${encodeURIComponent(req.project)}/history/shadow-${encodeURIComponent(req.version)}/quarto/${deckPath}`
    : `/docs/${encodeURIComponent(req.project)}/${deckPath}`
  // A tab in the background runs no animation frames, and the walk waits on
  // them (the clone's resize, and the bridge's measure before it answers), so
  // there it stalls until the tab comes forward. Fail at once instead, saying
  // so, and the agent's call ends with the reason rather than a timeout.
  const controller = new AbortController()
  let stageReached = 'before the first stage'
  let removeHiddenListener = () => {}
  const hidden = new Promise<never>((_, reject) => {
    const onVisibility = () => {
      if (document.visibilityState !== 'hidden') return
      controller.abort()
      reject(new Error(`the viewer's tab went to the background during ${stageReached}; a background tab runs no animation frames, so the capture cannot draw there`))
    }
    document.addEventListener('visibilitychange', onVisibility)
    removeHiddenListener = () => document.removeEventListener('visibilitychange', onVisibility)
  })
  try {
    if (document.visibilityState === 'hidden') {
      throw new Error('the viewer\'s tab was in the background when the request arrived; a background tab runs no animation frames, so the capture cannot draw there')
    }
    const linear = await Promise.race([hidden, collectDeckLinear(deckSrc, {
      capturePanelTabs: true,
      captureSlidePngs: {
        viewportW: req.viewportW || 1400,
        viewportH: req.viewportH || 1085,
        dsf: req.dsf || 1,
      },
      captureSlides: req.slides,
      captureFrames: req.frames || undefined,
      captureSlideMap: req.slideMap,
      captureOverlay: req.overlay || null,
      signal: controller.signal,
      onStage: progress => { stageReached = `stage ${progress.stage} at slide ${progress.slide} frame ${progress.frame}` },
    })])
    const states = linear.frames.map(f => ({
      walkVersion: WALK_VERSION,
      slideIndex: f.slideIndex,
      indexh: f.indexh,
      indexv: f.indexv,
      slideId: f.slideId,
      frame: f.frame,
      totalFrames: f.totalFrames,
      ...(f.tabPane ? { tabPane: f.tabPane, tabLabel: f.tabLabel } : {}),
      fragmentResetElapsedMs: f.fragmentResetElapsedMs,
      pngBase64: f.pngBase64 || null,
      clip: f.clip || null,
      ground: f.ground || '#ffffff',
      ...(req.overlay ? { marks: f.marks || [] } : {}),
      slideBox: f.slideBox,
      cloneW: Math.max(1290, Math.ceil((f.slideBox?.x || 0) + (f.slideBox?.w || 1290))),
      cloneH: Math.max(1000, Math.ceil((f.slideBox?.y || 0) + (f.slideBox?.h || 1000))),
      sample: {
        blocks: f.blocks,
        warnings: f.warnings,
        figureCount: Math.max(f.figures.length, f.pictures.length),
        pictures: f.pictures,
        visibleTextFragments: f.visibleTextFragments,
        figureFragmentText: f.figureFragmentText,
        boldText: f.boldText,
        ruleEvidenceComplete: f.ruleEvidenceComplete,
        overflowXPx: f.overflowXPx,
      },
    }))
    await fetch(postUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: req.requestId,
        ok: true,
        walkVersion: WALK_VERSION,
        states,
        walkSummary: {
          walkVersion: WALK_VERSION,
          title: linear.title,
          slideCount: new Set(linear.frames.map(f => f.slideIndex)).size,
          frameCount: linear.frames.length,
          collectedAt: linear.collectedAt,
        },
      }),
    })
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    await fetch(postUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId: req.requestId,
        ok: false,
        walkVersion: WALK_VERSION,
        error,
      }),
    }).catch(() => {})
  } finally {
    removeHiddenListener()
    activeViewerCaptures.delete(req.requestId)
  }
}
