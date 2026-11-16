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
  let filterCallbacks = 0
  class CountingMutationObserver extends dom.window.MutationObserver {
    filter = false
    constructor(callback: MutationCallback) {
      let instance: CountingMutationObserver
      super((records, observer) => { if (instance.filter) filterCallbacks++; callback(records, observer) })
      instance = this
    }
    override observe(target: Node, options?: MutationObserverInit) {
      if (target instanceof dom.window.Element && target.matches('.fleet-chat-body')) {
        assert.deepEqual(options, { attributes: true, attributeOldValue: true, attributeFilter: ['class'] })
        this.filter = true
      }
      super.observe(target, options)
    }
  }
  const frames = new Map<number, FrameRequestCallback>()
  let nextFrame = 0, mounts = 0, closes = 0, styleReads = 0
  const observers: { disconnected: boolean }[] = []
  class Observer {
    disconnected = false
    constructor(_callback: unknown) { observers.push(this) }
    observe() {}
    disconnect() { this.disconnected = true }
  }
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, MutationObserver: CountingMutationObserver, Element: dom.window.Element, ResizeObserver: Observer, IntersectionObserver: Observer,
    getComputedStyle: (element: Element) => { styleReads++; return dom.window.getComputedStyle(element) }, IS_REACT_ACT_ENVIRONMENT: true,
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
  const render = () => root.render(h(React.Fragment, null, h(FleetPanelButtonGroup, { editor: editor as never, shape: { id: 'shape:test' } as never }, h(StatefulAction)), h('div', { className: 'fleet-chat-body' }, h('div', { className: 'fleet-chat-log' }))))
  try {
    await act(async () => render())
    const strip = document.querySelector<HTMLElement>('[data-fleet-chrome-owner]')!
    const anchor = document.querySelector('[data-fleet-chrome-anchor]')!
    assert.equal(anchor.querySelectorAll('button,[tabindex]').length, 0)
    assert.equal(document.querySelectorAll('#stateful-action').length, 1)
    assert.equal(strip.closest('.fleet-hud-wrap'), document.querySelector('.fleet-hud-wrap'))
    assert.equal(strip.closest('#editor'), null)
    assert.equal(strip.style.opacity, '0.4', 'source strip and ancestor alpha both survive the portal')
    const tick = () => window.dispatchEvent(new dom.window.Event('resize'))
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
    const body = document.querySelector('.fleet-chat-body')!, log = document.querySelector('.fleet-chat-log')!
    const beforeMessages = styleReads, beforeCallbacks = filterCallbacks
    await act(async () => { for (let i = 0; i < 50; i++) log.appendChild(document.createElement('div')) })
    assert.equal(filterCallbacks, beforeCallbacks, '50 nested message changes never call the filter observer')
    assert.equal(styleReads, beforeMessages, 'message DOM changes do not measure chrome')
    await act(async () => body.classList.add('fleet-chat-body-filtering'))
    assert.equal(filterCallbacks, beforeCallbacks + 1, 'the existing filter mount state updates chrome')
    await act(async () => body.classList.remove('fleet-chat-body-filtering'))
    assert.equal(filterCallbacks, beforeCallbacks + 2, 'closing the filter updates chrome')
    const idleReads = styleReads
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
    assert.equal(styleReads, idleReads, 'settled chrome does no idle style reads')
    assert.equal(frames.size, 0, 'no animation-frame polling is scheduled')
    const action = document.getElementById('stateful-action')!
    await act(async () => action.click())
    await act(async () => { window.dispatchEvent(new dom.window.Event('resize')); render() })
    assert.equal(document.getElementById('stateful-action'), action)
    assert.equal(action.textContent, '1')
    assert.equal(mounts, 1, 'resize/re-render does not remount child actions')
    await act(async () => strip.querySelector('.fleet-close-btn')!.dispatchEvent(new dom.window.Event('pointerup', { bubbles: true })))
    assert.equal(closes, 1, 'one real button action, no duplicate owner write')
    const sources: Animation[] = []
    const mirrors: { cancelled: boolean; frames: Keyframe[]; cancel: () => void }[] = []
    Object.defineProperty(anchor, 'getAnimations', { value: () => sources })
    dom.window.HTMLElement.prototype.animate = ((keyframes: Keyframe[]) => {
      let reject!: (reason: Error) => void
      const animation = {
        cancelled: false, frames: keyframes, startTime: null, currentTime: null,
        effect: { setKeyframes: (next: Keyframe[]) => { animation.frames = next } },
        finished: new Promise((_, fail) => { reject = fail }),
        cancel: () => { animation.cancelled = true; reject(new Error('cancelled')) },
      }
      mirrors.push(animation)
      return animation as unknown as Animation
    }) as typeof strip.animate
    const source = (from: number, to: number) => ({
      transitionProperty: 'opacity', playState: 'running', startTime: 10, currentTime: 100,
      effect: { getKeyframes: () => [{ opacity: from, offset: 0 }, { opacity: to, offset: 1 }],
        getTiming: () => ({ duration: 2000, easing: 'ease' }) },
    }) as unknown as Animation
    sources.push(source(0, 1))
    await act(async () => anchor.dispatchEvent(new dom.window.Event('transitionrun', { bubbles: true })))
    assert.equal(mirrors.length, 1)
    assert.equal(mirrors[0].frames[1].opacity, .8, 'native fade retains ancestor alpha')
    sources[0] = source(.5, 0)
    await act(async () => {
      anchor.dispatchEvent(new dom.window.Event('transitioncancel', { bubbles: true }))
      anchor.dispatchEvent(new dom.window.Event('transitionrun', { bubbles: true }))
    })
    assert.equal(mirrors.length, 2, 'reversal starts one replacement native animation')
    assert.equal(mirrors[0].cancelled, true)
    sources.length = 0
    ;(anchor as HTMLElement).style.opacity = '0'
    await act(async () => anchor.dispatchEvent(new dom.window.Event('transitionend', { bubbles: true })))
    assert.equal(mirrors[1].cancelled, true)
    assert.equal(strip.inert, true, 'completed fade-out settles inactive')
    const settledReads = styleReads
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
    assert.equal(styleReads, settledReads, 'finished transitions do not restart measurements')
    sources.push(source(0, 1))
    await act(async () => anchor.dispatchEvent(new dom.window.Event('transitionrun', { bubbles: true })))
    await act(async () => document.body.classList.add('phone-mode'))
    assert.equal(document.querySelector('[data-fleet-chrome-owner]'), null)
    assert.equal(document.querySelectorAll('#root .fleet-btn-group').length, 1, 'phone controls stay inline')
    assert.equal(frames.size, 0, 'portal measurement is stopped in phone mode')
    assert.ok(observers.every(observer => observer.disconnected), 'all geometry observers disconnect in phone mode')
    assert.equal(mirrors.at(-1)!.cancelled, true, 'changing to inline mode cancels native mirrors')
    sources.length = 0 // the real inline phone CSS cancels the old source transition
    await act(async () => document.body.classList.remove('phone-mode'))
    assert.ok(document.querySelector('[data-fleet-chrome-owner]'), 'desktop mode reattaches its event-driven portal')
  } finally {
    let unmountedReads = 0
    await act(async () => {
      window.dispatchEvent(new dom.window.Event('resize'))
      root.unmount()
      assert.equal(document.querySelector('.fleet-hud-chrome-context'), null)
      unmountedReads = styleReads
    })
    window.dispatchEvent(new dom.window.Event('resize'))
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(styleReads, unmountedReads, 'queued callbacks cannot read styles after synchronous teardown')
    assert.equal(frames.size, 0)
    assert.equal(document.querySelector('.fleet-hud-chrome-context'), null)
    dom.window.close()
  }
})
