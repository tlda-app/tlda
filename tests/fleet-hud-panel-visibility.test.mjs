import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'

// The sampler in FleetHUD, compiled from the production source and run inside
// React's real lifecycle, like its sibling fleet-hud-root-diagnostics test.
//
// What it is for: the other HUD instruments sample on triggers that stay true
// when the HUD is reported missing, so they report health either way. These
// cases are the ones that would make this one useless in the same way -- a
// displacement with the gates unchanged, a pan that must stay silent, a
// zoom-only mismatch, a hidden page, root removal, and teardown -- plus the one
// that would make it a liability: an immediate upload per transition.
function mountSampler({ panels = [], innerWidth = 1200, innerHeight = 800, expectedCamera, actualCamera, hidden = false, transform = 'matrix(0.6186, 0, 0, 0.6186, 16417, -2018971)' }) {
  const dom = new JSDOM('<div id="root"></div>')
  const { window } = dom
  Object.defineProperty(window, 'innerWidth', { value: innerWidth, writable: true })
  Object.defineProperty(window, 'innerHeight', { value: innerHeight, writable: true })
  let hiddenNow = hidden
  Object.defineProperty(window.document, 'hidden', { get: () => hiddenNow })
  const previousWindow = globalThis.window
  const previousDocument = globalThis.document
  globalThis.window = window
  globalThis.document = window.document
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const state = { expectedCamera, actualCamera, panels, transform }
  // The layer's computed transform is what the production code reads; jsdom does
  // not compute one for a style it never applied, so serve it here.
  globalThis.getComputedStyle = element => (
    element?.classList?.contains('tl-shapes')
      ? { transform: state.transform }
      : window.getComputedStyle(element)
  )

  const records = []
  const probeCalls = []
  window.__livePerfProbe = { recordEvent: (type, detail) => probeCalls.push({ type, detail }) }
  let intervalFn = null
  let cleared = 0
  window.setInterval = fn => { intervalFn = fn; return 7 }
  window.clearInterval = id => { if (id === 7) { cleared += 1; intervalFn = null } }

  const source = readFileSync(new URL('../src/overlays/FleetHUD.tsx', import.meta.url), 'utf8')
  const start = source.indexOf("  const lastHudVisibilityRef = useRef('')")
  const end = source.indexOf('  }, [expanded, hudWm, mainEditor, viewportId])', start)
  assert.ok(start > 0 && end > start, 'the sampler block was not found in FleetHUD.tsx')
  const block = source.slice(start, end) + '  }, [expanded, hudWm, mainEditor, viewportId])'

  const Probe = new Function('React', 'window', 'document', 'getComputedStyle', 'log', 'deps', `
    const {useRef, useEffect} = React;
    return function Probe({expanded, attached}) {
      const hudRef = useRef(null);
      const hudWm = {}, mainEditor = {}, viewportId = 'hud';
      const HUD_CAMERA_DIVERGENCE_PX = 8;
      const HUD_CAMERA_DIVERGENCE_Z = 0.001;
      const readFleetHudOverlayLayer = () => ({camera: deps.state.expectedCamera});
      const readHudViewportCamera = () => deps.state.actualCamera;
      const hudFinite = v => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null);
      const hudFine = v => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 10000) / 10000 : null);
      const hudCameraSample = c => (c ? {x: hudFinite(c.x), y: hudFinite(c.y), z: hudFine(c.z)} : null);
      const hudLayerTransform = value => {
        if (!value || value === 'none') return null;
        const parts = value.slice(value.indexOf('(') + 1, -1).split(',').map(p => Number(p.trim()));
        if (parts.some(p => !Number.isFinite(p))) return null;
        if (value.startsWith('matrix3d') && parts.length === 16) return {scale: hudFine(parts[0]), x: hudFinite(parts[12]), y: hudFinite(parts[13])};
        if (parts.length === 6) return {scale: hudFine(parts[0]), x: hudFinite(parts[4]), y: hudFinite(parts[5])};
        return null;
      };
      ${block}
      return expanded && attached ? React.createElement('div', {ref: hudRef}) : null;
    };
  `)(React, window, window.document, globalThis.getComputedStyle,
     { metric: (ns, msg, payload) => records.push({ ns, msg, state: payload }) }, { state })

  const root = createRoot(window.document.getElementById('root'))
  const paintPanels = host => {
    host.innerHTML = ''
    const layer = window.document.createElement('div')
    layer.className = 'tl-html-layer tl-shapes'
    host.appendChild(layer)
    for (const panel of state.panels) {
      const node = window.document.createElement('div')
      node.setAttribute('data-shape-id', panel.id)
      node.getBoundingClientRect = () => ({
        x: panel.x, y: panel.y, width: panel.w, height: panel.h,
        left: panel.x, top: panel.y, right: panel.x + panel.w, bottom: panel.y + panel.h,
      })
      if (panel.nested) {
        const child = window.document.createElement('div')
        child.setAttribute('data-shape-id', `${panel.id}-inner`)
        child.getBoundingClientRect = node.getBoundingClientRect
        node.appendChild(child)
      }
      layer.appendChild(node)
    }
  }
  return {
    window, records, probeCalls,
    get cleared() { return cleared },
    tick: () => act(async () => { intervalFn?.() }),
    hasTimer: () => intervalFn !== null,
    setHidden: value => { hiddenNow = value },
    setTransform: value => { state.transform = value },
    setPanels: next => {
      state.panels = next
      const host = window.document.querySelector('#root > div')
      if (host) paintPanels(host)
    },
    setCameras: (expected, actual) => { state.expectedCamera = expected; state.actualCamera = actual },
    render: async (expanded = true, attached = true) => {
      await act(async () => root.render(React.createElement(Probe, { expanded, attached })))
      const host = window.document.querySelector('#root > div')
      if (host) paintPanels(host)
    },
    unmount: () => act(async () => root.unmount()),
    close: () => {
      dom.window.close()
      globalThis.window = previousWindow
      globalThis.document = previousDocument
      delete globalThis.IS_REACT_ACT_ENVIRONMENT
    },
  }
}

