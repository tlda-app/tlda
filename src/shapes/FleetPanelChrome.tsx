import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { Editor, TLShape } from 'tldraw'
import { useValue } from 'tldraw'
import { maximizeFleetPanel, maximizedFleetPanel, restoreFleetPanel, lockMaximizedFleetSize } from './fleet-maximize'
import { selectFleetShapeForLayout } from './fleet-utils'

export type PanelMaximizeControl = { maximized: boolean; toggle: () => void }

// Batch all HUD panel chrome measures into one shared animation frame: every
// queued panel runs its DOM/style reads first, then every panel runs its DOM
// writes. Interleaving reads and writes across N mounted panels forced up to
// 3*N synchronous layouts per frame during canvas pans in Skip's profiles.
// Shared HUD ancestors (fleet-hud-wrap, tl-canvas__in-front, etc.) are also
// cached per frame so N panels do not repeat identical getComputedStyle calls.
type ComputedStyleReader = (el: Element) => CSSStyleDeclaration
type ChromeFrameJob = { read: (styleOf: ComputedStyleReader) => void; write: () => void }
const pendingChromeJobs = new Set<ChromeFrameJob>()
let chromeFrameId: number | null = null

// Root/body gesture classes that only freeze CSS transition delays (index.css)
// and never change chrome geometry, opacity, visibility, or custom properties.
const CHROME_IGNORED_ROOT_CLASSES = new Set(['is-scrolling', 'tlda-pan-mode'])

function changedClassTokens(oldValue: string | null, newValue: string | null): string[] {
  const prev = new Set((oldValue || '').split(/\s+/).filter(Boolean))
  const next = new Set((newValue || '').split(/\s+/).filter(Boolean))
  const diff: string[] = []
  for (const token of prev) if (!next.has(token)) diff.push(token)
  for (const token of next) if (!prev.has(token)) diff.push(token)
  return diff
}

function isElementHovered(el: Element): boolean {
  try {
    return el.matches(':hover')
  } catch {
    // Fallback if a headless DOM does not support :hover matching.
    return true
  }
}

function flushChromeFrame() {
  chromeFrameId = null
  const jobs = [...pendingChromeJobs]
  pendingChromeJobs.clear()
  const styleCache = new Map<Element, CSSStyleDeclaration>()
  const styleOf: ComputedStyleReader = (el) => {
    let cached = styleCache.get(el)
    if (!cached) {
      cached = getComputedStyle(el)
      styleCache.set(el, cached)
    }
    return cached
  }
  for (const job of jobs) job.read(styleOf)
  for (const job of jobs) job.write()
}

function enqueueChromeJob(job: ChromeFrameJob) {
  pendingChromeJobs.add(job)
  if (chromeFrameId === null) chromeFrameId = requestAnimationFrame(flushChromeFrame)
}

