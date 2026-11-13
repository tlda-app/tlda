/**
 * Canvas-marks core (v1): pure data functions with ZERO runtime imports.
 *
 * v1 redesign (Skip, 2026-09-28): a mark counts by WHERE it sits, not by
 * which target it hits. Position in plot coordinates is the observation;
 * the hollow guide dots are a hint for the eye, used here only as
 * calibration — six circles at known data positions, fit to an affine map
 * that converts any mark centroid to (x, y). Units, claiming radii and
 * nearest-dot votes are gone; what remains is geometry plus storage.
 *
 * Kept dependency-free so node can test it without importing tldraw
 * (whose package entry hangs under node) or Plot. Everything here is
 * deterministic and synchronous; the editor wiring, stroke collection,
 * live table/figure and OJS bridge stay in canvasMarksInput, which is
 * verified in the browser instead.
 */

export type VPoint = { x: number; y: number }

/**
 * A tldraw stroke color to its claim, or null when the stroke is not a
 * mark. Red and green come in theme-contrast pairs — dark-mode users pick
 * the light swatches (observed live: eight light-red strokes, zero red) —
 * so both variants of each family claim. Anything else (violet, black,
 * …) is canvas ink, not data, and resolves to nothing by design.
 */
export function claimColor(raw: unknown): 'red' | 'green' | null {
  if (raw === 'red' || raw === 'light-red') return 'red'
  if (raw === 'green' || raw === 'light-green') return 'green'
  return null
}

/**
 * Author-defined mapping for THIS exercise (chapter line 218: men red,
 * women green). Kept apart from the mechanism: another exercise maps
 * red/green to its own values without touching the resolver.
 */
export function wOfClaim(color: 'red' | 'green'): number {
  return color === 'red' ? 0 : 1
}

/**
 * The six warm-up rows' DISPLAY positions (x+jitter.x, y+jitter.y), in the
 * chapter frame's row order (lines 152-157): rows 1-3 are the y=0 group at
 * x = 1.05, 1, 0.95; rows 4-6 are the y=1 group at x = 0.05, 0, -0.05.
 * Calibration only — v1 has no unit identities.
 */
export const GUIDE_DATA_ROWS: VPoint[] = [
  { x: 1.05, y: 0 },
  { x: 1.0, y: 0 },
  { x: 0.95, y: 0 },
  { x: 0.05, y: 1 },
  { x: 0.0, y: 1 },
  { x: -0.05, y: 1 },
]

/**
 * The Berkeley warm-up figure's lattice: both axes binary, ticks at 0
 * and 1. Declared BY THE FIGURE, next to its other declarations — the
 * resolver snaps to whatever lattice it is given and assumes nothing
 * about binary. A continuous axis declares null and passes values
 * through untouched (Skip's "numeric axis · position → number"). Note
 * the guides jitter around the lattice (±.05) while the ticks are
 * exact: calibration and snapping are different declarations.
 */
export const BERKELEY_WARMUP_LATTICE: { x: number[] | null; y: number[] | null } = {
  x: [0, 1],
  y: [0, 1],
}

/**
 * Nearest tick wins; an exact tie reads up (consistent with the
 * department tie-break). A null lattice is the identity.
 */
export function snapToLattice(v: number, ticks: number[] | null): number {
  if (!ticks || ticks.length === 0) return v
  let best = ticks[0]
  for (const t of ticks) {
    const d = Math.abs(t - v)
    const b = Math.abs(best - v)
    if (d < b || (d === b && t > best)) best = t
  }
  return best
}

export type SvgCircle = { cx: number; cy: number; r: number }

/**
 * Pair the six guide circles to their data rows by position: the top row
 * of three, left to right, is frame rows 6, 5, 4; the bottom row is rows
 * 3, 2, 1. Same 3+3 split the old matcher used, but the output is
 * calibration pairs, not identities. Throws unless the figure holds
 * exactly the six guide dots — anything else is a figure this exercise
 * does not understand, and fitting against it would silently misplace
 * every mark.
 */
export function pairGuideDots(
  circles: SvgCircle[],
  guideRows: VPoint[] = GUIDE_DATA_ROWS,
): { cx: number; cy: number; x: number; y: number }[] {
  if (circles.length !== 6) {
    throw new Error(`canvas-marks: expected 6 guide circles, found ${circles.length}`)
  }
  const ys = [...circles].map(c => c.cy).sort((a, b) => a - b)
  const cuts: number[] = []
  for (let i = 1; i < ys.length; i++) cuts.push(ys[i] - ys[i - 1])
  const gapAt = cuts.indexOf(Math.max(...cuts))
  const top = circles
    .filter(c => c.cy <= ys[gapAt])
    .sort((a, b) => a.cx - b.cx)
  const bottom = circles
    .filter(c => c.cy > ys[gapAt])
    .sort((a, b) => a.cx - b.cx)
  if (top.length !== 3 || bottom.length !== 3) {
    throw new Error(
      `canvas-marks: guide dots do not split 3+3 (top=${top.length}, bottom=${bottom.length})`,
    )
  }
  const rows = guideRows
  // Top row, left to right: frame rows 6, 5, 4. Bottom: rows 3, 2, 1.
  const order = [rows[5], rows[4], rows[3], rows[2], rows[1], rows[0]]
  return [...top, ...bottom].map((c, i) => ({ cx: c.cx, cy: c.cy, x: order[i].x, y: order[i].y }))
}

export type AffineFit = { ax: number; bx: number; ay: number; by: number }

/** Least-squares affine fit per axis: x = ax*cx + bx, y = ay*cy + by. */
export function fitAffine(
  pairs: { cx: number; cy: number; x: number; y: number }[],
): AffineFit {
  const fit1d = (cs: number[], vs: number[]) => {
    const n = cs.length
    const mc = cs.reduce((a, c) => a + c, 0) / n
    const mv = vs.reduce((a, v) => a + v, 0) / n
    let num = 0
    let den = 0
    for (let i = 0; i < n; i++) {
      num += (cs[i] - mc) * (vs[i] - mv)
      den += (cs[i] - mc) * (cs[i] - mc)
    }
    if (den === 0) throw new Error('canvas-marks: degenerate calibration axis')
    const a = num / den
    return { a, b: mv - a * mc }
  }
  const fx = fit1d(
    pairs.map(p => p.cx),
    pairs.map(p => p.x),
  )
  const fy = fit1d(
    pairs.map(p => p.cy),
    pairs.map(p => p.y),
  )
  return { ax: fx.a, bx: fx.b, ay: fy.a, by: fy.b }
}

export function viewBoxToData(
  fit: AffineFit,
  cx: number,
  cy: number,
): { x: number; y: number } {
  return { x: fit.ax * cx + fit.bx, y: fit.ay * cy + fit.by }
}

