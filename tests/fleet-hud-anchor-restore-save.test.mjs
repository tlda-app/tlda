import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const { ANCHOR_RULES, hudAnchorBoundsOnScreen, readStoredAnchor } = await import('../src/overlays/fleet-hud-anchor-rule.ts')
const { computeFleetBoundsFromShapes } = await import('../src/overlays/fleet-bounds.ts')

// Stored-anchor restore and save through the real path.
//
// The viewport-predicate suite (`fleet-hud-anchor-viewport.test.mjs`) covers the
// pure verdict. This suite covers the glue that decides with it, because that
// glue lives in `FleetHUD.tsx`, which pulls in tldraw and will not load
// outside a browser. Following the precedent of
// `fleet-hud-panel-visibility.test.mjs`, the production source is compiled and
// run verbatim — type syntax erased, which is exactly what the compiler
// erases; logic untouched — with the browser services (editor, identity,
// viewport) mocked. `hudAnchorBoundsOnScreen`, `readStoredAnchor`, and
// `computeFleetBoundsFromShapes` are the real implementations.
//
// The scenario is the recorded stuck anchor, verbatim:
//   shape:fleet-hud-anchor--fleet_8a8a3c44--b6e71e5a
//   meta { panOffset: 13467, cameraY: -40131.788436886, rule: 'deck-above-1', axis: 'x' }
// measured on `normality-chip-review-45d6` at 1200x834 with 0 of 6 panels on
// screen across 3 arrival-only reloads while the main camera restored to y204.8.

const ANCHOR_ID = 'shape:fleet-hud-anchor--fleet_8a8a3c44--b6e71e5a'
const HUMAN_ID = 'fleet:8a8a3c44'
const DEVICE_ID = 'b6e71e5a'
const RECORDED_META = { panOffset: 13467, cameraY: -40131.788436886, rule: 'deck-above-1', axis: 'x' }
const HEALTHY_ANCHOR = { panOffset: 13467, cameraY: -39853.2 }
const HEALTHY_META = { ...HEALTHY_ANCHOR, rule: 'deck-above-1', axis: 'x' }
const VIEWPORT = { innerWidth: 1200, innerHeight: 834 }

// Panel page bounds read back from the measured screen rects (screen rect
// minus hudCamera). Their padded union is the fleet box production computes:
// x -13387, y 39361, w 1010, h 624 (pad 20).
const PANELS = [
  { id: 'p-inbox', type: 'fleet-inbox', bounds: { x: -13367, y: 39381, w: 157, h: 584 } },
  { id: 'p-agents', type: 'fleet-agents', bounds: { x: -13200, y: 39381, w: 157, h: 222 } },
  { id: 'p-chat0', type: 'fleet-chat', bounds: { x: -13033, y: 39381, w: 313, h: 584 } },
  { id: 'p-chat1', type: 'fleet-chat', bounds: { x: -12710, y: 39381, w: 313, h: 438 } },
  { id: 'p-docview', type: 'fleet-docview', bounds: { x: -12710, y: 39829, w: 313, h: 136 } },
  { id: 'p-search', type: 'fleet-search', bounds: { x: -13200, y: 39613, w: 157, h: 352 } },
]
const PADDED_BOUNDS = { x: -13387, y: 39361, w: 1010, h: 624 }

const source = readFileSync(new URL('../src/overlays/FleetHUD.tsx', import.meta.url), 'utf8')

function sliceBetween(startMarker, endMarker, label) {
  const start = source.indexOf(startMarker)
  const end = source.indexOf(endMarker, start)
  assert.ok(start > 0 && end > start, `${label} block not found in FleetHUD.tsx (start=${start}, end=${end})`)
  return source.slice(start, end)
}

function loadSaveAnchorOffsets(metrics) {
  let code = sliceBetween('function saveAnchorOffsets(', 'function readAnchorShapeForTelemetry(', 'saveAnchorOffsets')
  // Type syntax only: parameter annotations and `as` assertions. If the
  // production signature changes, this replace stops matching and evaluation
  // fails loudly, which is the correct stale-extraction behaviour.
  code = code
    .replace('editor: Editor, panOffset: number, cameraY: number, flowAxis: Axis', 'editor, panOffset, cameraY, flowAxis')
    .replaceAll(' as any', '')
    .replaceAll(' as const', '')
  const deps = {
    probe: { isEnabled: () => false, record: () => {} },
    log: { metric: (ns, msg, payload) => metrics.push({ ns, msg, payload }) },
    HUD_ANCHOR_METRIC_NS: 'fleet-hud-anchor',
    getHumanId: () => HUMAN_ID,
    getDeviceId: () => DEVICE_ID,
    isDeviceReady: () => true,
    getMyAnchorId: () => ANCHOR_ID,
    ANCHOR_RULES,
    computeFleetBoundsFromShapes,
    ownerFleetPredicate: () => (shape) => shape.props?.userId === HUMAN_ID && shape.props?.deviceId === DEVICE_ID,
    hudAnchorBoundsOnScreen,
    window: VIEWPORT,
  }
  return new Function(...Object.keys(deps), `return (${code})`)(...Object.values(deps))
}