const onScreenPanel = { id: 'a', x: 100, y: 100, w: 400, h: 300 }
const offScreenPanel = { id: 'a', x: -5000, y: 100, w: 400, h: 300 }
const camera = { x: 10, y: 20, z: 0.6186 }

test('a post-ready displacement is recorded although every gate is unchanged', async () => {
  const h = mountSampler({ panels: [onScreenPanel], expectedCamera: camera, actualCamera: camera })
  try {
    await h.render(true)
    await h.tick()
    assert.equal(h.records.at(-1).state.onScreen, 1, 'the panel starts on screen')

    // Nothing about readiness changes: same component, same gates, same cameras.
    h.setPanels([offScreenPanel])
    await h.tick()
    const gone = h.records.at(-1).state
    assert.equal(gone.onScreen, 0, 'the displacement must be recorded')
    assert.equal(gone.rootPresent, true, 'the root is still there, which is the point')
    assert.equal(gone.panels, 1)
    // The rect must come back as numbers, so the verdict can be checked rather
    // than trusted: this one is off the left edge.
    assert.deepEqual(gone.rects, [{ x: -5000, y: 100, w: 400, h: 300, on: false }])

    h.setPanels([onScreenPanel])
    await h.tick()
    assert.equal(h.records.at(-1).state.onScreen, 1, 'recovery must be recorded too')
    // One line per change and no more. The leading 0 is the sample the effect
    // takes on mount, before this test has painted any panel into the root.
    assert.deepEqual(h.records.map(r => r.state.onScreen), [0, 1, 0, 1])
    // Consecutive repeats only: a recovery returns to an earlier state by
    // definition, so suppressing non-consecutive repeats would hide exactly the
    // "came back" half of a brief outage.
    const signatures = h.records.map(r => [r.state.rootPresent, r.state.panels, r.state.panelsTotal, r.state.onScreen, r.state.cameraMismatch, r.state.layerPresent].join('|'))
    assert.ok(signatures.every((s, i) => i === 0 || s !== signatures[i - 1]), 'no record repeats the one before it')
  } finally { h.close() }
})