export function dataToViewBox(
  fit: AffineFit,
  x: number,
  y: number,
): { cx: number; cy: number } {
  if (fit.ax === 0 || fit.ay === 0) throw new Error('canvas-marks: singular calibration')
  return { cx: (x - fit.bx) / fit.ax, cy: (y - fit.by) / fit.ay }
}

export type ParsedFigure = {
  circles: SvgCircle[]
  viewBox: { x: number; y: number; w: number; h: number }
}

/**
 * Parse the exercise figure: every `<circle>` is a guide dot by
 * construction of the generating code, and anything else (axes, labels,
 * gridlines) is some other element. Single/double SVG attribute quotes
 * both parse — DOMParser handles that, not this function. Throws on
 * anything unexpected, because resolving against a misread figure
 * manufactures data.
 */
export function parseFigureSvg(svgText: string): ParsedFigure {
  let doc: Document
  try {
    doc = new DOMParser().parseFromString(svgText, 'image/svg+xml')
  } catch (e) {
    throw new Error(
      `canvas-marks: figure SVG did not parse: ${e instanceof Error ? e.message : String(e)}`,
    )
  }
  if (doc.querySelector('parsererror')) {
    throw new Error('canvas-marks: figure SVG did not parse (parsererror)')
  }
  const root = doc.documentElement
  const vb = (root.getAttribute('viewBox') || '')
    .trim()
    .split(/[\s,]+/)
    .map(Number)
  if (vb.length !== 4 || vb.some(v => !Number.isFinite(v))) {
    throw new Error('canvas-marks: figure SVG has no usable viewBox')
  }
  const circles: SvgCircle[] = []
  for (const el of Array.from(doc.querySelectorAll('circle'))) {
    const cx = Number(el.getAttribute('cx'))
    const cy = Number(el.getAttribute('cy'))
    const r = Number(el.getAttribute('r'))
    if (![cx, cy, r].every(Number.isFinite)) {
      throw new Error('canvas-marks: guide circle without numeric cx/cy/r')
    }
    circles.push({ cx, cy, r })
  }
  return { circles, viewBox: { x: vb[0], y: vb[1], w: vb[2], h: vb[3] } }
}

/** A color-claiming stroke with its page-space points, ready to resolve. */
export type PlacedStroke = { id: string; color: 'red' | 'green'; points: VPoint[] }

/** Mean of decoded stroke points: where the mark sits. */
export function centroid(points: VPoint[]): VPoint {
  const n = points.length
  if (n === 0) throw new Error('canvas-marks: centroid of no points')
  let x = 0
  let y = 0
  for (const p of points) {
    x += p.x
    y += p.y
  }
  return { x: x / n, y: y / n }
}

// Dot gate, in viewBox units so it is resolution-independent. A guide dot
// is ~18 units across; observed real dots span 1-17, including zero-height
// pen dabs (a short drag has no measurable minor axis but is dot-sized).
export const DOT_MAX_EXTENT_VB = 60
export const DOT_MIN_ASPECT = 0.2
export const DOT_DAB_EXTENT_VB = 12
export const DOT_TINY_VB = 2
export const DOT_BOUNDS_MARGIN_VB = 20

/**
 * Is this mark a dot at all — Skip's "recognize a dot", as a shape
 * judgement on decoded geometry, explicitly not recognition: a short
 * compact mark inside the plot area is a dot; a long thin stroke, a
 * scribble sprawling across the figure, or ink outside the plot is not
 * and must never become a data row. Points in viewBox coordinates.
 *
 * The floor is his requirement, not a tuning knob: "that way we can
 * draw annotations without getting dots." The classroom canvas will
 * routinely carry pen marks — underlines, crossings-out, arrows, notes
 * — that must stay invisible to the table. Widening this gate to catch
 * an edge case breaks that requirement and needs his word, not ours.
 */
export function isDot(
  points: VPoint[],
  viewBox: { x: number; y: number; w: number; h: number },
): boolean {
  if (points.length === 0) return false
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const p of points) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return false
    minX = Math.min(minX, p.x)
    maxX = Math.max(maxX, p.x)
    minY = Math.min(minY, p.y)
    maxY = Math.max(maxY, p.y)
  }
  const w = maxX - minX
  const h = maxY - minY
  const extent = Math.max(w, h)
  if (extent < DOT_TINY_VB) {
    // A click is a dot by definition; still must sit on the plot.
  } else if (extent <= DOT_DAB_EXTENT_VB) {
    // Dot-sized ink passes regardless of aspect: a short pen drag has
    // no measurable minor axis but is unambiguously a dab, not a line.
  } else {
    if (extent > DOT_MAX_EXTENT_VB) return false
    if (Math.min(w, h) / extent < DOT_MIN_ASPECT) return false
  }
  const c = centroid(points)
  const m = DOT_BOUNDS_MARGIN_VB
  return (
    c.x >= viewBox.x - m &&
    c.x <= viewBox.x + viewBox.w + m &&
    c.y >= viewBox.y - m &&
    c.y <= viewBox.y + viewBox.h + m
  )
}

/** One meta key per datum, keyed on the stable mark identity (shape id). */
export const dotMetaKey = (shapeId: string) => `canvasDot_${shapeId}` as const

/**
 * WHOSE DATUM A STORED ROW IS.
 *
 * Every figure on a page shares one document shape and therefore one meta
 * namespace. Without an owner each resolver would read the other's dots,
 * publish them under its own OJS name, and then blank them as off-figure
 * strays. A row written before figures were named carries no `f` and is
 * Berkeley's — that default is what keeps already-stored student dots
 * resolving instead of silently emptying on first read.
 */
export const dotOwner = (v: { f?: unknown }): string =>
  typeof v.f === 'string' ? v.f : 'berkeley'

/**
 * Wait, briefly, for something that is not there yet.
 *
 * Quarto boots its OJS runtime asynchronously, so the resolver can attach
 * before the runtime exists. Reading it once and giving up is what left a
 * cold load with no live table and no `<figure>_marks`, silently, until
 * something reloaded the frame -- observed on the Candy lab, 1 load in 5.
 *
 * `probe` returns the thing or null. `onReady` runs on the first non-null
 * probe; `onGiveUp` runs if the attempts are exhausted. Both are called at
 * most once, and neither runs after the returned cancel. The timer is
 * injected so this is testable without a DOM or a real clock.
 */
