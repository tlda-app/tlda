import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { JSDOM } from 'jsdom'

registerHooks({ load(url, context, next) {
  if (url.includes('/node_modules/tldraw/')) return { format: 'module', shortCircuit: true, source: 'export const useValue = (_, fn) => fn()' }
  if (url.endsWith('/src/shapes/fleet-maximize.ts')) return { format: 'module', shortCircuit: true, source: 'export const maximizedFleetPanel={get:()=>null}; export const maximizeFleetPanel=()=>{}; export const restoreFleetPanel=()=>{}; export const lockMaximizedFleetSize=()=>{}' }
  if (url.endsWith('/src/shapes/fleet-utils.ts')) return { format: 'module', shortCircuit: true, source: 'export const selectFleetShapeForLayout=()=>{}' }
  return next(url, context)
} })

test('HUD chrome keeps one interactive tree, preserves child state, and cleans up when inline or unmounted', async () => {
  const dom = new JSDOM('<!doctype html><style>.fleet-shape{opacity:.8}.fleet-btn-group{opacity:.5}</style><div class="fleet-hud-wrap"><div id="editor"><div id="root" class="fleet-shape fleet-chat-shape"></div></div></div>')
  // jsdom has no layout engine: supply only source visibility geometry.
  dom.window.HTMLElement.prototype.getClientRects = function () {
    return (document.getElementById('root')?.style.display === 'none' ? [] : [new dom.window.DOMRect(0, 0, 18, 54)]) as unknown as DOMRectList
  }
  const frames = new Map<number, FrameRequestCallback>()
  let nextFrame = 0, mounts = 0, closes = 0
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window), IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: (fn: FrameRequestCallback) => { frames.set(++nextFrame, fn); return nextFrame },
    cancelAnimationFrame: (id: number) => frames.delete(id),
  })
  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement: h, useEffect, useState } = React
  const { createRoot } = await import('react-dom/client')
  const { FleetPanelButtonGroup } = await import('../src/shapes/FleetPanelChrome')
  function StatefulAction() {
    const [count, setCount] = useState(0)
    useEffect(() => { mounts++ }, [])
    return h('button', { id: 'stateful-action', onClick: () => setCount(n => n + 1) }, String(count))
  }
  const editor = { getContainer: () => document.getElementById('editor')!, deleteShapes: () => { closes++ } }
  const root = createRoot(document.getElementById('root')!)
  const render = () => root.render(h(FleetPanelButtonGroup, { editor: editor as never, shape: { id: 'shape:test' } as never }, h(StatefulAction)))
  try {
    await act(async () => render())
    const strip = document.querySelector<HTMLElement>('[data-fleet-chrome-owner]')!
    const anchor = document.querySelector('[data-fleet-chrome-anchor]')!
    assert.equal(anchor.querySelectorAll('button,[tabindex]').length, 0)
    assert.equal(document.querySelectorAll('#stateful-action').length, 1)
    assert.equal(strip.closest('.fleet-hud-wrap'), document.querySelector('.fleet-hud-wrap'))
    assert.equal(strip.closest('#editor'), null)
    assert.equal(strip.style.opacity, '0.4', 'source strip and ancestor alpha both survive the portal')
    const tick = () => { const pending = [...frames.values()]; frames.clear(); pending.forEach(fn => fn(0)) }
    assert.equal(strip.style.pointerEvents, 'auto')
    assert.equal(strip.inert, false)
    document.getElementById('root')!.style.opacity = '0'
    await act(async () => tick())
    assert.equal(strip.style.pointerEvents, 'none', 'invisible chrome cannot steal a higher panel click')
    assert.equal(strip.inert, true, 'layout CSS cannot re-enable hidden descendants')
    document.getElementById('root')!.style.opacity = '.8'
    document.getElementById('root')!.style.display = 'none'
    await act(async () => tick())
    assert.equal(strip.style.visibility, 'hidden', 'a hidden source panel cannot leave floating controls')
    document.getElementById('root')!.style.display = ''
    await act(async () => tick())
    assert.equal(strip.style.pointerEvents, 'auto')
    assert.equal(strip.inert, false)
    const action = document.getElementById('stateful-action')!
    await act(async () => action.click())
    await act(async () => { window.dispatchEvent(new dom.window.Event('resize')); render() })
    assert.equal(document.getElementById('stateful-action'), action)
    assert.equal(action.textContent, '1')
    assert.equal(mounts, 1, 'resize/re-render does not remount child actions')
    await act(async () => strip.querySelector('.fleet-close-btn')!.dispatchEvent(new dom.window.Event('pointerup', { bubbles: true })))
    assert.equal(closes, 1, 'one real button action, no duplicate owner write')
    await act(async () => document.body.classList.add('phone-mode'))
    assert.equal(document.querySelector('[data-fleet-chrome-owner]'), null)
    assert.equal(document.querySelectorAll('#root .fleet-btn-group').length, 1, 'phone controls stay inline')
    assert.equal(frames.size, 0, 'portal measurement is stopped in phone mode')
  } finally {
    await act(async () => root.unmount())
    assert.equal(frames.size, 0)
    assert.equal(document.querySelector('.fleet-hud-chrome-context'), null)
    dom.window.close()
  }
})