function mockEditor({ panels = PANELS, anchorMeta = {} }) {
  const writes = []
  const byId = new Map(panels.map((p) => [p.id, p.bounds]))
  const editor = {
    getCurrentPageShapes: () => panels.map((p) => ({ id: p.id, type: p.type, props: { userId: HUMAN_ID, deviceId: DEVICE_ID } })),
    getShapePageBounds: (id) => byId.get(id) ?? null,
    getShape: (id) => (id === ANCHOR_ID ? { id: ANCHOR_ID, isLocked: true, meta: anchorMeta } : null),
    run: (fn) => fn(),
    updateShape: (shape) => writes.push({ op: 'update', shape }),
    createShape: (shape) => writes.push({ op: 'create', shape }),
  }
  return { editor, writes }
}

function runRenderInitial({ meta, defaultAnchor }) {
  let code = sliceBetween(
    'if (cameraReady && !ignoreSavedAnchorRef.current && hudAnchorRef.current === null)',
    '  const activeTopPad = TOP_PAD',
    'render-initial guard',
  )
  code = code.replaceAll(' as TLShapeId', '')
  const applied = []
  const metrics = []
  const positioned = { current: false }
  const deps = {
    cameraReady: true,
    ignoreSavedAnchorRef: { current: false },
    hudAnchorRef: { current: null },
    hudAnchorPositionedRef: positioned,
    readAnchorShapeForTelemetry: () => ({ saved: readStoredAnchor(meta, null) }),
    readStoredAnchor,
    mainEditor: { getShape: () => ({ meta }) },
    getMyAnchorId: () => ANCHOR_ID,
    documentPageFlowAxis: () => 'x',
    fleetBounds: PADDED_BOUNDS,
    defaultAnchorForBounds: () => defaultAnchor,
    hudAnchorBoundsOnScreen,
    window: VIEWPORT,
    log: { metric: (ns, msg, payload) => metrics.push({ ns, msg, payload }) },
    HUD_ANCHOR_METRIC_NS: 'fleet-hud-anchor',
    applyHudAnchor: (anchor, options) => applied.push({ anchor, options }),
  }
  // `applied`, `metrics`, and `positioned` are captured by reference; execute
  // the production block and read them back.
  const runner = new Function(...Object.keys(deps), `${code}; return true`)
  runner(...Object.values(deps))
  return { applied, metrics, positioned: positioned.current }
}

test('save: the recorded off-screen anchor is not persisted', () => {
  const metrics = []
  const saveAnchorOffsets = loadSaveAnchorOffsets(metrics)
  const { editor, writes } = mockEditor({ anchorMeta: {} })
  saveAnchorOffsets(editor, RECORDED_META.panOffset, RECORDED_META.cameraY, 'x')
  assert.equal(writes.length, 0, 'an anchor mapping the fleet box to bottom -146.79 must not be written')
  assert.ok(
    metrics.some((m) => m.msg === 'save rejected: anchor leaves bounds off screen'),
    'expected the save-rejected metric',
  )
})

test('save: the healthy on-screen anchor is persisted under the current rule', () => {
  const metrics = []
  const saveAnchorOffsets = loadSaveAnchorOffsets(metrics)
  const { editor, writes } = mockEditor({ anchorMeta: {} })
  saveAnchorOffsets(editor, HEALTHY_ANCHOR.panOffset, HEALTHY_ANCHOR.cameraY, 'x')
  // The stored anchor is locked, so persisting unlocks then updates: two
  // writes, the second carrying the new meta.
  assert.equal(writes.length, 2, 'the healthy anchor must be written (unlock, then update)')
  assert.equal(writes.at(-1).op, 'update')
  assert.deepEqual(writes.at(-1).shape.meta, {
    panOffset: HEALTHY_ANCHOR.panOffset,
    cameraY: HEALTHY_ANCHOR.cameraY,
    rule: 'deck-above-1',
    axis: 'x',
  })
  assert.ok(metrics.some((m) => m.msg === 'save'), 'expected the save metric')
})

test('restore: the recorded anchor is skipped for the on-screen default', () => {
  const { applied, metrics, positioned } = runRenderInitial({ meta: RECORDED_META, defaultAnchor: HEALTHY_ANCHOR })
  assert.equal(applied.length, 0, 'the recorded anchor must not be applied on arrival')
  assert.equal(positioned, false, 'a rejected restore must not mark the HUD positioned')
  assert.ok(
    metrics.some((m) => m.msg === 'restore rejected: stored anchor leaves bounds off screen' && m.payload.site === 'render-initial'),
    'expected the render-initial restore-rejected metric',
  )
})

test('restore: the healthy anchor is adopted as positioned', () => {
  const { applied, positioned } = runRenderInitial({ meta: HEALTHY_META, defaultAnchor: HEALTHY_ANCHOR })
  assert.equal(applied.length, 1, 'the healthy anchor must be applied on arrival')
  assert.deepEqual(applied[0].anchor, HEALTHY_ANCHOR)
  assert.equal(positioned, true)
})

test('restore: when the default is off screen too, the stored tuning is kept', () => {
  // The document leaves no room (both off screen): the comparative guard must
  // not discard the stored position for an equally invisible default.
  const { applied, positioned } = runRenderInitial({
    meta: RECORDED_META,
    defaultAnchor: { panOffset: RECORDED_META.panOffset, cameraY: RECORDED_META.cameraY },
  })
  assert.equal(applied.length, 1, 'the stored anchor must be kept when the default is also off screen')
  assert.deepEqual(applied[0].anchor, { panOffset: RECORDED_META.panOffset, cameraY: RECORDED_META.cameraY })
  assert.equal(positioned, true)
})