/**
 * The figure's corners, in top-window screen pixels.
 *
 * TWO COORDINATE SPACES MEET HERE, AND THEY ARE NOT THE SAME SCALE. The
 * image's rect comes from inside the iframe, in that document's own layout
 * pixels. The iframe's rect comes from the host, where the canvas has
 * already scaled the element by the camera zoom (and by any CSS scaling of
 * the shape). Adding the first to the second is only correct at 1:1.
 *
 * The error is `img.left * (1 - scale)`, so it grows with the figure's
 * distance from the frame's origin. A chapter figure a few hundred pixels
 * in drifts harmlessly; a deck figure 15000px into a 40000px-wide slide
 * frame moves thousands of pixels at an ordinary zoom, every stroke's
 * centroid then fails the dot gate, and the lab goes silently dead --
 * measured as 0 of 5 strokes resolving at zoom 0.9 and 1 of 1 at zoom 1.0.
 *
 * The scale is taken from the frame itself rather than from the camera, so
 * it also covers CSS scaling of the shape; with nothing else scaling it
 * equals the zoom.
 */
export function figureScreenCorners(
  img: { left: number; top: number; right: number; bottom: number },
  frame: { left: number; top: number; width: number },
  frameLayoutWidth: number,
): { x0: number; y0: number; x1: number; y1: number } {
  const scale = frameLayoutWidth > 0 ? frame.width / frameLayoutWidth : 1
  return {
    x0: frame.left + img.left * scale,
    y0: frame.top + img.top * scale,
    x1: frame.left + img.right * scale,
    y1: frame.top + img.bottom * scale,
  }
}

/**
 * The slice of Observable's runtime this file needs. Declared here rather
 * than cast away, so the two calls below are checked.
 */
export type OjsVariableLike = {
  define: (name: string, inputs: string[], definition: () => unknown) => unknown
}
export type OjsModuleLike = {
  define: (name: string, inputs: string[], definition: () => unknown) => unknown
  redefine: (name: string, value: unknown) => unknown
  variable: () => OjsVariableLike
}

/**
 * Put a value under an OJS name, superseding whatever holds it.
 *
 * REDEFINE FIRST. Observable does not throw when a name is declared twice:
 * it resolves BOTH variables to "defined more than once", so a second
 * `define` poisons the name rather than taking it over. Defining first and
 * falling back to redefine -- which this replaces -- therefore had its
 * cases backwards, and the catch it relied on never ran. It is why a page
 * could not carry its own `<figure>_marks = []` empty state: the resolver
 * broke it on attach instead of superseding it.
 *
 * `redefine` DOES throw when nothing holds the name, which is the signal
 * that this caller owns it. `own` carries that variable between calls so a
 * re-attach reuses it instead of declaring a second one.
 */
export function publishOjsValue(
  mod: OjsModuleLike,
  name: string,
  value: unknown,
  own: { variable: OjsVariableLike | null },
): void {
  try {
    mod.redefine(name, value)
    return
  } catch {
    // Nothing holds the name yet; fall through and take it.
  }
  if (!own.variable) own.variable = mod.variable()
  own.variable.define(name, [], () => value)
}

export function waitForValue<T>(
  probe: () => T | null | undefined,
  onReady: (value: T) => void,
  onGiveUp: () => void,
  opts: {
    attempts: number
    intervalMs: number
    setTimer: (fn: () => void, ms: number) => unknown
    clearTimer: (handle: unknown) => void
  },
): () => void {
  let cancelled = false
  let handle: unknown = null
  let left = opts.attempts

  const settleReady = (value: T) => {
    cancelled = true
    onReady(value)
  }

  const attempt = () => {
    if (cancelled) return
    const value = probe()
    if (value != null) {
      settleReady(value)
      return
    }
    if (--left <= 0) {
      cancelled = true
      onGiveUp()
      return
    }
    handle = opts.setTimer(attempt, opts.intervalMs)
  }

  attempt()

  return () => {
    if (cancelled) return
    cancelled = true
    if (handle !== null) opts.clearTimer(handle)
  }
}

/**
 * One datum: x/y are the LATTICE values (what the table shows, what the
 * means consume); xr/yr keep the raw position (aim evidence — whether
 * people miss or the guides do). Optional for migration: keys written
 * before snapping carry no raw and resolve backfills them.
 *
 * An ERASED dot keeps its key with x/y/w nulled: the row empties in
 * place (j stays, cells blank) instead of vanishing. The key is dropped
 * only by compaction after quiet. All-null or all-numeric; mixed is
 * malformed.
 */
export type DotDatum = {
  x: number | null
  y: number | null
  w: number | null
  j: number
  xr?: number
  yr?: number
}
export type DotRow = {
  j: number
  x: number | null
  y: number | null
  w: number | null
  y0?: number | null
  y1?: number | null
  plotX?: number | null
  pairJ?: number
}

export type PotentialOutcomePair = {
  j: number
  x: number
  y0: number | null
  y1: number | null
  x0: number
  x1: number
}

/**
 * Assign display indices: existing dots keep theirs; each new dot takes
 * the lowest free index, else appends. j is a display position, never an
 * identity — the meta key carries identity, so a replaced dot cannot
 * inherit the old one's data.
 */
export function assignJ(
  current: Map<string, number>,
  dotIds: string[],
): Map<string, number> {
  const out = new Map(current)
  const used = new Set(out.values())
  let next = 1
  const lowestFree = () => {
    while (used.has(next)) next++
    return next
  }
  for (const id of dotIds) {
    if (out.has(id)) continue
    const j = lowestFree()
    out.set(id, j)
    used.add(j)
  }
  return out
}

/**
 * Compaction after quiet: re-rank to 1..n preserving j order (shape id
 * breaks ties, deterministically across sessions). Returns null when the
 * numbering is already dense, so callers can skip the rewrite — and with
 * it any label churn.
 */
export function compactJ(current: Map<string, number>): Map<string, number> | null {
  const entries = [...current.entries()].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))
  let dense = true
  entries.forEach(([_, j], i) => {
    if (j !== i + 1) dense = false
  })
  if (dense) return null
  const out = new Map<string, number>()
  entries.forEach(([id], i) => out.set(id, i + 1))
  return out
}

/** Dots as OJS rows, in j order: Skip's j | x_j | y_j plus the group. */
export function dotRows(
  dots: { id: string; x: number | null; y: number | null; w: number | null; j: number }[],
): DotRow[] {
  return [...dots]
    .sort((a, b) => a.j - b.j)
    .map(d => ({ j: d.j, x: d.x, y: d.y, w: d.w }))
}

/**
 * Group colors, exactly ggplot's default hue pair — the chapter's own
 * reds and teals (\textcolor[RGB]{248,118,109} / {0,191,196}), so the
 * live table and the annotations match the figure students see.
 */
export const GROUP_COLORS = ['#F8766D', '#00BFC4'] as const

/** One rendered summary: a pointrange or an overall-mean line, in DATA units. */
export type LivePointrange = { x: number; y: number; ymin: number; ymax: number; w: number; n: number }
export type LiveHline = { y: number; w: number; n: number }

