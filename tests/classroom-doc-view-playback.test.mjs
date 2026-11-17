import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { CLASSROOM_DOCVIEW_PLAYBACK_VIEWPORT_ID, classroomDocViewPlaybackSelection } from '../src/overlays/classroom-doc-view-playback-selection.ts'

const owner = { userId: 'student', deviceId: 'browser' }
const shape = (type, id, extra = {}) => ({
  id,
  type,
  index: id,
  isLocked: true,
  props: { userId: owner.userId, deviceId: owner.deviceId },
  ...extra,
})

test('classroom production route selects only the owned doc-view without mutating or reordering hidden fleet shapes', () => {
  const shapes = [
    shape('fleet-chat', 'chat'),
    shape('fleet-docview', 'docview'),
    shape('fleet-agents', 'agents'),
    shape('fleet-search', 'search'),
    shape('fleet-inbox', 'inbox'),
    shape('fleet-notifications', 'notifications'),
  ]
  const before = structuredClone(shapes)
  assert.deepEqual(classroomDocViewPlaybackSelection(shapes, { userId: owner.userId, deviceId: '' }, false), [])
  assert.deepEqual(classroomDocViewPlaybackSelection(shapes, owner).map(item => item.id), ['docview'])
  assert.deepEqual(shapes, before)

  const documentSource = readFileSync(new URL('../src/documentControlRoute.ts', import.meta.url), 'utf8')
  const adapterSource = readFileSync(new URL('../src/ApplicationDocumentEditor.tsx', import.meta.url), 'utf8')
  const workspaceSource = readFileSync(new URL('../src/workspace/WorkspaceDocumentControls.tsx', import.meta.url), 'utf8')
  const classroomSource = readFileSync(new URL('../src/classroom/ClassroomDocumentControls.tsx', import.meta.url), 'utf8')
  const routeSource = readFileSync(new URL('../src/overlays/ClassroomDocViewPlayback.tsx', import.meta.url), 'utf8')
  const routeCss = readFileSync(new URL('../src/overlays/ClassroomDocViewPlayback.css', import.meta.url), 'utf8')
  assert.match(documentSource, /const USES_DOCUMENT_ROUTE_CONTROLS = IS_CLASSROOM/)
  assert.match(adapterSource, /const classroomControls = USES_DOCUMENT_ROUTE_CONTROLS \|\| !!studentWorkAssignment/)
  assert.match(adapterSource, /afterPills: state => classroomControls\s*\? <ClassroomDocumentOverlays \{\.\.\.state\} \/>\s*: <WorkspaceDocumentOverlays \{\.\.\.state\} \/>/)
  assert.match(adapterSource, /pills: state => classroomControls\s*\? <ClassroomDocumentPills/)
  assert.match(workspaceSource, /editor && <><FleetHUD mainEditor=\{editor\} \/><FleetMaximizedPanel editor=\{editor\} \/><\/>/)
  assert.match(workspaceSource, /editor && <FleetIconPill mainEditor=\{editor\} \/>/)
  assert.match(classroomSource, /editor && <ClassroomDocViewPlayback mainEditor=\{editor\} \/>/)
  assert.doesNotMatch(classroomSource, /FleetHUD|FleetIconPill/)
  assert.match(routeSource, /whenDeviceReady\(\)\.then\(\(\) => \{ if \(!cancelled\) setDeviceReady\(true\) \}\)/)
  assert.doesNotMatch(routeSource, /FleetHUD|FleetIconPill|addEventListener|updateShape|updateShapes|_visTick/)
  assert.match(routeCss, /\.classroom-docview-playback \.clip-panel,\s*\.classroom-docview-playback \.clip-panel \* \{\s*pointer-events: none !important;/)
  assert.match(routeCss, /\.classroom-docview-playback \.fleet-docview,\s*\.classroom-docview-playback \.fleet-docview \* \{\s*pointer-events: auto !important;/)
})

test('app-local doc-view wins over a shared slot for the same owner', () => {
  const shared = shape('fleet-docview', 'shape:shared')
  const local = shape('fleet-docview', 'shape:student-browser-app-local')
  assert.deepEqual(
    classroomDocViewPlaybackSelection([shared, local], owner).map(item => item.id),
    ['shape:student-browser-app-local'],
  )
})

test('parked local doc-view does not leave a fixed panel or reveal a shared slot', () => {
  const shared = shape('fleet-docview', 'shape:shared', { y: 0 })
  const local = shape('fleet-docview', 'shape:student-browser-app-local', { y: 1120 })
  const shapes = [shared, local]
  const before = structuredClone(shapes)
  assert.deepEqual(classroomDocViewPlaybackSelection(shapes, owner, true, { maxBottom: 1000 }), [])
  assert.deepEqual(shapes, before)
  const shown = { ...local, y: 0 }
  assert.deepEqual(classroomDocViewPlaybackSelection([shared, shown], owner, true, { maxBottom: 1000 }).map(item => item.id), [local.id])
  assert.deepEqual(classroomDocViewPlaybackSelection([shared, { ...local, y: -340 }], owner, true, { maxBottom: 1000 }).map(item => item.id), [local.id])
})

test('an explicit park survives chapter growth until the same doc-view is shown', () => {
  const shared = shape('fleet-docview', 'shape:shared', { y: 0 })
  const parked = shape('fleet-docview', 'shape:student-browser-app-local', {
    y: 1120,
    meta: { classroomPlaybackPlacement: 'away' },
  })
  assert.deepEqual(classroomDocViewPlaybackSelection([shared, parked], owner, true, { maxBottom: 1000 }), [])
  assert.deepEqual(classroomDocViewPlaybackSelection([shared, parked], owner, true, { maxBottom: 2000 }), [])
  const shown = { ...parked, y: 0, meta: { classroomPlaybackPlacement: 'here' } }
  assert.deepEqual(classroomDocViewPlaybackSelection([shared, shown], owner, true, { maxBottom: 2000 }).map(item => item.id), [parked.id])
})

test('classroom playback mounts its doc-view without admitting fleet panels into document viewports', async (t) => {
  // The real viewport gate imports browser chrome. Supply its browser globals
  // before importing it, without substituting the gate under test.
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://example.invalid/' })
  dom.window.__TLDA_CONFIG__ = {
    name: 'test', pages: 'store', basePath: '/', licenseKey: '',
    database: { http: 'https://example.invalid', ws: 'wss://example.invalid' },
    store: { http: 'https://example.invalid', ws: 'wss://example.invalid' },
  }
  const globals = ['window', 'document', 'localStorage', 'BroadcastChannel']
  const descriptors = new Map(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'localStorage', { value: dom.window.localStorage, configurable: true, writable: true })
  t.after(() => {
    dom.window.close()
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  })
  // This server-rendered browser-component check does not exercise cross-tab
  // preferences. Node's channel otherwise keeps the test alive after it passes.
  Object.defineProperty(globalThis, 'BroadcastChannel', { value: undefined, configurable: true, writable: true })
  const { FleetHudRenderGate, VisibilityViewportProvider } = await import('../src/shapes/useIsInViewport.ts')
  const render = (viewportId, shapeType) => renderToStaticMarkup(
    createElement(VisibilityViewportProvider, { viewportId },
      createElement(FleetHudRenderGate, { shapeType }, createElement('span', null, 'doc-view body'))),
  )
  assert.equal(render(CLASSROOM_DOCVIEW_PLAYBACK_VIEWPORT_ID, 'fleet-docview'), '<span>doc-view body</span>')
  assert.equal(render(CLASSROOM_DOCVIEW_PLAYBACK_VIEWPORT_ID, 'fleet-chat'), '')
  assert.equal(render(CLASSROOM_DOCVIEW_PLAYBACK_VIEWPORT_ID), '')
  assert.equal(render('nested-document', 'fleet-docview'), '')
  assert.equal(render('wm:fleet-hud', 'fleet-docview'), '<span>doc-view body</span>')
  assert.equal(render('wm:fleet-hud', 'fleet-chat'), '<span>doc-view body</span>')
  assert.equal(render(undefined, 'fleet-docview'), '<span>doc-view body</span>')
})
