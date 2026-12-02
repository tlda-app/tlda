import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { Editor, TLShape } from 'tldraw'
import { useValue } from 'tldraw'
import { maximizeFleetPanel, maximizedFleetPanel, restoreFleetPanel, lockMaximizedFleetSize } from './fleet-maximize'
import { selectFleetShapeForLayout } from './fleet-utils'

export type PanelMaximizeControl = { maximized: boolean; toggle: () => void }

type FleetPanelButtonGroupProps = {
  editor: Editor
  shape: TLShape
  children?: ReactNode
  className?: string
  basePosition?: 'first' | 'last'
  maximize?: PanelMaximizeControl
}

function stopPanelEvent(e: { stopPropagation: () => void }) {
  e.stopPropagation()
}

function FleetPanelBaseButtons({ editor, shape, maximize }: Pick<FleetPanelButtonGroupProps, 'editor' | 'shape' | 'maximize'>) {
  const canvasMaximized = useValue('panel maximized', () => maximizedFleetPanel.get()?.id === shape.id, [shape.id])
  const maximized = maximize?.maximized ?? canvasMaximized
  return (
    <>
      <button
        className="fleet-close-btn"
        onPointerUp={(e) => {
          stopPanelEvent(e)
          editor.deleteShapes([shape.id])
        }}
        title="Close"
      >
        ×
      </button>
      <button className="fleet-maximize-btn" title={maximized ? 'Restore' : 'Maximize'}
        aria-label={maximized ? 'Restore' : 'Maximize'}
        onClick={maximize?.toggle}
        onPointerUp={e => {
          stopPanelEvent(e)
          if (maximize) return
          if (canvasMaximized) restoreFleetPanel()
          else maximizeFleetPanel(editor, shape)
        }}>
        {maximized ? '↙' : '↗'}
      </button>
      {canvasMaximized && <button className="fleet-lock-size-btn" title="Lock size for all maximized shapes"
        aria-label="Lock size for all maximized shapes"
        onPointerUp={e => { stopPanelEvent(e); lockMaximizedFleetSize() }}>▣</button>}
      <button
        className="fleet-layout-btn"
        onPointerUp={(e) => {
          stopPanelEvent(e)
          selectFleetShapeForLayout(editor, shape)
        }}
        title="Resize / move"
      >
        ⊞
      </button>
    </>
  )
}

/** Lift only the strip out of the HUD's stacking context; its empty source-side
 * anchor remains subject to the panel's existing positioning and hover CSS.
 * There is only one interactive tree; the anchor has no buttons or children. */