function cancelChromeJob(job: ChromeFrameJob) {
  pendingChromeJobs.delete(job)
  if (pendingChromeJobs.size === 0 && chromeFrameId !== null) {
    cancelAnimationFrame(chromeFrameId)
    chromeFrameId = null
  }
}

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
    // Embedded standalone chats (e.g. a thread opened inside FleetInboxShape)
    // are not canvas shapes and rely on `.standalone-chat-panel` ancestry CSS
    // to hide their fake base buttons. Never portal them into the HUD overlay,
    // or their strip paints on top of the enclosing inbox's real ×/↗/⊞ buttons.
    const refreshHud = () => setHud(
      document.body.classList.contains('phone-mode')
        || anchorRef.current?.closest('.standalone-chat-panel')
        ? null
        : anchorRef.current?.closest<HTMLElement>('.fleet-hud-wrap') || null,
    )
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
    let disposed = false, contextQueued = true, lastTargetAlpha = 1
    let mirroredSource: Animation | undefined, mirror: Animation | undefined
    const copiedProperties = new Map<string, string>()
    const writeProp = (name: string, value: string) => {
      if (strip.style.getPropertyValue(name) !== value) strip.style.setProperty(name, value)
    }
    type ChromeSnapshot = {
      contextClass: string
      layout: string
      copiedVars: Array<[string, string]> | null
      ownerFont: string | null
      ownerColor: string | null
      width: string
      height: string
      rect: DOMRect
      display: string
      visibility: string
      rendered: boolean
      alpha: number
      transition: Animation | undefined
      effect: KeyframeEffect | undefined
      frames: Array<Keyframe & { opacity: number }> | undefined
      targetAlpha: number
      interactive: boolean
      sx: number
      sy: number
    }
    let snapshot: ChromeSnapshot | null = null
    const read = (styleOf: ComputedStyleReader = getComputedStyle) => {
      if (disposed) { snapshot = null; return }
      const contextClass = `${owner.className}${anchor.closest('.fleet-drag-mode') ? ' fleet-drag-mode' : ''} fleet-hud-chrome-context`
      const layout = owner.dataset.fleetLayout || ''
      let copiedVars: Array<[string, string]> | null = null
      let ownerFont: string | null = null
      let ownerColor: string | null = null
      if (contextQueued) {
        contextQueued = false
        const ownerStyle = styleOf(owner)
        copiedVars = []
        for (const name of Array.from(ownerStyle)) {
          if (!name.startsWith('--')) continue
          const value = ownerStyle.getPropertyValue(name)
          if (copiedProperties.get(name) === value) continue
          copiedProperties.set(name, value)
          copiedVars.push([name, value])
        }
        ownerFont = ownerStyle.font
        ownerColor = ownerStyle.color
      }
      // Perform all layout/style reads before any DOM writes to avoid thrashing.
      const width = `${strip.offsetWidth}px`, height = `${strip.offsetHeight}px`
      const style = styleOf(anchor), rect = anchor.getBoundingClientRect()
      let parentAlpha = 1, sourceVisible = true
      for (const el of ancestors) {
        const ancestorStyle = styleOf(el)
        parentAlpha *= Number(ancestorStyle.opacity || 1)
        if (ancestorStyle.display === 'none' || ancestorStyle.visibility === 'hidden' || ancestorStyle.visibility === 'collapse') sourceVisible = false
      }
      const rendered = sourceVisible && anchor.getClientRects().length > 0 && styleOf(host).visibility !== 'hidden'
      const alpha = Number(style.opacity || 1) * parentAlpha
      const transition = anchor.getAnimations?.().find(animation =>
        'transitionProperty' in animation && animation.transitionProperty === 'opacity'
        && animation.playState !== 'finished')
      const effect = transition?.effect as KeyframeEffect | undefined
      const frames = effect?.getKeyframes().map(frame => ({ ...frame, opacity: Number(frame.opacity) * parentAlpha }))
      const targetAlpha = frames?.length ? Number(frames[frames.length - 1].opacity) : alpha
      lastTargetAlpha = targetAlpha
      const interactive = rendered && style.visibility !== 'hidden' && !anchor.closest('[inert]')
        && (alpha > 0.01 || Boolean(transition && targetAlpha > 0.01))
      const anchorW = anchor.offsetWidth, anchorH = anchor.offsetHeight
      const sx = anchorW ? rect.width / anchorW : 1
      const sy = anchorH ? rect.height / anchorH : 1
      snapshot = {
        contextClass, layout, copiedVars, ownerFont, ownerColor, width, height, rect,
        display: style.display, visibility: style.visibility, rendered, alpha,
        transition, effect, frames, targetAlpha, interactive, sx, sy,
      }
    }
    const write = () => {
      if (disposed || !snapshot) return
      const s = snapshot
      snapshot = null
      if (context.className !== s.contextClass) context.className = s.contextClass
      if (context.dataset.fleetLayout !== s.layout) context.dataset.fleetLayout = s.layout
      if (s.copiedVars) {
        for (const [name, value] of s.copiedVars) context.style.setProperty(name, value)
        if (s.ownerFont !== null && context.style.font !== s.ownerFont) context.style.font = s.ownerFont
        if (s.ownerColor !== null && context.style.color !== s.ownerColor) context.style.color = s.ownerColor
      }
      if (anchor.style.width !== s.width) anchor.style.width = s.width
      if (anchor.style.height !== s.height) anchor.style.height = s.height
      writeProp('left', `${s.rect.left}px`)
      writeProp('top', `${s.rect.top}px`)
      writeProp('display', s.display)
      writeProp('visibility', s.rendered ? s.visibility : 'hidden')
      writeProp('opacity', String(s.targetAlpha))
      if (s.transition && s.effect && s.frames) {
        if (mirroredSource !== s.transition) {
          mirror?.cancel()
          mirroredSource = s.transition
          mirror = strip.animate(s.frames, { ...s.effect.getTiming(), fill: 'both' })
          void mirror.finished.then(schedule, () => {})
        } else {
          (mirror?.effect as KeyframeEffect | null)?.setKeyframes(s.frames)
        }
        if (mirror) {
          if (s.transition.startTime != null) mirror.startTime = s.transition.startTime
          else mirror.currentTime = s.transition.currentTime
        }
      } else {
        mirror?.cancel()
        mirror = undefined
        mirroredSource = undefined
      }
      writeProp('pointer-events', s.interactive ? 'auto' : 'none')
      strip.inert = !s.interactive
      writeProp('transform', `scale(${s.sx}, ${s.sy})`)
    }
    const job: ChromeFrameJob = { read, write }
    // The owner's custom properties change only with an attribute on it or its
    // ancestry, the document's class or theme, or a media query (resize), so
    // only those copy them again.
    const scheduleContext = () => {
      contextQueued = true
      schedule()
    }
    const schedule = () => {
      if (disposed) return
      enqueueChromeJob(job)
    }
    const measure = () => {
      read()
      write()
    }
    // Observe the rendered HUD ancestry, not editor.getContainer(): actions may
    // receive the main editor while this DOM belongs to its HUD copy viewport.
    // Ignore same-value writes from other observers; they are not geometry work.
    // Only re-scan owner custom properties (scheduleContext) when a class,
    // layout, theme, owner inline style, or ancestor custom-property style
    // changed — pure geometry/visibility/hover mutations only need schedule().
    const observer = new MutationObserver(records => {
      let needsContext = false
      let needsMeasure = false
      for (const record of records) {
        const attr = record.attributeName!
        const nextValue = (record.target as Element).getAttribute(attr)
        if (record.oldValue === nextValue) continue
        if (attr === 'data-fleet-chrome-hover' || attr === 'hidden' || attr === 'inert') {
          needsMeasure = true
          continue
        }
        if (attr === 'style') {
          const touchesCustomProp = (record.oldValue?.includes('--') ?? false) || (nextValue?.includes('--') ?? false)
          if (record.target === owner || touchesCustomProp) {
            needsContext = true
            break
          }
          needsMeasure = true
          continue
        }
        needsContext = true
        break
      }
      if (needsContext) scheduleContext()
      else if (needsMeasure) schedule()
    })
    for (const el of [...ancestors, host]) {
      observer.observe(el, { attributes: true, attributeOldValue: true, attributeFilter: ['class', 'style', 'data-fleet-layout', 'hidden', 'inert'] })
    }
    // The document root and body only by class and theme, which is what the
    // chrome's CSS reads there (html.mousemove, body.phone-mode, the theme). Their
    // inline style is written during gestures and is not chrome state. Transient
    // pan/scroll classes (is-scrolling, tlda-pan-mode) only freeze transition
    // delays and do not affect chrome; mousemove only affects hovered/visible
    // chrome and never changes custom properties.
    const rootObserver = new MutationObserver(records => {
      let needsContext = false
      let needsMeasure = false
      for (const record of records) {
        const attr = record.attributeName!
        const nextValue = (record.target as Element).getAttribute(attr)
        if (record.oldValue === nextValue) continue
        if (attr !== 'class') {
          needsContext = true
          break
        }
        for (const cls of changedClassTokens(record.oldValue, nextValue)) {
          if (CHROME_IGNORED_ROOT_CLASSES.has(cls)) continue
          if (cls === 'mousemove' && record.target === document.documentElement) {
            if (lastTargetAlpha > 0.01 || mirroredSource !== undefined || anchor.hasAttribute('data-fleet-chrome-hover') || isElementHovered(owner)) {
              needsMeasure = true
            }
            continue
          }
          needsContext = true
          break
        }
        if (needsContext) break
      }
      if (needsContext) scheduleContext()
      else if (needsMeasure) schedule()
    })
    for (const el of [document.documentElement, document.body]) {
      rootObserver.observe(el, { attributes: true, attributeOldValue: true, attributeFilter: ['class', 'data-theme'] })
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
      cancelChromeJob(job)
      observer.disconnect()
      rootObserver.disconnect()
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