/**
 * solution.grid's summaries, computed from live dots: per-column group
 * means as pointranges plus the two overall means as horizontal lines.
 * Reproduces the chapter's geometry, not a new design — dodge
 * x+.02*(2w-1), fixed arms ±.08 ("don't worry about the length of the
 * arms"), dashed overall lines. Columns are the two departments: live x
 * is continuous, so a dot belongs to its nearest column (x<0.5 → 0,
 * else 1; an exact 0.5 reads as department 1). Empty groups draw
 * nothing; a singleton draws its point with no arms.
 */
export function computeAnnotations(dots: { x: number | null; y: number | null; w: number | null }[]): {
  pointranges: LivePointrange[]
  hlines: LiveHline[]
} {
  const colOf = (x: number) => (x < 0.5 ? 0 : 1)
  const cells = new Map<string, { x: number; w: number; ys: number[] }>()
  const overall = new Map<number, number[]>()
  for (const d of dots) {
    // Emptied rows carry no position: means consume bound dots only.
    if (d.w !== 0 && d.w !== 1) continue
    if (typeof d.x !== 'number' || typeof d.y !== 'number') continue
    const col = colOf(d.x)
    const key = `${d.w}:${col}`
    let cell = cells.get(key)
    if (!cell) {
      cell = { x: col, w: d.w, ys: [] }
      cells.set(key, cell)
    }
    cell.ys.push(d.y)
    let all = overall.get(d.w)
    if (!all) {
      all = []
      overall.set(d.w, all)
    }
    all.push(d.y)
  }
  const mean = (ys: number[]) => ys.reduce((a, y) => a + y, 0) / ys.length
  const pointranges = [...cells.values()].map(c => {
    const y = mean(c.ys)
    const arm = c.ys.length > 1 ? 0.08 : 0
    return {
      x: c.x + 0.02 * (2 * c.w - 1),
      y,
      ymin: y - arm,
      ymax: y + arm,
      w: c.w,
      n: c.ys.length,
    }
  })
  const hlines = [...overall.entries()].map(([w, ys]) => ({ y: mean(ys), w, n: ys.length }))
  return { pointranges, hlines }
}

/**
 * WHAT MAKES ONE FIGURE DIFFERENT FROM ANOTHER.
 *
 * v1 resolved exactly one figure and said so in four places: the img
 * selector, two OJS names, the guide rows and the lattice. The mechanism
 * around them was already general — `fitAffine` takes its pairs,
 * `snapToLattice` takes its ticks and a null axis passes through — so the
 * only thing standing between this resolver and a second exercise was that
 * those four facts were constants rather than arguments.
 *
 * This is that descriptor. A new exercise declares one; it does not get a
 * copy of the resolver. Two attach functions would be two answers to the
 * same question, and the second one is always the one nobody updates.
 *
 * `guideRows` is calibration ONLY — six circles at known data positions,
 * fit to an affine map. It is not a claim about units, and the guides may
 * jitter around the lattice while the ticks stay exact.
 */
export type FigureDescriptor = {
  /** Stable id, for logs and for keying one attach per figure per frame. */
  key: string
  /** Substring of the figure's filename. The chunk label survives nowhere else. */
  selector: string
  /** OJS base name: `<ojsName>_marks` and `<ojsName>_live_table`. */
  ojsName: string
  /** The six guide circles' data positions, in the figure's own row order. */
  guideRows: VPoint[]
  /** Ticks per axis; null is a continuous axis and passes values through. */
  lattice: { x: number[] | null; y: number[] | null }
  /**
   * Text that identifies the page this figure belongs to. Present and the
   * figure missing is a selector bug and says so loudly; absent, the page
   * never held the exercise and says nothing. Optional: a figure with no
   * marker is simply quiet when it does not match.
   */
  pageMarker?: string
  /**
   * Whether the resolver draws its own mean annotations on the figure.
   *
   * `computeAnnotations` buckets x into two columns at 0.5 — Berkeley's
   * departments. Candy's x is the person, 1 to 10, so every dot would fall
   * in one bucket and the means would be drawn across a layout that does
   * not exist. Candy's statistics belong in OJS beside the grid, computed
   * from its rows, which is where the sampling and the estimate already
   * live. A figure that wants different annotations declares its own; it
   * does not inherit Berkeley's geometry by default.
   */
  annotate: boolean
  /** Use the snapped card coordinate for labels; omission keeps stroke slots. */
  labelBy?: 'x'
  /**
   * A CSS selector for the element the figure sits inside, when the figure
   * was declared by the document rather than registered here. The image is
   * then looked up inside that element, so the declaration — not a filename
   * — says which image is drawable. Absent for the built-in figures, which
   * are still found by `selector` anywhere on the page.
   */
  containerSelector?: string
  /**
   * Optional figure mode. `'potential-outcomes'` pairs w=0 (Y(0)) and w=1
   * (Y(1)) marks at the same unit/x coordinate, dodges them horizontally
   * (`plotX`), and draws a subtle gray connecting segment between them.
   */
  mode?: 'potential-outcomes' | 'standard'
  /** Optional default R expression for the manual WebR fallback input panel. */
  defaultR?: string
}

/** Reveal leaves later slides' images in data-src until navigation. */
export function findFigureImage(
  doc: Pick<Document, 'querySelector' | 'baseURI'>,
  selector: string,
  containerSelector?: string,
): { image: HTMLImageElement; source: string } | null {
  const query = selector
    ? `img[src*="${selector}"], img[data-src*="${selector}"]`
    : 'img[src], img[data-src]'
  let root: Pick<Document, 'querySelector'> = doc
  if (containerSelector) {
    const within = doc.querySelector(containerSelector)
    if (!within) return null
    root = within as unknown as Pick<Document, 'querySelector'>
  }
  const image = root.querySelector<HTMLImageElement>(query)
  if (!image) return null
  const source = image.getAttribute('src') || image.getAttribute('data-src')
  // Read the SVG for calibration without eagerly loading later-slide images.
  return source ? { image, source: new URL(source, doc.baseURI).href } : null
}

export const BERKELEY_FIGURE: FigureDescriptor = {
  key: 'berkeley',
  selector: 'exercise-grid-no-solution-1',
  ojsName: 'berkeley',
  guideRows: GUIDE_DATA_ROWS,
  lattice: BERKELEY_WARMUP_LATTICE,
  pageMarker: "Berkeley Admissions and Simpson's Paradox",
  annotate: true,
}