test('the painted layer transform survives as numbers, with the zoom intact', async () => {
  const h = mountSampler({ panels: [onScreenPanel], expectedCamera: camera, actualCamera: camera })
  try {
    await h.render(true)
    await h.tick()
    const state = h.records.at(-1).state
    assert.equal(state.layerPresent, true)
    assert.deepEqual(state.layerTransform, { scale: 0.6186, x: 16417, y: -2018971 },
      'the layer the DOM fast path writes must be reported as numbers, not a boolean')

    // matrix3d takes its translate from entries 13 and 14.
    h.setTransform('matrix3d(0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 1, 0, 1234, -99, 0, 1)')
    h.setPanels([offScreenPanel])
    await h.tick()
    assert.deepEqual(h.records.at(-1).state.layerTransform, { scale: 0.5, x: 1234, y: -99 })

    h.setTransform('none')
    h.setPanels([onScreenPanel])
    await h.tick()
    assert.equal(h.records.at(-1).state.layerTransform, null, 'an untransformed layer is null, not a guess')
  } finally { h.close() }
})

test('a pan writes nothing: camera pixels are reported but not in the signature', async () => {
  const h = mountSampler({ panels: [onScreenPanel], expectedCamera: { x: 10, y: 20, z: 1 }, actualCamera: { x: 10, y: 20, z: 1 } })
  try {
    await h.render(true)
    await h.tick()
    const before = h.records.length
    for (let i = 1; i <= 5; i += 1) {
      h.setCameras({ x: 10 + i * 37, y: 20 + i * 11, z: 1 }, { x: 10 + i * 37, y: 20 + i * 11, z: 1 })
      await h.tick()
    }
    assert.equal(h.records.length, before, 'five camera moves with the same semantics must write nothing')
  } finally { h.close() }
})

test('a camera mismatch is recorded with the panels still visible, and keeps z', async () => {
  const h = mountSampler({ panels: [onScreenPanel], expectedCamera: { x: 16417, y: -2018971, z: 0.6186 }, actualCamera: { x: 16417, y: -2018971, z: 0.6186 } })
  try {
    await h.render(true)
    await h.tick()
    assert.equal(h.records.at(-1).state.cameraMismatch, false)

    // The shape of the 2026-10-22 21:32 record: a large x gap, y and z equal.
    h.setCameras({ x: 16417, y: -2018971, z: 0.6186 }, { x: 771506, y: -2018971, z: 0.6186 })
    await h.tick()
    const mismatch = h.records.at(-1).state
    assert.equal(mismatch.cameraMismatch, true)
    assert.equal(mismatch.cameraGapPx, 755089)
    assert.equal(mismatch.onScreen, 1, 'a stale record with correctly painted panels must be distinguishable')
    assert.equal(mismatch.actualCamera.z, 0.6186, 'z must not be rounded to 1')
    assert.equal(mismatch.expectedCamera.z, 0.6186)
  } finally { h.close() }
})

test('a zoom-only mismatch is reported, and a missing camera is unknown rather than fine', async () => {
  const h = mountSampler({ panels: [onScreenPanel], expectedCamera: { x: 10, y: 20, z: 0.6186 }, actualCamera: { x: 10, y: 20, z: 0.6186 } })
  try {
    await h.render(true)
    await h.tick()
    assert.equal(h.records.at(-1).state.cameraMismatch, false)

    // Pans agree exactly; only the zoom differs. A pan-only comparison calls
    // this healthy, and every panel is displaced.
    h.setCameras({ x: 10, y: 20, z: 0.6186 }, { x: 10, y: 20, z: 1 })
    await h.tick()
    const zoom = h.records.at(-1).state
    assert.equal(zoom.cameraMismatch, true, 'a zoom-only divergence must count')
    assert.equal(zoom.cameraGapPx, 0, 'with no pan gap at all')
    assert.equal(zoom.cameraGapZ, 0.3814)

    h.setCameras({ x: 10, y: 20, z: 0.6186 }, null)
    h.setPanels([offScreenPanel])
    await h.tick()
    const unknown = h.records.at(-1).state
    assert.equal(unknown.cameraMismatch, null, 'no actual camera is unknown, not false')
    assert.equal(unknown.actualCamera, null)
    assert.equal(unknown.cameraGapPx, null)

    h.setCameras({ x: 10, y: 20, z: 0.6186 }, { x: Number.NaN, y: 20, z: 0.6186 })
    h.setPanels([onScreenPanel])
    await h.tick()
    assert.equal(h.records.at(-1).state.cameraMismatch, null, 'a non-finite camera is unknown too')
  } finally { h.close() }
})

