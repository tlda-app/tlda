/**
 * Canvas marks as OJS input (v1): the Berkeley warm-up exercise.
 *
 * Position is the datum. Students draw red/green dots anywhere on the "No
 * Solution" grid; a dot's (x, y) is read off the plot axes, its group from
 * the ink color. The six open guide circles are calibration only — a
 * hint-only affine fit (viewBox → data) with no targets, no claiming, no
 * radius. A stroke sitting high is a dot at that y, not an error; a wrong
 * dot is worse than no dot, so a shape gate keeps lines and scribbles out
 * of the table rather than guessing.
 *
 * Storage is one meta key per datum on the document shape, keyed on the
 * STABLE STROKE ID (never on the display number):
 *
 *   canvasDot_<shapeId> = JSON {x, y, w, j}
 *
 * The ink itself stays ordinary tldraw-synced strokes: every session sees
 * everyone else's marks appear with no code here. The meta keys are the
 * interpreted dataset the computation consumes (exposed as the reactive
 * `berkeley_marks` OJS value beside the grid).
 *
 * WHY META, ONE KEY PER DATUM. Same contention reasoning as rglFigureSync,
 * whose header is the authority — read it before changing the state shape.
 * tldraw merges concurrent edits at key granularity: students marking
 * different dots at once must write different keys, or two clients
 * read-modify-writing one blob clobber each other. Erasing a stroke
 * EMPTIES its row (x/y/w nulled, j and raw kept), it does not delete
 * the key; only compaction drops keys. A stroke removal this session
 * observed blanks immediately — the blank grace is only for join
 * hydration, never for the user's own eraser.
 *
 * WHY HOST-SIDE AND SAME-ORIGIN. The chapter is served from the same origin
 * as the app, so this module reaches the figure SVG and the OJS runtime
 * directly through `iframe.contentDocument` — no postMessage protocol.
 * (A localhost-vs-tailscale-host mismatch makes the iframe cross-origin
 * and this attach a silent no-op: the failure mode is zero rows with zero
 * errors, observed live. Same host on both sides is load-bearing.)
 *
 * WHY THE IFRAME OFFSET. The figure `<img>` rect is measured in the
 * iframe's viewport pixels; `editor.screenToPage` takes top-window screen
 * pixels. The iframe element's own bounding rect bridges the two, and both
 * corners go through the live camera, so pans, zooms and reflows are
 * correct by construction. Omitting the iframe offset shifts every stroke
 * by the iframe's screen position and the gate rejects the world — again
 * zero rows, zero errors. Both silent-zero modes now log.
 *
 * J LABELS. Each dot gets a small grey index label beside it on the
 * canvas (Skip's solution.grid(numbered=TRUE) style), a real tldraw text
 * shape with a deterministic id (`shape:cdl-<strokeId>`) so two sessions
 * converge on one label instead of racing duplicates. `j` is display
 * position only: lowest-free gap-fill on arrival, compaction to 1..n
 * after 60s of mark-write quiet, and a renumber never moves a key. Named
 * card grids label by their snapped x coordinate while keeping those slots.
 *
 * HONEST LIMITATIONS (v1):
 * - The No Solution tab must be visible for a mark to resolve. Strokes made
 *   while another tab is active are picked up when the tab returns (a tab
 *   click re-resolves); nothing is lost, it just waits for geometry.
 * - The dot gate is tuned on one room snapshot. Dot-sized dabs pass on
 *   extent alone; larger ink must be compact (aspect ≥ 0.2) and on-plot.
 *   Real student dots will re-tune it.
 */

import type { Editor, TLShapeId, TLDrawShapeSegment } from 'tldraw'
import { getPointsFromDrawSegment } from 'tldraw'
import { log } from './logger'
import { SMALL_HIGHLIGHT_WIDTH } from './highlighterSlots'
import {
  dotOwner,
  figureScreenCorners,
  inputDotRadius,
  type OjsVariableLike,
  publishOjsValue,
  waitForValue,
  FIGURE_DESCRIPTORS,
  declaredFigureDescriptors,
  findFigureImage,
  type FigureDescriptor,
  GROUP_COLORS,
  assignJ,
  centroid,
  claimColor,
  compactJ,
  computeAnnotations,
  drawsGroupMeans,
  overlayMarks,
  rControlLayout,
  shouldApplyDefaultR,
  dataToViewBox,
  defaultRCodeForFigure,
  dotMetaKey,
  dotRows,
  calibrateFromLattice,
  isDot,
  pairPotentialOutcomes,
  parseFigureSvg,
  parseRDataFrameToDots,
  snapToLattice,
  viewBoxToData,
  wOfClaim,
} from './canvasMarksCore'
import type {
  AffineFit,
  DotDatum,
  TableColumn,
  DotRow,
  ParsedFigure,
  PlacedStroke,
  PotentialOutcomePair,
  VPoint,
} from './canvasMarksCore'
import { evalDeckRDataFrame } from './deckRSession'


export type StoredDot = DotDatum & { id: string }

/**
 * Read the dots back from the shape's meta: one `canvasDot_<shapeId>` key
 * per datum, each a JSON {x, y, xr, yr, w, j} — lattice values plus the
 * raw position (xr/yr absent on pre-snap keys; resolve backfills them).
 * Malformed values are reported
 * rather than swallowed — a half-written datum must never silently
 * become a wrong row.
 */
export function readDots(
  editor: Editor,
  shapeId: TLShapeId,
  figKey: string = 'berkeley',
): StoredDot[] {
  const shape = editor.store.get(shapeId) as { meta?: Record<string, unknown> } | undefined
  const out: StoredDot[] = []
  for (const [key, raw] of Object.entries(shape?.meta ?? {})) {
    if (!key.startsWith('canvasDot_')) continue
    const id = key.slice('canvasDot_'.length)
    try {
      const v = JSON.parse(String(raw)) as Partial<DotDatum> & { f?: unknown }
      // WHOSE DATUM THIS IS. Every figure on a page shares one document
      // shape and therefore one meta namespace, so without this each
      // resolver would publish the other's dots, then blank them as
      // off-figure strays. A row written before figures were named has no
      // `f` and is Berkeley's, which is what keeps already-stored dots
      // resolving rather than silently emptying on first read.
      if (dotOwner(v) !== figKey) continue
      const coords = [v.x, v.y, v.w]
      const allNull = coords.every(c => c === null)
      const allNum = coords.every(c => typeof c === 'number' && Number.isFinite(c))
      if (typeof v.j !== 'number' || !Number.isFinite(v.j) || (!allNull && !allNum)) {
        throw new Error('fields must be all-numeric (bound) or all-null (emptied)')
      }
      // Validated above: each is number|null (undefined satisfies neither).
      const [x, y, w] = coords as (number | null)[]
      for (const k of ['xr', 'yr'] as const) {
        if (v[k] !== undefined && (typeof v[k] !== 'number' || !Number.isFinite(v[k]))) {
          throw new Error(`non-numeric raw field ${k}`)
        }
      }
      out.push({ id, x, y, w, j: v.j, xr: v.xr, yr: v.yr })
    } catch (e) {
      log.metric('canvas-marks', 'dot datum did not parse', { shapeId, key })
      console.error('[canvas-marks] dot datum did not parse; skipping', {
        shapeId,
        key,
        error: e instanceof Error ? e.message : String(e),
      })
    }
  }
  return out
}


/**
 * Every red/green draw or highlight stroke on the current page, in page
 * coordinates. Highlight included: it is the tool Skip reaches for, and
 * its segments share the draw path+dim format. Color families claim;
 * anything else is ink.
 */
function collectStrokes(editor: Editor): PlacedStroke[] {
  const out: PlacedStroke[] = []
  for (const shape of editor.getCurrentPageShapes()) {
    if (shape.type !== 'draw' && shape.type !== 'highlight') continue
    const props = shape.props as unknown as {
      color?: unknown
      segments?: { path?: unknown; points?: { x: number; y: number }[] }[]
    }
    const color = claimColor(props.color)
    if (!color) continue
    const points: { x: number; y: number }[] = []
    for (const seg of props.segments ?? []) {
      // Completed segments carry path+dim (base64 float16s); in-progress
      // ones still carry points arrays. Decode through tldraw's own
      // helper — the arity is (path, dim), and a bare decodePoints(path)
      // misreads the buffer (RangeError, observed live). One corrupt
      // segment must not kill the resolve, so decode failures skip.
      let decoded: { x: number; y: number }[] | undefined
      if (typeof seg.path === 'string') {
        try {
          decoded = getPointsFromDrawSegment(seg as TLDrawShapeSegment, 1, 1)
        } catch {
          continue
        }
      } else {
        decoded = seg.points
      }
      if (!decoded) continue
      for (const p of decoded) points.push({ x: shape.x + p.x, y: shape.y + p.y })
    }
    if (points.length === 0) continue
    out.push({ id: String(shape.id), color, points })
  }
  return out
}