/**
 * The Candy-day population grid, declared by candy-writer (chat#9787729).
 * x is the person j, y is the preference (0 prefers A, 1 prefers B), and
 * the ink colour is the prime that person chose — red 0, green 1. The
 * group is NOT on the x axis deliberately: if the column were the prime,
 * the colour would only repeat it and colouring a circle would stop being
 * the student's elective choice.
 *
 * ORDER MATTERS AND IS NOT THE ORDER YOU WOULD WRITE.
 * `pairGuideDots` sorts the circles by cy then cx and reads them back as
 * `[rows[5], rows[4], rows[3], rows[2], rows[1], rows[0]]` — top row left
 * to right, then bottom row left to right. So indices 3-5 are the TOP row
 * (here y = 1, which plots higher and therefore has the smaller cy) in
 * DESCENDING x, and 0-2 are the bottom row the same way. Writing these
 * ascending would calibrate the fit mirrored and every dot would land on
 * the wrong person.
 */
export const CANDY_FIGURE: FigureDescriptor = {
  key: 'candy',
  selector: 'candy-lab-grid-1',
  ojsName: 'candy',
  guideRows: [
    { x: 3, y: 0 },
    { x: 2, y: 0 },
    { x: 1, y: 0 },
    { x: 6, y: 1 },
    { x: 5, y: 1 },
    { x: 4, y: 1 },
  ],
  lattice: { x: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], y: [0, 1] },
  annotate: false,
  // The slide that carries the grid. Without a marker an exhausted wait
  // is silent, because silence is the correct answer for the hundreds of
  // pages that simply are not this exercise -- which would leave a dead
  // Candy lab reporting nothing at all. This is deliberately the heading
  // of the slide holding the figure rather than the deck's title: if the
  // two ever part company, the figure is what matters. Renaming that
  // slide costs the loud report, not the resolver.
  pageMarker: 'Draw our population',
}

/** Separate teaching roles share calibration, never their observations. */
export const CANDY_ROLE_FIGURES: FigureDescriptor[] = [
  ['candy-notation-grid-1', 'candy_notation'],
  ['candy-survey-grid-1', 'candy_survey'],
  ['candy-experiment-grid-1', 'candy_experiment'],
  ['candy-potential-grid-1', 'candy_potential'],
].map(([selector, ojsName]) => ({
  ...CANDY_FIGURE,
  key: ojsName,
  selector,
  ojsName,
  labelBy: 'x' as const,
  // The legacy slide marker does not identify these separate role grids.
  pageMarker: undefined,
}))

/** Every figure the resolver will attach to. Order is not significant. */
export const FIGURE_DESCRIPTORS: FigureDescriptor[] = [
  BERKELEY_FIGURE, CANDY_FIGURE, ...CANDY_ROLE_FIGURES,
]

/**
 * A FIGURE THE DOCUMENT DECLARES, instead of one registered above.
 *
 * Every descriptor above names one figure by its filename and hard-codes
 * its guide positions, so a new deck or chapter could not have a drawable
 * grid without editing this file and deploying the app. The author already
 * knows all of it — they drew the six anchor circles — so they say it where
 * they draw them, in a fenced div around the figure's own chunk:
 *
 *     ::: {.canvas-marks data-ojs-name="georgia_sample"
 *          data-guides="1,0 2,0 3,0 4,1 5,1 6,1"
 *          data-x-ticks="1:10" data-y-ticks="0,1"}
 *     ```{r}
 *     #| label: georgia-sample-grid
 *     ...ggplot with six invisible anchor points at those positions...
 *     ```
 *     :::
 *
 * Quarto passes those attributes through to the rendered HTML unchanged,
 * and the image is then found INSIDE the declaring div, so the declaration
 * rather than a filename says which image is drawable.
 *
 * GUIDE ORDER IS NOT THE AUTHOR'S PROBLEM. `pairGuideDots` wants the six
 * points in a particular order that mirrors how it sorts the circles out
 * of the SVG, which is the trap the Candy descriptor's comment is mostly
 * about. The author writes the points in any order they like and
 * `orderGuideRows` puts them in the order the pairing expects.
 */
export const DECLARED_FIGURE_CLASS = 'canvas-marks'
export const DECLARED_FIGURE_SELECTOR = `.${DECLARED_FIGURE_CLASS}[data-ojs-name]`

/** A name OJS can actually bind, so `<name>_marks` is a usable variable. */
const OJS_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * More ticks than this is not an axis anyone reads off a plot, and building
 * the array is the expensive part of a bad declaration.
 */
export const MAX_LATTICE_TICKS = 10000

/**
 * Put author-declared guide points into the order `pairGuideDots` pairs
 * against: the low band first, then the high band, each in DESCENDING x.
 * That is the order the hand-written descriptors above are already in —
 * Candy's `3,0 2,0 1,0 6,1 5,1 4,1` is exactly this — so one pairing rule
 * still serves both, and the ordering rule lives in one place instead of
 * in each author's head.
 */
export function orderGuideRows(points: VPoint[]): VPoint[] {
  if (points.length !== 6) {
    throw new Error(`expected 6 guide points, found ${points.length}`)
  }
  const ys = [...points].map(p => p.y).sort((a, b) => a - b)
  let gapAt = 0
  let widest = -Infinity
  for (let i = 1; i < ys.length; i++) {
    if (ys[i] - ys[i - 1] > widest) {
      widest = ys[i] - ys[i - 1]
      gapAt = i - 1
    }
  }
  const byX = (a: VPoint, b: VPoint) => b.x - a.x
  const low = points.filter(p => p.y <= ys[gapAt]).sort(byX)
  const high = points.filter(p => p.y > ys[gapAt]).sort(byX)
  if (low.length !== 3 || high.length !== 3) {
    throw new Error(
      `guide points do not split 3 low and 3 high (low=${low.length}, high=${high.length})`,
    )
  }
  return [...low, ...high]
}

/**
 * `"1,0 2,0; 3,1"` — whitespace or semicolons between points, comma inside.
 *
 * A point is exactly two coordinates and both have to be there. `"1,"` used
 * to pass as `{x: 1, y: 0}`, because `Number("")` is 0, and `"1,0,999"` used
 * to pass as its first two — in both cases the figure calibrates against a
 * position the author never wrote, which moves every dot on the grid and
 * looks like data rather than like a mistake.
 */
export function parseGuidePoints(raw: string): VPoint[] {
  const points = raw
    .split(/[;\s]+/)
    .map(s => s.trim())
    .filter(Boolean)
    .map(pair => {
      const parts = pair.split(',')
      if (parts.length !== 2 || parts.some(part => part.trim() === '')) {
        throw new Error(`data-guides: "${pair}" is not an x,y point — each point is exactly two coordinates`)
      }
      const [x, y] = parts.map(Number)
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new Error(`data-guides: "${pair}" is not an x,y point — both coordinates have to be numbers`)
      }
      return { x, y }
    })
  return orderGuideRows(points)
}

