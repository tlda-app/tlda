import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import ts from 'typescript'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { resolveDocViewTargetShapeId } from '../src/shapes/docViewTarget.ts'
import { isFleetDocviewContentShape } from '../src/shapes/fleet-docview-shape-predicate.ts'

function sourceFile(path) {
  const text = readFileSync(new URL(path, import.meta.url), 'utf8')
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
}
function named(ast, name) {
  let found
  function visit(node) {
    if ((ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node)) && node.name?.getText(ast) === name) found = node
    ts.forEachChild(node, visit)
  }
  visit(ast)
  assert.ok(found, `production declaration ${name} exists`)
  return found.getText(ast)
}
const panelSource = sourceFile('../src/shapes/FleetDocViewShape.tsx')
const producerSource = sourceFile('../src/shapes/HtmlPageShape.tsx')
const panelCode = [
  `const ${named(panelSource, 'ALL_SOURCES')}`,
  named(panelSource, 'parseSources'),
  named(panelSource, 'FleetDocViewComponent'),
].join('\n')
const producerCode = `${named(producerSource, 'updateFleetDocview')}
  (editor, dvShape, targetShape, anchor, e) => {
    const ${named(producerSource, 'showTarget')}; return showTarget
  }`
function compile(source) {
  return ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
  }).outputText
}
const makePeek = runInNewContext(compile(producerCode))
const PDF_HEIGHT = JSON.parse(readFileSync(new URL('../shared/layout-constants.json', import.meta.url))).PDF_HEIGHT