function useHudPanelChrome(editor: Editor) {
  const [hud, setHud] = useState<HTMLElement | null>()
  // The rendered HUD determines ownership. Its action editor can belong to a
  // different viewport. Share the navigator/popover stacking context rather
  // than escaping it through editor.getContainer() and outranking popovers.
  const host = hud === undefined ? undefined : hud?.closest<HTMLElement>('.tl-canvas__in-front') || null
  const anchorRef = useRef<HTMLDivElement>(null)
  const stripRef = useRef<HTMLDivElement>(null)
  const contextRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const refreshHud = () => setHud(document.body.classList.contains('phone-mode') ? null
      : anchorRef.current?.closest<HTMLElement>('.fleet-hud-wrap') || null)
    const observer = new MutationObserver(refreshHud)
    observer.observe(document.body, { attributes: true, attributeFilter: ['class'] })
    refreshHud()
    return () => observer.disconnect()
  }, [editor])
  useLayoutEffect(() => {
    const anchor = anchorRef.current, strip = stripRef.current, context = contextRef.current
    if (!host || !anchor || !strip || !context) return
    const owner = anchor.closest<HTMLElement>('.fleet-shape')
    if (!owner) return
    const ancestors: HTMLElement[] = []
    for (let el = anchor.parentElement; el && el !== host; el = el.parentElement) ancestors.push(el)
    let disposed = false, queued = false, contextQueued = true
    let mirroredSource: Animation | undefined, mirror: Animation | undefined
    const copiedProperties = new Map<string, string>()
    const write = (name: string, value: string) => {
      if (strip.style.getPropertyValue(name) !== value) strip.style.setProperty(name, value)
    }
    // The owner's custom properties change only with an attribute on it or its
    // ancestry, the document's class or theme, or a media query (resize), so
    // only those copy them again. Copying every property on every pointer,
    // scroll and geometry update was 7% of the samples taken during canvas
    // pans in Skip's profile.
    const scheduleContext = () => {
      contextQueued = true
      schedule()
    }
    // At most one measure per frame, run before that frame's paint. Pointer,
    // focus, scroll, resize, intersection and transition events each scheduled
    // a microtask measure, so several events between two frames forced several
    // layouts, each after the previous measure's writes: in Skip's browser
    // profiles this measure was a top-3 main-thread hot spot. A frame callback
    // still positions the strip in the same frame the browser paints.
    const schedule = () => {
      if (disposed || queued) return
      queued = true
      const run = () => {
        queued = false
        if (!disposed) measure()
      }
      requestAnimationFrame(run)
    }
    const measure = () => {
      const contextClass = `${owner.className}${anchor.closest('.fleet-drag-mode') ? ' fleet-drag-mode' : ''} fleet-hud-chrome-context`
      if (context.className !== contextClass) context.className = contextClass
      const layout = owner.dataset.fleetLayout || ''
      if (context.dataset.fleetLayout !== layout) context.dataset.fleetLayout = layout
      if (contextQueued) {
        contextQueued = false
        const ownerStyle = getComputedStyle(owner)
        for (const name of Array.from(ownerStyle)) {
          if (!name.startsWith('--')) continue
          const value = ownerStyle.getPropertyValue(name)
          if (copiedProperties.get(name) === value) continue
          copiedProperties.set(name, value)
          context.style.setProperty(name, value)
        }
        if (context.style.font !== ownerStyle.font) context.style.font = ownerStyle.font
        if (context.style.color !== ownerStyle.color) context.style.color = ownerStyle.color
      }
      // The sole button tree supplies the inert anchor's intrinsic dimensions.
      const width = `${strip.offsetWidth}px`, height = `${strip.offsetHeight}px`
      if (anchor.style.width !== width) anchor.style.width = width
      if (anchor.style.height !== height) anchor.style.height = height
      const style = getComputedStyle(anchor), rect = anchor.getBoundingClientRect()
      write('left', `${rect.left}px`)
      write('top', `${rect.top}px`)
      write('display', style.display)
      let parentAlpha = 1, sourceVisible = true
      // Include the HUD and its outer wrappers, whose effects no longer apply
      // to the portaled buttons. An explicit child visibility cannot unhide HUD.
      for (const el of ancestors) {
        const ancestorStyle = getComputedStyle(el)
        parentAlpha *= Number(ancestorStyle.opacity || 1)
        if (ancestorStyle.display === 'none' || ancestorStyle.visibility === 'hidden' || ancestorStyle.visibility === 'collapse') sourceVisible = false
      }
      const rendered = sourceVisible && anchor.getClientRects().length > 0 && getComputedStyle(host).visibility !== 'hidden'
      write('visibility', rendered ? style.visibility : 'hidden')
      const alpha = Number(style.opacity || 1) * parentAlpha
      // The source strip owns the CSS fade. Mirror its actual transition in the
      // browser animation engine, rather than sampling computed opacity every
      // frame. HUD ancestor alpha is static between style/interaction events.
      const transition = anchor.getAnimations?.().find(animation =>
        'transitionProperty' in animation && animation.transitionProperty === 'opacity'
        && animation.playState !== 'finished')
      const effect = transition?.effect as KeyframeEffect | undefined
      const frames = effect?.getKeyframes().map(frame => ({ ...frame, opacity: Number(frame.opacity) * parentAlpha }))
      const targetAlpha = frames?.length ? Number(frames[frames.length - 1].opacity) : alpha
      write('opacity', String(targetAlpha))
      if (transition && effect && frames) {
        if (mirroredSource !== transition) {
          mirror?.cancel()
          mirroredSource = transition
          mirror = strip.animate(frames, { ...effect.getTiming(), fill: 'both' })
          // A finishing fade gets one settling update; cancellation is normal
          // when the pointer reverses direction or the panel unmounts.
          void mirror.finished.then(schedule, () => {})
        } else {
          (mirror?.effect as KeyframeEffect | null)?.setKeyframes(frames)
        }
        if (mirror) {
          if (transition.startTime != null) mirror.startTime = transition.startTime
          else mirror.currentTime = transition.currentTime
        }
      } else {
        mirror?.cancel()
        mirror = undefined
        mirroredSource = undefined
      }
      const interactive = rendered && style.visibility !== 'hidden' && !anchor.closest('[inert]')
        && (alpha > 0.01 || Boolean(transition && targetAlpha > 0.01))
      write('pointer-events', interactive ? 'auto' : 'none')
      // Covers descendants even when layout CSS sets pointer-events!important.
      strip.inert = !interactive
      const sx = anchor.offsetWidth ? rect.width / anchor.offsetWidth : 1
      const sy = anchor.offsetHeight ? rect.height / anchor.offsetHeight : 1
      write('transform', `scale(${sx}, ${sy})`)
    }
    // Observe the rendered HUD ancestry, not editor.getContainer(): actions may
    // receive the main editor while this DOM belongs to its HUD copy viewport.
    // Ignore same-value writes from other observers; they are not geometry work.
    const observer = new MutationObserver(records => {
      if (records.some(record => record.oldValue !== (record.target as Element).getAttribute(record.attributeName!))) scheduleContext()
    })
    for (const el of [...ancestors, host]) {
      observer.observe(el, { attributes: true, attributeOldValue: true, attributeFilter: ['class', 'style', 'data-fleet-layout', 'hidden', 'inert'] })
    }
    // The document root and body only by class and theme, which is what the
    // chrome's CSS reads there (html.mousemove, body.phone-mode, the theme). Their
    // inline style is written during gestures and is not chrome state.
    for (const el of [document.documentElement, document.body]) {
      observer.observe(el, { attributes: true, attributeOldValue: true, attributeFilter: ['class', 'data-theme'] })
    }
    observer.observe(anchor, { attributes: true, attributeOldValue: true, attributeFilter: ['data-fleet-chrome-hover'] })
    // The existing filterOpen state toggles this direct body's class. Watching
    // its class avoids running a callback for message/streaming DOM updates.
    const filterBody = owner.querySelector(':scope > .fleet-chat-body')
    const filterObserver = filterBody ? new MutationObserver(records => {
      if (records.some(record => record.oldValue !== filterBody.getAttribute('class'))) schedule()
    }) : null
    if (filterBody) filterObserver!.observe(filterBody, { attributes: true, attributeOldValue: true, attributeFilter: ['class'] })
    const resizeObserver = new ResizeObserver(schedule)
    for (const el of [owner, anchor, strip]) resizeObserver.observe(el)
    const intersectionObserver = new IntersectionObserver(schedule)
    intersectionObserver.observe(anchor)
    const transitionChanged = (event: Event) => {
      if (event.target === anchor || ancestors.includes(event.target as HTMLElement) || event.target === host) schedule()
    }
    const transitionEvents = ['transitionrun', 'transitionstart', 'transitionend', 'transitioncancel', 'animationstart', 'animationend', 'animationcancel']
    for (const event of transitionEvents) host.addEventListener(event, transitionChanged, true)
    // The chrome's hover CSS reads the owner, its chat log or search results,
    // and the strip (fleet-chat.css § Button group). Moving between rows inside
    // one log changes none of those, so it is not a reason to measure.
    const hoverRegion = (node: EventTarget | null) =>
      node instanceof Element ? node.closest('.fleet-chat-log, .fleet-search-results') : null
    const pointerChanged = (event: Event) => {
      const { target, relatedTarget } = event as PointerEvent
      const region = hoverRegion(target)
      if (region && region === hoverRegion(relatedTarget) && owner.contains(region)) return
      schedule()
    }
    for (const event of ['pointerover', 'pointerout']) owner.addEventListener(event, pointerChanged, true)
    for (const event of ['focusin', 'focusout']) owner.addEventListener(event, schedule, true)
    window.addEventListener('resize', scheduleContext)
    // Only a scroll of the document or of a box that contains the anchor can
    // move it. Every chat log's scroll reaches this capture listener, and
    // measuring every panel's chrome for each of them was a forced layout per
    // open panel per scrolled frame in Skip's tab (23 panels).
    const scrolled = (event: Event) => {
      const target = event.target
      if (target instanceof Node && !target.contains(anchor)) return
      schedule()
    }
    window.addEventListener('scroll', scrolled, true)
    window.visualViewport?.addEventListener('resize', schedule)
    window.visualViewport?.addEventListener('scroll', schedule)
    measure()
    return () => {
      disposed = true
      observer.disconnect()
      filterObserver?.disconnect()
      resizeObserver.disconnect()
      intersectionObserver.disconnect()
      mirror?.cancel()
      for (const event of transitionEvents) host.removeEventListener(event, transitionChanged, true)
      for (const event of ['pointerover', 'pointerout']) owner.removeEventListener(event, pointerChanged, true)
      for (const event of ['focusin', 'focusout']) owner.removeEventListener(event, schedule, true)
      window.removeEventListener('resize', scheduleContext)
      window.removeEventListener('scroll', scrolled, true)
      window.visualViewport?.removeEventListener('resize', schedule)
      window.visualViewport?.removeEventListener('scroll', schedule)
    }
  }, [hud, host])
  return { host, anchorRef, stripRef, contextRef }
}

