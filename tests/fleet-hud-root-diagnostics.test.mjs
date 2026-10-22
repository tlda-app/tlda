import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'

test('HUD diagnostics deduplicate commits, observe root removal, and precede parent passive cleanup', async () => {
  const dom = new JSDOM('<div id="root"></div>')
  const previousWindow = globalThis.window
  const previousDocument = globalThis.document
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const events = []
  let stopped = false
  window.__livePerfProbe = { recordEvent(type, state) {
    if (!stopped) events.push({ type, state })
  } }
  const source = readFileSync(new URL('../src/overlays/FleetHUD.tsx', import.meta.url), 'utf8')
  const start = source.indexOf("  const lastHudRenderStateRef = useRef('')")
  const end = source.indexOf('\n  useEffect(() => {', start)
  assert.ok(start > 0 && end > start)
  // Exercise the actual production hooks in React's commit/unmount lifecycle.
  const Probe = new Function('React', 'window', 'log', `
    const {useRef, useLayoutEffect} = React;
    return function Probe({visible}) {
      const hudRef = useRef(null);
      const expanded = visible, fleetBounds = visible, docShapesReady = true,
        cameraReady = true, hudAnchorRef = {current: true}, deviceReady = true, identityId = 'private-id';
      ${source.slice(start, end)}
      return visible ? React.createElement('div', {ref: hudRef}) : null;
    };
  `)(React, window, { metric() {} })
  function Parent({ visible }) {
    React.useEffect(() => () => { stopped = true }, [])
    return React.createElement(Probe, { visible })
  }
  const root = createRoot(document.getElementById('root'))
  try {
    await act(() => root.render(React.createElement(Parent, { visible: true })))
    await act(() => root.render(React.createElement(Parent, { visible: true })))
    assert.equal(events.length, 1)
    assert.equal(events[0].state.mounted, true)
    assert.ok(Object.values(events[0].state).every(value => typeof value === 'boolean'))
    await act(() => root.render(React.createElement(Parent, { visible: false })))
    assert.equal(events[1].state.mounted, false)
    await act(() => root.unmount())
    assert.equal(events[2].type, 'hud-component-unmounted')
    assert.equal(stopped, true)
  } finally {
    dom.window.close()
    globalThis.window = previousWindow
    globalThis.document = previousDocument
    delete globalThis.IS_REACT_ACT_ENVIRONMENT
  }
})