async function panel(t, { format = 'html', strict = false, props = {} } = {}) {
  const dom = new JSDOM('<!doctype html><html><body><main></main></body></html>', { url: 'https://example.test/' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const boxes = {
    a: { x: 0, y: 0, w: 800, h: 1000 },
    b: { x: 4000, y: 2000, w: 800, h: 1000 },
    c: { x: 8000, y: 4000, w: 800, h: 1000 },
    d: { x: 12000, y: 6000, w: 800, h: 1000 },
  }
  let shape = { id: 'shape:chosen-panel', type: 'fleet-docview', x: -400, y: 0, isLocked: false,
    props: { w: 400, h: 250, sources: '["ref"]', label: '', page: 0, yTop: 0, yBottom: 0,
      title: 'A', targetShapeId: format === 'html' ? 'a' : '', useFullBounds: format === 'html',
      timeControls: 'off', recordingId: '', userId: 'reader', deviceId: 'device', ...props } }
  let notify
  const writes = []
  const editor = {
    getSelectedShapeIds: () => [], getCurrentToolId: () => 'select', markEventAsHandled() {},
    getShapePageBounds: id => boxes[id],
    getShape: id => id === shape.id ? shape : boxes[id] ? { id, props: boxes[id] } : undefined,
    run: fn => fn(),
    updateShape(update) {
      assert.equal(update.id, shape.id, 'navigation only writes the intended panel')
      writes.push(update)
      if (shape.isLocked && update.isLocked !== false) return
      shape = { ...shape, ...update, props: { ...shape.props, ...update.props } }
      notify(shape)
    },
  }
  dom.window.__tldraw_editor__ = editor
  const ProjectContext = React.createContext(null)
  const doc = { format, projectName: 'example', pages: Object.entries(boxes).map(([shapeId, b]) => ({
    shapeId, bounds: { x: b.x, y: b.y, width: b.w, height: b.h },
  })) }
  // Real component, recording effect, bounds computation and arrow callbacks.
  // Rendering/WM, playback and SVG I/O are leaves, not the history under test.
  const Component = runInNewContext(`${compile(panelCode)}\nFleetDocViewComponent`, {
    React, ...React, window: dom.window, document: dom.window.document,
    ProjectContext, PDF_HEIGHT, resolveDocViewTargetShapeId, isFleetDocviewContentShape,
    useEditor: () => editor, useValue: (_name, read) => read(),
    useBook: () => null, timeControlsMode: () => 'off', useDocViewPlayback: () => ({}),
    hasSourceMapping: () => false, getSvgText: () => '<svg/>',
    getEditorWMCore: () => ({}),
    createFleetDocviewSurface: () => ({ viewportId: 'panel', wm: {}, surfaceId: 'panel', layerId: 'panel' }),
    stopEventPropagation: event => event.stopPropagation(),
    FleetPanelButtonGroup: ({ children }) => React.createElement('div', null, children),
    DocViewTimeControls: () => null,
    CanvasClipPanel: ({ bounds, requestedShapeIds }) => React.createElement('output', {
      'data-bounds': JSON.stringify(bounds), 'data-target': requestedShapeIds?.[0] || '',
    }),
  })
  function Host() {
    const [current, setCurrent] = React.useState(shape)
    notify = setCurrent
    return React.createElement(ProjectContext.Provider, { value: doc }, React.createElement(Component, { shape: current }))
  }
  const root = createRoot(dom.window.document.querySelector('main'))
  t.after(async () => { await act(() => root.unmount()); dom.window.close() })
  await act(() => root.render(strict ? React.createElement(React.StrictMode, null, React.createElement(Host)) : React.createElement(Host)))
  const button = title => dom.window.document.querySelector(`button[title="${title}"]`)
  return {
    writes, props: () => shape.props,
    disabled: title => button(title).disabled,
    shown: () => { const el = dom.window.document.querySelector('output'); return el && { target: el.dataset.target, bounds: JSON.parse(el.dataset.bounds) } },
    async update(next) { await act(() => editor.updateShape({ id: shape.id, type: shape.type, props: next })) },
    async lock() { await act(() => editor.updateShape({ id: shape.id, type: shape.type, isLocked: true })) },
    async peek(target, anchor = '', y = null) {
      await act(() => makePeek(editor, shape, { id: target, props: boxes[target] }, anchor, { data: { targetTitle: target.toUpperCase() } })(y))
    },
    async arrow(title) {
      assert.equal(button(title).disabled, false, `${title} is available`)
      await act(() => button(title).dispatchEvent(new dom.window.Event('pointerup', { bubbles: true })))
    },
  }
}

test('real HTML target-only producer records empty page/label and both arrows restore target and view', async t => {
  const p = await panel(t)
  const before = p.shown()
  await p.peek('b')
  assert.equal(p.props().page, 0)
  assert.equal(p.props().label, '')
  const after = p.shown()
  assert.equal(after.target, 'b')
  await p.arrow('Back')
  assert.deepEqual(p.shown(), before)
  assert.equal(p.props().targetShapeId, 'a')
  assert.equal(p.disabled('Back'), true)
  await p.arrow('Forward')
  assert.deepEqual(p.shown(), after)
  assert.equal(p.disabled('Forward'), true)
})

test('equal coordinates but different targets are distinct entries with a numbered page too', async t => {
  const p = await panel(t, { props: { page: 1 } })
  await p.peek('b')
  await p.arrow('Back')
  assert.equal(p.shown().target, 'a')
  await p.arrow('Forward')
  assert.equal(p.shown().target, 'b')
})

test('an already-recorded cross-document visit restores the old target, not the current one', async t => {
  const p = await panel(t, { props: { page: 1 } })
  const first = p.shown()
  await p.peek('b', 'section-b', 120)
  const second = p.shown()
  await p.arrow('Back')
  assert.deepEqual(p.shown(), first)
  assert.equal(p.props().targetShapeId, 'a')
  assert.equal(p.props().useFullBounds, true)
  await p.arrow('Forward')
  assert.deepEqual(p.shown(), second)
})

test('full versus anchored bounds is retained even when all numeric coordinates match', async t => {
  const p = await panel(t, { props: { page: 1 } })
  const full = p.shown()
  await p.update({ useFullBounds: false })
  const anchored = p.shown()
  assert.notDeepEqual(anchored.bounds, full.bounds)
  await p.arrow('Back')
  assert.deepEqual(p.shown(), full)
  assert.equal(p.props().useFullBounds, true)
  await p.arrow('Forward')
  assert.deepEqual(p.shown(), anchored)
})

test('real anchored HTML producer restores the selected heading extent', async t => {
  const p = await panel(t)
  await p.peek('a', 'section', 120)
  const heading = p.shown()
  await p.peek('b')
  await p.arrow('Back')
  assert.deepEqual(p.shown(), heading)
  assert.equal(p.props().label, 'section')
  assert.equal(p.props().useFullBounds, false)
  await p.arrow('Forward')
  assert.equal(p.shown().target, 'b')
  assert.equal(p.props().useFullBounds, true)
})

test('StrictMode repeated recording does not create a duplicate or drift the index', async t => {
  const p = await panel(t, { strict: true, format: 'pdf', props: { page: 1, label: 'first', yBottom: 100 } })
  assert.equal(p.disabled('Back'), true)
  assert.equal(p.disabled('Forward'), true)
  await p.update({ page: 2, label: 'second' })
  await p.arrow('Back')
  assert.equal(p.props().label, 'first')
  assert.equal(p.disabled('Back'), true)
  await p.arrow('Forward')
  assert.equal(p.props().label, 'second')
  assert.equal(p.disabled('Forward'), true)
})

test('new navigation after Back replaces the forward branch without losing earlier places', async t => {
  const p = await panel(t)
  await p.peek('b'); await p.peek('c')
  await p.arrow('Back')
  await p.update({ title: 'B renamed' })
  assert.equal(p.disabled('Forward'), false, 'non-location update keeps the forward branch')
  await p.peek('d')
  assert.equal(p.disabled('Forward'), true)
  await p.arrow('Back'); assert.equal(p.shown().target, 'b')
  await p.arrow('Back'); assert.equal(p.shown().target, 'a')
  assert.equal(p.disabled('Back'), true)
  await p.arrow('Forward'); assert.equal(p.shown().target, 'b')
  await p.arrow('Forward'); assert.equal(p.shown().target, 'd')
  assert.equal(p.disabled('Forward'), true)
})

test('ordinary page references retain their prior region and unlock only the intended panel', async t => {
  const p = await panel(t, { format: 'pdf', props: { page: 1, label: 'first', yTop: 10, yBottom: 100 } })
  const first = p.shown()
  await p.update({ page: 2, label: 'second', yTop: 30, yBottom: 140, title: 'Second' })
  const second = p.shown()
  await p.lock()
  const prior = p.writes.length
  await p.arrow('Back')
  assert.equal(p.writes[prior].isLocked, false)
  assert.deepEqual(p.shown(), first)
  assert.equal(p.props().targetShapeId, '')
  assert.equal(p.props().sources, '["ref"]')
  assert.equal(p.props().w, 400)
  await p.arrow('Forward')
  assert.deepEqual(p.shown(), second)
})
