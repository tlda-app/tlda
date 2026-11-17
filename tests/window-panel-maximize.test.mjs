import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import * as state from '@tldraw/state'
import { Store, StoreSchema, createRecordType } from '@tldraw/store'
import * as geometryModule from '../src/shapes/window-panel-geometry.ts'
import * as layoutMode from '../src/overlays/fleet-layout-mode.ts'
const { installWindowPanelGeometry } = geometryModule

// Preferences are a browser/network adapter. Exercise the production maximize
// functions and actual store, without starting fleet networking in Node.
const compiled = ts.transpileModule(readFileSync(new URL('../src/shapes/fleet-maximize.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
const exports = {}
new Function('require', 'exports', compiled)(name => {
  if (name === '@tldraw/state') return state
  if (name === '../preferences') return { getPref: () => null, setPref: () => {} }
  if (name === '../overlays/fleet-layout-mode') return layoutMode
  if (name === './window-panel-geometry') return geometryModule
  throw new Error(`Unexpected maximize dependency: ${name}`)
}, exports)
const { installFleetMaximizePersistence, maximizeFleetPanel, restoreFleetPanel, maximizedFleetPanel } =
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
  const stopMaximize = installFleetMaximizePersistence(editor, { storage: saved, roomId: 'project', tabId, isPanel, retain: geometry.retain })
  return { editor, store, dispose() { stopMaximize(); geometry.dispose() } }
}

test('maximize survives remote resize and reload; restore uses this window’s original rectangle', () => {
  const saved = storage()
  const a = mount(saved)
  maximizeFleetPanel(a.editor, shape)
  assert.equal(a.store.get(shape.id).props.w, 760)
  const remote = { ...shape, x: 90, props: { ...shape.props, w: 950, filter: [[['to', 'someone']]] } }
  a.store.mergeRemoteChanges(() => a.store.put([remote]))
  assert.equal(a.store.get(shape.id).props.w, 760)
  assert.equal(maximizedFleetPanel.get().original.w, 400)
  a.dispose()
  assert.equal(maximizedFleetPanel.get(), null)
  const reloaded = mount(saved, remote)
  assert.equal(reloaded.store.get(shape.id).props.w, 760)
  assert.equal(maximizedFleetPanel.get().id, shape.id)
  restoreFleetPanel()
  const restored = reloaded.store.get(shape.id)
  assert.deepEqual([restored.x, restored.y, restored.rotation, restored.props.w, restored.props.h], [30, 40, 0.1, 400, 600])
  assert.deepEqual(restored.props.filter, remote.props.filter)
  reloaded.dispose()
  const fresh = mount(saved, remote, 'c')
  assert.equal(maximizedFleetPanel.get(), null)
  assert.equal(fresh.store.get(shape.id).props.w, 950)
  fresh.dispose()
  const again = mount(saved, remote)
  assert.equal(maximizedFleetPanel.get(), null, 'explicit restore must clear the saved maximized mode')
  assert.equal(again.store.get(shape.id).props.w, 400)
  again.dispose()
})

test('layout replacement clears maximized state without restoring over the new layout', () => {
  const saved = storage()
  const a = mount(saved)
  maximizeFleetPanel(a.editor, shape)
  a.store.remove([shape.id])
  a.store.put([{ ...shape, props: { ...shape.props, w: 450 } }])
  assert.equal(maximizedFleetPanel.get(), null)
  a.dispose()
  const reloaded = mount(saved)
  assert.equal(maximizedFleetPanel.get(), null)
  assert.equal(reloaded.store.get(shape.id).props.w, 450)
  reloaded.dispose()
})