test('nested shape nodes are not counted, and truncation is reported', async () => {
  const many = Array.from({ length: 15 }, (_, i) => ({ id: `p${i}`, x: 10, y: 10, w: 50, h: 50, nested: true }))
  const h = mountSampler({ panels: many, expectedCamera: camera, actualCamera: camera })
  try {
    await h.render(true)
    await h.tick()
    const state = h.records.at(-1).state
    assert.equal(state.panelsTotal, 15, 'nested nodes must not inflate the total')
    assert.equal(state.panels, 12, 'inspection is capped')
    assert.equal(state.panelsTruncated, true, 'a capped sample says so')
    assert.equal(state.onScreen, 12)
    assert.equal(state.rects.length, 12, 'and the rects are capped with it')
  } finally { h.close() }
})

test('the root going while the HUD stays expanded is recorded', async () => {
  const h = mountSampler({ panels: [onScreenPanel], expectedCamera: camera, actualCamera: camera })
  try {
    await h.render(true, true)
    await h.tick()
    assert.equal(h.records.at(-1).state.rootPresent, true)

    // Still expanded, so the sampler keeps running; the element is gone.
    await h.render(true, false)
    await h.tick()
    const gone = h.records.at(-1).state
    assert.equal(gone.rootPresent, false, 'a root that vanished under an expanded HUD must be recorded')
    assert.equal(gone.panels, 0)
    assert.equal(gone.onScreen, 0)
    assert.equal(gone.layerPresent, false)
  } finally { h.close() }
})

test('a hidden page stops sampling and the change is caught on return', async () => {
  const h = mountSampler({ panels: [onScreenPanel], expectedCamera: camera, actualCamera: camera })
  try {
    await h.render(true)
    await h.tick()
    const before = h.records.length
    h.setHidden(true)
    h.setPanels([offScreenPanel])
    await h.tick()
    assert.equal(h.records.length, before, 'a hidden page must not sample')
    h.setHidden(false)
    await h.tick()
    assert.equal(h.records.at(-1).state.onScreen, 0, 'the change is caught on the next visible sample')
  } finally { h.close() }
})

test('nothing is uploaded per transition: the batched sink is the only one used', async () => {
  const h = mountSampler({ panels: [onScreenPanel], expectedCamera: camera, actualCamera: camera })
  try {
    await h.render(true)
    await h.tick()
    h.setPanels([offScreenPanel])
    await h.tick()
    h.setPanels([onScreenPanel])
    await h.tick()
    assert.ok(h.records.length >= 3, 'the transitions did reach log.metric')
    assert.equal(h.probeCalls.length, 0,
      'recordEvent posts immediately (postLivePerf), so the sampler must not call it')
  } finally { h.close() }
})

test('collapsing the HUD and unmounting tear the timer down', async () => {
  const h = mountSampler({ panels: [onScreenPanel], expectedCamera: camera, actualCamera: camera })
  try {
    await h.render(true)
    assert.ok(h.hasTimer(), 'expanded installs a timer')
    await h.render(false)
    assert.equal(h.cleared, 1, 'collapsing clears it')
    assert.equal(h.hasTimer(), false)
    await h.render(true)
    await h.unmount()
    assert.equal(h.cleared, 2, 'unmount clears it again')
    assert.equal(h.hasTimer(), false)
  } finally { h.close() }
})
