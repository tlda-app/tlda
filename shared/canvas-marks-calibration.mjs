// Calibrating a drawable figure from its declared lattice.
//
// A `.canvas-marks` figure declares where its guide circles sit in data units
// (`data-guides="1,0 2,0 ..."`), and its SVG holds those circles in viewBox
// units. The fit is per axis: the declared positions' distinct values on that
// axis are k columns (or rows), the circles' coordinates on that axis fall into
// k groups, and the group centres map in order onto the sorted values. Any
// number of guide points works, at least two distinct values per axis, and so
// does a figure that draws several circles per slot -- a dodged pair at
// j +/- 0.14 centres on j.
//
// Shared by the browser resolver (src/canvasMarksCore.ts) and the build's
// check of each declared figure, so a figure the reader cannot calibrate is
// reported by the build that produced it, with the same reason.

/**
 * `"1,0 2,0; 3,1"` -- whitespace or semicolons between points, comma inside.
 * A point is exactly two numeric coordinates; `"1,"` and `"1,0,999"` are
 * refused rather than read as a position the author never wrote.
 */
export function parseGuidePoints(raw) {
  const points = String(raw ?? '')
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
  for (const axis of ['x', 'y']) {
    const distinct = new Set(points.map(p => p[axis])).size
    if (distinct < 2) {
      throw new Error(`data-guides: ${distinct} distinct ${axis} value(s) — calibration needs at least 2 on each axis`)
    }
  }
  return points
}

/**
 * Sorted values cut into k groups at the k-1 widest gaps; returns the group
 * centres, ascending. Refuses when the figure holds fewer coordinates than
 * groups, or when a cut gap is no wider than a gap inside a group -- the
 * grouping would then be a guess.
 */
export function clusterAxis(values, k, axis) {
  const sorted = [...values].sort((a, b) => a - b)
  if (sorted.length < k) {
    throw new Error(`the figure has ${sorted.length} guide circle(s), fewer than the ${k} declared ${axis} positions`)
  }
  const gaps = sorted.slice(1).map((v, i) => ({ at: i, width: v - sorted[i] }))
  const cuts = [...gaps].sort((a, b) => b.width - a.width).slice(0, k - 1)
  const inside = gaps.filter(g => !cuts.includes(g))
  const narrowestCut = Math.min(...cuts.map(g => g.width))
  const widestInside = Math.max(0, ...inside.map(g => g.width))
  if (k > 1 && !(narrowestCut > widestInside)) {
    throw new Error(
      `the figure's circles do not fall into the ${k} declared ${axis} positions ` +
        `(a ${narrowestCut.toFixed(2)}-unit gap between positions is no wider than a ` +
        `${widestInside.toFixed(2)}-unit gap within one)`,
    )
  }
  const bounds = [-1, ...cuts.map(g => g.at).sort((a, b) => a - b), sorted.length - 1]
  const centres = []
  for (let i = 1; i < bounds.length; i++) {
    const group = sorted.slice(bounds[i - 1] + 1, bounds[i] + 1)
    centres.push(group.reduce((a, v) => a + v, 0) / group.length)
  }
  return centres
}

function fit1d(cs, vs, axis) {
  const n = cs.length
  const mc = cs.reduce((a, c) => a + c, 0) / n
  const mv = vs.reduce((a, v) => a + v, 0) / n
  let num = 0
  let den = 0
  for (let i = 0; i < n; i++) {
    num += (cs[i] - mc) * (vs[i] - mv)
    den += (cs[i] - mc) * (cs[i] - mc)
  }
  if (den === 0) throw new Error(`degenerate calibration on the ${axis} axis`)
  const a = num / den
  return { a, b: mv - a * mc }
}

/**
 * The affine map viewBox -> data, `x = ax*cx + bx`, `y = ay*cy + by`, from the
 * figure's circles and the declared guide points. x increases to the right in
 * both; SVG y increases downward, so the top row of circles (smallest cy) is
 * the largest declared y.
 */
export function calibrateFromLattice(circles, guides) {
  if (circles.length === 0) {
    throw new Error(
      'the figure has no <circle> elements to calibrate from — render it as an SVG whose ' +
        'guides are circles (svglite does; a `fig-format: svg` Cairo device draws them as paths)',
    )
  }
  const xs = [...new Set(guides.map(g => g.x))].sort((a, b) => a - b)
  const ys = [...new Set(guides.map(g => g.y))].sort((a, b) => a - b)
  const cxCentres = clusterAxis(circles.map(c => c.cx), xs.length, 'x')
  const cyCentres = clusterAxis(circles.map(c => c.cy), ys.length, 'y')
  const fx = fit1d(cxCentres, xs, 'x')
  const fy = fit1d(cyCentres, [...ys].reverse(), 'y')
  return { ax: fx.a, bx: fx.b, ay: fy.a, by: fy.b }
}
