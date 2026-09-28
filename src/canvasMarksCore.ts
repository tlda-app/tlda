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
  const rows = GUIDE_DATA_ROWS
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
export type DotRow = { j: number; x: number | null; y: number | null; w: number | null }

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