/**
 * The live population table: Skip's own columns — one row per dot,
 * `j | x_j | y_j`, the row rendered in the mark's color so the group
 * stays legible without a fourth column. An erased dot empties its row
 * in place (j stays, cells blank, row faded) rather than vanishing.
 * This is the "the marks are data" half of the panel. Plain inline
 * styles, no framework classes: it renders inside the quarto iframe
 * and must not depend on the host page's CSS.
 */
export function buildLiveTable(
  rows: DotRow[],
  fig?: Pick<FigureDescriptor, 'mode' | 'labelBy' | 'lattice' | 'guideRows' | 'table'>,
  renderTex?: (tex: string, el: HTMLElement) => void,
): HTMLTableElement {
  const table = document.createElement('table')
  table.setAttribute(
    'style',
    'border-collapse: collapse; font-size: 0.9em; margin: 0.2em 0 1em; font-variant-numeric: tabular-nums;',
  )
  if (fig?.table) return fillDeclaredTable(table, rows, fig.table, renderTex)
  const thead = document.createElement('thead')
  const headRow = document.createElement('tr')
  const isPO = fig?.mode === 'potential-outcomes'
  const showXCol = !isPO || fig?.labelBy !== 'x'
  const headers = isPO
    ? showXCol
      ? ['j', 'x_j', 'y_j(0)', 'y_j(1)']
      : ['j', 'y_j(0)', 'y_j(1)']
    : ['j', 'x_j', 'y_j']
  for (const h of headers) {
    const th = document.createElement('th')
    th.textContent = h
    th.setAttribute(
      'style',
      'text-align: left; padding: 0.15em 1.2em 0.15em 0; border-bottom: 1px solid #999; font-weight: 600;',
    )
    headRow.append(th)
  }
  thead.append(headRow)
  table.append(thead)
  const tbody = document.createElement('tbody')
  if (isPO) {
    const { pairs } = pairPotentialOutcomes(rows, {
      latticeX: fig?.lattice?.x,
      guideRows: fig?.guideRows,
    })
    for (const p of pairs) {
      const tr = document.createElement('tr')
      const empty = p.y0 === null && p.y1 === null
      if (empty) tr.setAttribute('style', 'opacity: 0.45;')
      const cells: { text: string; color: string | null }[] = [
        { text: String(fig?.labelBy === 'x' ? p.x : p.j), color: null },
        ...(showXCol ? [{ text: p.x.toFixed(2), color: null }] : []),
        { text: p.y0 === null ? '' : p.y0.toFixed(2), color: GROUP_COLORS[0] },
        { text: p.y1 === null ? '' : p.y1.toFixed(2), color: GROUP_COLORS[1] },
      ]
      for (const c of cells) {
        const td = document.createElement('td')
        td.textContent = c.text
        td.setAttribute('style', `padding: 0.1em 1.2em 0.1em 0;${c.color ? ` color: ${c.color};` : ''}`)
        tr.append(td)
      }
      tbody.append(tr)
    }
    table.append(tbody)
    return table
  }
  for (const r of rows) {
    const tr = document.createElement('tr')
    // An emptied row keeps its j with blank cells, no group color, and
    // a faded row so the empty slot reads as empty rather than missing.
    const empty = r.x === null || r.y === null
    if (empty) tr.setAttribute('style', 'opacity: 0.45;')
    const color = r.w === 0 || r.w === 1 ? GROUP_COLORS[r.w] : null
    for (const text of [String(r.j), r.x === null ? '' : r.x.toFixed(2), r.y === null ? '' : r.y.toFixed(2)]) {
      const td = document.createElement('td')
      td.textContent = text
      td.setAttribute('style', `padding: 0.1em 1.2em 0.1em 0;${color ? ` color: ${color};` : ''}`)
      tr.append(td)
    }
    tbody.append(tr)
  }
  table.append(tbody)
  return table
}

/**
 * The declared columns (`data-table`): one row per dot in draw order. `w`
 * and `y` take the group colour, as a group's entries do in the document's
 * own tables; an erased dot keeps its row, blank and faded.
 */
function fillDeclaredTable(
  table: HTMLTableElement,
  rows: DotRow[],
  columns: TableColumn[],
  renderTex?: (tex: string, el: HTMLElement) => void,
): HTMLTableElement {
  const cellStyle = 'padding: 0.1em 1.2em 0.1em 0;'
  const thead = document.createElement('thead')
  const headRow = document.createElement('tr')
  for (const column of columns) {
    const th = document.createElement('th')
    th.setAttribute('style', 'text-align: left; padding: 0.15em 1.2em 0.15em 0; border-bottom: 1px solid #999; font-weight: 600;')
    const tex = column.label.match(/^\$(.+)\$$/)
    if (tex && renderTex) renderTex(tex[1], th)
    else th.textContent = column.label
    headRow.append(th)
  }
  thead.append(headRow)
  table.append(thead)
  const tbody = document.createElement('tbody')
  const show = (v: number | null) => (v === null ? '' : Number.isInteger(v) ? String(v) : v.toFixed(2))
  for (const r of rows) {
    const tr = document.createElement('tr')
    if (r.x === null || r.y === null) tr.setAttribute('style', 'opacity: 0.45;')
    const color = r.w === 0 || r.w === 1 ? GROUP_COLORS[r.w] : null
    for (const column of columns) {
      const td = document.createElement('td')
      td.textContent = column.field === 'j' ? String(r.j) : show(r[column.field])
      const grouped = color && (column.field === 'w' || column.field === 'y')
      td.setAttribute('style', `${cellStyle}${grouped ? ` color: ${color};` : ''}`)
      tr.append(td)
    }
    tbody.append(tr)
  }
  table.append(tbody)
  return table
}

// How long to wait for Quarto's OJS runtime before giving up on the live
// figure. Generous enough for a cold load on a slow deck, short enough that
// a page genuinely without OJS still reports it while the reader is looking.
// How long to wait for a deck to build its slide DOM before deciding the
// figure is genuinely absent. Decks finish in well under a second warm;
// this is generous for a cold load without leaving a real selector bug
// unreported for long.
const FIGURE_WAIT_ATTEMPTS = 120
const FIGURE_WAIT_INTERVAL_MS = 250

const OJS_WAIT_ATTEMPTS = 120
const OJS_WAIT_INTERVAL_MS = 250

const attached = new WeakMap<HTMLIFrameElement, () => void>()

/**
 * Bind the warm-up resolver to a chapter iframe. Scopes itself: pages
 * without the exercise figure get a shared no-op teardown. Returns teardown.
 */
/**
 * Attach every declared figure that this page actually holds.
 *
 * The call site (HtmlPageShape) keeps ONE detach ref per iframe, so this
 * returns one function that tears down whatever attached. A page normally
 * matches a single descriptor; matching none is the common case and is
 * silent by design.
 */
export function attachCanvasMarksInput(
  editor: Editor,
  shapeId: TLShapeId,
  iframe: HTMLIFrameElement,
) {
  const existing = attached.get(iframe)
  if (existing) return existing
  const detaches = FIGURE_DESCRIPTORS.map(fig =>
    attachFigure(editor, shapeId, iframe, fig),
  )
  // Figures the DOCUMENT declares. Same reason attachFigure waits rather
  // than reading once: a reveal deck is still building its slide DOM when
  // the iframe fires `load`, so the declaring divs may not exist yet, and
  // a single scan here would silently find none on a cold load.
  const stopDeclaredScan = watchDeclaredFigures(iframe, fig => {
    detaches.push(attachFigure(editor, shapeId, iframe, fig))
  })
  const teardownAll = () => {
    stopDeclaredScan()
    for (const d of detaches) d()
    attached.delete(iframe)
  }
  attached.set(iframe, teardownAll)
  return teardownAll
}

/**
 * Keep watching for the figures the DOCUMENT declares, and attach each the
 * first time it appears.
 *
 * Declarations arrive with the slide DOM, which a reveal deck is still
 * building when the iframe fires `load`, so this scans on the same cadence
 * attachFigure waits on rather than reading the document once. It keeps
 * scanning for the whole budget instead of stopping at the first match,
 * because a deck declares several grids on different slides and they do not
 * all exist at the same moment. Already-attached names are never attached
 * twice; a declaration that is malformed is reported once, with the
 * attribute that is wrong, and then ignored.
 */
