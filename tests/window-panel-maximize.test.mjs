import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import * as state from '@tldraw/state'
import { Store, StoreSchema, createRecordType } from '@tldraw/store'
import { installWindowPanelGeometry } from '../src/shapes/window-panel-geometry.ts'
import * as layoutMode from '../src/overlays/fleet-layout-mode.ts'

// Preferences are a browser/network adapter. Exercise the production maximize
// functions and actual store, without starting fleet networking in Node.
const compiled = ts.transpileModule(readFileSync(new URL('../src/shapes/fleet-maximize.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
const exports = {}
new Function('require', 'exports', compiled)(name => {
  if (name === 'tldraw') return { atom: state.atom }
  if (name === '../preferences') return { getPref: () => null, setPref: () => {} }
  if (name === '../overlays/fleet-layout-mode') return layoutMode
  throw new Error(`Unexpected maximize dependency: ${name}`)
}, exports)
const { maximizeFleetPanel, restoreFleetPanel, maximizedFleetPanel } =
  exports

globalThis.window = { innerWidth: 1200, innerHeight: 900 }
globalThis.requestAnimationFrame = callback => setTimeout(() => callback(performance.now()), 1)
globalThis.cancelAnimationFrame = clearTimeout
const shapeType = createRecordType('shape', { scope: 'document', validator: { validate: value => value } })
const schema = StoreSchema.create({ shape: shapeType })
const shape = { id: 'shape:chat', typeName: 'shape', type: 'fleet-chat', x: 30, y: 40,
  rotation: 0.1, isLocked: true, props: { w: 400, h: 600, filter: [] } }
const isPanel = record => record.type === 'fleet-chat'
function storage() {
  const values = new Map()
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) }
}
function mount(saved, initial = shape, tabId = 'a') {
  const store = new Store({ schema, props: {} })
  store.mergeRemoteChanges(() => store.put([initial]))
  const editor = {
    store, getShape: id => store.get(id),
    getCurrentPageShapes: () => store.allRecords(),
    getShapePageBounds: id => { const s = store.get(id); return s && { x: s.x, y: s.y, w: s.props.w, h: s.props.h } },
    cancel() { return this }, selectNone() { return this }, run: fn => fn(),
    updateShape: partial => { const before = store.get(partial.id); store.put([{ ...before, ...partial, props: { ...before.props, ...partial.props } }]) },
  }
  const geometry = installWindowPanelGeometry(store, { storage: saved, roomId: 'project', tabId, isPanel })
  return { editor, store, geometry, dispose: geometry.dispose }
}

for (const resizeWhileMaximized of [false, true]) test(`restore retains the original window geometry${resizeWhileMaximized ? ' after resizing while maximized' : ''}`, t => {
  const saved = storage()
  const a = mount(saved)
  t.after(() => { restoreFleetPanel(); a.dispose() })
  maximizeFleetPanel(a.editor, shape)
  assert.equal(a.store.get(shape.id).props.w, 760)
  if (resizeWhileMaximized) a.editor.updateShape({ id: shape.id, props: { w: 820, h: 700 } })
  const remote = { ...shape, x: 90, props: { ...shape.props, w: 950, filter: [[['to', 'someone']]] } }
  a.store.mergeRemoteChanges(() => a.store.put([remote]))
  assert.equal(a.store.get(shape.id).props.w, resizeWhileMaximized ? 820 : 760)
  assert.equal(maximizedFleetPanel.get().original.w, 400)

  // This is the same restore function used by Escape, pagehide, and unmount.
  // Its ordinary user update must replace the retained maximized dimensions.
  restoreFleetPanel()
  assert.equal(maximizedFleetPanel.get(), null)
  const restored = a.store.get(shape.id)
  assert.deepEqual([restored.x, restored.y, restored.rotation, restored.props.w, restored.props.h], [30, 40, 0.1, 400, 600])
  assert.deepEqual(restored.props.filter, remote.props.filter)

  a.store.mergeRemoteChanges(() => a.store.put([remote]))
  assert.equal(a.store.get(shape.id).props.w, 400, 'later remote geometry cannot undo the local restore')
  const reloaded = mount(saved, remote)
  t.after(reloaded.dispose)
  assert.equal(maximizedFleetPanel.get(), null)
  const retained = reloaded.store.get(shape.id)
  assert.deepEqual([retained.x, retained.y, retained.rotation, retained.props.w, retained.props.h], [30, 40, 0.1, 400, 600],
    'reload retains the restored geometry, not the maximized geometry')
})

test('editor teardown restores before unregistering the window geometry observer', t => {
  const saved = storage()
  const a = mount(saved)
  t.after(() => { restoreFleetPanel(); a.dispose() })
  maximizeFleetPanel(a.editor, shape)

  // Execute the production onMount cleanup: it runs as a layout-effect
  // teardown, before FleetMaximizedPanel's passive unmount effect.
  const source = ts.createSourceFile('SvgDocument.tsx',
    readFileSync(new URL('../src/SvgDocument.tsx', import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let cleanup
  function visit(node) {
    if (ts.isJsxAttribute(node) && node.name.getText(source) === 'onMount') {
      const callback = node.initializer?.expression
      if (callback && ts.isArrowFunction(callback) && ts.isBlock(callback.body)) {
        cleanup = callback.body.statements.find(statement => ts.isReturnStatement(statement))?.expression
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  assert.ok(cleanup, 'the real editor mount cleanup must be present')
  const code = ts.transpileModule(`exports.dispose = ${cleanup.getText(source)}`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const exports = {}
  const noop = () => {}
  const bindings = { editor: a.editor, windowPanels: a.geometry, maximizedFleetPanel, restoreFleetPanel,
    cleanupWindowPanelIdentity: noop, onEditorMount: noop, onEditorRelease: noop,
    cleanupProjectLayerModel: noop, cleanupFleetPillReclaimer: noop,
    cleanupBrowsePencilGestures: noop, cleanupFrameClickOff: noop }
  new Function('exports', ...Object.keys(bindings), code)(exports, ...Object.values(bindings))
  exports.dispose()
  // The existing passive unmount handler still runs afterward.
  if (maximizedFleetPanel.get()?.editor === a.editor) restoreFleetPanel()
  const reloaded = mount(saved, shape)
  t.after(reloaded.dispose)
  assert.equal(reloaded.store.get(shape.id).props.w, 400, 'teardown must retain the restored width, not 760')
})
