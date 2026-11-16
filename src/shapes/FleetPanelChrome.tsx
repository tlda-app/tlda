import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { Editor, TLShape } from 'tldraw'
import { useValue } from 'tldraw'
import { maximizeFleetPanel, maximizedFleetPanel, restoreFleetPanel, lockMaximizedFleetSize } from './fleet-maximize'
import { selectFleetShapeForLayout } from './fleet-utils'

type FleetPanelButtonGroupProps = {
  editor: Editor
  shape: TLShape
  children?: ReactNode
  className?: string
  basePosition?: 'first' | 'last'
}

function stopPanelEvent(e: { stopPropagation: () => void }) {
  e.stopPropagation()
}

function FleetPanelBaseButtons({ editor, shape }: { editor: Editor; shape: TLShape }) {
  const maximized = useValue('panel maximized', () => maximizedFleetPanel.get()?.id === shape.id, [shape.id])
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
        onPointerUp={e => { stopPanelEvent(e); if (maximized) restoreFleetPanel(); else maximizeFleetPanel(editor, shape) }}>
        {maximized ? '↙' : '↗'}
      </button>
      {maximized && <button className="fleet-lock-size-btn" title="Lock size for all maximized shapes"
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

/** Keep the strip in the HUD's stacking context, while its empty source-side
 * anchor remains subject to the panel's existing positioning and hover CSS.
 * There is only one interactive tree; the anchor has no buttons or children. */
function useHudPanelChrome(editor: Editor) {
  const [host, setHost] = useState<HTMLElement | null>()
  const anchorRef = useRef<HTMLDivElement>(null)
  const stripRef = useRef<HTMLDivElement>(null)
  const contextRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const refreshHost = () => setHost(document.body.classList.contains('phone-mode') ? null
      : anchorRef.current?.closest<HTMLElement>('.fleet-hud-wrap') || null)
    const observer = new MutationObserver(refreshHost)
    observer.observe(document.body, { attributes: true, attributeFilter: ['class'] })
    refreshHost()
    return () => observer.disconnect()
  }, [editor])
  useLayoutEffect(() => {
    const anchor = anchorRef.current, strip = stripRef.current, context = contextRef.current
    if (!host || !anchor || !strip || !context) return
    const owner = anchor.closest<HTMLElement>('.fleet-shape')
    if (!owner) return
    let dirty = true, frame = 0
    const ancestors: HTMLElement[] = []
    for (let el = anchor.parentElement; el && el !== host; el = el.parentElement) ancestors.push(el)
    let alphaAncestors = ancestors
    const invalidate = () => { dirty = true }
    const observer = new MutationObserver(invalidate)
    // :hover / :focus-within can change ancestor alpha without an attribute.
    for (const event of ['pointerover', 'pointerout', 'focusin', 'focusout']) owner.addEventListener(event, invalidate, true)
    for (const el of [...ancestors, document.documentElement, document.body]) {
      observer.observe(el, { attributes: true, attributeFilter: ['class', 'style', 'data-fleet-layout'] })
    }
    const write = (name: string, value: string) => {
      if (strip.style.getPropertyValue(name) !== value) strip.style.setProperty(name, value)
    }
    const measure = () => {
      // The portaled strip supplies intrinsic dimensions to the empty anchor.
      // Position rules (including source-editor offscreen offsets) stay local.
      const width = `${strip.offsetWidth}px`, height = `${strip.offsetHeight}px`
      if (anchor.style.width !== width) anchor.style.width = width
      if (anchor.style.height !== height) anchor.style.height = height
      const style = getComputedStyle(anchor)
      if (dirty) {
        context.className = `${owner.className}${anchor.closest('.fleet-drag-mode') ? ' fleet-drag-mode' : ''} fleet-hud-chrome-context`
        context.dataset.fleetLayout = owner.dataset.fleetLayout || ''
        const ownerStyle = getComputedStyle(owner)
        for (const name of Array.from(ownerStyle)) {
          if (name.startsWith('--')) context.style.setProperty(name, ownerStyle.getPropertyValue(name))
        }
        context.style.font = ownerStyle.font
        context.style.color = ownerStyle.color
        // Most wrappers stay at opacity 1. Re-scan when their style context
        // changes, but sample only actual/animating opacity layers each frame.
        alphaAncestors = ancestors.filter(el => {
          const css = getComputedStyle(el)
          const transitionsAlpha = /(?:^|,|\s)(?:all|opacity)(?:,|\s|$)/.test(css.transitionProperty)
            && css.transitionDuration.split(',').some(value => parseFloat(value) > 0)
          return Number(css.opacity || 1) !== 1 || transitionsAlpha
            || Boolean(css.animationName && css.animationName !== 'none')
        })
        dirty = false
      }
      const rect = anchor.getBoundingClientRect()
      write('left', `${rect.left}px`)
      write('top', `${rect.top}px`)
      write('display', style.display)
      const rendered = anchor.getClientRects().length > 0 && getComputedStyle(host).visibility !== 'hidden'
      write('visibility', rendered ? style.visibility : 'hidden')
      // CSS opacity is not inherited. Preserve the same effective alpha after
      // leaving the shape's stacking context, including fade transitions.
      let alpha = Number(style.opacity || 1)
      for (const el of alphaAncestors) alpha *= Number(getComputedStyle(el).opacity || 1)
      write('opacity', String(alpha))
      // A hidden strip must not steal clicks from the panel beneath it.
      const interactive = rendered && alpha > 0.01 && style.visibility !== 'hidden'
      write('pointer-events', interactive ? 'auto' : 'none')
      // Layout CSS enables descendant pointers with !important; inert covers
      // the entire hidden subtree, including those buttons and keyboard focus.
      strip.inert = !interactive
      const sx = anchor.offsetWidth ? rect.width / anchor.offsetWidth : 1
      const sy = anchor.offsetHeight ? rect.height / anchor.offsetHeight : 1
      write('transform', `scale(${sx}, ${sy})`)
    }
    const tick = () => { measure(); frame = requestAnimationFrame(tick) }
    const viewportChanged = () => { dirty = true; measure() }
    measure()
    frame = requestAnimationFrame(tick)
    window.addEventListener('resize', viewportChanged)
    window.addEventListener('scroll', viewportChanged, true)
    window.visualViewport?.addEventListener('resize', viewportChanged)
    window.visualViewport?.addEventListener('scroll', viewportChanged)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      for (const event of ['pointerover', 'pointerout', 'focusin', 'focusout']) owner.removeEventListener(event, invalidate, true)
      window.removeEventListener('resize', viewportChanged)
      window.removeEventListener('scroll', viewportChanged, true)
      window.visualViewport?.removeEventListener('resize', viewportChanged)
      window.visualViewport?.removeEventListener('scroll', viewportChanged)
    }
  }, [host])
  return { host, anchorRef, stripRef, contextRef }
}

export function FleetPanelButtonGroup({
  editor,
  shape,
  children,
  className = '',
  basePosition = 'first',
}: FleetPanelButtonGroupProps) {
  const { host, anchorRef, stripRef, contextRef } = useHudPanelChrome(editor)
  const base = <FleetPanelBaseButtons editor={editor} shape={shape} />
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