function watchDeclaredFigures(
  iframe: HTMLIFrameElement,
  onFigure: (fig: FigureDescriptor) => void,
): () => void {
  const attachedNames = new Set<string>()
  const reported = new Set<string>()
  let left = FIGURE_WAIT_ATTEMPTS
  let timer: ReturnType<typeof setTimeout> | null = null
  let stopped = false

  const scan = () => {
    if (stopped) return
    const doc = iframe.contentDocument
    if (doc?.body) {
      const declared = declaredFigureDescriptors(doc, message => {
        if (reported.has(message)) return
        reported.add(message)
        console.error(`[canvas-marks] ${message}`)
        log.metric('canvas-marks', 'declared figure rejected', { message })
      })
      for (const fig of declared) {
        if (attachedNames.has(fig.ojsName)) continue
        attachedNames.add(fig.ojsName)
        onFigure(fig)
      }
    }
    if (--left <= 0) return
    timer = setTimeout(scan, FIGURE_WAIT_INTERVAL_MS)
  }
  scan()

  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
  }
}

/**
 * WAIT FOR THE FIGURE, don't read for it once.
 *
 * The frame controller commits as soon as the iframe fires `load`, but a
 * reveal deck is still building its slide DOM at that moment, so the
 * figure's <img> may not exist yet. Reading once and returning a silent
 * no-op is why the Candy lab attached on a warm reload and never on a
 * cold load: five cold loads produced no resolver at all, no panel and
 * not one log line. A chapter page has no such build step, which is why
 * Berkeley always looked healthy.
 */
function attachFigure(
  editor: Editor,
  shapeId: TLShapeId,
  iframe: HTMLIFrameElement,
  fig: FigureDescriptor,
) {
  const doc = iframe.contentDocument
  if (!doc?.body) return () => {}

  const probeFigure = () => findFigureImage(doc, fig.selector, fig.containerSelector)

  let inner: (() => void) | null = null
  const cancel = waitForValue(
    probeFigure,
    ({ image, source }) => {
      inner = attachResolvedFigure(editor, shapeId, iframe, fig, image, source)
    },
    () => {
      // A DECLARED figure is never silent here. The declaration is the
      // marker: the author wrapped a figure in this div, so an empty div
      // is their chunk not producing an image, and saying nothing would
      // leave them with a grid that simply does not draw.
      if (fig.containerSelector) {
        log.metric('canvas-marks', 'declared figure has no image', {
          shapeId,
          figure: fig.key,
        })
        console.error(
          `[canvas-marks] the div declaring "${fig.ojsName}" still holds no image after ` +
            `${(FIGURE_WAIT_ATTEMPTS * FIGURE_WAIT_INTERVAL_MS) / 1000}s; the grid is not drawable. ` +
            `Its chunk has to produce an image (an svg figure), and the div has to wrap that chunk.`,
          { shapeId, containerSelector: fig.containerSelector },
        )
        return
      }
      // Two-tier silence, unchanged: a page that never held the exercise
      // says nothing; the exercise's own page without its figure is a
      // selector bug and says so, now after waiting rather than at once.
      if (fig.pageMarker && doc.body?.textContent?.includes(fig.pageMarker)) {
        log.metric('canvas-marks', 'exercise figure missing on its page', {
          shapeId,
          figure: fig.key,
        })
        console.error(
          `[canvas-marks] ${fig.key} page still has no ${fig.selector} figure after waiting; resolver not attached`,
          { shapeId, waitedMs: FIGURE_WAIT_ATTEMPTS * FIGURE_WAIT_INTERVAL_MS },
        )
      }
    },
    {
      attempts: FIGURE_WAIT_ATTEMPTS,
      intervalMs: FIGURE_WAIT_INTERVAL_MS,
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: h => clearTimeout(h as ReturnType<typeof setTimeout>),
    },
  )
  return () => {
    cancel()
    inner?.()
  }
}