export function FleetPanelButtonGroup({
  editor,
  shape,
  children,
  className = '',
  basePosition = 'first',
  maximize,
}: FleetPanelButtonGroupProps) {
  const { host, anchorRef, stripRef, contextRef } = useHudPanelChrome(editor)
  const base = <FleetPanelBaseButtons editor={editor} shape={shape} maximize={maximize} />
  const groupClass = `fleet-btn-group${className ? ` ${className}` : ''}`
  const buttons = (
    <div
      ref={node => { stripRef.current = node; if (!host) anchorRef.current = node }}
      className={`${groupClass}${host ? ' fleet-hud-chrome-strip' : ''}`}
      data-fleet-chrome-owner={host ? shape.id : undefined}
      onPointerEnter={() => { if (host) anchorRef.current?.setAttribute('data-fleet-chrome-hover', '') }}
      onPointerLeave={() => anchorRef.current?.removeAttribute('data-fleet-chrome-hover')}
      onPointerDown={stopPanelEvent}
    >
      {basePosition === 'first' && base}
      {children}
      {basePosition === 'last' && base}
    </div>
  )
  if (host === undefined) return <div ref={anchorRef} className={groupClass} data-fleet-chrome-anchor="" aria-hidden="true" />
  return host ? <>
    <div ref={anchorRef} className={groupClass} data-fleet-chrome-anchor="" aria-hidden="true" />
    {createPortal(<div ref={contextRef} className="fleet-hud-chrome-context">{buttons}</div>, host)}
  </> : buttons
}
