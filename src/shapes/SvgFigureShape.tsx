import {
  BaseBoxShapeUtil,
  HTMLContainer,
  T,
  useEditor,
  useValue,
  stopEventPropagation,
} from 'tldraw'
import { useEffect, useRef, useState, useCallback } from 'react'
import { htmlIframeElements, whenHtmlIframeLoaded } from '../htmlIframeRegistry'

// Module-level SVG content cache
const svgCache = new Map<string, string>()
// Module-level zoom/pan state (ephemeral, not persisted)
const viewState = new Map<string, { zoom: number; panX: number; panY: number }>()
// Coupled zoom groups
const cameraGroups = new Map<string, Set<string>>()
const groupListeners = new Map<string, () => void>()
const groupTransformSenders = new Map<string, (zoom: number, panX: number, panY: number) => void>()

export class SvgFigureShapeUtil extends BaseBoxShapeUtil<any> {
  static override type = 'svg-figure' as const
  static override props = {
    w: T.number,
    h: T.number,
    svgUrl: T.string,
    parentShapeId: T.string,
    offsetY: T.number,
    caption: T.optional(T.string),
    group: T.optional(T.string),
    figureIdx: T.optional(T.number),
    paneId: T.optional(T.string),
  }

  getDefaultProps() {
    return { w: 672, h: 400, svgUrl: '', parentShapeId: '', offsetY: 0 }
  }

  override canEdit = () => false
  override canResize = () => false
  override isAspectRatioLocked = () => true
  override hideRotateHandle = () => true
  override canBind = () => false

  component(shape: any) {
    return <SvgFigureComponent shape={shape} />
  }

  backgroundComponent(shape: any) {
    return <SvgFigureBackground shape={shape} />
  }

  getIndicatorPath(shape: any) {
    const path = new Path2D()
    path.rect(0, 0, shape.props.w, shape.props.h)
    return path
  }

  indicator(shape: any) {
    return <rect width={shape.props.w} height={shape.props.h} rx={2} ry={2} />
  }
}

function SvgFigureBackground(_props: { shape: any }) {
  return null
}