function attachResolvedFigure(
  editor: Editor,
  shapeId: TLShapeId,
  iframe: HTMLIFrameElement,
  fig: FigureDescriptor,
  figureImg: HTMLImageElement,
  figureSource: string,
) {
  // The outer attachCanvasMarksInput owns the per-iframe map entry; this
  // returns only its own teardown.
  const noop = () => {}
  // Both OJS names derive from the one declared base, so a figure cannot
  // half-rename itself and leave a table bound to another figure's rows.
  const marksName = `${fig.ojsName}_marks`
  const pairsName = `${fig.ojsName}_pairs`
  const tableName = `${fig.ojsName}_live_table`
  // Says the drawable grid is live, so a page can offer drawing when it is
  // and typed entry when it is not. A copy of the page opened away from the
  // app defines this false and nothing else changes; without it, the page
  // would wait forever on a `_marks` nobody is going to define.
  const connectedName = `${fig.ojsName}_connected`
  // Labels live on the same document shape as everyone else's, so they are
  // stamped with the figure too. A bare shapeId is a label written before
  // figures were named and belongs to Berkeley; without that, syncLabels
  // would treat the other figure's labels as strays and delete them.
  const labelOwner = `${shapeId}::${fig.key}`
  const ownsLabel = (v: unknown) =>
    v === labelOwner || (fig.key === 'berkeley' && v === shapeId)

  // The caller has already waited for this image and hands it over; the
  // document is the one it was found in.
  const doc = iframe.contentDocument
  if (!doc?.body) return noop
  const img: Element = figureImg

  // Reveal leaves off-screen slide images with `data-src` and no `src`, which
  // keeps `figureImg.getBoundingClientRect()` at 0x0 so `pageToViewBox` and
  // `repositionOverlay` fail on cold deck loads. Promote `data-src` on attach.
  const deferredSrc = figureImg.getAttribute('data-src')
  if (!figureImg.getAttribute('src') && deferredSrc) {
    figureImg.setAttribute('src', deferredSrc)
  }

  let disposed = false
  let cancelOjsWait: (() => void) | null = null
  let removeStoreListener: (() => void) | null = null
  let removeTabListener: (() => void) | null = null
  let removeLayoutListeners: (() => void) | null = null
  let removeManualRPanel: (() => void) | null = null
  let pendingFrame: number | null = null
  let figure: ParsedFigure | null = null
  let fit: AffineFit | null = null
  let figurePromise: Promise<void> | null = null
  let figureFailed = false
  let markWriteTs = 0
  let compactTimer: ReturnType<typeof setTimeout> | null = null
  const attachedAt = Date.now()
  let graceTimer: ReturnType<typeof setTimeout> | null = null
  // Stroke ids whose removal this session OBSERVED (eraser, delete key,
  // undo). An observed removal blanks immediately — the user is not a
  // race — while unobserved absence waits out the blank grace.
  const confirmedRemovals = new Set<string>()
  // One-shot v0 sweep: pre-existing canvasMark_unit-* keys are dead
  // data (nothing reads them) and go on the first resolve that writes.
  // A v0 key appearing or changing AFTER that proves a stale v0 tab is
  // still writing, which is alarmed, never swept silently.
  let v0Swept = false
  let v0Alarmed = false
  // Stage 2 bridge handles. pushMarks stays null when the page has no OJS
  // runtime, in which case the resolver below still runs on its own.
  let pushMarks: (() => void) | null = null
  let livePanel: HTMLDivElement | null = null
  // The overlay the R toggle opens. The live table lives in it, off the
  // slide's flow: anything that takes space on a slide is a slide element
  // (Skip, chat#10435605).
  let rPanel: HTMLDivElement | null = null
  let liveTableVariable: { delete?: () => void } | null = null
  // Manual WebR fallback override: when non-null, its rows replace canvas-drawn
  // dots in `<ojsName>_marks`, `<ojsName>_pairs`, the live table, and overlay.
  let manualOverrideRows: DotRow[] | null = null
  // Where the override came from. The figure's default R input drives it only
  // until the canvas has dots; rows from an explicit Run stay until cleared.
  let overrideSource: 'default' | 'run' | null = null
  // The reader chose to dot by hand; the default input never comes back.
  let defaultCleared = false
  let syncRControls: (() => void) | null = null

  const ensureFigure = (): Promise<void> => {
    if (figurePromise) return figurePromise
    figurePromise = (async () => {
      const res = await fetch(figureSource)
      if (!res.ok) throw new Error(`figure SVG fetch failed: HTTP ${res.status}`)
      const parsed = parseFigureSvg(await res.text())
      fit = calibrateFromLattice(parsed.circles, fig.guideRows)
      figure = parsed
      console.info(
        `[canvas-marks] attached: ${parsed.circles.length} guide circles, ` +
          `viewBox ${figure.viewBox.w}x${figure.viewBox.h}`,
      )
    })().catch((error: unknown) => {
      figureFailed = true
      log.metric('canvas-marks', 'figure calibration unavailable', { shapeId })
      console.error(`[canvas-marks] canvas-marks figure "${fig.ojsName}": calibration unavailable; marks will not resolve`, {
        shapeId,
        error: error instanceof Error ? error.message : String(error),
      })
    })
    return figurePromise
  }

  /**
   * The figure image's bounds on the canvas, through the live camera.
   * Both img corners go through `editor.screenToPage`, so pans, zooms and
   * reflows are correct by construction — the v0 formula mixed viewport
   * pixels with page units and held only near camera origin, which is why
   * a zoomed session's well-aimed strokes missed.
   */
  const figurePageBounds = (r: DOMRect) => {
    // The img rect is in IFRAME viewport pixels; screenToPage takes
    // top-window screen pixels. The iframe element's own rect is the
    // bridge — without it every stroke shifts by the iframe's screen
    // position and the gate rejects the world (observed live: 22/22 out).
    const f = iframe.getBoundingClientRect()
    const c = figureScreenCorners(r, f, iframe.offsetWidth)
    const p0 = editor.screenToPage({ x: c.x0, y: c.y0 })
    const p1 = editor.screenToPage({ x: c.x1, y: c.y1 })
    return { x: p0.x, y: p0.y, w: p1.x - p0.x, h: p1.y - p0.y }
  }

  const pageToViewBox = (x: number, y: number): VPoint | null => {
    if (!figure) return null
    const bounds = figurePageBounds(figureImg.getBoundingClientRect())
    if (!(bounds.w > 0 && bounds.h > 0)) return null
    const { viewBox } = figure
    return {
      x: viewBox.x + ((x - bounds.x) / bounds.w) * viewBox.w,
      y: viewBox.y + ((y - bounds.y) / bounds.h) * viewBox.h,
    }
  }

  const scheduleCompaction = () => {
    if (disposed) return
    if (compactTimer) clearTimeout(compactTimer)
    compactTimer = setTimeout(() => {
      compactTimer = null
      if (disposed) return
      // A minute of QUIET: only compact when no mark write landed since.
      if (Date.now() - markWriteTs < 60_000) return
      const dots = readDots(editor, shapeId, fig.key)
      // Emptied rows still empty after quiet close: drop their keys,
      // then renumber the bound dots 1..n.
      const emptyIds = dots.filter(d => d.x === null).map(d => d.id)
      const boundJs = new Map(dots.filter(d => d.x !== null).map(d => [d.id, d.j]))
      const compacted = compactJ(boundJs)
      if (emptyIds.length === 0 && !compacted) return
      editor.store.update(shapeId, (s: any) => {
        const meta = { ...(s.meta as Record<string, unknown>) }
        for (const id of emptyIds) delete meta[dotMetaKey(id)]
        if (compacted) {
          for (const [id, j] of compacted) {
            const key = dotMetaKey(id)
            try {
              const v = JSON.parse(String(meta[key]))
              meta[key] = JSON.stringify({ ...v, j })
            } catch {
              // Unparseable datum: readDots already reported it; leave it.
            }
          }
        }
        return { ...s, meta }
      })
      // A full resolve, not just a push: the renumbered js must reach
      // the on-canvas labels too (pushMarks alone leaves "12" on the
      // canvas while the table says 11 — observed live). Diff-guarded,
      // so the meta write above is not repeated.
      resolve()
    }, 60_000)
  }

  const resolve = () => {
    pendingFrame = null
    if (disposed || figureFailed) return
    if (!figure || !fit) {
      void ensureFigure().then(() => {
        if (!disposed && figure && fit) resolve()
      })
      return
    }
    // Stroke → centroid → viewBox → dot gate → data coords. No geometry
    // (hidden tab): keep the last state, do not zero it.
    const dots: { id: string; x: number; y: number; xr: number; yr: number; w: number; px: number; py: number }[] = []
    let geometry = true
    const strokes = collectStrokes(editor)
    for (const s of strokes) {
      const vb = s.points
        .map(p => pageToViewBox(p.x, p.y))
        .filter((p): p is VPoint => p !== null)
      if (vb.length !== s.points.length) {
        geometry = false
        break
      }
      if (!isDot(vb, figure.viewBox)) continue
      const c = centroid(vb)
      const d = viewBoxToData(fit, c.x, c.y)
      // Position becomes a datum HERE: the lattice value is what the
      // table shows and the means consume; the raw position rides along
      // as aim evidence. The ink itself never moves.
      const xr = Math.round(d.x * 1000) / 1000
      const yr = Math.round(d.y * 1000) / 1000
      const pc = centroid(s.points)
      dots.push({
        id: s.id,
        x: snapToLattice(xr, fig.lattice.x),
        y: snapToLattice(yr, fig.lattice.y),
        xr,
        yr,
        w: wOfClaim(s.color),
        px: pc.x,
        py: pc.y,
      })
    }
    if (!geometry) {
      // Hidden tab: keep the last data state, but never leave the
      // overlay painted over the wrong panel.
      repositionOverlay()
      return
    }
    if (strokes.length > 0 && dots.length === 0 && !figureFailed) {
      // The silent-zero signature: ink exists, nothing gated. Say so —
      // this is a mapping bug until proven a room full of scribbles.
      console.info(
        `[canvas-marks] resolve: ${strokes.length} color-claiming strokes, 0 gated as dots`,
      )
    }
    const stored = readDots(editor, shapeId, fig.key)
    const byId = new Map(stored.map(d => [d.id, d]))
    // Emptied slots read as gaps, so a new dab refills the lowest empty
    // j instead of appending past it (observed live: j=3 appended with
    // j=2 sitting empty). A dot reclaiming its own still-empty slot
    // (undo) keeps its old j rather than taking a lower gap.
    const boundJs = new Map(stored.filter(s => s.x !== null).map(s => [s.id, s.j]))
    for (const d of dots) {
      const prev = byId.get(d.id)
      if (prev && prev.x === null && ![...boundJs.values()].includes(prev.j)) {
        boundJs.set(d.id, prev.j)
      }
    }
    const js = assignJ(
      boundJs,
      dots.map(d => d.id),
    )
    const writes: { key: string; value: string | null }[] = []
    for (const d of dots) {
      const key = dotMetaKey(d.id)
      const value = JSON.stringify({ x: d.x, y: d.y, xr: d.xr, yr: d.yr, w: d.w, j: js.get(d.id), f: fig.key })
      const prev = byId.get(d.id)
      const prevJson =
        prev && JSON.stringify({ x: prev.x, y: prev.y, xr: prev.xr, yr: prev.yr, w: prev.w, j: prev.j, f: fig.key })
      if (prevJson !== value) {
        writes.push({ key, value })
      }
    }
    // Blank grace: strokes hydrate incrementally, so a fresh attach
    // briefly sees a subset of the ink. Blanking rows for not-yet-synced
    // strokes flaps the table (observed live: 4 transient deletes on
    // join, self-healed but noisy). Defers blanks for 30s after
    // attach, with a wakeup so an erase inside the window still lands.
    //
    // Erasing EMPTIES the row: the key stays with x/y/w nulled (j and
    // the raw position retained), so the table keeps its shape and the
    // slot visibly empties. Only compaction drops the key. A removal
    // this session OBSERVED (eraser, delete, undo-of-draw) blanks
    // immediately — the user is not a race. The grace is only for keys
    // whose strokes never arrived, i.e. join hydration.
    let deferredBlanks = 0
    for (const s of stored) {
      if (dots.some(d => d.id === s.id)) continue
      if (s.x === null) {
        confirmedRemovals.delete(s.id)
        continue
      }
      if (!confirmedRemovals.has(s.id) && Date.now() - attachedAt < 30_000) {
        deferredBlanks++
        continue
      }
      confirmedRemovals.delete(s.id)
      const blank: Record<string, unknown> = { x: null, y: null, w: null, j: s.j, f: fig.key }
      if (Number.isFinite(s.xr)) blank.xr = s.xr
      if (Number.isFinite(s.yr)) blank.yr = s.yr
      writes.push({ key: dotMetaKey(s.id), value: JSON.stringify(blank) })
    }
    for (const id of confirmedRemovals) {
      if (!byId.has(id)) confirmedRemovals.delete(id)
    }
    // A refilled slot retires its empty: an empty key whose j a bound
    // dot now holds (under a different id) would otherwise duplicate
    // the row until compaction. (Undo reclaims its own key in place
    // through the upsert above, so same-id is never superseded.)
    const boundJToId = new Map<number, string>()
    for (const d of dots) {
      const j = js.get(d.id)
      if (j !== undefined) boundJToId.set(j, d.id)
    }
    for (const s of stored) {
      if (s.x !== null) continue
      const holder = boundJToId.get(s.j)
      if (holder && holder !== s.id) writes.push({ key: dotMetaKey(s.id), value: null })
    }
    if (deferredBlanks > 0 && !graceTimer) {
      graceTimer = setTimeout(
        () => {
          graceTimer = null
          if (!disposed) resolve()
        },
        Math.max(0, 30_000 - (Date.now() - attachedAt)) + 500,
      )
    }
    // Dead v0 keys: swept once (pre-existing ones are residue nothing
    // reads); anything appearing later is a stale v0 tab still writing.
    const shapeNow = editor.store.get(shapeId) as { meta?: Record<string, unknown> } | undefined
    const v0Keys = Object.keys(shapeNow?.meta ?? {}).filter(k => k.startsWith('canvasMark_unit-'))
    if (!v0Swept) {
      v0Swept = true
      for (const key of v0Keys) writes.push({ key, value: null })
      if (v0Keys.length > 0) {
        console.info(`[canvas-marks] swept ${v0Keys.length} dead v0 keys`)
      }
    } else if (v0Keys.length > 0 && !v0Alarmed) {
      v0Alarmed = true
      log.metric('canvas-marks', 'stale v0 writer active', { shapeId, keys: v0Keys.length })
      console.warn(
        '[canvas-marks] STALE WRITER: v0 keys appeared after the sweep — ' +
          'a tab is still running the pre-canvasDot resolver. Its marks ' +
          'never reach the table. Reload that tab.',
        { shapeId, keys: v0Keys },
      )
    }
    if (writes.length > 0) {
      // `editor.store.update`, NOT `editor.updateShape`: document shapes are
      // locked and the editor silently ignores updates to locked shapes (see
      // rglFigureSync). One write, but per-key merge still holds — tldraw
      // diffs meta per key, so a peer's different-key write is not clobbered.
      // A removed stroke EMPTIES its row (nulls, key kept); only the v0
      // sweep and compaction delete keys (value null).
      editor.store.update(shapeId, (s: any) => {
        const meta = { ...s.meta }
        for (const { key, value } of writes) {
          if (value === null) delete meta[key]
          else meta[key] = value
        }
        return { ...s, meta }
      })
      markWriteTs = Date.now()
      scheduleCompaction()
      console.info(
        `[canvas-marks] resolve: ${dots.length} dots, ${writes.length} meta writes`,
      )
    }
    syncLabels(dots.map(d => ({
      id: d.id,
      j: js.get(d.id) ?? 0,
      label: fig.labelBy === 'x' ? d.x : js.get(d.id) ?? 0,
      px: d.px,
      py: d.py,
    })))
    if (overrideSource === 'default' && !shouldApplyDefaultR({ canvasDots: dots.length, cleared: defaultCleared })) {
      // Canvas strokes govern once they exist (drawn now, or hydrated late).
      manualOverrideRows = null
      overrideSource = null
      syncRControls?.()
    }
    const activeAnnotationDots = manualOverrideRows
      ? manualOverrideRows
          .filter(
            (r): r is DotRow & { x: number; y: number; w: 0 | 1 } =>
              typeof r.x === 'number' &&
              typeof r.y === 'number' &&
              (r.w === 0 || r.w === 1),
          )
          .map(r => ({ x: r.x, y: r.y, w: r.w }))
      : dots
    updateAnnotations(activeAnnotationDots, manualOverrideRows !== null)
    // Every resolve converges OJS, including a no-write one: a late joiner
    // whose store already matches its meta still needs the push.
    pushMarks?.()
  }

  /**
   * The j labels: one small grey text shape per dot, beside the ink.
   * Deterministic ids (`shape:cdl-<stroke body>`) so two sessions racing
   * to label the same new dot converge on one record instead of twins.
   * Labels are ordinary synced shapes — both sessions see them — and the
   * store listener ignores text, so this never re-triggers a resolve.
   */
  const richTextOf = (j: number) => ({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: String(j) }] }],
  })
  const richTextString = (shape: { props: unknown }): string | null => {
    try {
      const rt = (shape.props as { richText?: unknown }).richText as {
        content?: { content?: { text?: unknown }[] }[]
      }
      const t = rt?.content?.[0]?.content?.[0]?.text
      return typeof t === 'string' ? t : null
    } catch {
      return null
    }
  }
  const syncLabels = (dots: { id: string; j: number; label: number; px: number; py: number }[]) => {
    if (disposed) return
    const want = new Map<TLShapeId, { label: number; x: number; y: number }>()
    for (const d of dots) {
      const body = d.id.replace(/^shape:/, '')
      // Golden-angle fan: dots sharing a centroid get labels fanned
      // around it instead of piled on one offset (observed live: five
      // labels on one blob, unreadable). Deterministic in j, so every
      // session places the same label identically.
      const a = d.j * 2.39996
      want.set(`shape:cdl-${body}` as TLShapeId, {
        label: d.label,
        x: d.px + 15 * Math.cos(a),
        y: d.py - 6 + 15 * Math.sin(a),
      })
    }
    const stale: TLShapeId[] = []
    for (const shape of editor.getCurrentPageShapes()) {
      if (shape.type !== 'text') continue
      const meta = (shape as { meta?: Record<string, unknown> }).meta
      if (!ownsLabel(meta?.['canvasDotLabel'])) continue
      const id = shape.id as TLShapeId
      const target = want.get(id)
      if (!target) {
        stale.push(id)
        continue
      }
      want.delete(id)
      // Unlocked by design (locked shapes ignore programmatic updates):
      // a dragged label self-heals here, and an erased one is recreated.
      const dx = shape.x - target.x
      const dy = shape.y - target.y
      if (richTextString(shape) !== String(target.label) || dx * dx + dy * dy > 4) {
        try {
          editor.updateShapes([
            {
              id,
              type: 'text',
              x: target.x,
              y: target.y,
              props: { richText: richTextOf(target.label) },
            },
          ])
        } catch {
          // A peer deleted it mid-resolve; next pass recreates.
        }
      }
    }
    if (stale.length > 0) {
      try {
        editor.deleteShapes(stale)
      } catch {
        // Already gone (peer's delete won); labels converge regardless.
      }
    }
    for (const [id, target] of want) {
      if (editor.store.get(id)) continue
      try {
        editor.createShape({
          id,
          type: 'text',
          x: target.x,
          y: target.y,
          opacity: 0.5,
          meta: { canvasDotLabel: labelOwner },
          props: {
            richText: richTextOf(target.label),
            color: 'grey',
            size: 's',
            font: 'sans',
            textAlign: 'start',
            autoSize: true,
            scale: 1,
          },
        })
      } catch {
        // A peer created it first; the store already converges.
      }
    }
  }

  // ---- v1b: the annotations drawn INTO the one plot. A host-side SVG
  // overlay mirrors the figure img box exactly and shares its viewBox
  // with meet, so the browser replicates the img's own letterboxing and
  // dataToViewBox lands annotations on the grid with no pixel math.
  // Host-side, not OJS: it updates in resolve, so it works even where
  // the OJS runtime is missing, and it never round-trips.
  const SVGNS = 'http://www.w3.org/2000/svg'
  let overlayDiv: HTMLDivElement | null = null
  let overlaySvg: SVGSVGElement | null = null
  let overlayResize: ResizeObserver | null = null

  const repositionOverlay = () => {
    syncRControls?.()
    if (!overlayDiv || !figure) return
    const r = figureImg.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) {
      // Hidden tab: the overlay must not linger over the wrong panel.
      overlayDiv.style.display = 'none'
      return
    }
    overlayDiv.style.display = ''
    const sx = iframe.contentWindow?.scrollX ?? 0
    const sy = iframe.contentWindow?.scrollY ?? 0
    overlayDiv.style.left = `${r.left + sx}px`
    overlayDiv.style.top = `${r.top + sy}px`
    overlayDiv.style.width = `${r.width}px`
    overlayDiv.style.height = `${r.height}px`
    const radius = inputDotRadius(SMALL_HIGHLIGHT_WIDTH, figurePageBounds(r), figure.viewBox)
    if (radius !== null) {
      overlayDiv.style.setProperty('--canvas-marks-input-radius', `${radius}px`)
    }
  }

  const ensureOverlay = () => {
    if (overlayDiv || !figure) return
    const div = doc.createElement('div')
    div.id = 'canvas-marks-annotations'
    div.setAttribute('data-figure-key', fig.key)
    div.setAttribute('style', 'position:absolute;pointer-events:none;overflow:visible;')
    const svg = doc.createElementNS(SVGNS, 'svg')
    const vb = figure.viewBox
    svg.setAttribute('viewBox', `${vb.x} ${vb.y} ${vb.w} ${vb.h}`)
    svg.setAttribute('width', '100%')
    svg.setAttribute('height', '100%')
    svg.setAttribute('preserveAspectRatio', 'xMidYMid meet')
    div.append(svg)
    doc.body.append(div)
    overlayDiv = div as HTMLDivElement
    overlaySvg = svg as unknown as SVGSVGElement
    repositionOverlay()
    overlayResize = new ResizeObserver(() => {
      if (!disposed) repositionOverlay()
    })
    overlayResize.observe(figureImg)
  }

  const updateAnnotations = (
    dots: { x: number; y: number; w: number }[],
    manualActive = false,
  ) => {
    if (!figure || !fit) return
    ensureOverlay()
    if (!overlaySvg || !overlayDiv) return
    repositionOverlay()
    const { pointranges, hlines } = drawsGroupMeans(fig)
      ? computeAnnotations(dots)
      : { pointranges: [], hlines: [] }
    const { segments, points } = overlayMarks(dots, fig, manualActive)
    while (overlaySvg.firstChild) overlaySvg.firstChild.remove()
    // Mean points take the guides' own radius.
    const rs = figure.circles.map(c => c.r).filter(r => Number.isFinite(r) && r > 0)
    const pr = rs.length > 0 ? rs.reduce((a, r) => a + r, 0) / rs.length : 5
    const line = (
      x1: number, y1: number, x2: number, y2: number,
      color: string, width: number, alpha: number, dash?: string, cls?: string,
    ) => {
      const el = doc.createElementNS(SVGNS, 'line')
      if (cls) el.setAttribute('class', cls)
      el.setAttribute('x1', String(x1))
      el.setAttribute('y1', String(y1))
      el.setAttribute('x2', String(x2))
      el.setAttribute('y2', String(y2))
      el.setAttribute('stroke', color)
      el.setAttribute('stroke-width', String(width))
      el.setAttribute('opacity', String(alpha))
      if (dash) el.setAttribute('stroke-dasharray', dash)
      overlaySvg!.append(el)
    }
    const dot = (x: number, y: number, color: string, inputPoint = false) => {
      const el = doc.createElementNS(SVGNS, 'circle')
      if (inputPoint) {
        el.setAttribute('class', 'canvas-marks-dodged-point')
        el.style.setProperty('r', 'var(--canvas-marks-input-radius)')
      } else {
        el.setAttribute('r', String(pr))
      }
      el.setAttribute('cx', String(x))
      el.setAttribute('cy', String(y))
      el.setAttribute('fill', color)
      el.setAttribute('opacity', '0.85')
      overlaySvg!.append(el)
    }
    // Potential-outcome pairing segments (subtle gray connecting line between Y(0) and Y(1))
    for (const seg of segments) {
      const a = dataToViewBox(fit, seg.x1, seg.y1)
      const b = dataToViewBox(fit, seg.x2, seg.y2)
      line(a.cx, a.cy, b.cx, b.cy, '#888888', 1.5, 0.45, undefined, 'canvas-marks-po-segment')
    }
    // R data.frame input only: canvas dotting draws no circles (the ink is the dot).
    for (const pt of points) {
      const pos = dataToViewBox(fit, pt.x, pt.y)
      const c = GROUP_COLORS[pt.w] ?? '#888'
      dot(pos.cx, pos.cy, c, true)
    }
    for (const h of hlines) {
      // Across ggplot's default 5% panel expansion. Approximation: the
      // true panel edge is a few units either way, negligible for a
      // dashed alpha-.4 line.
      const a = dataToViewBox(fit, -0.05, h.y)
      const b = dataToViewBox(fit, 1.05, h.y)
      line(a.cx, a.cy, b.cx, b.cy, GROUP_COLORS[h.w] ?? '#888', 1.5, 0.4, '6,4')
    }
    for (const p of pointranges) {
      const c = GROUP_COLORS[p.w] ?? '#888'
      const top = dataToViewBox(fit, p.x, p.ymax)
      const bot = dataToViewBox(fit, p.x, p.ymin)
      const mid = dataToViewBox(fit, p.x, p.y)
      if (p.n > 1) line(top.cx, top.cy, bot.cx, bot.cy, c, 2, 0.8)
      dot(mid.cx, mid.cy, c)
    }
  }

  const scheduleResolve = () => {
    if (disposed || pendingFrame !== null) return
    pendingFrame = requestAnimationFrame(resolve)
  }

  // Keep `#canvas-marks-annotations` and calibration aligned when lazy slide
  // images finish loading or when Reveal scroll-strip layout translates slides.
  const onFigureLoad = () => {
    if (disposed) return
    repositionOverlay()
    scheduleResolve()
  }
  figureImg.addEventListener('load', onFigureLoad)

  const win = iframe.contentWindow
  const onWindowLayoutChange = () => {
    if (disposed) return
    repositionOverlay()
    scheduleResolve()
  }
  const onWindowMessage = (event: MessageEvent) => {
    if (disposed) return
    const type = (event.data as { type?: unknown } | null)?.type
    if (typeof type === 'string' && type.startsWith('tlda-')) {
      repositionOverlay()
      scheduleResolve()
      setTimeout(() => {
        if (!disposed) {
          repositionOverlay()
          scheduleResolve()
        }
      }, 60)
    }
  }
  win?.addEventListener('scroll', onWindowLayoutChange, { capture: true, passive: true })
  win?.addEventListener('resize', onWindowLayoutChange, { passive: true })
  win?.addEventListener('message', onWindowMessage)
  removeLayoutListeners = () => {
    figureImg.removeEventListener('load', onFigureLoad)
    win?.removeEventListener('scroll', onWindowLayoutChange, { capture: true })
    win?.removeEventListener('resize', onWindowLayoutChange)
    win?.removeEventListener('message', onWindowMessage)
  }

  removeStoreListener = editor.store.listen(
    ({ changes }) => {
      if (disposed) return
      let touched = false
      const isStroke = (r: { typeName?: unknown; type?: unknown }) =>
        r.typeName === 'shape' && (r.type === 'draw' || r.type === 'highlight')
      const strokeIdOf = (r: unknown): string | null => {
        const id = (r as { id?: unknown }).id
        return typeof id === 'string' ? id : null
      }
      for (const record of Object.values(changes.added)) {
        if (!isStroke(record as { typeName?: unknown; type?: unknown })) continue
        touched = true
        const id = strokeIdOf(record)
        if (id) confirmedRemovals.delete(id)
      }
      for (const pair of Object.values(changes.updated)) {
        const next = (pair as [unknown, unknown])[1]
        if (!isStroke(next as { typeName?: unknown; type?: unknown })) continue
        touched = true
        const id = strokeIdOf(next)
        if (id) confirmedRemovals.delete(id)
      }
      for (const record of Object.values(changes.removed)) {
        if (!isStroke(record as { typeName?: unknown; type?: unknown })) continue
        touched = true
        const id = strokeIdOf(record)
        if (id) confirmedRemovals.add(id)
      }
      if (touched) scheduleResolve()
      // Meta changes — ours just now, or a peer's arriving over sync — flow
      // to OJS. pushMarks diffs, so unrelated store traffic costs one compare.
      pushMarks?.()
    },
    { scope: 'document' },
  )

  // A tab switch back to No Solution restores geometry: strokes made while
  // hidden resolve then. setTimeout(0) runs after Bootstrap's own tab flip.
  const tabset = img.closest('.panel-tabset') ?? doc
  const onTabClick = () => {
    setTimeout(() => {
      if (!disposed) resolve()
    }, 0)
  }
  tabset.addEventListener('click', onTabClick)
  removeTabListener = () => tabset.removeEventListener('click', onTabClick)

  // ---- R data.frame input: a small `R` toggle in the figure's top-right
  // corner and a popover beside the figure. Both are absolutely positioned on
  // the body, like `#canvas-marks-annotations`, so neither takes layout space
  // on the slide, closed or open: anything that moves the slide is a slide
  // element, not an annotation.
  const installManualRPanel = () => {
    if (!doc.getElementById('canvas-marks-r-styles')) {
      const styleEl = doc.createElement('style')
      styleEl.id = 'canvas-marks-r-styles'
      styleEl.textContent = `
        @media print { .canvas-marks-r-toggle, .canvas-marks-r-panel { display: none !important; } }
        .canvas-marks-r-toggle {
          position: absolute;
          z-index: 20;
          box-sizing: border-box;
          width: 22px;
          height: 22px;
          padding: 0;
          font: 600 11px/20px ui-monospace, SFMono-Regular, Menlo, monospace;
          text-align: center;
          border-radius: 11px;
          border: 1px solid rgba(128, 128, 128, 0.35);
          background: rgba(250, 250, 250, 0.85);
          color: #555;
          cursor: pointer;
          opacity: 0.55;
          transition: opacity 0.15s ease;
        }
        .canvas-marks-r-toggle:hover, .canvas-marks-r-toggle[aria-expanded="true"] { opacity: 1; background: #fff; }
        .canvas-marks-r-toggle.canvas-marks-r-active { border-color: #00BFC4; color: #0a6c70; }
        .canvas-marks-r-panel {
          position: absolute;
          z-index: 20;
          display: none;
          flex-direction: column;
          gap: 8px;
          box-sizing: border-box;
          padding: 10px 12px;
          border: 1px solid rgba(128, 128, 128, 0.3);
          border-radius: 8px;
          background: #fff;
          box-shadow: 0 6px 24px rgba(0, 0, 0, 0.14);
          color: #222;
          font: 12px/1.4 -apple-system, BlinkMacSystemFont, sans-serif;
        }
        .canvas-marks-r-panel.open { display: flex; }
        .canvas-marks-r-header { font-weight: 600; font-size: 11px; color: #555; }
        .canvas-marks-r-textarea {
          width: 100%;
          min-height: 150px;
          box-sizing: border-box;
          font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace;
          padding: 8px;
          border: 1px solid rgba(128, 128, 128, 0.4);
          border-radius: 4px;
          background: #fff;
          color: #111;
          resize: vertical;
        }
        .canvas-marks-r-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
        .canvas-marks-r-run, .canvas-marks-r-clear {
          font: 500 11px/1.2 -apple-system, BlinkMacSystemFont, sans-serif;
          padding: 4px 9px;
          border-radius: 4px;
          border: 1px solid rgba(128, 128, 128, 0.4);
          cursor: pointer;
        }
        .canvas-marks-r-run { background: #118ab2; color: #fff; border-color: #0e7496; }
        .canvas-marks-r-run:disabled { opacity: 0.5; cursor: default; }
        .canvas-marks-r-clear { background: transparent; color: #444; }
        .canvas-marks-r-status { font-size: 11px; color: #555; white-space: pre-wrap; }
        .canvas-marks-r-status.error { color: #c92a2a; }
      `
      ;(doc.head ?? doc.body).append(styleEl)
    }

    const toggleBtn = doc.createElement('button')
    toggleBtn.type = 'button'
    toggleBtn.className = 'canvas-marks-r-toggle'
    toggleBtn.textContent = 'R'
    toggleBtn.title = 'R data input'
    toggleBtn.setAttribute('data-ojs-name', fig.ojsName)
    toggleBtn.setAttribute('aria-expanded', 'false')
    toggleBtn.setAttribute('aria-label', `R data input for ${fig.ojsName}`)

    const panel = doc.createElement('div')
    panel.className = 'canvas-marks-r-panel'
    panel.setAttribute('data-ojs-name', fig.ojsName)

    const header = doc.createElement('div')
    header.className = 'canvas-marks-r-header'
    header.textContent = `${fig.ojsName} — R data.frame`

    const textarea = doc.createElement('textarea')
    textarea.className = 'canvas-marks-r-textarea'
    textarea.spellcheck = false
    textarea.value = defaultRCodeForFigure(fig)
    textarea.setAttribute('aria-label', `R code for ${fig.ojsName}`)

    const actions = doc.createElement('div')
    actions.className = 'canvas-marks-r-actions'

    const runBtn = doc.createElement('button')
    runBtn.type = 'button'
    runBtn.className = 'canvas-marks-r-run'
    runBtn.textContent = 'Run (WebR)'

    const clearBtn = doc.createElement('button')
    clearBtn.type = 'button'
    clearBtn.className = 'canvas-marks-r-clear'
    clearBtn.textContent = 'Clear & dot on canvas'

    const status = doc.createElement('div')
    status.className = 'canvas-marks-r-status'

    actions.append(runBtn, clearBtn)
    panel.append(header, textarea, actions, status)
    doc.body.append(toggleBtn, panel)
    rPanel = panel

    const position = () => {
      const r = figureImg.getBoundingClientRect()
      const view = iframe.contentWindow
      const layout = rControlLayout(
        { left: r.left, top: r.top, right: r.right, width: r.width, height: r.height },
        {
          width: view?.innerWidth ?? doc.documentElement.clientWidth,
          height: view?.innerHeight ?? doc.documentElement.clientHeight,
          scrollX: view?.scrollX ?? 0,
          scrollY: view?.scrollY ?? 0,
        },
      )
      if (!layout) {
        toggleBtn.style.display = 'none'
        panel.style.visibility = 'hidden'
        return
      }
      toggleBtn.style.display = ''
      panel.style.visibility = ''
      toggleBtn.style.left = `${layout.button.left}px`
      toggleBtn.style.top = `${layout.button.top}px`
      panel.style.left = `${layout.popover.left}px`
      panel.style.top = `${layout.popover.top}px`
      panel.style.width = `${layout.popover.width}px`
    }
    const showState = () => {
      const active = manualOverrideRows !== null
      toggleBtn.classList.toggle('canvas-marks-r-active', active)
      clearBtn.style.display = active ? '' : 'none'
    }
    syncRControls = () => {
      if (disposed) return
      position()
      showState()
    }
    syncRControls()
    const controlsResize = new ResizeObserver(() => syncRControls?.())
    controlsResize.observe(figureImg)

    toggleBtn.addEventListener('click', e => {
      e.stopPropagation()
      const isOpen = panel.classList.toggle('open')
      toggleBtn.setAttribute('aria-expanded', String(isOpen))
      syncRControls?.()
    })

    const applyR = async (code: string, source: 'default' | 'run') => {
      runBtn.disabled = true
      status.classList.remove('error')
      status.textContent = 'Running WebR…'
      try {
        const rows = await evalDeckRDataFrame(iframe, code, undefined, () => {
          status.textContent = 'Loading deck setup…'
        })
        const parsedRows = parseRDataFrameToDots(rows, fig)
        if (disposed) return
        if (source === 'default' && !shouldApplyDefaultR({
          canvasDots: readDots(editor, shapeId, fig.key).filter(d => d.x !== null).length,
          cleared: defaultCleared,
        })) {
          status.textContent = ''
          return
        }
        manualOverrideRows = parsedRows
        overrideSource = source
        status.textContent = `Showing ${parsedRows.length} rows from R.`
        resolve()
        pushMarks?.()
      } catch (err) {
        status.classList.add('error')
        status.textContent = err instanceof Error ? err.message : String(err)
        if (source === 'default') {
          console.error('[canvas-marks] default R input failed', {
            shapeId,
            figure: fig.key,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      } finally {
        runBtn.disabled = false
        syncRControls?.()
      }
    }

    runBtn.addEventListener('click', e => {
      e.stopPropagation()
      const code = textarea.value.trim()
      if (code) void applyR(code, 'run')
    })

    textarea.addEventListener('keydown', e => {
      e.stopPropagation()
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        const code = textarea.value.trim()
        if (code) void applyR(code, 'run')
      }
    })

    clearBtn.addEventListener('click', e => {
      e.stopPropagation()
      manualOverrideRows = null
      overrideSource = null
      defaultCleared = true
      status.classList.remove('error')
      status.textContent = 'Dot on the canvas to add data.'
      resolve()
      pushMarks?.()
      syncRControls?.()
    })

    // The figure's default input drives it out of the box, unless the canvas
    // already holds dots for it.
    if (shouldApplyDefaultR({
      canvasDots: readDots(editor, shapeId, fig.key).filter(d => d.x !== null).length,
      cleared: defaultCleared,
    })) {
      void applyR(defaultRCodeForFigure(fig), 'default')
    }

    return () => {
      syncRControls = null
      controlsResize.disconnect()
      toggleBtn.remove()
      panel.remove()
      rPanel = null
    }
  }
  removeManualRPanel = installManualRPanel()

  // ---- Stage 2: OJS bridge. Degrades to resolver-only when the page has no
  // usable OJS runtime, loudly: a missing live figure must never read as
  // "no marks" the way a silent no-op would.
  //
  // WAIT FOR IT, rather than read it once. Quarto boots OJS asynchronously,
  // so on a cold load the resolver can arrive first. Reading once and
  // degrading left the live table and `<figure>_marks` permanently absent
  // until something reloaded the frame -- measured on the Candy lab at one
  // load in five, always the coldest. The figure's own size is NOT involved:
  // pageToViewBox re-reads the rect per call and recovers on its own.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const probeOjsModule = (): any => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    // One cast, not two: property access on an any is already any.
    const m = (iframe.contentWindow as any)?._ojs?.ojsConnector?.mainModule
    const usable =
      m &&
      typeof m.define === 'function' &&
      typeof m.redefine === 'function' &&
      typeof m.variable === 'function'
    return usable ? m : null
  }
  const giveUpOnOjs = () => {
    log.metric('canvas-marks', 'OJS runtime missing; live figure disabled', { shapeId })
    console.error(
      '[canvas-marks] exercise page has no usable OJS runtime after waiting; resolver runs without the live figure',
      { shapeId, waitedMs: OJS_WAIT_ATTEMPTS * OJS_WAIT_INTERVAL_MS },
    )
  }
  // A declared header such as `$J_i$` is typeset by the page's own KaTeX,
  // the renderer the document's tables already use.
  const renderTex = (tex: string, el: HTMLElement) => {
    const katex = (iframe.contentWindow as { katex?: { render?: (t: string, e: HTMLElement, o?: object) => void } } | null)?.katex
    if (katex?.render) katex.render(tex, el, { throwOnError: false })
    else el.textContent = `$${tex}$`
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const installOjsBridge = (mainModule: any) => {
    if (disposed) return
    const panel = doc.createElement('div')
    panel.id = 'canvas-marks-live'
    const caption = doc.createElement('div')
    caption.textContent = 'Live — dab red or green to add a dot:'
    caption.setAttribute('style', 'font-size: 0.85em; color: #666; margin: 0 0 0.4em;')
    const tableSlot = doc.createElement('div')
    tableSlot.id = 'canvas-marks-live-table'
    panel.append(caption, tableSlot)
    rPanel?.prepend(panel)
    livePanel = panel as HTMLDivElement

    // If this deck deferred Live R (`tlda-live-r-on-demand`), release the
    // retained startup gate when `.canvas-marks` attaches or publishes marks so
    // reactive `{webr}` cells consuming `<ojsName>_marks` evaluate instead of
    // waiting forever for a Run button click.
    let liveRWoken = false
    const wakeLiveRIfPresent = () => {
      if (liveRWoken || disposed) return
      const hasWebROjs =
        typeof mainModule?._scope?.has === 'function'
          ? mainModule._scope.has('webROjs')
          : Boolean(doc.querySelector('script[type="webr-data"]'))
      if (!hasWebROjs || typeof mainModule?.value !== 'function') return
      liveRWoken = true
      void Promise.resolve(mainModule.value('webROjs'))
        .then((prelude: { process?: { startConsole?: () => Promise<unknown> } } | null) =>
          prelude?.process?.startConsole?.(),
        )
        .catch(() => {
          liveRWoken = false
        })
    }
    wakeLiveRIfPresent()

    const currentValue = (): { rows: DotRow[]; pairs: PotentialOutcomePair[] } => {
      const base = manualOverrideRows ?? dotRows(readDots(editor, shapeId, fig.key))
      if (fig.mode === 'potential-outcomes') {
        return pairPotentialOutcomes(base, {
          latticeX: fig.lattice.x,
          guideRows: fig.guideRows,
        })
      }
      return { rows: base, pairs: [] }
    }
    let lastPushedJson = ''
    // Carries our variable between calls, so a re-attach reuses it rather
    // than declaring the name a second time.
    const ownMarks: { variable: OjsVariableLike | null } = { variable: null }
    const ownPairs: { variable: OjsVariableLike | null } = { variable: null }
    const ownConnected: { variable: OjsVariableLike | null } = { variable: null }
    const defineFresh = (val: { rows: DotRow[]; pairs: PotentialOutcomePair[] }) => {
      publishOjsValue(mainModule, marksName, val.rows, ownMarks)
      if (fig.mode === 'potential-outcomes') {
        try {
          publishOjsValue(mainModule, pairsName, val.pairs, ownPairs)
        } catch {
          // Optional companion variable; never block `_marks`.
        }
      }
      lastPushedJson = JSON.stringify(val.rows)
    }
    // ONCE, not on every push, and on its own. Redefining a value retriggers
    // everything that reads it, so publishing this beside the marks would
    // recompute the source control on every dot and snap a reader who had
    // chosen typed entry back to drawing in the middle of typing. It also
    // fails on its own: a page that never mentions this name should not lose
    // its live table because defining it did not work.
    try {
      publishOjsValue(mainModule, connectedName, true, ownConnected)
    } catch (error: unknown) {
      console.error(`[canvas-marks] could not define ${connectedName}; the page cannot tell it is live`, {
        shapeId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
    try {
      defineFresh(currentValue())
    } catch (error: unknown) {
      log.metric('canvas-marks', 'marks define failed', { shapeId, figure: fig.key })
      console.error(`[canvas-marks] could not define ${marksName}; live table disabled`, {
        shapeId,
        error: error instanceof Error ? error.message : String(error),
      })
      livePanel = null
      panel.remove()
    }
    if (livePanel) {
      try {
        liveTableVariable = mainModule
          .variable({
            fulfilled: (table: unknown) => {
              tableSlot.replaceChildren()
              if (
                table &&
                typeof table === 'object' &&
                (table as { nodeType?: unknown }).nodeType === 1
              ) {
                tableSlot.append(table as unknown as Node)
              }
            },
            rejected: (error: unknown) => {
              log.metric('canvas-marks', 'live table rejected', { shapeId })
              console.error('[canvas-marks] live table cell rejected', {
                shapeId,
                error: error instanceof Error ? error.message : String(error),
              })
            },
          })
          .define(tableName, [marksName], (marks: DotRow[]) =>
            buildLiveTable(marks, fig, renderTex),
          )
      } catch (error: unknown) {
        log.metric('canvas-marks', 'live table define failed', { shapeId })
        console.error(`[canvas-marks] could not define ${tableName}; live table disabled`, {
          shapeId,
          error: error instanceof Error ? error.message : String(error),
        })
        liveTableVariable = null
        livePanel = null
        panel.remove()
      }
    }
    if (livePanel) {
      pushMarks = () => {
        if (disposed) return
        const val = currentValue()
        const json = JSON.stringify(val.rows)
        if (json === lastPushedJson) return
        lastPushedJson = json
        wakeLiveRIfPresent()
        // One path: publishOjsValue already redefines when the name is
        // held and takes it when it is not. The redefine-then-define pair
        // that used to live here was the same decision made twice.
        try {
          defineFresh(val)
        } catch (error: unknown) {
          console.error(`[canvas-marks] ${marksName} push failed`, {
            shapeId,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
    }
  }

  cancelOjsWait = waitForValue(probeOjsModule, installOjsBridge, giveUpOnOjs, {
    attempts: OJS_WAIT_ATTEMPTS,
    intervalMs: OJS_WAIT_INTERVAL_MS,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: h => clearTimeout(h as ReturnType<typeof setTimeout>),
  })

  void ensureFigure().then(() => {
    if (!disposed && figure) resolve()
  })
  // Snapshot hydration does not fire store.listen, so a room state that
  // lands after attach converges nothing until the next local change. One
  // delayed pass covers the late joiner; both halves are diff-guarded, so
  // a converged room pays one compare and no writes.
  const convergeTimer = setTimeout(() => {
    if (!disposed) resolve()
  }, 3000)

  const teardown = () => {
    // A wait still pending would otherwise install a panel into a frame
    // this teardown has already finished with.
    cancelOjsWait?.()
    cancelOjsWait = null
    disposed = true
    clearTimeout(convergeTimer)
    if (compactTimer) clearTimeout(compactTimer)
    if (graceTimer) clearTimeout(graceTimer)
    confirmedRemovals.clear()
    removeStoreListener?.()
    removeTabListener?.()
    removeLayoutListeners?.()
    removeManualRPanel?.()
    if (pendingFrame !== null) cancelAnimationFrame(pendingFrame)
    try {
      liveTableVariable?.delete?.()
    } catch {
      // Best effort; the runtime goes away with the iframe regardless.
    }
    livePanel?.remove()
    livePanel = null
    liveTableVariable = null
    overlayResize?.disconnect()
    overlayResize = null
    overlayDiv?.remove()
    overlayDiv = null
    overlaySvg = null
  }
  return teardown
}
