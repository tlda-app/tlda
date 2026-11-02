import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'

const source = readFileSync(new URL('../src/shapes/FleetDocViewShape.tsx', import.meta.url), 'utf8')
const parsed = ts.createSourceFile('FleetDocViewShape.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
let effect
function find(node) {
  if (ts.isCallExpression(node) && node.expression.getText(parsed) === 'useEffect' && node.arguments[0]?.getText(parsed).includes('setDocumentBounds')) effect = node.arguments[0]
  ts.forEachChild(node, find)
}
find(parsed)
assert.ok(effect, 'exercise the shipped document-bounds subscription')
const compiled = ts.transpileModule(`const effect = ${effect.getText(parsed)}; effect`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText

test('Writing viewer refreshes strip and viewport geometry at a stationary camera without state churn', () => {
  const camera = { x: 20, y: 12, z: 0.4 }
  let viewport = { x: -20, y: -12, w: 3835, h: 2085 }
  let strip = { x: -3898, y: 0, w: 1290, h: 69823 }
  let current = null, listener, changes = 0
  const events = new Map(), visualEvents = new Map()
  const target = events => ({ addEventListener: (name, fn) => events.set(name, fn), removeEventListener: name => events.delete(name) })
  const run = vm.runInNewContext(compiled, {
    sources: ['document'], documentView: true, writingLayoutDocument: true,
    mainEditor: {
      getCamera: () => camera, getViewportPageBounds: () => viewport,
      store: { listen: fn => { listener = fn; return () => { listener = null } } },
    },
    spatialDeckStripInView: () => ({ shape: {}, bounds: strip }), isDeckWritingShape: () => true,
    setMainViewportY: () => {},
    setDocumentBounds: value => { const next = typeof value === 'function' ? value(current) : value; if (next !== current) changes++; current = next },
    window: { ...target(events), visualViewport: target(visualEvents) },
  })
  const cleanup = run()
  const value = () => ({ x: current.x, y: current.y, w: current.w, h: current.h })
  assert.deepEqual(value(), { x: -3898, y: -12, w: 1290, h: 2085 })
  strip = { ...strip, x: -4000, w: 1500 }
  listener()
  assert.deepEqual(value(), { x: -4000, y: -12, w: 1500, h: 2085 }, 'strip relayout must refresh without a camera move')
  const settled = current, settledChanges = changes
  for (let i = 0; i < 10; i++) listener()
  assert.equal(current, settled, 'unchanged store events retain the same bounds object')
  assert.equal(changes, settledChanges)
  viewport = { ...viewport, y: -30, h: 1800 }
  events.get('resize')()
  assert.deepEqual(value(), { x: -4000, y: -30, w: 1500, h: 1800 }, 'viewport resize must refresh while camera values stay fixed')
  viewport = { ...viewport, h: 1600 }
  visualEvents.get('resize')()
  assert.equal(current.h, 1600)
  assert.deepEqual(camera, { x: 20, y: 12, z: 0.4 })
  cleanup()
  assert.equal(listener, null)
  assert.equal(events.size + visualEvents.size, 0)
})
