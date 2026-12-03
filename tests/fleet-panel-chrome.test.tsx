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
  const dom = new JSDOM(`<!doctype html><style>.fleet-shape{opacity:.8}.fleet-btn-group{opacity:.5}</style>
    <div id="action-editor" class="tl-container"></div>
    <div id="outer" class="tl-container" style="opacity:.6"><div class="tl-canvas__in-front" style="opacity:.5">
      <div class="bottom-panels" style="opacity:.5"><div class="fleet-hud-wrap" style="opacity:.5">
        <div id="editor"><div id="root" class="fleet-shape fleet-chat-shape" style="font:14px serif;color:rgb(20,30,40);--panel-tone:.7"></div></div>
      </div></div><div class="slides-navigator"></div><div class="managed-surface-overlay-owner"></div>
    </div></div>`)
  // jsdom has no layout engine: supply only source visibility geometry.
  dom.window.HTMLElement.prototype.getClientRects = function () {
    return (document.getElementById('root')?.style.display === 'none' ? [] : [new dom.window.DOMRect(0, 0, 18, 54)]) as unknown as DOMRectList
  }
  dom.window.HTMLElement.prototype.getBoundingClientRect = () => new dom.window.DOMRect(48, 72, 36, 108)
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    offsetWidth: { get: () => 18 }, offsetHeight: { get: () => 54 },
  })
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
  const editor = { getContainer: () => document.getElementById('action-editor')!, deleteShapes: () => { closes++ } }
  const root = createRoot(document.getElementById('root')!)
  const render = () => root.render(h(React.Fragment, null, h(FleetPanelButtonGroup, { editor: editor as never, shape: { id: 'shape:test' } as never }, h(StatefulAction)), h('div', { className: 'fleet-chat-body' }, h('div', { className: 'fleet-chat-log' }))))
  // The chrome measures once per frame: run the frame an action scheduled,
  // as the browser does before it paints.
  const runFrames = () => { for (const [id, fn] of [...frames]) { frames.delete(id); fn(0) } }
  const settle = async (fn: () => Promise<unknown> | unknown) => { await act(async () => { await fn() }); await act(async () => { runFrames() }) }
  try {
    await act(async () => render())
    const strip = document.querySelector<HTMLElement>('[data-fleet-chrome-owner]')!
    const anchor = document.querySelector('[data-fleet-chrome-anchor]')!
    assert.equal(anchor.querySelectorAll('button,[tabindex]').length, 0)
    assert.equal(document.querySelectorAll('#stateful-action').length, 1)
    assert.equal(strip.parentElement!.parentElement, document.querySelector('.slides-navigator')!.parentElement, 'chrome escapes HUD/bottom-panels into the navigator context')
    assert.equal(strip.parentElement!.parentElement, document.querySelector('.managed-surface-overlay-owner')!.parentElement, 'chrome must share the annotation popover context; a direct outer-container portal outranks it')
    assert.equal(strip.closest('.fleet-hud-wrap'), null)
    assert.equal(strip.closest('#editor'), null)
    assert.notEqual(strip.closest('.tl-container'), editor.getContainer(), 'rendered ancestry wins over a different action editor')
    assert.equal(strip.style.opacity, '0.1', 'source alpha includes every escaped ancestor, but not the retained overlay context')
    assert.equal(strip.style.left, '48px')
    assert.equal(strip.style.top, '72px')
    assert.equal(strip.style.transform, 'scale(2, 2)')
    assert.equal((anchor as HTMLElement).style.width, '18px')
    assert.equal((anchor as HTMLElement).style.height, '54px')
    assert.equal(strip.parentElement!.style.font, document.getElementById('root')!.style.font)
    assert.equal(strip.parentElement!.style.color, 'rgb(20, 30, 40)')
    assert.equal(strip.parentElement!.style.getPropertyValue('--panel-tone'), '.7')
    const tick = () => window.dispatchEvent(new dom.window.Event('resize'))
    assert.equal(strip.style.pointerEvents, 'auto')
    assert.equal(strip.inert, false)
    const hud = document.querySelector<HTMLElement>('.fleet-hud-wrap')!
    const bottom = document.querySelector<HTMLElement>('.bottom-panels')!
    for (const ancestor of [hud, bottom]) {
      await settle(async () => { ancestor.style.opacity = '0' })
      assert.equal(strip.inert, true, 'escaped zero-alpha ancestry cannot leave active controls')
      await settle(async () => { ancestor.style.opacity = '.5' })
      assert.equal(strip.style.opacity, '0.1')
      await settle(async () => { ancestor.setAttribute('inert', '') })
      assert.equal(strip.inert, true, 'escaped inert ancestry still disables the real buttons')
      assert.equal(strip.style.pointerEvents, 'none')
      await settle(async () => { ancestor.removeAttribute('inert') })
      assert.equal(strip.inert, false)
      await settle(async () => { ancestor.style.visibility = 'hidden'; (anchor as HTMLElement).style.visibility = 'visible' })
      assert.equal(strip.style.visibility, 'hidden', 'explicit child visibility cannot escape a hidden source ancestor')
      assert.equal(strip.inert, true)
      await settle(async () => { ancestor.style.visibility = ''; (anchor as HTMLElement).style.visibility = '' })
      await settle(async () => { ancestor.hidden = true })
      assert.equal(strip.style.visibility, 'hidden')
      assert.equal(strip.inert, true)
      await settle(async () => { ancestor.hidden = false })
      assert.equal(strip.inert, false)
    }
    document.getElementById('root')!.style.opacity = '0'
    await settle(async () => tick())
    assert.equal(strip.style.pointerEvents, 'none', 'invisible chrome cannot steal a higher panel click')
    assert.equal(strip.inert, true, 'layout CSS cannot re-enable hidden descendants')
    document.getElementById('root')!.style.opacity = '.8'
    document.getElementById('root')!.style.display = 'none'
    await settle(async () => tick())
    assert.equal(strip.style.visibility, 'hidden', 'a hidden source panel cannot leave floating controls')
    document.getElementById('root')!.style.display = ''
    await settle(async () => tick())
    assert.equal(strip.style.pointerEvents, 'auto')
    assert.equal(strip.inert, false)
    const body = document.querySelector('.fleet-chat-body')!, log = document.querySelector('.fleet-chat-log')!
    const beforeMessages = styleReads, beforeCallbacks = filterCallbacks
    await settle(async () => { for (let i = 0; i < 50; i++) log.appendChild(document.createElement('div')) })
    assert.equal(filterCallbacks, beforeCallbacks, '50 nested message changes never call the filter observer')
    assert.equal(styleReads, beforeMessages, 'message DOM changes do not measure chrome')
    await settle(async () => body.classList.add('fleet-chat-body-filtering'))
    assert.equal(filterCallbacks, beforeCallbacks + 1, 'the existing filter mount state updates chrome')
    await settle(async () => body.classList.remove('fleet-chat-body-filtering'))
    assert.equal(filterCallbacks, beforeCallbacks + 2, 'closing the filter updates chrome')
    const idleReads = styleReads
    await settle(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
    assert.equal(styleReads, idleReads, 'settled chrome does no idle style reads')
    assert.equal(frames.size, 0, 'no animation-frame polling is scheduled')
    const action = document.getElementById('stateful-action')!
    await settle(async () => action.click())
    await settle(async () => { window.dispatchEvent(new dom.window.Event('resize')); render() })
    assert.equal(document.getElementById('stateful-action'), action)
    assert.equal(action.textContent, '1')
    assert.equal(mounts, 1, 'resize/re-render does not remount child actions')
    await settle(async () => strip.querySelector('.fleet-close-btn')!.dispatchEvent(new dom.window.Event('pointerup', { bubbles: true })))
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
    await settle(async () => anchor.dispatchEvent(new dom.window.Event('transitionrun', { bubbles: true })))
    assert.equal(mirrors.length, 1)
    assert.equal(mirrors[0].frames[1].opacity, .2, 'native fade retains every escaped ancestor alpha')
    sources[0] = source(.5, 0)
    await settle(async () => {
      anchor.dispatchEvent(new dom.window.Event('transitioncancel', { bubbles: true }))
      anchor.dispatchEvent(new dom.window.Event('transitionrun', { bubbles: true }))
    })
    assert.equal(mirrors.length, 2, 'reversal starts one replacement native animation')
    assert.equal(mirrors[0].cancelled, true)
    sources.length = 0
    ;(anchor as HTMLElement).style.opacity = '0'
    await settle(async () => anchor.dispatchEvent(new dom.window.Event('transitionend', { bubbles: true })))
    assert.equal(mirrors[1].cancelled, true)
    assert.equal(strip.inert, true, 'completed fade-out settles inactive')
    const settledReads = styleReads
    await settle(async () => { await new Promise(resolve => setTimeout(resolve, 30)) })
    assert.equal(styleReads, settledReads, 'finished transitions do not restart measurements')
    sources.push(source(0, 1))
    await settle(async () => anchor.dispatchEvent(new dom.window.Event('transitionrun', { bubbles: true })))
    await settle(async () => document.body.classList.add('phone-mode'))
    assert.equal(document.querySelector('[data-fleet-chrome-owner]'), null)
    assert.equal(document.querySelectorAll('#root .fleet-btn-group').length, 1, 'phone controls stay inline')
    assert.equal(frames.size, 0, 'portal measurement is stopped in phone mode')
    assert.ok(observers.every(observer => observer.disconnected), 'all geometry observers disconnect in phone mode')
    assert.equal(mirrors.at(-1)!.cancelled, true, 'changing to inline mode cancels native mirrors')
    sources.length = 0 // the real inline phone CSS cancels the old source transition
    await settle(async () => document.body.classList.remove('phone-mode'))
    assert.ok(document.querySelector('[data-fleet-chrome-owner]'), 'desktop mode reattaches its event-driven portal')
    await settle(async () => document.body.classList.add('phone-mode'))
    hud.classList.remove('fleet-hud-wrap')
    await settle(async () => document.body.classList.remove('phone-mode'))
    assert.equal(document.querySelector('[data-fleet-chrome-owner]'), null, 'ordinary non-HUD panels stay inline')
    assert.equal(document.querySelectorAll('#root .fleet-btn-group').length, 1)
  } finally {
    let unmountedReads = 0
    await settle(async () => {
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

test('an embedded StandaloneChatPanel inside a HUD Inbox never portals over the inbox chrome', async () => {
  const dom = new JSDOM(`<!doctype html>
    <div id="outer" class="tl-container"><div class="tl-canvas__in-front">
      <div class="fleet-hud-wrap">
        <div id="inbox-root" class="fleet-shape fleet-inbox-shape">
          <div id="inbox-chrome-slot"></div>
          <div class="standalone-chat-panel fleet-inbox-conv-panel">
            <div id="embedded-chat-root" class="fleet-shape fleet-chat-shape"></div>
          </div>
        </div>
      </div>
    </div></div>`)
  dom.window.HTMLElement.prototype.getClientRects = () => [new dom.window.DOMRect(0, 0, 18, 54)] as unknown as DOMRectList
  dom.window.HTMLElement.prototype.getBoundingClientRect = () => new dom.window.DOMRect(48, 72, 18, 54)
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    offsetWidth: { get: () => 18 }, offsetHeight: { get: () => 54 },
  })
  class Observer { observe() {} unobserve() {} disconnect() {} }
  const frames: FrameRequestCallback[] = []
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, MutationObserver: dom.window.MutationObserver,
    Element: dom.window.Element, Node: dom.window.Node,
    ResizeObserver: Observer, IntersectionObserver: Observer, IS_REACT_ACT_ENVIRONMENT: true,
    getComputedStyle: (el: Element) => dom.window.getComputedStyle(el),
    requestAnimationFrame: (fn: FrameRequestCallback) => frames.push(fn),
    cancelAnimationFrame: () => {},
  })
  const React = await import('react')
  Object.assign(globalThis, { React })
  const { act, createElement: h } = React
  const { createRoot } = await import('react-dom/client')
  const { FleetPanelButtonGroup } = await import('../src/shapes/FleetPanelChrome')

  const inboxDeletes: string[] = []
  const embeddedDeletes: string[] = []
  const inboxEditor = { getContainer: () => document.getElementById('outer')!, deleteShapes: (ids: string[]) => inboxDeletes.push(...ids) }
  const indexEditor = { getContainer: () => document.getElementById('outer')!, deleteShapes: (ids: string[]) => embeddedDeletes.push(...ids) }

  const inboxRoot = createRoot(document.getElementById('inbox-chrome-slot')!)
  const chatRoot = createRoot(document.getElementById('embedded-chat-root')!)
  try {
    await act(async () => {
      inboxRoot.render(h(FleetPanelButtonGroup, { editor: inboxEditor as never, shape: { id: 'shape:inbox' } as never }))
      chatRoot.render(h(FleetPanelButtonGroup, { editor: indexEditor as never, shape: { id: 'shape:standalone-chat:inbox:p1' } as never },
        h('button', { className: 'fleet-filter-btn' }, 'filter')))
    })
    await act(async () => { for (const fn of frames.splice(0)) fn(0) })

    const portaledStrips = [...document.querySelectorAll<HTMLElement>('[data-fleet-chrome-owner]')]
    assert.equal(portaledStrips.length, 1, 'only the inbox shape portals into the HUD overlay, never the embedded chat')
    assert.equal(portaledStrips[0].getAttribute('data-fleet-chrome-owner'), 'shape:inbox')

    const embeddedGroup = document.querySelector('.standalone-chat-panel .fleet-btn-group')
    assert.ok(embeddedGroup, 'embedded chat button group stays inline inside .standalone-chat-panel')
    assert.equal(embeddedGroup.getAttribute('data-fleet-chrome-owner'), null)

    await act(async () => {
      portaledStrips[0].querySelector('.fleet-close-btn')!.dispatchEvent(new dom.window.Event('pointerup', { bubbles: true }))
    })
    assert.deepEqual(inboxDeletes, ['shape:inbox'], 'clicking the portaled chrome operates on the inbox shape')
    assert.deepEqual(embeddedDeletes, [], 'the embedded indexEditor never intercepts inbox chrome clicks')
  } finally {
    await act(async () => { inboxRoot.unmount(); chatRoot.unmount() })
    dom.window.close()
  }
})