function SvgFigureComponent({ shape }: { shape: any }) {
  const editor = useEditor()
  const isDark = useValue('isDarkMode', () => editor.user.getIsDarkMode(), [editor])
  const isPenMode = useValue('pen-mode', () => editor.getInstanceState().isPenMode, [editor])
  const isBrowseTool = useValue('browse-tool', () => editor.getCurrentToolId() === 'select', [editor])
  const isTextSelectTool = useValue('text-select-tool', () => editor.getCurrentToolId() === 'text-select', [editor])
  const canInteract = isBrowseTool || isTextSelectTool
  const containerRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)
  const [svgContent, setSvgContent] = useState<string | null>(null)
  const [, forceRender] = useState(0)
  const [isActive, setIsActive] = useState(false)
  // Pane-bound figures start hidden: drawn only once their pane is observed in
  // the loaded document and is the active one.
  const [paneHidden, setPaneHidden] = useState(shape.props.paneId != null)

  const isInline = shape.props.figureIdx != null

  // Deactivate zoom mode when switching to a drawing tool
  useEffect(() => {
    if (!canInteract) setIsActive(false)
  }, [canInteract])

  // Per-viewer pane visibility: figure shapes sync to everyone, but which tab
  // pane is open lives in each viewer's own iframe. Observe the pane element
  // itself and draw only while it is the active one — never a synced flag.
  const paneId = shape.props.paneId
  useEffect(() => {
    if (!paneId) { setPaneHidden(false); return }
    let observer: MutationObserver | null = null
    let waiter: { loaded: Promise<boolean>; dispose: () => void } | null = null
    let pane: Element | null = null
    let cancelled = false
    const read = () => {
      // Drawn only while the pane element is present in the loaded document and
      // active; an absent pane means this figure's pane is not the one on screen.
      setPaneHidden(!pane || !pane.classList.contains('active'))
    }
    const attach = () => {
      if (cancelled) return
      const frame = htmlIframeElements.get(shape.props.parentShapeId) ?? null
      const nextPane = frame?.contentDocument?.getElementById(paneId) ?? null
      if (nextPane !== pane) { observer?.disconnect(); observer = null }
      pane = nextPane
      if (pane && !observer) {
        observer = new MutationObserver(read)
        observer.observe(pane, { attributes: true, attributeFilter: ['class'] })
      }
      read()
    }
    // One continuation per load, re-armed after each: the registry re-records
    // the frame's element on every load, so a remounted or reloaded frame is
    // re-resolved without polling. A cancellation settles false and must not
    // re-arm.
    const arm = () => {
      if (cancelled) return
      waiter = whenHtmlIframeLoaded(shape.props.parentShapeId, '')
      waiter.loaded.then(loaded => {
        if (!loaded || cancelled) return
        attach()
        arm()
      })
    }
    attach()
    arm()
    return () => {
      cancelled = true
      observer?.disconnect()
      waiter?.dispose()
    }
  }, [paneId, shape.props.parentShapeId])

  // Click outside or wheel outside deactivates zoom mode
  useEffect(() => {
    if (!isActive) return
    let pointerHandler: (() => void) | null = null
    let wheelHandler: (() => void) | null = null
    const timer = setTimeout(() => {
      pointerHandler = () => setIsActive(false)
      wheelHandler = () => setIsActive(false)
      window.addEventListener('pointerdown', pointerHandler, { once: true })
      window.addEventListener('wheel', wheelHandler, { once: true })
    }, 50)
    return () => {
      clearTimeout(timer)
      if (pointerHandler) window.removeEventListener('pointerdown', pointerHandler)
      if (wheelHandler) window.removeEventListener('wheel', wheelHandler)
    }
  }, [isActive])

  // Fetch SVG content (only for non-inline figures)
  useEffect(() => {
    if (isInline || !shape.props.svgUrl) return
    const cached = svgCache.get(shape.props.svgUrl)
    if (cached) {
      setSvgContent(cached)
      return
    }
    fetch(shape.props.svgUrl)
      .then(r => r.ok ? r.text() : null)
      .then(text => {
        if (text) {
          svgCache.set(shape.props.svgUrl, text)
          setSvgContent(text)
        }
      })
      .catch(e => console.warn('[svg-figure] fetch failed:', e.message))
  }, [shape.props.svgUrl, isInline])

  // Inject SVG into DOM (only for non-inline figures)
  useEffect(() => {
    if (isInline || !innerRef.current || !svgContent) return
    innerRef.current.innerHTML = svgContent
    const svg = innerRef.current.querySelector('svg')
    if (svg) {
      svg.style.width = '100%'
      svg.style.height = '100%'
      svg.removeAttribute('width')
      svg.removeAttribute('height')
    }
  }, [svgContent, isInline])

  // Get current view state
  const getView = useCallback(() => {
    return viewState.get(shape.id) || { zoom: 1, panX: 0, panY: 0 }
  }, [shape.id])

  // Register in coupled zoom group
  const group = shape.props.group as string | undefined
  useEffect(() => {
    if (!group) return
    let set = cameraGroups.get(group)
    if (!set) { set = new Set(); cameraGroups.set(group, set) }
    set.add(shape.id)
    groupListeners.set(shape.id, () => forceRender(n => n + 1))
    return () => {
      set!.delete(shape.id)
      if (set!.size === 0) cameraGroups.delete(group)
      groupListeners.delete(shape.id)
    }
  }, [group, shape.id])

  // Send transform to iframe for inline figures
  const sendTransform = useCallback((zoom: number, panX: number, panY: number) => {
    if (!isInline) return
    const iframe = htmlIframeElements.get(shape.props.parentShapeId)
    if (iframe?.contentWindow) {
      iframe.contentWindow.postMessage({
        type: 'tlda-figure-transform',
        figureIdx: String(shape.props.figureIdx),
        zoom, panX, panY,
      }, '*')
    }
  }, [isInline, shape.props.parentShapeId, shape.props.figureIdx])

  // Register transform sender for coupled zoom peers
  useEffect(() => {
    groupTransformSenders.set(shape.id, sendTransform)
    return () => { groupTransformSenders.delete(shape.id) }
  }, [shape.id, sendTransform])

  // Update view state and re-render; broadcast to coupled peers
  const setView = useCallback((zoom: number, panX: number, panY: number, broadcast = true) => {
    viewState.set(shape.id, { zoom, panX, panY })
    forceRender(n => n + 1)
    sendTransform(zoom, panX, panY)
    if (broadcast && group) {
      const peers = cameraGroups.get(group)
      if (peers) {
        for (const peerId of peers) {
          if (peerId !== shape.id) {
            viewState.set(peerId, { zoom, panX, panY })
            groupTransformSenders.get(peerId)?.(zoom, panX, panY)
            groupListeners.get(peerId)?.()
          }
        }
      }
    }
  }, [shape.id, group, sendTransform])

  // Wheel handler for zoom/pan — only when activated by click
  useEffect(() => {
    const el = containerRef.current
    if (!el || isPenMode || !isActive) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      e.stopPropagation()
      const view = getView()
      if (e.ctrlKey || e.metaKey) {
        const factor = e.deltaY > 0 ? 0.9 : 1.1
        const newZoom = Math.max(0.5, Math.min(5, view.zoom * factor))
        setView(newZoom, view.panX, view.panY)
      } else {
        const dx = e.deltaX / view.zoom
        const dy = e.deltaY / view.zoom
        setView(view.zoom, view.panX - dx, view.panY - dy)
      }
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [isPenMode, isActive, getView, setView])

  // Click to activate zoom mode; double-tap to reset zoom
  const lastTapRef = useRef(0)
  const onPointerDown = useCallback((e: React.PointerEvent) => {
    if (isPenMode) return
    stopEventPropagation(e)
    const now = Date.now()
    if (now - lastTapRef.current < 300) {
      setView(1, 0, 0)
    } else {
      setIsActive(true)
    }
    lastTapRef.current = now
  }, [isPenMode, setView])

  const view = getView()
  // Only intercept pointer events when browse/text-select is active — drawing tools need them
  const pointerEvents = (isPenMode || !canInteract) ? 'none' : 'all'

  // Inline figures: transparent overlay, content stays in iframe
  const isZoomed = view.zoom !== 1 || view.panX !== 0 || view.panY !== 0
  const handleReset = useCallback((e: React.PointerEvent) => {
    stopEventPropagation(e)
    setView(1, 0, 0)
  }, [setView])

  if (isInline) {
    return (
      <HTMLContainer>
        <div
          ref={containerRef}
          style={{
            width: shape.props.w,
            height: shape.props.h,
            // Hidden in place: the subtree survives, so returning to the pane
            // re-shows the same element with its zoom intact.
            display: paneHidden ? 'none' : undefined,
            pointerEvents,
          }}
          onPointerDown={onPointerDown}
          onPointerUp={isPenMode ? undefined : stopEventPropagation}
        >
          {isZoomed && (
            <span
              className="figure-zoom-reset"
              onPointerDown={handleReset}
              style={{ position: 'absolute', top: -16, right: 0 }}
              title="Reset zoom"
            >&#8634;</span>
          )}
        </div>
      </HTMLContainer>
    )
  }

  // Non-inline figures: fetch and render SVG content
  return (
    <HTMLContainer>
      <div
        ref={containerRef}
        style={{
          width: shape.props.w,
          height: shape.props.h,
          overflow: 'hidden',
          // Hidden in place: the injected SVG and the zoom transform stay on
          // the element, so returning to the pane re-shows them unchanged.
          display: paneHidden ? 'none' : undefined,
          pointerEvents,
          // Only under a drawn figure — the placeholder is a missing figure,
          // not a blank one, and should not read as an empty white box.
          background: svgContent ? 'var(--tlda-figure-plate)' : undefined,
          borderRadius: svgContent ? 4 : undefined,
        }}
        onPointerDown={onPointerDown}
        onPointerUp={isPenMode ? undefined : stopEventPropagation}
      >
        {svgContent ? (
          <div
            ref={innerRef}
            style={{
              width: shape.props.w,
              height: shape.props.h,
              transform: `scale(${view.zoom}) translate(${view.panX}px, ${view.panY}px)`,
              transformOrigin: '0 0',
            }}
          />
        ) : (
          <div style={{
            width: '100%',
            height: '100%',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: isDark ? 'rgba(255,255,255,0.2)' : 'rgba(0,0,0,0.15)',
            fontSize: '14px',
            fontFamily: '-apple-system, sans-serif',
          }}>
            Loading figure...
          </div>
        )}
      </div>
    </HTMLContainer>
  )
}
