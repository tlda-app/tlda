/**
 * canvasMarksCore (v1): position is the datum. Pure-function coverage (no
 * editor): color families, guide-dot pairing, affine calibration fit,
 * dot-or-not gating, centroid, j assignment/compaction, OJS rows. The live
 * wiring (store listener → locked-shape meta write) is verified in the
 * browser against the preview build, not here.
 */

const {
  assignJ,
  centroid,
  claimColor,
  compactJ,
  computeAnnotations,
  drawsGroupMeans,
  dotMetaKey,
  dotRows,
  calibrateFromLattice,
  parseTableColumns,
  viewBoxToData,
  dataToViewBox,
  isDot,
  snapToLattice,
  wOfClaim,
  DOT_MAX_EXTENT_VB,
  BERKELEY_FIGURE,
  CANDY_FIGURE,
  CANDY_ROLE_FIGURES,
  FIGURE_DESCRIPTORS,
  GUIDE_DATA_ROWS,
  dotOwner,
  parseGuidePoints,
  parseLatticeTicks,
  declaredFigureDescriptors,
  MAX_LATTICE_TICKS,
  waitForValue,
  figureScreenCorners,
  inputDotRadius,
  publishOjsValue,
  computePotentialOutcomeSep,
  pairPotentialOutcomes,
  computeDodgedPoints,
  defaultRCodeForFigure,
  parseRDataFrameToDots,
  overlayMarks,
  shouldApplyDefaultR,
  rControlLayout,
} = await import('./canvasMarksCore')
const { SMALL_HIGHLIGHT_WIDTH } = await import('./highlighterSlots')

// The conditioning activity has six invisible calibration circles of radius
// 8.89. Their size must not affect the diameter of a preloaded observation.
{
  const viewBox = { w: 532.8, h: 159.84 }
  for (const page of [{ w: 799.2, h: 239.76 }, { w: 600, h: 119.88 }, { w: 399.6, h: 200 }]) {
    const radius = inputDotRadius(SMALL_HIGHLIGHT_WIDTH, page, viewBox)!
    const renderedDiameter = 2 * radius * Math.min(page.w / viewBox.w, page.h / viewBox.h)
    close(renderedDiameter, 20.16, 1e-9, 'R input matches the small highlighter at each figure size')
  }
  equal(inputDotRadius(SMALL_HIGHLIGHT_WIDTH, { w: 0, h: 0 }, viewBox), null, 'hidden plot has no measurable radius')
}

