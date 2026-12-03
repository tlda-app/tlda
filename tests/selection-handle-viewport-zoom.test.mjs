import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

// Secondary TldrawViewports (such as the HUD overlay) render overlays with
// their own camera zoom on the canvas 2D transform, while editor.getZoomLevel()
// reflects the main document canvas zoom. patches/tldraw+5.2.0.patch sizes
// selection boxes, corner handles, hover indicators, and hit targets to the
// viewport's actual zoom so handles stay one normal size across tabs and zoom levels.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function readDist(rel) {
  const full = path.join(ROOT, rel)
  assert.ok(fs.existsSync(full), `expected shipped file to exist: ${rel}`)
  return fs.readFileSync(full, 'utf8')
}

function loadUtil(rel, className, extras = {}) {
  const src = readDist(rel)
  const stripped = src
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];\s*$/gm, '')
    .replace(/export\s*\{[\s\S]*?\};\s*(?:\/\/#[^\n]*)?$/m, '')
  const sandbox = {
    OverlayUtil: class OverlayUtil { constructor(editor) { this.editor = editor } },
    computed: (_name, fn) => ({ get: fn }),
    Box: class Box {
      constructor(x, y, w, h) {
        this.x = x; this.y = y; this.width = w; this.height = h
        this.minX = x; this.minY = y; this.maxX = x + w; this.maxY = y + h
      }
      clone() { return new sandbox.Box(this.x, this.y, this.width, this.height) }
      expandBy(n) { return new sandbox.Box(this.x - n, this.y - n, this.width + 2 * n, this.height + 2 * n) }
      zeroFix() { return this }
    },
    HALF_PI: Math.PI / 2,
    Mat: {
      Translate: (x, y) => ({ x, y }),
      Rotate: () => ({}),
      Compose: (...ms) => ms[0],
      applyToPoint: (m, p) => ({ x: (m?.x || 0) + p.x, y: (m?.y || 0) + p.y }),
    },
    Polygon2d: class Polygon2d { constructor(opts) { Object.assign(this, opts) } },
    Rectangle2d: class Rectangle2d { constructor(opts) { Object.assign(this, opts) } transform() { return this } },
    Circle2d: class Circle2d { constructor(opts) { Object.assign(this, opts) } },
    Vec: class Vec { constructor(x, y) { this.x = x; this.y = y } },
    Math,
    Number,
    Set,
    Map,
    ...extras,
  }
  vm.createContext(sandbox)
  return { Cls: vm.runInContext(`${stripped}\n${className}`, sandbox), Box: sandbox.Box }
}

test('shipped dist-esm and dist-cjs both patch viewport zoom resolution', () => {
  for (const rel of [
    'node_modules/tldraw/dist-esm/lib/overlays/SelectionForegroundOverlayUtil.mjs',
    'node_modules/tldraw/dist-cjs/lib/overlays/SelectionForegroundOverlayUtil.js',
  ]) {
    const src = readDist(rel)
    assert.ok(src.includes('_resolveZoom(ctx)'), `${rel} must define _resolveZoom`)
    assert.ok(src.includes('this._computeSelectionState(this._resolveZoom(ctx))'), `${rel} render must pass resolved ctx zoom`)
  }
  for (const rel of [
    'node_modules/tldraw/dist-esm/lib/overlays/ShapeIndicatorOverlayUtil.mjs',
    'node_modules/tldraw/dist-cjs/lib/overlays/ShapeIndicatorOverlayUtil.js',
    'node_modules/tldraw/dist-esm/lib/overlays/ShapeHandleOverlayUtil.mjs',
    'node_modules/tldraw/dist-cjs/lib/overlays/ShapeHandleOverlayUtil.js',
  ]) {
    const src = readDist(rel)
    assert.ok(src.includes('ctx.getTransform'), `${rel} must read viewport zoom from ctx transform`)
  }
})

test('SelectionForegroundOverlayUtil draws constant 8px handles and 1.5px stroke in HUD regardless of main doc zoom', () => {
  const { Cls: SelectionForegroundOverlayUtil, Box } = loadUtil(
    'node_modules/tldraw/dist-esm/lib/overlays/SelectionForegroundOverlayUtil.mjs',
    'SelectionForegroundOverlayUtil',
  )

  const dpr = 2
  const hudZoom = 1.0
  let mainZoom = 0.25
  const hudBounds = new Box(-33000, -600, 400, 500)
  const mainBounds = new Box(0, 0, 4000, 3000)
  const viewports = new Map([
    ['hud', { camera: { x: 33500, y: 800, z: hudZoom }, screenBounds: { x: 0, y: 0, w: 1400, h: 900 } }],
  ])

  const editor = {
    getSelectionRotatedPageBounds: () => hudBounds,
    getOnlySelectedShape: () => null,
    isShapeHidden: () => false,
    getShapeUtil: () => null,
    isShapeOrAncestorLocked: () => false,
    getInstanceState: () => ({ isCoarsePointer: false, isChangingStyle: false, devicePixelRatio: dpr }),
    getIsReadonly: () => false,
    getZoomLevel: () => mainZoom,
    getSelectionRotation: () => 0,
    getViewportPageBounds: () => mainBounds,
    _viewports: { get: () => viewports },
    isInAny: (...states) => states.includes('select.idle'),
    isIn: () => false,
    getCurrentTheme: () => ({ colors: { light: { selectionStroke: '#09f', background: '#fff' } } }),
    getColorMode: () => 'light',
  }

  const util = new SelectionForegroundOverlayUtil(editor)

  function renderAndMeasure(ctxScale) {
    const drawn = { boxLineWidth: null, cornerWidths: [], cornerLineWidths: [] }
    const ctx = {
      lineWidth: 0,
      fillStyle: '',
      strokeStyle: '',
      getTransform: () => ({ a: ctxScale, b: 0, c: 0, d: ctxScale, e: 0, f: 0 }),
      save() {},
      restore() {},
      translate() {},
      rotate() {},
      fillRect(_x, _y, w, _h) { drawn.cornerWidths.push(w) },
      strokeRect(_x, _y, w, _h) {
        if (w === hudBounds.width) drawn.boxLineWidth = this.lineWidth
        else drawn.cornerLineWidths.push(this.lineWidth)
      },
    }
    util.render(ctx, [])
    return drawn
  }

  // Main doc zoomed way out (0.25) while HUD is at 1.0 (dpr=2 => ctx.a = 2.0):
  // corner boxes must be 8px on screen and border 1.5px (not 32px / 6px!).
  mainZoom = 0.25
  const zoomedOut = renderAndMeasure(dpr * hudZoom)
  assert.equal(zoomedOut.boxLineWidth * hudZoom, 1.5)
  assert.deepEqual(zoomedOut.cornerWidths.map(w => w * hudZoom), [8, 8, 8, 8])

  // Main doc zoomed way in (2.5) while HUD is at 1.0:
  // corner boxes must STILL be 8px on screen and border 1.5px (not 3.2px / 0.6px!).
  mainZoom = 2.5
  const zoomedIn = renderAndMeasure(dpr * hudZoom)
  assert.equal(zoomedIn.boxLineWidth * hudZoom, 1.5)
  assert.deepEqual(zoomedIn.cornerWidths.map(w => w * hudZoom), [8, 8, 8, 8])

  // Hit-testing geometry (no ctx) for the HUD panel must also use hudZoom (1.0), not mainZoom (0.25):
  mainZoom = 0.25
  const geom = util.getGeometry({ id: 'selection_fg:top_left', type: 'selection_foreground', props: { overlayType: 'resize_handle', handle: 'top_left' } })
  const xs = geom.points.map(p => p.x)
  const hitWidth = Math.max(...xs) - Math.min(...xs)
  // 6 / 1.0 * 0.75 * 1.5 * 2 = 13.5 page units (at mainZoom=0.25 it would have been 54!)
  assert.equal(hitWidth, 13.5)

  // Positive control: a shape on the main canvas (ctxScale = dpr * mainZoom = 0.5)
  // draws 32 page units * 0.25 = 8px on screen.
  const mainRender = renderAndMeasure(dpr * mainZoom)
  assert.equal(mainRender.boxLineWidth * mainZoom, 1.5)
  assert.deepEqual(mainRender.cornerWidths.map(w => w * mainZoom), [8, 8, 8, 8])
})

test('ShapeIndicatorOverlayUtil sizes stroke width to the rendering viewport zoom', () => {
  const strokedWidths = []
  const { Cls: ShapeIndicatorOverlayUtil } = loadUtil(
    'node_modules/tldraw/dist-esm/lib/overlays/ShapeIndicatorOverlayUtil.mjs',
    'ShapeIndicatorOverlayUtil',
    { strokeShapeIndicators: (_ed, ctx) => strokedWidths.push(ctx.lineWidth) },
  )
  const editor = {
    getInstanceState: () => ({ devicePixelRatio: 2 }),
    getZoomLevel: () => 0.25,
    getCurrentTheme: () => ({ colors: { light: { selectionStroke: '#09f' } } }),
    getColorMode: () => 'light',
  }
  const util = new ShapeIndicatorOverlayUtil(editor)
  const ctx = {
    lineWidth: 0,
    lineCap: '',
    lineJoin: '',
    strokeStyle: '',
    getTransform: () => ({ a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 }), // dpr=2 * hudZoom=1
  }
  util.render(ctx, [{ id: 'shape_indicator', type: 'shape_indicator', props: { idsToDisplay: ['shape:1'], hintingShapeIds: [] } }])
  assert.deepEqual(strokedWidths, [1.5])
})