/**
 * `"1:10"` is the inclusive integer range, `"0,1"` an explicit list, and
 * an omitted or empty value is a continuous axis that passes values
 * through untouched.
 */
export function parseLatticeTicks(
  raw: string | null | undefined,
  attribute = 'the tick list',
): number[] | null {
  const text = (raw || '').trim()
  if (!text) return null
  const range = text.match(/^(-?\d+)\s*:\s*(-?\d+)$/)
  if (range) {
    const from = Number(range[1])
    const to = Number(range[2])
    // Past the safe integers, `v += 1` does not advance, so the loop below
    // would spin forever -- and it runs inside the synchronous scan, so it
    // takes the whole page with it, not just this grid. A range nobody could
    // mean is refused rather than counted.
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) {
      throw new Error(
        `${attribute}: "${text}" is out of range — an axis runs between whole numbers up to ${Number.MAX_SAFE_INTEGER}`,
      )
    }
    const span = Math.abs(to - from) + 1
    if (span > MAX_LATTICE_TICKS) {
      throw new Error(
        `${attribute}: "${text}" asks for ${span} ticks and the most an axis takes is ${MAX_LATTICE_TICKS}`,
      )
    }
    const step = to >= from ? 1 : -1
    const ticks: number[] = []
    for (let v = from; step > 0 ? v <= to : v >= to; v += step) ticks.push(v)
    return ticks
  }
  const ticks = text.split(/[,\s]+/).filter(Boolean).map(Number)
  if (!ticks.length || ticks.some(v => !Number.isFinite(v))) {
    throw new Error(`${attribute}: "${text}" is not a tick list or an n:m range`)
  }
  if (ticks.length > MAX_LATTICE_TICKS) {
    throw new Error(
      `${attribute}: "${text}" lists ${ticks.length} ticks and the most an axis takes is ${MAX_LATTICE_TICKS}`,
    )
  }
  return ticks
}

/**
 * Read every figure this document declares. A malformed declaration is
 * reported with the attribute that is wrong and then skipped, so one bad
 * grid does not take the page's other grids down with it.
 */