function equal(actual: unknown, expected: unknown, label: string) {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${String(expected)}, got ${String(actual)}`)
  }
}

function close(actual: number, expected: number, tol: number, label: string) {
  if (Math.abs(actual - expected) > tol) {
    throw new Error(`${label}: expected ${expected} ± ${tol}, got ${actual}`)
  }
}

function throws(fn: () => void, needle: string, label: string) {
  try {
    fn()
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (!msg.includes(needle)) throw new Error(`${label}: wrong error: ${msg}`)
    return
  }
  throw new Error(`${label}: did not throw`)
}

// claimColor: theme-contrast pairs claim; anything else is ink, not data.
equal(claimColor('red'), 'red', 'red claims')
equal(claimColor('light-red'), 'red', 'light-red claims red')
equal(claimColor('green'), 'green', 'green claims')
equal(claimColor('light-green'), 'green', 'light-green claims green')
equal(claimColor('violet'), null, 'violet is ink')
equal(claimColor('black'), null, 'black is ink')
equal(claimColor(undefined), null, 'missing is ink')
equal(wOfClaim('red'), 0, 'red is w=0')
equal(wOfClaim('green'), 1, 'green is w=1')

// dotMetaKey: one key per datum, keyed on the stable mark identity.
equal(dotMetaKey('shape:abc'), 'canvasDot_shape:abc', 'dot key')

// calibrateFromLattice: per axis, the circles fall into as many groups as
// the guides have distinct values, and the group centres map onto them.
// cx = 50*x + 10 and cy = 100 - 90*y throughout.
{
  const at = (x: number, y: number) => ({ cx: 50 * x + 10, cy: 100 - 90 * y, r: 3 })
  // The conditioning deck's grid: ten people, a dodged pair of circles in
  // every slot at j -/+ 0.14, both rows; guides declared at the people.
  const dodged = [0, 1].flatMap(y => Array.from({ length: 10 }, (_, i) => i + 1)
    .flatMap(j => [at(j - 0.14, y), at(j + 0.14, y)]))
  const fit = calibrateFromLattice(dodged, parseGuidePoints('1,0 2,0 3,0 4,0 5,0 6,1 7,1 8,1 9,1 10,1'))
  close(viewBoxToData(fit, 50 * 7 + 10, 10).x, 7, 1e-9, 'a dodged pair centres on its person')
  close(viewBoxToData(fit, 50 * 7 + 10, 10).y, 1, 1e-9, 'the top row is y=1')
  close(viewBoxToData(fit, 50 * 2 + 10, 100).y, 0, 1e-9, 'the bottom row is y=0')

  // Berkeley's six jittered guides, one circle each.
  const berkeley = calibrateFromLattice(GUIDE_DATA_ROWS.map(g => at(g.x, g.y)), GUIDE_DATA_ROWS)
  close(viewBoxToData(berkeley, at(0.95, 0).cx, at(0.95, 0).cy).x, 0.95, 1e-9, 'berkeley guide reads back')
  close(viewBoxToData(berkeley, at(0.95, 0).cx, at(0.95, 0).cy).y, 0, 1e-9, 'berkeley row reads back')

  throws(() => calibrateFromLattice([], GUIDE_DATA_ROWS), 'no <circle>', 'a figure without circles is refused, saying why')
  throws(() => calibrateFromLattice(dodged.slice(0, 3), parseGuidePoints('1,0 2,0 3,0 4,1 5,1 6,1')),
    'fewer than', 'fewer circles than declared positions is refused')
  // Evenly spaced circles cannot be grouped into three columns honestly.
  const even = [0, 1].flatMap(y => [1, 2, 3, 4, 5, 6].map(x => at(x, y)))
  throws(() => calibrateFromLattice(even, parseGuidePoints('1,0 2,0 3,1')), 'do not fall into',
    'an ambiguous grouping is refused')
}

// viewBox<->data round-trip through a fit.
{
  const fit = { ax: 0.2, bx: 1, ay: 0.2, by: 2 }
  const d = viewBoxToData(fit, 5, 10)
  close(d.x, 2, 1e-9, 'forward x')
  close(d.y, 4, 1e-9, 'forward y')
  const v = dataToViewBox(fit, 2, 4)
  close(v.cx, 5, 1e-9, 'inverse cx')
  close(v.cy, 10, 1e-9, 'inverse cy')
}

// centroid + isDot: a compact mark on the plot is a dot; lines, sprawls
// and off-plot ink are not. viewBox units.
{
  const vb = { x: 0, y: 0, w: 504, h: 360 }
  const c = centroid([{ x: 0, y: 0 }, { x: 10, y: 20 }])
  equal(c.x, 5, 'centroid x')
  equal(c.y, 10, 'centroid y')
  equal(isDot([{ x: 100, y: 100 }], vb), true, 'click is a dot')
  equal(isDot([{ x: 100, y: 100 }, { x: 108, y: 104 }], vb), true, 'small dab is a dot')
  equal(isDot([{ x: 100, y: 100 }, { x: 109, y: 100 }], vb), true, 'zero-height dab is a dot')
  equal(
    isDot([{ x: 100, y: 100 }, { x: 100 + DOT_MAX_EXTENT_VB + 1, y: 100 }], vb),
    false,
    'long line is not',
  )
  equal(
    isDot([{ x: 100, y: 100 }, { x: 130, y: 102 }], vb),
    false,
    'thin dash is not',
  )
  equal(isDot([{ x: 1000, y: 1000 }], vb), false, 'off-plot is not')
  equal(isDot([], vb), false, 'empty is not')
}

// assignJ: keep, gap-fill, append. compactJ: dense stays null, gaps rerank.
{
  const m = assignJ(new Map(), ['a', 'b'])
  equal(m.get('a'), 1, 'first append')
  equal(m.get('b'), 2, 'second append')
  const m2 = assignJ(new Map([['a', 1], ['c', 3]]), ['b'])
  equal(m2.get('b'), 2, 'gap fill')
  equal(m2.get('c'), 3, 'kept')
  equal(compactJ(new Map([['a', 1], ['b', 2]])), null, 'dense is null')
  const comp = compactJ(new Map([['a', 1], ['c', 3]]))
  equal(comp?.get('a'), 1, 'compact keeps first')
  equal(comp?.get('c'), 2, 'compact closes gap')
  const dedup = compactJ(new Map([['a', 1], ['b', 1]]))
  equal(dedup?.get('a'), 1, 'dedup first')
  equal(dedup?.get('b'), 2, 'dedup second')
}

// dotRows: j order, group carried.
{
  const rows = dotRows([
    { id: 'b', x: 1, y: 0, w: 0, j: 2 },
    { id: 'a', x: 0, y: 1, w: 1, j: 1 },
  ])
  equal(rows.map(r => r.j).join(','), '1,2', 'j order')
  equal(rows[0].w, 1, 'group carried')
}

// computeAnnotations: solution.grid summaries from live dots. Values are
// the hand-computed means of the room's own 10 dots (j1..j10 as resolved
// live), so this block pins the computation to observed data.
{
  const live10 = [
    { x: 0.063, y: 0.994, w: 0 }, { x: 0.04, y: 1.132, w: 1 },
    { x: 0.058, y: 1.164, w: 0 }, { x: -0.044, y: 1.002, w: 0 },
    { x: -0.006, y: 1.127, w: 1 }, { x: -0.048, y: 1.165, w: 0 },
    { x: -0.05, y: 1.165, w: 0 }, { x: 1.041, y: 0.167, w: 0 },
    { x: 1.015, y: 0.098, w: 1 }, { x: 0.953, y: 0.123, w: 1 },
  ]
  const { pointranges, hlines } = computeAnnotations(live10)
  equal(pointranges.length, 4, 'four cells')
  const cell = (w: number, x: number) => pointranges.find(p => p.w === w && Math.abs(p.x - x) < 1e-9)!
  equal(cell(0, -0.02).y.toFixed(4), '1.0980', 'col0 men mean')
  equal(cell(1, 0.02).y.toFixed(4), '1.1295', 'col0 women mean')
  equal(cell(0, 0.98).n, 1, 'col1 men singleton')
  equal(cell(0, 0.98).ymin.toFixed(4), '0.1670', 'singleton: no arms')
  equal(cell(1, 1.02).y.toFixed(4), '0.1105', 'col1 women mean')
  equal(cell(0, -0.02).ymax.toFixed(4), '1.1780', 'fixed arms ±.08')
  equal(hlines.length, 2, 'two overall means')
  const hline = (w: number) => hlines.find(h => h.w === w)!
  equal(hline(0).y.toFixed(4), '0.9428', 'overall men')
  equal(hline(1).y.toFixed(4), '0.6200', 'overall women')
}
{
  const empty = computeAnnotations([])
  equal(empty.pointranges.length, 0, 'no dots, no pointranges')
  equal(empty.hlines.length, 0, 'no dots, no hlines')
  const tie = computeAnnotations([{ x: 0.5, y: 1, w: 0 }])
  equal(tie.pointranges[0].x.toFixed(2), '0.98', 'x=0.5 reads as dept 1')
}

// snapToLattice: the datum snaps, the mechanism assumes nothing binary.
// Room values first: the 1.13 blob reads 1, the 0.19 miss reads 0.
{
  const B = [0, 1]
  equal(snapToLattice(1.132, B), 1, 'blob above reads 1')
  equal(snapToLattice(0.167, B), 0, 'low miss reads 0')
  equal(snapToLattice(-0.044, B), 0, 'negative near-zero reads 0')
  equal(snapToLattice(1.041, B), 1, 'past-one reads 1')
  equal(snapToLattice(0.5, B), 1, 'exact tie reads up')
  equal(snapToLattice(0.37, null), 0.37, 'continuous axis is identity')
  equal(snapToLattice(0.37, []), 0.37, 'empty lattice is identity')
  equal(snapToLattice(2.7, [0, 1, 2, 3]), 3, 'multi-tick nearest wins')
}
// Snapped room, clean fractions: the paradox shows from binary data.
{
  const raw10 = [
    { x: 0.063, y: 0.994, w: 0 }, { x: 0.04, y: 1.132, w: 1 },
    { x: 0.058, y: 1.164, w: 0 }, { x: -0.044, y: 1.002, w: 0 },
    { x: -0.006, y: 1.127, w: 1 }, { x: -0.048, y: 1.165, w: 0 },
    { x: -0.05, y: 1.165, w: 0 }, { x: 1.041, y: 0.167, w: 0 },
    { x: 1.015, y: 0.098, w: 1 }, { x: 0.953, y: 0.123, w: 1 },
  ]
  const B = [0, 1]
  const snapped = raw10.map(d => ({
    x: snapToLattice(d.x, B), y: snapToLattice(d.y, B), w: d.w,
  }))
  const { pointranges, hlines } = computeAnnotations(snapped)
  const cell = (w: number, x: number) => pointranges.find(p => p.w === w && Math.abs(p.x - x) < 1e-9)!
  equal(cell(0, -0.02).y, 1, 'col0 men all ones')
  equal(cell(1, 1.02).y, 0, 'col1 women all zeros')
  const hline = (w: number) => hlines.find(h => h.w === w)!
  equal(hline(0).y.toFixed(4), (5 / 6).toFixed(4), 'overall men 5/6')
  equal(hline(1).y.toFixed(4), (2 / 4).toFixed(4), 'overall women 1/2')
}

// Empty rows: erasing nulls the payload and keeps the key. dotRows
// carries nulls through in j order; the means skip them.
{
  const rows = dotRows([
    { id: 'b', x: 1, y: 0, w: 0, j: 2 },
    { id: 'a', x: null, y: null, w: null, j: 1 },
  ])
  equal(rows.map(r => r.j).join(','), '1,2', 'empty row keeps its j in order')
  equal(rows[0].x, null, 'empty x stays null')
  const { pointranges, hlines } = computeAnnotations(rows)
  equal(pointranges.length, 1, 'empty contributes no cell')
  equal(hlines.length, 1, 'empty contributes no overall')
  equal(hlines[0].y, 0, 'mean from the bound dot alone')
  const none = computeAnnotations([{ x: null, y: null, w: null }])
  equal(none.pointranges.length, 0, 'all empty, no pointranges')
  equal(none.hlines.length, 0, 'all empty, no hlines')
}


// --- per-figure descriptors -------------------------------------------
// Berkeley must behave EXACTLY as before: the descriptor carries the same
// guide rows the calibration test above reads back.
{
  equal(BERKELEY_FIGURE.selector, 'exercise-grid-no-solution-1', 'berkeley selector')
  equal(BERKELEY_FIGURE.ojsName, 'berkeley', 'berkeley ojs name')
  equal(BERKELEY_FIGURE.guideRows, GUIDE_DATA_ROWS, 'berkeley reuses the original rows')
  equal(BERKELEY_FIGURE.lattice.x!.join(','), '0,1', 'berkeley x lattice')
  equal(BERKELEY_FIGURE.lattice.y!.join(','), '0,1', 'berkeley y lattice')

}

// Candy's descriptor must resolve: its guide rows pair to the declared
// people, and a dot between guides snaps to a real person rather than a
// fraction of one.
{
  equal(CANDY_FIGURE.selector, 'candy-lab-grid-1', 'candy selector')
  // Without a marker an exhausted wait on the Candy page says nothing,
  // so a dead lab would report nothing at all.
  equal(CANDY_FIGURE.pageMarker, 'Draw our population', 'candy reports loudly on its own page')
  equal(typeof BERKELEY_FIGURE.pageMarker, 'string', 'berkeley still has its marker')
  equal(CANDY_FIGURE.ojsName, 'candy', 'candy ojs name')

  // y=1 plots higher, so it is the SMALLER cy: the top row.
  const circles = [
    { cx: 10, cy: 100, r: 8 }, { cx: 20, cy: 100, r: 8 }, { cx: 30, cy: 100, r: 8 },
    { cx: 40, cy: 10, r: 8 }, { cx: 50, cy: 10, r: 8 }, { cx: 60, cy: 10, r: 8 },
  ]
  // The fit must read a guide back as its own person.
  const fit = calibrateFromLattice(circles, CANDY_FIGURE.guideRows)
  const p5 = viewBoxToData(fit, 50, 10)
  close(p5.x, 5, 1e-9, 'candy fit reads person 5')
  close(p5.y, 1, 1e-9, 'candy fit reads preference 1')

  // Integer lattice: a dot landing at 7.4 is person 7, not 7.4 of a person.
  equal(snapToLattice(7.4, CANDY_FIGURE.lattice.x), 7, 'candy x snaps to a person')
  equal(snapToLattice(0.6, CANDY_FIGURE.lattice.y), 1, 'candy y snaps to a preference')
  // People beyond the six guides are in the lattice: the guides calibrate,
  // they do not limit which dots count.
  equal(snapToLattice(9.6, CANDY_FIGURE.lattice.x), 10, 'person 10 is reachable')
}

// Each Candy role has its own dataset; the legacy registration stays intact.
{
  const expected = [
    ['candy-notation-grid-1', 'candy_notation'],
    ['candy-survey-grid-1', 'candy_survey'],
    ['candy-experiment-grid-1', 'candy_experiment'],
    ['candy-potential-grid-1', 'candy_potential'],
  ]
  for (const [selector, base] of expected) {
    const figure = FIGURE_DESCRIPTORS.find(f => f.selector === selector)
    equal(figure?.ojsName, base, `${selector} publishes its own OJS base`)
    equal(figure?.key, base, `${selector} owns its own stored rows and labels`)
    equal(figure?.annotate, false, `${selector} does not draw Berkeley means`)
    equal(figure?.pageMarker, undefined, `${selector} does not alarm on the legacy slide`)
    const fit = calibrateFromLattice([
      { cx: 10, cy: 100, r: 8 }, { cx: 20, cy: 100, r: 8 }, { cx: 30, cy: 100, r: 8 },
      { cx: 40, cy: 10, r: 8 }, { cx: 50, cy: 10, r: 8 }, { cx: 60, cy: 10, r: 8 },
    ], figure!.guideRows)
    close(viewBoxToData(fit, 50, 10).x, 5, 1e-9, `${selector} calibrates person 5`)
    equal(snapToLattice(9.6, figure!.lattice.x), 10, `${selector} reaches person 10`)
    equal(snapToLattice(0.6, figure!.lattice.y), 1, `${selector} keeps binary responses`)
  }
  equal(CANDY_ROLE_FIGURES.length, expected.length, 'four independent Candy roles')
  const ownedRows = expected.map(([, base], i) => ({ f: base, x: i + 1, y: 1, w: 0 }))
  for (const [, base] of expected) {
    equal(ownedRows.filter(row => dotOwner(row) === base).length, 1, `${base} sees only its own row`)
    equal(ownedRows.filter(row => dotOwner(row) === 'candy').length, 0, 'legacy Candy does not consume new role rows')
  }
}

// The registry holds all six figures, and nothing collides.
{
  equal(FIGURE_DESCRIPTORS.length, 6, 'six figures registered')
  const sels = FIGURE_DESCRIPTORS.map((f: { selector: string }) => f.selector)
  const names = FIGURE_DESCRIPTORS.map((f: { ojsName: string }) => f.ojsName)
  const keys = FIGURE_DESCRIPTORS.map(f => f.key)
  equal(new Set(sels).size, sels.length, 'selectors are distinct')
  equal(new Set(names).size, names.length, 'ojs names are distinct')
  equal(new Set(keys).size, keys.length, 'stored-row owners are distinct')
}


// --- same page, both figures: the block cloud-worker found ------------
// Every figure on a page shares one document shape and therefore one meta
// namespace. Before per-figure ownership, each resolver read the other's
// dots, published them under its own OJS name, and then blanked them as
// off-figure strays. This is that page, as the rows readDots walks.
{
  const rows = [
    // Berkeley's dot, written before figures were named: no `f` at all.
    { key: 'canvasDot_shape:legacy', v: { x: 1, y: 0, w: 0, j: 1 } },
    { key: 'canvasDot_shape:b1', v: { x: 0, y: 1, w: 1, j: 2, f: 'berkeley' } },
    { key: 'canvasDot_shape:c1', v: { x: 7, y: 1, w: 0, j: 1, f: 'candy' } },
    { key: 'canvasDot_shape:c2', v: { x: 3, y: 0, w: 1, j: 2, f: 'candy' } },
  ]
  const forFigure = (k: string) => rows.filter(r => dotOwner(r.v) === k)

  equal(forFigure('berkeley').length, 2, 'berkeley sees its own dot and the legacy one')
  equal(forFigure('candy').length, 2, 'candy sees only its own two')
  // The decisive assertions: neither figure sees the other's data.
  equal(forFigure('berkeley').some(r => r.v.x === 7), false, 'berkeley cannot see candy person 7')
  equal(forFigure('candy').some(r => r.v.x === 0), false, 'candy cannot see berkeley x=0')
  // Legacy rows must stay with Berkeley, or already-stored student dots
  // would vanish from the table on first read after this change.
  // rows[0].v, not a fresh literal: dotOwner takes { f?: unknown }, so an
  // inline object with x/y/w/j trips excess-property checking. Asserting on
  // the fixture's own legacy row is also the truer test -- it is a row
  // carrying real data and no owner, which is exactly the stored shape this
  // default exists for.
  equal(dotOwner(rows[0].v), 'berkeley', 'untagged legacy row is berkeley')
  equal(dotOwner({ f: 'candy' }), 'candy', 'tagged row is its figure')
  equal(dotOwner({ f: 42 }), 'berkeley', 'non-string tag is not an owner')
}

// Annotations are per figure: Berkeley draws them, Candy does not, because
// computeAnnotations buckets x at 0.5 and Candy's x is the person 1..10.
{
  equal(BERKELEY_FIGURE.annotate, true, 'berkeley annotates')
  equal(CANDY_FIGURE.annotate, false, 'candy does not')
  // Show why: every Candy x collapses into one bucket.
  const asCandy = computeAnnotations([
    { x: 1, y: 0, w: 0 },
    { x: 10, y: 1, w: 0 },
  ])
  equal(asCandy.pointranges.length, 1, 'candy xs would collapse to a single column')
}


// --- waiting for a runtime that is not there yet ----------------------
// The cold-load regression: Quarto boots OJS asynchronously, the resolver
// attached first, read the runtime once, and degraded to resolver-only for
// the life of the frame -- no live table, no <figure>_marks, silently.
{
  // A fake clock, so this stays a pure test with no DOM and no real time.
  const makeClock = () => {
    const queue: { id: number; fn: () => void }[] = []
    let next = 1
    return {
      setTimer: (fn: () => void) => { const id = next++; queue.push({ id, fn }); return id },
      clearTimer: (h: unknown) => { const i = queue.findIndex(q => q.id === h); if (i >= 0) queue.splice(i, 1) },
      tick: (n: number) => { for (let k = 0; k < n; k++) { const j = queue.shift(); if (!j) return k; j.fn() } return n },
      pending: () => queue.length,
    }
  }
  function opts(c: { setTimer: (fn: () => void) => number; clearTimer: (h: unknown) => void }) {
    return { attempts: 40, intervalMs: 250, setTimer: c.setTimer, clearTimer: c.clearTimer }
  }

  // THE REGRESSION TEST. The runtime appears only on the 6th probe, which is
  // exactly what a one-shot read cannot survive: reading once returns null
  // and the live figure is lost. The bounded wait must still install it.
  {
    const clock = makeClock()
    let probes = 0
    const runtime = { define: () => {} }
    let got: unknown = null
    let gaveUp = false
    waitForValue(() => (++probes >= 6 ? runtime : null), v => { got = v }, () => { gaveUp = true }, opts(clock))
    equal(got, null, 'not ready on the first probe -- a one-shot read would stop here')
    clock.tick(10)
    equal(got, runtime, 'bounded wait installs the runtime once it appears')
    equal(gaveUp, false, 'did not give up')
    equal(probes, 6, 'stopped probing as soon as it had it')
  }

  // Already there: no waiting at all.
  {
    const clock = makeClock()
    const runtime = { define: () => {} }
    let got: unknown = null
    waitForValue(() => runtime, v => { got = v }, () => {}, opts(clock))
    equal(got, runtime, 'ready immediately')
    equal(clock.pending(), 0, 'no timer scheduled when it is already there')
  }

  // Never appears: give up, bounded, and say so exactly once.
  {
    const clock = makeClock()
    let gaveUp = 0
    let probes = 0
    waitForValue(() => { probes++; return null }, () => {}, () => { gaveUp++ }, opts(clock))
    clock.tick(100)
    equal(gaveUp, 1, 'gave up exactly once')
    equal(probes, 40, 'bounded by the attempt count')
    equal(clock.pending(), 0, 'nothing left scheduled')
  }

  // Cancel is the teardown path: a pending wait must not install a panel
  // into a frame the resolver has already finished with.
  {
    const clock = makeClock()
    let got: unknown = null
    let gaveUp = false
    const cancel = waitForValue(() => null, v => { got = v }, () => { gaveUp = true }, opts(clock))
    cancel()
    clock.tick(100)
    equal(got, null, 'cancelled wait never installs')
    equal(gaveUp, false, 'cancelled wait does not report giving up either')
    equal(clock.pending(), 0, 'cancel cleared the timer')
    cancel() // second cancel must be harmless
  }
}


// --- the figure must land in the same place at every zoom -------------
// The host scales the iframe element by the camera zoom; the image's rect
// comes from inside that frame, unscaled. Adding them without the scale
// is right only at 1:1, and wrong in proportion to how far the figure
// sits from the frame's origin. Candy's lab grid is ~15480px into a
// 39990px-wide deck frame, which is why it died at ordinary zooms while
// Berkeley, ~322px in, kept working.
{
  const LAYOUT_W = 39990            // the deck frame's unscaled width
  const IMG = { left: 15480, top: 263, right: 15480 + 1032, bottom: 263 + 442 }
  const FRAME_ORIGIN = { left: 40, top: 70 }

  // tldraw's mapping, modelled: page = screen / z - cameraOffset.
  const screenToPage = (z: number, cam: { x: number; y: number }) =>
    (pt: { x: number; y: number }) => ({ x: pt.x / z - cam.x, y: pt.y / z - cam.y })

  // The figure occupies ONE rectangle in page space. Whatever the zoom,
  // resolving its corners must give that same rectangle.
  const pageRectAtZoom = (z: number) => {
    const frame = { left: FRAME_ORIGIN.left, top: FRAME_ORIGIN.top, width: LAYOUT_W * z }
    const c = figureScreenCorners(IMG, frame, LAYOUT_W)
    const toPage = screenToPage(z, { x: FRAME_ORIGIN.left / z, y: FRAME_ORIGIN.top / z })
    const p0 = toPage({ x: c.x0, y: c.y0 })
    const p1 = toPage({ x: c.x1, y: c.y1 })
    return { x: p0.x, y: p0.y, w: p1.x - p0.x, h: p1.y - p0.y }
  }

  const ref = pageRectAtZoom(1)
  close(ref.x, IMG.left, 1e-6, 'at zoom 1 the figure sits at its own offset')
  close(ref.w, 1032, 1e-6, 'and is its own width')

  for (const z of [0.5, 0.9, 1.0, 1.4]) {
    const got = pageRectAtZoom(z)
    close(got.x, ref.x, 1e-6, `figure x is zoom-invariant at z=${z}`)
    close(got.y, ref.y, 1e-6, `figure y is zoom-invariant at z=${z}`)
    close(got.w, ref.w, 1e-6, `figure width is zoom-invariant at z=${z}`)
    close(got.h, ref.h, 1e-6, `figure height is zoom-invariant at z=${z}`)
  }

  // A scale of 1 must leave the old arithmetic unchanged, so the chapter
  // case that always worked keeps working.
  {
    const frame = { left: FRAME_ORIGIN.left, top: FRAME_ORIGIN.top, width: LAYOUT_W }
    const c = figureScreenCorners(IMG, frame, LAYOUT_W)
    close(c.x0, FRAME_ORIGIN.left + IMG.left, 1e-9, 'unscaled frame is the plain sum')
  }

  // A frame with no layout width must not divide by zero.
  {
    const c = figureScreenCorners(IMG, { left: 0, top: 0, width: 0 }, 0)
    close(c.x0, IMG.left, 1e-9, 'degenerate frame falls back to scale 1')
  }
}

// --- a deck that builds its slide DOM after the frame loads ----------
// The frame controller commits as soon as the iframe fires `load`, but a
// reveal deck is still constructing slides then, so the figure's <img>
// does not exist yet. Reading once and returning a silent no-op is why
// the Candy lab attached on a warm reload and never on a cold one: five
// cold loads, no resolver, no panel, not one log line.
{
  const clock = () => {
    const q: { id: number; fn: () => void }[] = []
    let n = 1
    return {
      setTimer: (fn: () => void) => { const id = n++; q.push({ id, fn }); return id },
      clearTimer: (h: unknown) => { const i = q.findIndex(x => x.id === h); if (i >= 0) q.splice(i, 1) },
      tick: (k: number) => { for (let i = 0; i < k; i++) { const j = q.shift(); if (!j) return; j.fn() } },
    }
  }
  function opts(c: { setTimer: (fn: () => void) => number; clearTimer: (h: unknown) => void }) {
    return { attempts: 40, intervalMs: 250, setTimer: c.setTimer, clearTimer: c.clearTimer }
  }

  // The figure arrives on the 12th probe, long after the load event.
  {
    const c = clock()
    const figure = { tagName: 'IMG', src: 'x/candy-lab-grid-1.svg' }
    let probes = 0
    let attached: unknown = null
    let reportedMissing = false
    waitForValue(
      () => (++probes >= 12 ? figure : null),
      f => { attached = f },
      () => { reportedMissing = true },
      opts(c),
    )
    equal(attached, null, 'not there at commit -- a one-shot read stops here and goes silent')
    c.tick(20)
    equal(attached, figure, 'the late figure still gets a resolver')
    equal(reportedMissing, false, 'and it is not reported missing')
  }

  // A page that genuinely lacks the figure must still say so, once, after
  // the bound -- the loud case must not become permanently silent.
  {
    const c = clock()
    let reported = 0
    waitForValue(() => null, () => {}, () => { reported++ }, opts(c))
    c.tick(60)
    equal(reported, 1, 'a genuinely absent figure is still reported, exactly once')
  }

  // Teardown before the figure arrives must not attach afterwards.
  {
    const c = clock()
    let attached = false
    const cancel = waitForValue(() => null, () => { attached = true }, () => {}, opts(c))
    cancel()
    c.tick(60)
    equal(attached, false, 'a torn-down wait never attaches to a dead frame')
  }
}

// --- taking an OJS name without poisoning it -------------------------
// Observable does not throw on a duplicate name: it resolves BOTH
// variables to "defined more than once". So a resolver that calls define
// on a name the page already holds breaks it rather than taking it over,
// which is why the Candy slide could not carry its own candy_marks = []
// empty state and had to hide every OJS error instead.
{
  // A stub with Observable's actual semantics: define appends (duplicates
  // are allowed and are the bug), redefine throws when nothing holds the
  // name, and a variable from variable() appends when first defined.
  const makeModule = () => {
    const defs: { name: string; value: unknown }[] = []
    return {
      defs,
      define(name: string, _inputs: string[], definition: () => unknown) {
        defs.push({ name, value: definition() })
      },
      redefine(name: string, value: unknown) {
        const hit = defs.find(d => d.name === name)
        if (!hit) throw new Error(name + ' is not defined')
        hit.value = value
      },
      variable() {
        return {
          define(name: string, _inputs: string[], definition: () => unknown) {
            defs.push({ name, value: definition() })
          },
        }
      },
    }
  }
  const live = (m: { defs: { name: string }[] }, name: string) =>
    m.defs.filter(d => d.name === name).length

  // THE REGRESSION TEST: the page carries a fallback, then the resolver
  // attaches. Exactly one definition must survive, holding the rows.
  {
    const mod = makeModule()
    mod.define('candy_marks', [], () => [])
    equal(live(mod, 'candy_marks'), 1, 'page fallback is the only definition')
    const rows = [{ j: 1, x: 9, y: 1, w: 1 }]
    publishOjsValue(mod, 'candy_marks', rows, { variable: null })
    equal(live(mod, 'candy_marks'), 1, 'still exactly one definition -- not poisoned')
    equal(mod.defs.find(d => d.name === 'candy_marks')!.value, rows, 'and it holds the rows')
  }

  // No page fallback: the resolver takes the name itself.
  {
    const mod = makeModule()
    const own: { variable: unknown } = { variable: null }
    const rows = [{ j: 1, x: 2, y: 0, w: 0 }]
    publishOjsValue(mod, 'candy_marks', rows, own as never)
    equal(live(mod, 'candy_marks'), 1, 'took the free name')
    equal(own.variable !== null, true, 'kept its own variable handle')
  }

  // Re-attach must reuse the handle, never declare the name twice.
  {
    const mod = makeModule()
    const own: { variable: unknown } = { variable: null }
    publishOjsValue(mod, 'candy_marks', [{ j: 1, x: 1, y: 0, w: 0 }], own as never)
    const first = own.variable
    publishOjsValue(mod, 'candy_marks', [{ j: 2, x: 5, y: 1, w: 1 }], own as never)
    publishOjsValue(mod, 'candy_marks', [{ j: 3, x: 7, y: 1, w: 0 }], own as never)
    equal(live(mod, 'candy_marks'), 1, 'three pushes, still one definition')
    equal(own.variable, first, 'reused the same variable handle')
    const held = mod.defs.find(d => d.name === 'candy_marks')!.value as { j: number }[]
    equal(held[0].j, 3, 'holds the latest value')
  }

  // Two figures on one page keep separate names.
  {
    const mod = makeModule()
    publishOjsValue(mod, 'berkeley_marks', [{ j: 1 }], { variable: null })
    publishOjsValue(mod, 'candy_marks', [{ j: 2 }], { variable: null })
    equal(live(mod, 'berkeley_marks'), 1, 'berkeley has one')
    equal(live(mod, 'candy_marks'), 1, 'candy has one')
  }
}


// --- figures the document declares ------------------------------------
//
// An author gets the same calibration from a declaration that the
// registered descriptors get, in any order and any number of points.
{
  const asDeclared = parseGuidePoints('1,0 2,0 3,0 4,1 5,1 6,1')
  const circles = [
    { cx: 10, cy: 100, r: 8 }, { cx: 20, cy: 100, r: 8 }, { cx: 30, cy: 100, r: 8 },
    { cx: 40, cy: 10, r: 8 }, { cx: 50, cy: 10, r: 8 }, { cx: 60, cy: 10, r: 8 },
  ]
  const declaredFit = calibrateFromLattice(circles, asDeclared)
  const builtinFit = calibrateFromLattice(circles, CANDY_FIGURE.guideRows)
  close(viewBoxToData(declaredFit, 50, 10).x, 5, 1e-9, 'declared grid resolves person 5')
  close(
    viewBoxToData(declaredFit, 50, 10).x,
    viewBoxToData(builtinFit, 50, 10).x,
    1e-12,
    'declared and registered calibration agree',
  )
  const scrambled = calibrateFromLattice(circles, parseGuidePoints('5,1 1,0 6,1 3,0 4,1 2,0'))
  close(viewBoxToData(scrambled, 50, 10).x, 5, 1e-12, 'guide points may be written in any order')
  equal(parseGuidePoints('1,0 2,0 3,0 4,0 5,0 6,1 7,1 8,1 9,1 10,1').length, 10, 'any number of guide points')
  throws(() => parseGuidePoints('1,0 2,0 3,0'), 'distinct y', 'one row cannot calibrate y')
  throws(() => parseGuidePoints('1,0 1,1'), 'distinct x', 'one column cannot calibrate x')
}

// Lattice declarations: a range, a list, and a continuous axis.
{
  equal(parseLatticeTicks('1:10')!.join(','), '1,2,3,4,5,6,7,8,9,10', 'n:m is the inclusive range')
  equal(parseLatticeTicks('0,1')!.join(','), '0,1', 'a comma list is the list')
  equal(parseLatticeTicks('')  , null, 'an empty axis is continuous')
  equal(parseLatticeTicks(null), null, 'an absent axis is continuous')
  equal(snapToLattice(9.6, parseLatticeTicks('1:10')), 10, 'a declared lattice snaps like a registered one')
  equal(snapToLattice(3.7, parseLatticeTicks(null)), 3.7, 'a continuous axis passes values through')
  throws(() => parseLatticeTicks('one,two'), 'not a tick list', 'a nonsense axis says so')
}

// Reading declarations off a document, and refusing bad ones by name.
{
  const div = (attrs: Record<string, string>) => ({
    getAttribute: (k: string) => (k in attrs ? attrs[k] : null),
  })
  const docOf = (...divs: unknown[]) => ({ querySelectorAll: () => divs })

  const good = declaredFigureDescriptors(docOf(div({
    'data-ojs-name': 'georgia_sample',
    'data-guides': '1,0 2,0 3,0 4,1 5,1 6,1',
    'data-x-ticks': '1:10',
    'data-y-ticks': '0,1',
    'data-label-by': 'x',
  })) as never)
  equal(good.length, 1, 'one declared figure is read')
  equal(good[0].ojsName, 'georgia_sample', 'the declared name is the OJS base')
  equal(good[0].key, 'declared:georgia_sample', 'a declared figure owns its own rows and labels')
  equal(good[0].annotate, false, 'annotations are off unless asked for')
  equal(good[0].labelBy, 'x', 'label-by is carried through')
  equal(good[0].lattice.x!.length, 10, 'the x range became ten ticks')
  equal(
    good[0].containerSelector,
    '.canvas-marks[data-ojs-name="georgia_sample"]',
    'the image is looked up inside the declaring div',
  )
  equal(good[0].table, undefined, 'without data-table the live table keeps its default columns')

  // The conditioning deck's declaration: ten guide points, its own columns.
  const tabled = declaredFigureDescriptors(docOf(div({
    'data-ojs-name': 'taster_po',
    'data-guides': '1,0 2,0 3,0 4,0 5,0 6,1 7,1 8,1 9,1 10,1',
    'data-table': 'j:$i$ x:$J_i$ w:$W_i$ y:$Y_i$',
  })) as never)
  equal(tabled.length, 1, 'ten guide points are a sound declaration')
  equal(
    tabled[0].table!.map(c => `${c.field}=${c.label}`).join(' '),
    'j=$i$ x=$J_i$ w=$W_i$ y=$Y_i$',
    'data-table names each column\'s field and header',
  )
  throws(() => parseTableColumns('i:$i$'), 'is not a column', 'an unknown field is refused, saying which')

  const complaints: string[] = []
  const bad = declaredFigureDescriptors(
    docOf(
      div({ 'data-ojs-name': 'has space', 'data-guides': '1,0 2,0 3,0 4,1 5,1 6,1' }),
      div({ 'data-ojs-name': 'no_guides' }),
      div({ 'data-ojs-name': 'ok_one', 'data-guides': '1,0 2,0 3,0 4,1 5,1 6,1' }),
    ) as never,
    (m: string) => complaints.push(m),
  )
  equal(bad.length, 1, 'only the one sound declaration is attached')
  equal(bad[0].ojsName, 'ok_one', 'and it is the sound one')
  equal(complaints.length, 2, 'each bad declaration is reported once')
  equal(
    complaints.every(m => /canvas-marks figure/.test(m)),
    true,
    'every complaint names the figure it is about',
  )
  equal(
    complaints.some(m => /data-guides is required/.test(m)),
    true,
    'a missing guides attribute says which attribute is missing',
  )

  // A name a registered figure already owns is the worse collision: both
  // resolvers would publish the same `<name>_marks` and the page would show
  // whichever wrote last.
  const taken: string[] = []
  const clash = declaredFigureDescriptors(
    docOf(div({ 'data-ojs-name': 'candy_notation', 'data-guides': '1,0 2,0 3,0 4,1 5,1 6,1' })) as never,
    (m: string) => taken.push(m),
  )
  equal(clash.length, 0, 'a declaration cannot take a registered figure\'s name')
  equal(taken.length, 1, 'and it is told exactly once')
  equal(
    /already belongs to a figure registered/.test(taken[0]),
    true,
    'and told that the name is already a registered figure\'s',
  )
}

// --- the three defects pic-route-reviewer found on e91889e96 ---------
//
// Each of these passed silently before, and each is the kind that looks
// like data rather than like a mistake.
{
  // 1. A range past the safe integers used to spin forever, because `v += 1`
  //    does not advance there. It runs inside the synchronous scan, so it
  //    took the whole page with it. Refused, and quickly.
  const started = Date.now()
  throws(
    () => parseLatticeTicks('9007199254740992:9007199254740993', 'data-x-ticks'),
    'out of range',
    'a range past the safe integers is refused',
  )
  equal(Date.now() - started < 1000, true, 'and refused at once rather than spun on')
  throws(
    () => parseLatticeTicks(`1:${MAX_LATTICE_TICKS + 2}`, 'data-x-ticks'),
    'the most an axis takes',
    'an absurdly long range is refused with both numbers',
  )
  equal(parseLatticeTicks('1:3')!.join(','), '1,2,3', 'and an ordinary range still expands')
  equal(parseLatticeTicks('1:10')!.length, 10, 'as does the one the docs use')
  throws(
    () => parseLatticeTicks('one,two', 'data-y-ticks'),
    'data-y-ticks',
    'a nonsense axis names the attribute it came from',
  )

  // 2. Incomplete and overlong guide points used to be accepted, because
  //    Number("") is 0 and the extra coordinate was dropped.
  throws(() => parseGuidePoints('1, 2,0 3,0 4,1 5,1 6,1'), 'exactly two coordinates',
    'a point missing a coordinate is refused')
  throws(() => parseGuidePoints('1,0,999 2,0 3,0 4,1 5,1 6,1'), 'exactly two coordinates',
    'a point with a third coordinate is refused')
  throws(() => parseGuidePoints('1,x 2,0 3,0 4,1 5,1 6,1'), 'have to be numbers',
    'a point whose coordinate is not a number is refused')
  equal(
    parseGuidePoints('1,0 2,0 3,0 4,1 5,1 6,1').length, 6,
    'and six sound points still parse',
  )

  // 3. A name on two elements used to let the SECOND, accepted declaration
  //    resolve the FIRST, rejected element's image — a grid calibrated
  //    against someone else's picture. Both are now refused.
  const div = (attrs: Record<string, string>) => ({
    getAttribute: (k: string) => (k in attrs ? attrs[k] : null),
  })
  const docOf = (...divs: unknown[]) => ({ querySelectorAll: () => divs })
  const complaints: string[] = []
  const figs = declaredFigureDescriptors(
    docOf(
      div({ 'data-ojs-name': 'same', 'data-guides': 'broken' }),
      div({ 'data-ojs-name': 'same', 'data-guides': '1,0 2,0 3,0 4,1 5,1 6,1' }),
      div({ 'data-ojs-name': 'fine', 'data-guides': '1,0 2,0 3,0 4,1 5,1 6,1' }),
    ) as never,
    (m: string) => complaints.push(m),
  )
  equal(figs.length, 1, 'an ambiguous name produces no descriptor at all')
  equal(figs[0].ojsName, 'fine', 'and the unambiguous figure beside it is unharmed')
  equal(complaints.length, 1, 'the ambiguous name is reported once, not once per element')
  equal(/2 figures on this page declare/.test(complaints[0]), true,
    'and the complaint says how many carry it')

  // A padded name used to be trimmed into something its own selector could
  // never find, leaving a grid that parsed and then matched no element.
  const padded: string[] = []
  const none = declaredFigureDescriptors(
    docOf(div({ 'data-ojs-name': ' padded ', 'data-guides': '1,0 2,0 3,0 4,1 5,1 6,1' })) as never,
    (m: string) => padded.push(m),
  )
  equal(none.length, 0, 'a padded name is refused rather than silently trimmed')
  equal(/no spaces around it/.test(padded[0]), true, 'and the author is told why')
}

// --- potential-outcome pairing, segments & cluster position-dodge -----
{
  const candyPot = CANDY_ROLE_FIGURES.find(f => f.ojsName === 'candy_potential')!
  equal(candyPot.mode, undefined, 'legacy candy_potential stays 1-dot-per-person (mode === undefined)')
  const div = (attrs: Record<string, string>) => ({
    getAttribute: (k: string) => (k in attrs ? attrs[k] : null),
  })
  const docOf = (...divs: unknown[]) => ({ querySelectorAll: () => divs })
  const [declaredPO] = declaredFigureDescriptors(
    docOf(
      div({
        'data-ojs-name': 'po_grid',
        'data-guides': '1,0 2,0 3,0 4,1 5,1 6,1',
        'data-x-ticks': '1:6',
        'data-y-ticks': '0,1',
        'data-mode': 'potential-outcomes',
      }),
    ) as never,
  )
  equal(declaredPO.mode, 'potential-outcomes', 'declared figure with data-mode="potential-outcomes" uses PO mode')
  close(computePotentialOutcomeSep([1, 2, 3, 4, 5, 6]), 0.08, 1e-6, '6-unit lattice uses sep=0.08')
  close(computePotentialOutcomeSep([8, 20]), 0.15, 1e-6, 'wider covariate axis uses sep=0.15')

  // Single pair at x=1 and unpaired w=0 at x=3
  const rows = [
    { j: 1, x: 1, y: 0, w: 0 },
    { j: 2, x: 1, y: 1, w: 1 },
    { j: 3, x: 3, y: 1, w: 0 },
  ]
  const paired = pairPotentialOutcomes(rows, { latticeX: [1, 2, 3, 4, 5, 6] })
  equal(paired.pairs.length, 2, 'two distinct x units have marks')
  equal(paired.pairs[0].j, 1, 'unit at x=1 gets j=1')
  equal(paired.pairs[0].y0, 0, 'paired y0=0')
  equal(paired.pairs[0].y1, 1, 'paired y1=1')
  close(paired.pairs[0].x0, 0.92, 1e-6, 'w=0 dodged left by 0.08')
  close(paired.pairs[0].x1, 1.08, 1e-6, 'w=1 dodged right by 0.08')
  equal(paired.rows[0].y0, 0, 'enriched row carries y0')
  equal(paired.rows[0].y1, 1, 'enriched row carries y1')
  equal(paired.pairs[1].j, 3, 'unpaired unit at x=3 gets j=3')
  equal(paired.pairs[1].y0, 1, 'unpaired w=0 has y0=1')
  equal(paired.pairs[1].y1, null, 'unpaired w=0 has y1=null')

  // Multiple repeat pairs at the same discrete x cluster
  const repeatRows = [
    { j: 1, x: 12, y: 40, w: 0 },
    { j: 2, x: 12, y: 60, w: 1 },
    { j: 3, x: 12, y: 50, w: 0 },
    { j: 4, x: 12, y: 80, w: 1 },
  ]
  const repeatPaired = pairPotentialOutcomes(repeatRows, { sep: 0.15 })
  equal(repeatPaired.pairs.length, 2, 'two pairs at x=12')
  equal(repeatPaired.pairs[0].x0 !== repeatPaired.pairs[1].x0, true, 'repeat pairs at same x are dodged apart')
  const overlayPO = computeDodgedPoints(
    repeatRows.map(r => ({ x: r.x, y: r.y, w: r.w })),
    { mode: 'potential-outcomes', lattice: { x: null, y: null }, guideRows: GUIDE_DATA_ROWS },
  )
  equal(overlayPO.segments.length, 2, 'two connecting segments generated for the two pairs')
  equal(overlayPO.points.length, 4, 'four dodged endpoints generated')

  // Standard mode repeat-observation cluster dodge at identical (x, y)
  const stdOverlay = computeDodgedPoints(
    [
      { x: 2, y: 1, w: 0 },
      { x: 2, y: 1, w: 1 },
      { x: 4, y: 0, w: 0 },
    ],
    CANDY_FIGURE,
  )
  equal(stdOverlay.segments.length, 0, 'standard mode emits no PO segments')
  const dodgedAt2 = stdOverlay.points.filter(p => p.dodged)
  equal(dodgedAt2.length, 2, 'only the two repeat dots at (2, 1) are dodged')
  equal(dodgedAt2[0].x < 2 && dodgedAt2[1].x > 2, true, 'repeat cluster dodges symmetrically around x=2')
}

// --- manual WebR fallback default code & R data.frame parsing ---------
{
  const candyPot = CANDY_ROLE_FIGURES.find(f => f.ojsName === 'candy_potential')!
  const candyPotCode = defaultRCodeForFigure(candyPot)
  equal(/data\.frame/.test(candyPotCode) && /w =/.test(candyPotCode) && !/y0 =/.test(candyPotCode), true,
    'legacy candy_potential synthesizes standard x/y/w data.frame R code')
  const poFig = { ...CANDY_FIGURE, ojsName: 'po_grid', mode: 'potential-outcomes' as const }
  const poCode = defaultRCodeForFigure(poFig)
  equal(/data\.frame/.test(poCode) && /y0 =/.test(poCode) && /y1 =/.test(poCode), true,
    'potential-outcomes figure synthesizes wide y0/y1 data.frame R code')
  const stdCode = defaultRCodeForFigure(CANDY_FIGURE)
  equal(/data\.frame/.test(stdCode) && /w =/.test(stdCode), true,
    'standard figure synthesizes x/y/w data.frame R code')

  // Parse wide (j, y0, y1) R data.frame rows into paired DotRow[]
  const wideParsed = parseRDataFrameToDots(
    [
      { j: 1, y0: 0, y1: 1 },
      { j: 2, y0: 1, y1: 1 },
    ],
    poFig,
  )
  equal(wideParsed.length, 4, '2 wide PO rows expand into 4 (w=0 and w=1) DotRows')
  equal(wideParsed[0].w, 0, 'first row is w=0')
  equal(wideParsed[0].y0, 0, 'carries y0=0')
  equal(wideParsed[0].y1, 1, 'carries y1=1')
  equal(wideParsed[1].w, 1, 'second row is w=1')

  // Parse long (x, y, w) R data.frame rows
  const longParsed = parseRDataFrameToDots(
    [
      { x: 1.9, y: 0.1, w: 0 },
      { x: 3.1, y: 0.9, w: 1 },
    ],
    CANDY_FIGURE,
  )
  equal(longParsed.length, 2, '2 long rows parse into 2 DotRows')
  equal(longParsed[0].x, 2, 'snapped x=1.9 to lattice 2')
  equal(longParsed[0].y, 0, 'snapped y=0.1 to lattice 0')
  equal(longParsed[1].x, 3, 'snapped x=3.1 to lattice 3')
  equal(longParsed[1].y, 1, 'snapped y=0.9 to lattice 1')
}

// --- one ink dot draws one dot: no overlay circle beside canvas strokes ---
{
  const poFig = { ...CANDY_FIGURE, mode: 'potential-outcomes' as const }
  const one = [{ x: 2, y: 1, w: 1 }]
  // Counterfactual: the raw dodge does produce a point for the lone dot.
  equal(computeDodgedPoints(one, poFig).points.length, 1, 'dodge alone yields a point for one ink dot')
  equal(overlayMarks(one, poFig, false).points.length, 0, 'canvas dotting: no circle beside the ink')
  const repeats = [{ x: 2, y: 1, w: 0 }, { x: 2, y: 1, w: 0 }]
  equal(overlayMarks(repeats, CANDY_FIGURE, false).points.length, 0, 'canvas dotting: repeat cluster draws no circles')
  const pair = [{ x: 2, y: 0, w: 0 }, { x: 2, y: 1, w: 1 }]
  equal(overlayMarks(pair, poFig, false).segments.length, 1, 'canvas dotting keeps the pairing segment')
  equal(overlayMarks(pair, poFig, true).points.length, 2, 'R input draws its rows as circles')
}

// --- default R input drives the figure until the canvas has dots or is cleared ---
{
  equal(shouldApplyDefaultR({ canvasDots: 0, cleared: false }), true, 'empty canvas: default applies')
  equal(shouldApplyDefaultR({ canvasDots: 1, cleared: false }), false, 'a canvas dot governs')
  equal(shouldApplyDefaultR({ canvasDots: 0, cleared: true }), false, 'cleared: hand dotting governs')
  const fig = { ...CANDY_FIGURE, defaultR: 'data.frame(j = c(1, 8, 2, 6, 2), w = c(0, 0, 0, 1, 1), y = c(1, 0, 1, 1, 1))' }
  equal(defaultRCodeForFigure(fig), fig.defaultR, 'data-default-r is the default input')
  const rows = parseRDataFrameToDots(
    [
      { j: 1, w: 0, y: 1 }, { j: 8, w: 0, y: 0 }, { j: 2, w: 0, y: 1 }, { j: 6, w: 1, y: 1 }, { j: 2, w: 1, y: 1 },
    ],
    fig,
  )
  equal(rows.length, 5, 'all five default rows become marks')
  equal(rows.filter(r => r.w === 1).length, 2, 'two treated rows')
}

// --- R controls take no layout space and the popover stays on screen ---
{
  const view = { width: 1000, height: 700, scrollX: 0, scrollY: 40 }
  const at = rControlLayout({ left: 100, top: 100, right: 500, width: 400, height: 300 }, view)
  if (!at) throw new Error('layout for a visible figure')
  equal(at.button.left, 500 - 22 - 4, 'toggle in the figure top-right corner')
  equal(at.button.top, 100 + 4 + 40, 'toggle tracks page scroll')
  equal(at.popover.left, 508, 'popover opens to the right of the figure')
  equal(at.popover.width, 380, 'popover is wide enough to edit data.frame code')
  const edge = rControlLayout({ left: 500, top: 100, right: 900, width: 400, height: 300 }, view)
  if (!edge) throw new Error('layout at the right edge')
  equal(edge.popover.left + edge.popover.width <= view.width - 12, true, 'popover clamped inside the viewport')
  const narrow = rControlLayout({ left: 10, top: 10, right: 200, width: 190, height: 100 }, { width: 300, height: 400, scrollX: 0, scrollY: 0 })
  equal(narrow?.popover.width, 300 - 24, 'popover narrows to fit a small viewport')
  equal(rControlLayout({ left: 0, top: 0, right: 0, width: 0, height: 0 }, view), null, 'hidden figure: no controls')
}

// Group means are Berkeley's two-department geometry: only a figure on that
// x lattice draws them, whatever else declares annotate.
{
  equal(drawsGroupMeans(BERKELEY_FIGURE), true, 'berkeley draws its means')
  equal(drawsGroupMeans({ annotate: true, lattice: { x: Array.from({ length: 10 }, (_, i) => i + 1), y: [0, 1] } }), false,
    'a 1-10 grid asking for annotations gets no means parked at x = 1')
  equal(drawsGroupMeans({ annotate: false, lattice: { x: [0, 1], y: [0, 1] } }), false, 'not asked, not drawn')
  equal(drawsGroupMeans({ annotate: true, lattice: { x: null, y: null } }), false, 'a continuous axis has no departments')
}

console.log('canvasMarksInput.test.mts: ok')
