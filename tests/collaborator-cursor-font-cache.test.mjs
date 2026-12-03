import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

// Live browser profiles on validity-dec01 showed tldraw's CollaboratorCursorOverlayUtil
// accounting for 31.1% of pan samples by calling getComputedStyle(container)
// for --tl-font-sans on every pan frame before even culling offscreen cursors.
// patches/tldraw+5.2.0.patch caches --tl-font-sans per container in a WeakMap
// and resolves it lazily after viewport culling only when text is drawn.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DIST_FILES = [
  'node_modules/tldraw/dist-esm/lib/overlays/CollaboratorCursorOverlayUtil.mjs',
  'node_modules/tldraw/dist-cjs/lib/overlays/CollaboratorCursorOverlayUtil.js',
]

function readDist(rel) {
  const full = path.join(ROOT, rel)
  assert.ok(fs.existsSync(full), `expected shipped file to exist: ${rel}`)
  return fs.readFileSync(full, 'utf8')
}

for (const rel of DIST_FILES) {
  test(`collaborator cursor label font is cached and resolved lazily in ${rel}`, () => {
    const src = readDist(rel)
    assert.ok(src.includes('const _labelFontFamilyCache = /* @__PURE__ */ new WeakMap();'), 'WeakMap cache present')
    assert.ok(src.includes('let labelFontFamily = null;'), 'labelFontFamily deferred until after viewport cull')
    assert.ok(src.includes('labelFontFamily ??= getLabelFontFamily('), 'lazy resolution present')
  })
}

function loadShippedOverlayUtil() {
  const src = readDist(DIST_FILES[0])
  const stripped = src
    .replace(/^import\s+\{[^}]*\}\s+from\s+["']@tldraw\/editor["'];\s*$/m, '')
    .replace(/export\s*\{[\s\S]*?\};\s*(?:\/\/#[^\n]*)?$/m, '')
  const sandbox = {
    OverlayUtil: class OverlayUtil { constructor(editor) { this.editor = editor } },
    PI2: Math.PI * 2,
    Path2D: class FakePath2D { constructor(d) { this.d = d } },
    WeakMap,
    Map,
  }
  vm.createContext(sandbox)
  return vm.runInContext(`${stripped}\nCollaboratorCursorOverlayUtil`, sandbox)
}

test('shipped CollaboratorCursorOverlayUtil skips getComputedStyle offscreen and caches per container onscreen', () => {
  const CollaboratorCursorOverlayUtil = loadShippedOverlayUtil()
  let styleCalls = 0
  const containerA = { isConnected: true, font: '"Inter", sans-serif' }
  const containerB = { isConnected: true, font: '"IBM Plex Sans", sans-serif' }
  const disconnected = { isConnected: false, font: '' }
  let activeContainer = containerA
  const editorWindow = {
    getComputedStyle(el) {
      styleCalls++
      return { getPropertyValue(prop) { return prop === '--tl-font-sans' ? el.font : '' } }
    },
  }
  const editor = {
    getZoomLevel: () => 1,
    getViewportPageBounds: () => ({ minX: 0, minY: 0, maxX: 1000, maxY: 800 }),
    getContainer: () => activeContainer,
    getContainerWindow: () => editorWindow,
  }
  const util = new CollaboratorCursorOverlayUtil(editor)
  const fonts = []
  const ctx = {
    font: '',
    save() {},
    restore() {},
    translate() {},
    scale() {},
    fill() {},
    beginPath() {},
    roundRect() {},
    measureText(t) { return { width: t.length * 6 } },
    fillText() { fonts.push(this.font) },
    strokeText() {},
  }

  // 100 pan frames with offscreen collaborator cursor: 0 getComputedStyle calls
  const offscreen = [{ id: 'c1', type: 'collaborator_cursor', props: { x: 5000, y: 5000, color: '#09f', name: 'Dan', chatMessage: '' } }]
  for (let i = 0; i < 100; i++) util.render(ctx, offscreen)
  assert.equal(styleCalls, 0, 'offscreen cursor must not trigger getComputedStyle')

  // 100 pan frames with nameless onscreen cursor: 0 getComputedStyle calls
  const nameless = [{ id: 'c2', type: 'collaborator_cursor', props: { x: 100, y: 100, color: '#09f', name: null, chatMessage: '' } }]
  for (let i = 0; i < 100; i++) util.render(ctx, nameless)
  assert.equal(styleCalls, 0, 'nameless cursor must not trigger getComputedStyle')

  // Disconnected container does not poison cache before mount
  activeContainer = disconnected
  const onscreen = [{ id: 'c3', type: 'collaborator_cursor', props: { x: 200, y: 200, color: '#09f', name: 'Dan', chatMessage: '' } }]
  util.render(ctx, onscreen)
  assert.equal(styleCalls, 1)
  assert.equal(fonts.at(-1), "12px 'tldraw_sans', sans-serif")
  disconnected.isConnected = true
  disconnected.font = '"Late Loaded", sans-serif'
  util.render(ctx, onscreen)
  assert.equal(styleCalls, 2)
  assert.equal(fonts.at(-1), '12px "Late Loaded", sans-serif')
  util.render(ctx, onscreen)
  assert.equal(styleCalls, 2, 'connected container now cached')

  // 100 pan frames with onscreen named cursor on containerA: exactly 1 getComputedStyle call
  activeContainer = containerA
  for (let i = 0; i < 100; i++) util.render(ctx, onscreen)
  assert.equal(styleCalls, 3, '100 frames on containerA trigger getComputedStyle only once')
  assert.equal(fonts.at(-1), '12px "Inter", sans-serif')

  // Separate containerB resolves independently and caches once
  activeContainer = containerB
  for (let i = 0; i < 20; i++) util.render(ctx, onscreen)
  assert.equal(styleCalls, 4)
  assert.equal(fonts.at(-1), '12px "IBM Plex Sans", sans-serif')
})