export function declaredFigureDescriptors(
  doc: Pick<Document, 'querySelectorAll'>,
  onBadDeclaration: (message: string) => void = () => {},
): FigureDescriptor[] {
  const figures: FigureDescriptor[] = []
  const elements = Array.from(doc.querySelectorAll(DECLARED_FIGURE_SELECTOR))

  // A NAME USED TWICE IS UNUSABLE, whichever declaration is otherwise sound.
  // The container selector finds an element by its name, so if one element
  // carries a name and a second one does too, the selector cannot say which
  // the descriptor meant -- and would hand the accepted declaration the
  // REJECTED one's figure, which is a grid calibrated against someone else's
  // picture. Both are refused, so the author fixes the name rather than
  // wondering why their dots land in the wrong places.
  const nameCounts = new Map<string, number>()
  for (const el of elements) {
    const raw = el.getAttribute('data-ojs-name') || ''
    nameCounts.set(raw, (nameCounts.get(raw) || 0) + 1)
  }
  const reportedDuplicate = new Set<string>()

  for (const el of elements) {
    // NOT trimmed: the name goes into an attribute selector, so a padded
    // spelling would be accepted here and then match no element at all.
    const ojsName = el.getAttribute('data-ojs-name') || ''
    const where = `canvas-marks figure "${ojsName || '(unnamed)'}"`
    if (!OJS_NAME.test(ojsName)) {
      onBadDeclaration(
        `${where}: data-ojs-name must be a plain identifier such as "georgia_sample", ` +
          `with no spaces around it`,
      )
      continue
    }
    if (FIGURE_DESCRIPTORS.some(f => f.ojsName === ojsName)) {
      onBadDeclaration(
        `${where}: that data-ojs-name already belongs to a figure registered in ` +
          `canvasMarksCore, which publishes the same OJS names; choose another`,
      )
      continue
    }
    if ((nameCounts.get(ojsName) || 0) > 1) {
      if (!reportedDuplicate.has(ojsName)) {
        reportedDuplicate.add(ojsName)
        onBadDeclaration(
          `${where}: ${nameCounts.get(ojsName)} figures on this page declare that ` +
            `data-ojs-name, so none of them can be told apart; names are the OJS ` +
            `variables the grids publish, and they must differ`,
        )
      }
      continue
    }
    try {
      const guides = el.getAttribute('data-guides')
      if (!guides) throw new Error('data-guides is required: six "x,y" points')
      const modeAttr = el.getAttribute('data-mode')?.trim()
      const mode: 'potential-outcomes' | 'standard' | undefined =
        modeAttr === 'potential-outcomes'
          ? 'potential-outcomes'
          : modeAttr === 'standard'
            ? 'standard'
            : undefined
      const defaultR = el.getAttribute('data-default-r')?.trim() || undefined
      figures.push({
        key: `declared:${ojsName}`,
        selector: '',
        containerSelector: `.${DECLARED_FIGURE_CLASS}[data-ojs-name="${ojsName}"]`,
        ojsName,
        guideRows: parseGuidePoints(guides),
        lattice: {
          x: parseLatticeTicks(el.getAttribute('data-x-ticks'), 'data-x-ticks'),
          y: parseLatticeTicks(el.getAttribute('data-y-ticks'), 'data-y-ticks'),
        },
        annotate: el.getAttribute('data-annotate') === 'true',
        labelBy: el.getAttribute('data-label-by') === 'x' ? 'x' : undefined,
        ...(mode ? { mode } : {}),
        ...(defaultR ? { defaultR } : {}),
      })
    } catch (e) {
      onBadDeclaration(`${where}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return figures
}

const round4 = (v: number): number => Math.round(v * 10000) / 10000

/**
 * Horizontal dodge distance (`sep` in `plotX = x + sep * (2*w - 1)`) scaled to
 * the figure's x-axis span: 0.08 on small integer unit grids (e.g. 1:6 in
 * `candy_potential_plot`), 0.15 on wider covariate axes (e.g. 8:20 in
 * `potential.outcome.plot`).
 */
export function computePotentialOutcomeSep(
  latticeX?: number[] | null,
  guideRows?: VPoint[],
): number {
  let span = 0
  if (latticeX && latticeX.length >= 2) {
    span = Math.abs(latticeX[latticeX.length - 1] - latticeX[0])
  } else if (guideRows && guideRows.length >= 2) {
    const xs = guideRows.map(g => g.x)
    span = Math.max(...xs) - Math.min(...xs)
  }
  if (span <= 0) return 0.08
  if (span <= 1.5) return 0.04
  if (span <= 6) return 0.08
  if (span >= 10) return 0.15
  return round4(Math.min(0.15, Math.max(0.08, span * 0.015)))
}

/**
 * Pair w=0 (Y(0), red) and w=1 (Y(1), green) rows that share the same snapped
 * x coordinate, computing horizontal position-dodge (`plotX = x + clusterOffset ± sep`)
 * and paired potential-outcome records `{ j, x, y0, y1, x0, x1 }`.
 *
 * When multiple pairs land on the same discrete `x` (repeat observations at a
 * cluster), each pair k is also symmetrically dodged across the cluster so
 * neither the points nor their connecting segments stack on top of each other.
 */
export function pairPotentialOutcomes(
  rows: DotRow[],
  opts?: { sep?: number; latticeX?: number[] | null; guideRows?: VPoint[] },
): { rows: DotRow[]; pairs: PotentialOutcomePair[] } {
  const sep = opts?.sep ?? computePotentialOutcomeSep(opts?.latticeX, opts?.guideRows)
  const cloned: DotRow[] = rows.map(r => ({ ...r }))
  const byX = new Map<number, { zeros: DotRow[]; ones: DotRow[] }>()

  for (const r of cloned) {
    if (typeof r.x !== 'number' || typeof r.y !== 'number' || (r.w !== 0 && r.w !== 1)) continue
    let group = byX.get(r.x)
    if (!group) {
      group = { zeros: [], ones: [] }
      byX.set(r.x, group)
    }
    if (r.w === 0) group.zeros.push(r)
    else group.ones.push(r)
  }

  const sortedXs = [...byX.keys()].sort((a, b) => a - b)
  const pairs: PotentialOutcomePair[] = []
  let seqJ = 1

  for (const x of sortedXs) {
    const group = byX.get(x)!
    const m = Math.max(group.zeros.length, group.ones.length)
    for (let k = 0; k < m; k++) {
      const r0 = group.zeros[k] ?? null
      const r1 = group.ones[k] ?? null
      const clusterOffset = m > 1 ? (k - (m - 1) / 2) * (sep * 0.9) : 0
      const x0 = round4(x + clusterOffset - sep)
      const x1 = round4(x + clusterOffset + sep)
      const y0 = r0 ? r0.y : null
      const y1 = r1 ? r1.y : null
      const pairJ =
        m === 1 &&
        opts?.latticeX &&
        opts.latticeX.includes(x) &&
        Number.isInteger(x) &&
        opts.latticeX[0] === 1
          ? x
          : seqJ
      seqJ++
      pairs.push({ j: pairJ, x, y0, y1, x0, x1 })
      if (r0) {
        r0.y0 = y0
        r0.y1 = y1
        r0.plotX = x0
        r0.pairJ = pairJ
      }
      if (r1) {
        r1.y0 = y0
        r1.y1 = y1
        r1.plotX = x1
        r1.pairJ = pairJ
      }
    }
  }

  return { rows: cloned, pairs }
}

export type OverlaySegment = { x1: number; y1: number; x2: number; y2: number }
export type OverlayPoint = { x: number; y: number; w: number; dodged: boolean }

/**
 * Compute overlay segments and dodged point positions for `#canvas-marks-annotations`.
 * - In `'potential-outcomes'` mode: returns gray connecting segments between
 *   paired (x0, y0) and (x1, y1) and dodged endpoint positions.
 * - In `'standard'` mode: when multiple marks share the same snapped (x, y)
 *   cluster, dodges them symmetrically along x so repeat observations stay visible.
 */
export function computeDodgedPoints(
  dots: { x: number; y: number; w: number }[],
  fig: Pick<FigureDescriptor, 'mode' | 'lattice' | 'guideRows'>,
): { segments: OverlaySegment[]; points: OverlayPoint[] } {
  const sep = computePotentialOutcomeSep(fig.lattice?.x, fig.guideRows)
  if (fig.mode === 'potential-outcomes') {
    const asRows: DotRow[] = dots.map((d, idx) => ({
      j: idx + 1,
      x: d.x,
      y: d.y,
      w: d.w,
    }))
    const { pairs } = pairPotentialOutcomes(asRows, {
      sep,
      latticeX: fig.lattice?.x,
      guideRows: fig.guideRows,
    })
    const segments: OverlaySegment[] = []
    const points: OverlayPoint[] = []
    for (const p of pairs) {
      if (p.y0 !== null && p.y1 !== null) {
        segments.push({ x1: p.x0, y1: p.y0, x2: p.x1, y2: p.y1 })
      }
      if (p.y0 !== null) {
        points.push({ x: p.x0, y: p.y0, w: 0, dodged: true })
      }
      if (p.y1 !== null) {
        points.push({ x: p.x1, y: p.y1, w: 1, dodged: true })
      }
    }
    return { segments, points }
  }

  // Standard mode: cluster repeat observations at identical (x, y)
  const byXY = new Map<string, { x: number; y: number; w: number }[]>()
  for (const d of dots) {
    if (d.w !== 0 && d.w !== 1) continue
    if (!Number.isFinite(d.x) || !Number.isFinite(d.y)) continue
    const key = `${d.x}:${d.y}`
    let bucket = byXY.get(key)
    if (!bucket) {
      bucket = []
      byXY.set(key, bucket)
    }
    bucket.push(d)
  }

  const points: OverlayPoint[] = []
  for (const bucket of byXY.values()) {
    const m = bucket.length
    for (let k = 0; k < m; k++) {
      const d = bucket[k]
      const offset = m > 1 ? (k - (m - 1) / 2) * sep : 0
      points.push({
        x: round4(d.x + offset),
        y: d.y,
        w: d.w,
        dodged: m > 1,
      })
    }
  }
  return { segments: [], points }
}

/**
 * What `#canvas-marks-annotations` draws for one resolve. Point circles are
 * drawn only for R `data.frame` input, where nothing is on the canvas. With
 * canvas dotting, the reader's own ink stroke is the dot: a circle drawn
 * beside it (dodged or snapped) makes one dot look like two.
 */
export function overlayMarks(
  dots: { x: number; y: number; w: number }[],
  fig: Pick<FigureDescriptor, 'mode' | 'lattice' | 'guideRows'>,
  manualActive: boolean,
): { segments: OverlaySegment[]; points: OverlayPoint[] } {
  const { segments, points } = computeDodgedPoints(dots, fig)
  return { segments, points: manualActive ? points : [] }
}

/**
 * Whether the figure's default R input should drive it: only while nothing is
 * dotted on the canvas and the reader has not cleared it to dot by hand.
 */
export function shouldApplyDefaultR(state: { canvasDots: number; cleared: boolean }): boolean {
  return state.canvasDots === 0 && !state.cleared
}

export type RControlRect = { left: number; top: number; right: number; width: number; height: number }

/**
 * Document positions for the R toggle and its popover, from the figure's
 * viewport rect. Both are absolutely positioned on the body, so neither takes
 * layout space on the slide. The toggle sits in the figure's top-right corner;
 * the popover opens to the right of the figure and is clamped inside the
 * viewport. Null when the figure has no box (hidden tab or off-screen slide).
 */
export function rControlLayout(
  fig: RControlRect,
  viewport: { width: number; height: number; scrollX: number; scrollY: number },
  sizes: { button: number; popoverWidth: number; margin?: number } = { button: 22, popoverWidth: 380 },
): { button: { left: number; top: number }; popover: { left: number; top: number; width: number } } | null {
  if (!(fig.width > 0) || !(fig.height > 0)) return null
  const margin = sizes.margin ?? 12
  const width = Math.max(0, Math.min(sizes.popoverWidth, viewport.width - 2 * margin))
  const button = {
    left: fig.right - sizes.button - 4 + viewport.scrollX,
    top: fig.top + 4 + viewport.scrollY,
  }
  let left = fig.right + 8
  if (left + width > viewport.width - margin) left = viewport.width - margin - width
  left = Math.max(margin, left)
  const top = Math.max(margin, Math.min(fig.top, viewport.height - margin - 200))
  return { button, popover: { left: left + viewport.scrollX, top: top + viewport.scrollY, width } }
}

/**
 * Synthesize a clean, immediately runnable default R `data.frame(...)`
 * expression for the manual WebR fallback input panel on a `.canvas-marks` figure.
 */
export function defaultRCodeForFigure(fig: FigureDescriptor): string {
  if (fig.defaultR && fig.defaultR.trim()) return fig.defaultR.trim()

  const xs =
    fig.lattice.x && fig.lattice.x.length > 0
      ? fig.lattice.x.slice(0, 6)
      : [...new Set(fig.guideRows.map(g => g.x))].sort((a, b) => a - b).slice(0, 6)
  const n = Math.max(2, xs.length || 6)
  const xList = xs.length > 0 ? xs : Array.from({ length: n }, (_, i) => i + 1)

  const ys =
    fig.lattice.y && fig.lattice.y.length > 0
      ? [...fig.lattice.y].sort((a, b) => a - b)
      : [...new Set(fig.guideRows.map(g => g.y))].sort((a, b) => a - b)
  const yLow = ys[0] ?? 0
  const yHigh = ys[ys.length - 1] ?? 1
  const yMid = ys[Math.floor(ys.length / 2)] ?? yLow

  if (fig.mode === 'potential-outcomes') {
    const y0s = xList.map((_, i) => (i % 2 === 0 ? yLow : yMid))
    const y1s = xList.map((_, i) => (i % 2 === 0 ? yHigh : yMid))
    const isSeq = xList.every((v, i) => v === i + 1)
    const xLine = isSeq ? `  j = 1:${xList.length},` : `  x = c(${xList.join(', ')}),`
    return [
      'data.frame(',
      xLine,
      `  y0 = c(${y0s.join(', ')}),`,
      `  y1 = c(${y1s.join(', ')})`,
      ')',
    ].join('\n')
  }

  const yVals = xList.map((_, i) => (i % 2 === 0 ? yLow : yHigh))
  const wVals = xList.map((_, i) => i % 2)
  return [
    'data.frame(',
    `  x = c(${xList.join(', ')}),`,
    `  y = c(${yVals.join(', ')}),`,
    `  w = c(${wVals.join(', ')})`,
    ')',
  ].join('\n')
}

function toFiniteNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function toWValue(v: unknown): 0 | 1 | null {
  if (v === 0 || v === '0' || v === false) return 0
  if (v === 1 || v === '1' || v === true) return 1
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase()
    if (s === 'red' || s === 'control' || s === 'a') return 0
    if (s === 'green' || s === 'treated' || s === 'treatment' || s === 'b') return 1
  }
  return null
}

/**
 * Convert an R `data.frame` (serialized either as an array of row objects or a
 * column-oriented object) into `DotRow[]` snapped to `fig.lattice` (and paired
 * when `fig.mode === 'potential-outcomes'`).
 *
 * Supports both:
 * - Standard long schema: `(x, y, w)` or `(j, y, w)`
 * - Potential-outcomes wide schema: `(j, y0, y1)` or `(x, y0, y1)`
 */
export function parseRDataFrameToDots(raw: unknown, fig: FigureDescriptor): DotRow[] {
  let records: Record<string, unknown>[] = []
  if (Array.isArray(raw)) {
    records = raw.filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
  } else if (raw && typeof raw === 'object') {
    const cols = raw as Record<string, unknown>
    const keys = Object.keys(cols)
    const len = keys.reduce((max, k) => {
      const val = cols[k]
      return Array.isArray(val) ? Math.max(max, val.length) : max
    }, 0)
    for (let i = 0; i < len; i++) {
      const rec: Record<string, unknown> = {}
      for (const k of keys) {
        const val = cols[k]
        rec[k] = Array.isArray(val) ? val[i] : val
      }
      records.push(rec)
    }
  }

  const out: DotRow[] = []
  let nextJ = 1

  for (let i = 0; i < records.length; i++) {
    const rec = records[i]
    const hasWidePO =
      'y0' in rec || 'Y0' in rec || 'y1' in rec || 'Y1' in rec
    const rawX = toFiniteNumber(rec.x ?? rec.X ?? rec.j ?? rec.J ?? i + 1)
    if (rawX === null) continue
    const x = snapToLattice(rawX, fig.lattice.x)

    if (hasWidePO) {
      const rawY0 = toFiniteNumber(rec.y0 ?? rec.Y0)
      const rawY1 = toFiniteNumber(rec.y1 ?? rec.Y1)
      if (rawY0 !== null) {
        out.push({
          j: nextJ++,
          x,
          y: snapToLattice(rawY0, fig.lattice.y),
          w: 0,
        })
      }
      if (rawY1 !== null) {
        out.push({
          j: nextJ++,
          x,
          y: snapToLattice(rawY1, fig.lattice.y),
          w: 1,
        })
      }
    } else {
      const rawY = toFiniteNumber(rec.y ?? rec.Y)
      const w = toWValue(rec.w ?? rec.W ?? 0)
      if (rawY === null || w === null) continue
      out.push({
        j: nextJ++,
        x,
        y: snapToLattice(rawY, fig.lattice.y),
        w,
      })
    }
  }

  if (fig.mode === 'potential-outcomes') {
    return pairPotentialOutcomes(out, {
      latticeX: fig.lattice.x,
      guideRows: fig.guideRows,
    }).rows
  }
  return out
}
