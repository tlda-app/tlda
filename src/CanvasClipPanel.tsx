/**
 * CanvasClipPanel — fork-viewport panel that shows a clipped region of the
 * main canvas. Used by AnnotationViewer, ScreenshotCapture, FleetHUD and
 * FleetDocViewShape.
 *
 * Uses the tldraw fork's multi-viewport API:
 * - Registers a named viewport with the main editor
 * - Renders shapes visible to that viewport via getRenderingShapes({ viewportId })
 * - Independent camera without duplicating the store
 *
 * This replaces the old copy-store approach (separate editor + bidirectional sync).
 */
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { beginMarkdownFenceDrag, markdownFenceWheelX, scrollMarkdownFenceInFrame, targetInFrame } from '../shared/markdown-fence-wheel.mjs'
import { ProjectContext } from './PanelContext'
import { filedSourcePath, htmlSourceClick } from './htmlSourceClick'
import { TldrawViewport, Vec, stopEventPropagation, useValue } from 'tldraw'
import type { Editor, TLShape, TLViewportId } from 'tldraw'
import {
  canvasClipSurfaceCamera,
  createCanvasClipPanelPlan,
  getOptionalCanvasClipViewport,
  sameCanvasClipCamera,
  setCanvasClipSurfaceCamera,
  type CanvasClipWMSurface,
} from './wm/canvas-clip-panel'
import {
  cameraToCoordinateTransform,
  ensureViewLayer,
  registerViewportLayer,
  removeLayers,
  unregisterViewportLayer,
  viewportCoordinateLayerId,
  viewportFrameLayerId,
} from './wm/editor-wm'
import { VisibilityViewportProvider } from './shapes/useIsInViewport'
import { createSoftAxisGains } from './softAxisGains'
import { canvasClipPanCamera, canvasClipWheelCamera, canvasClipWheelViewportHost, isCanvasClipWheelMessage } from './canvas-clip-wheel'
import { createCanvasClipShapePredicate } from './canvas-clip-shape-predicate'
import { attachCanvasClipInput } from './canvas-clip-input'
import './CanvasClipPanel.css'

const DEFAULT_WIDTH = 600
const DEFAULT_MAX_HEIGHT_FRACTION = 0.4
const MIN_VISIBLE_LINES = 5
const LINE_HEIGHT_ESTIMATE = 14 // ~12pt in PDF coordinates

const wmSurfaceRegistry = new Map<string, {
  surface: CanvasClipWMSurface
  setCamera: (camera: { x: number; y: number; z: number }) => void
  syncViewportCamera: (camera: { x: number; y: number; z: number }) => void
  syncCoordinateCamera: (camera: { x: number; y: number; z: number }) => void
}>()

function applyViewportCameraToDom(canvas: HTMLDivElement | null, camera: { x: number; y: number; z: number }) {
  const htmlLayer = canvas?.querySelector<HTMLElement>('.tl-html-layer.tl-shapes')
  if (!htmlLayer) return
  htmlLayer.style.transform = `scale(${camera.z}) translate(${camera.x}px,${camera.y}px)`
}

function isEditableWheelTarget(target: Element) {
  return !!target.closest('input, textarea, select, button, a, [contenteditable="true"], [role="button"]')
}

function dispatchMainCanvasWheel(mainEditor: Editor, e: Pick<WheelEvent,
  'deltaX' | 'deltaY' | 'clientX' | 'clientY' | 'shiftKey' | 'altKey' | 'ctrlKey' | 'metaKey'>) {
  mainEditor.focus({ focusContainer: false })
  mainEditor.dispatch({
    type: 'wheel',
    name: 'wheel',
    delta: new Vec(-e.deltaX, -e.deltaY, 0),
    point: new Vec(e.clientX, e.clientY),
    shiftKey: e.shiftKey,
    altKey: e.altKey,
    ctrlKey: e.metaKey || e.ctrlKey,
    metaKey: e.metaKey,
    accelKey: e.metaKey || e.ctrlKey,
  })
}

export function syncCanvasClipPanelViewportCamera(
  viewportId: string,
  camera: { x: number; y: number; z: number },
): boolean {
  const registered = wmSurfaceRegistry.get(viewportId)
  if (!registered) return false
  registered.syncViewportCamera(camera)
  return true
}

export interface ClipBounds {
  x: number
  y: number
  w: number
  h: number
}

interface CanvasClipPanelProps {
  mainEditor: Editor
  bounds: ClipBounds | null
  panelWidth?: number
  maxHeightFraction?: number
  className?: string
  lockCamera?: boolean
  initialTool?: string
  onEditorMount?: (editor: Editor | null) => void
  emphasizeShapeIds?: string[]
  readOnly?: boolean
  liveEdit?: boolean
  wmSurface?: CanvasClipWMSurface
  fullViewport?: boolean
  disableCulling?: boolean
  fullDetail?: boolean
  shapePredicate?: (shape: TLShape) => boolean
  customGestureActiveRef?: { current: boolean }
  requestedShapeIds?: string[]
  requestedShapeTypes?: string[]
  interactionMode?: 'preview' | 'pinned'
  unboundedPanning?: boolean
  /** Damp off-axis pan and wheel motion with the app's soft directional lock. */
  softAxisLock?: boolean
  fitBounds?: boolean
  /**
   * Whether wheel and touch input over this panel's content should drive
   * ITS OWN camera pan/zoom, via the same native (non-React-synthetic)
   * listeners readOnly preview panels already use. Defaults to `readOnly` —
   * every existing caller is unaffected. `readOnly` also gates unrelated
   * concerns (shape filtering, iframe wheel ownership, message-channel
   * zoom), so a caller that wants pan/zoom input routed here without being
   * `readOnly` for those other purposes can set this explicitly.
   */
  panInteraction?: boolean
  /** Current-document views share the main navigation camera. */
  wheelToMain?: boolean
  /** External viewport ID (generated by parent). If not provided, generates one internally. */
  viewportId?: string
  /**
   * Report this panel's effective camera outward, whenever it changes.
   *
   * A layer composited over the panel has to be registered with the panel's own
   * camera, not the main editor's: the panel is a viewport with its own camera
   * over a shared store, so the two differ, and a layer using the wrong one
   * draws in the wrong place. `children` render outside the camera-transformed
   * box, so a child cannot read it from the DOM either.
   *
   * Read-only: this reports, it never sets. Nothing about the panel's behavior
   * changes when it is absent.
   */
  onCamera?: (camera: { x: number; y: number; z: number }) => void
  cameraOverride?: { x: number; y: number; z: number } | null
  /**
   * A layer composited over this panel's canvas, inside the canvas box.
   *
   * Distinct from `children`, which render as a sibling of the canvas and so do
   * not line up with it. `.clip-panel-canvas` is already `position: relative`,
   * so an `inset: 0` layer placed here covers exactly the region the panel
   * draws — which is what a layer annotating this panel's content needs, and
   * why this is not just `children`.
   */
  canvasOverlay?: React.ReactNode
  children?: React.ReactNode
}

/**
 * Where a clip panel's frame sits on the page. Every coordinate conversion in
 * its viewport reads this (refreshViewportFrame), so it runs on pointer moves,
 * guides and interaction frames. A full-viewport panel (the HUD) is at the
 * origin by definition: reading its rect returned a number nobody used and
 * forced a layout whenever the page was dirty, which made this a top-5
 * main-thread hot spot in Skip's browser profiles (Dec 2: 19 s of long tasks,
 * led 259).
 */
export function clipPanelFrame(panel: Element | null | undefined, fullViewport: boolean) {
  if (fullViewport) return { x: 0, y: 0, scale: 1 }
  const rect = panel?.getBoundingClientRect()
  return { x: rect?.left ?? 0, y: rect?.top ?? 0, scale: 1 }
}

export function CanvasClipPanel({
  mainEditor,
  bounds,
  panelWidth = DEFAULT_WIDTH,
  maxHeightFraction = DEFAULT_MAX_HEIGHT_FRACTION,
  className,
  lockCamera = false,
  wmSurface,
  fullViewport = false,
  disableCulling = false,
  fullDetail = false,
  readOnly = false,
  onEditorMount,
  requestedShapeIds,
  interactionMode = 'preview',
  unboundedPanning = false,
  softAxisLock = false,
  fitBounds = false,
  panInteraction,
  wheelToMain = false,
  shapePredicate: hostShapePredicate,
  viewportId: externalViewportId,
  onCamera,
  cameraOverride,
  canvasOverlay,
  children,
}: CanvasClipPanelProps) {
  const panelRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLDivElement>(null)
  const generatedViewportId = useMemo(() => `clip-panel-${Math.random().toString(36).slice(2, 9)}`, [])
  const viewportId = externalViewportId ?? generatedViewportId
  const readOnlyInteraction = readOnly && interactionMode === 'preview'
  const panInteractionEnabled = panInteraction ?? readOnly
  const readOnlyCameraInteraction = panInteractionEnabled && (interactionMode === 'preview' || interactionMode === 'pinned')
  const cameraOptions = mainEditor.getCameraOptions()

  useEffect(() => {
    const shouldRouteWheel = (fullViewport && lockCamera) || readOnlyInteraction
    if (!shouldRouteWheel) return
    const panel = panelRef.current
    if (!panel) return

    const onWheelCapture = (e: WheelEvent) => {
      const target = e.target instanceof Element ? e.target : null
      if (!target || e.ctrlKey || e.metaKey) return

      const chat = target.closest('.fleet-chat-shape') as HTMLElement | null
      if (chat) {
        const log = target.closest('.fleet-chat-log') as HTMLElement | null
        if (!log) {
          if (Math.abs(e.deltaX) > Math.abs(e.deltaY) && !isEditableWheelTarget(target)) {
            e.preventDefault()
            e.stopPropagation()
            e.stopImmediatePropagation()
            dispatchMainCanvasWheel(mainEditor, e)
          }
          return
        }
        if (log.scrollHeight <= log.clientHeight) return
        e.preventDefault()
        e.stopPropagation()
        e.stopImmediatePropagation()
        log.scrollTop += e.deltaY
        // AnchoredChatList's own onWheel never sees this: we're an ancestor
        // capture listener and stopImmediatePropagation keeps the same wheel
        // from also panning/zooming the HUD camera. Tell it directly so this
        // still counts as real wheel input instead of an untraceable scrollTop
        // write — `fleet-user-scroll` used to be that signal and nothing has
        // ever listened for it.
        ;(log as HTMLElement & { __tldaNoteWheelIntent?: (deltaY: number, deltaMode: number, deltaX?: number) => void }).__tldaNoteWheelIntent?.(e.deltaY, e.deltaMode, e.deltaX)
        return
      }

      const docview = target.closest('.fleet-docview') as HTMLElement | null
      if (docview) {
        if (docview.dataset.documentView === 'true') {
          e.preventDefault()
          e.stopPropagation()
          e.stopImmediatePropagation()
          dispatchMainCanvasWheel(mainEditor, e)
          return
        }
        const viewportHost = canvasClipWheelViewportHost(target, docview)
        const nestedViewportId = viewportHost?.dataset.viewportId as TLViewportId | undefined
        if (!nestedViewportId) return
        const registered = getOptionalCanvasClipViewport(mainEditor, nestedViewportId)
        if (!registered) return
        e.preventDefault()
        e.stopPropagation()
        e.stopImmediatePropagation()
        const nextCamera = canvasClipWheelCamera(registered.camera, e.deltaX, e.deltaY, null, docview.clientWidth || 1, docview.clientHeight || 1, {
          zoom: e.ctrlKey || e.metaKey,
          unboundedPan: true,
          cameraOptions,
        })
        const nestedSurface = wmSurfaceRegistry.get(nestedViewportId)
        if (nestedSurface) nestedSurface.setCamera(nextCamera)
      }
    }

    panel.addEventListener('wheel', onWheelCapture, { capture: true, passive: false })
    return () => panel.removeEventListener('wheel', onWheelCapture, { capture: true })
  }, [cameraOptions, fullViewport, lockCamera, mainEditor, readOnlyInteraction])

  useEffect(() => {
    if (!wmSurface) return
    const coordinateLayerId = viewportCoordinateLayerId(viewportId as TLViewportId)
    const syncCoordinateCamera = (camera: { x: number; y: number; z: number }) => {
      if (wmSurface.wm.hasLayer(coordinateLayerId)) {
        wmSurface.wm.setTransform(coordinateLayerId, cameraToCoordinateTransform(camera))
      }
    }
    const syncViewportCamera = (camera: { x: number; y: number; z: number }) => {
      syncCoordinateCamera(camera)
      const viewport = getOptionalCanvasClipViewport(mainEditor, viewportId as TLViewportId)
      if (viewport?.screenBounds) {
        mainEditor.updateViewport(viewportId as TLViewportId, { camera })
      }
      // The direct DOM write is the fast path from 87c5279ff: HUD pans stay off
      // FleetHUD's render path and the visible panels move immediately. Keep it,
      // but also publish the same camera into TldrawViewport's React prop below
      // so CanvasOverlays draws selection handles from the same frame.
      applyViewportCameraToDom(canvasRef.current, camera)
      setSyncedCamera(prev => sameCanvasClipCamera(prev, camera) ? prev : camera)
    }
    const setCamera = (camera: { x: number; y: number; z: number }) => {
      setCanvasClipSurfaceCamera(wmSurface, camera)
      syncViewportCamera(canvasClipSurfaceCamera(wmSurface, fullViewport))
    }
    wmSurfaceRegistry.set(viewportId, { surface: wmSurface, setCamera, syncViewportCamera, syncCoordinateCamera })
    return () => {
      const registered = wmSurfaceRegistry.get(viewportId)
      if (registered?.surface === wmSurface) wmSurfaceRegistry.delete(viewportId)
    }
  }, [mainEditor, viewportId, wmSurface, fullViewport])

  // Expose the main editor to consumers via onEditorMount.
  // With the fork viewport there is no separate overlay editor — consumers
  // use the main editor + viewportId for viewport-specific queries.
  useEffect(() => {
    onEditorMount?.(mainEditor ?? null)
    return () => { onEditorMount?.(null) }
  }, [mainEditor, onEditorMount])

  // Compute camera from bounds or use WM surface. Deduplicate by value: when
  // FleetHUD re-renders (e.g. on fleetBounds recalc) the source produces a new
  // camera object with the same x/y/z. Without dedup, TldrawViewport receives a
  // new camera prop reference, re-registers the viewport, and useIsInViewport's
  // useValue recomputes — which can briefly flip isInViewport false, unmounting
  // FleetChatInner/FleetAgentsInner (the remount bug, 2026-06-22, commit 4842613d).
  const stableCameraRef = useRef<{ x: number; y: number; z: number } | null>(null)
  const [syncedCamera, setSyncedCamera] = useState<{ x: number; y: number; z: number } | null>(null)
  const [interactiveCamera, setInteractiveCamera] = useState<{ x: number; y: number; z: number } | null>(null)
  const plannedCamera = (() => {
    const next = (() => {
      if (wmSurface) return canvasClipSurfaceCamera(wmSurface, fullViewport)
      if (!bounds) return { x: 0, y: 0, z: 1 }
      const plan = createCanvasClipPanelPlan({
        bounds, panelWidth, viewportHeight: window.innerHeight,
        maxHeightFraction, lockCamera,
        minVisibleLines: MIN_VISIBLE_LINES, lineHeightEstimate: LINE_HEIGHT_ESTIMATE,
      })
      if (!fitBounds) return plan.camera
      const z = Math.min(panelWidth / bounds.w, plan.viewportHeight / bounds.h)
      return {
        x: panelWidth / (2 * z) - (bounds.x + bounds.w / 2),
        y: plan.viewportHeight / (2 * z) - (bounds.y + bounds.h / 2),
        z,
      }
    })()
    const prev = stableCameraRef.current
    if (prev && prev.x === next.x && prev.y === next.y && prev.z === next.z) return prev
    stableCameraRef.current = next
    return next
  })()
  const camera = interactiveCamera ?? cameraOverride ?? syncedCamera ?? plannedCamera
  const softAxisRef = useRef(createSoftAxisGains())
  const softAxisLockRef = useRef(softAxisLock)
  softAxisLockRef.current = softAxisLock
  const axisDeltas = (dx: number, dy: number) => {
    if (!softAxisLockRef.current) return { dx, dy }
    const { gx, gy } = softAxisRef.current.gains(dx, dy)
    return { dx: dx * gx, dy: dy * gy }
  }
  useEffect(() => {
    const element = canvasRef.current?.querySelector<HTMLElement>('.tl-viewport')
    if (!element) return
    return attachCanvasClipInput(mainEditor, viewportId as TLViewportId, element, camera)
  }, [mainEditor, viewportId, camera])
  const drawingToolOut = useValue('clip-panel-drawing-tool', () => {
    const tool = mainEditor.getCurrentToolId()
    return tool !== 'select' && tool !== 'hand'
  }, [mainEditor])
  // Where a pan or wheel starts from before the reader has moved this panel:
  // the camera on screen, not the planned one. Starting from the plan threw
  // away a caller's camera (a card opened at a line) and the first scroll
  // jumped to the top of the document.
  const restingCameraRef = useRef(plannedCamera)
  restingCameraRef.current = cameraOverride ?? syncedCamera ?? plannedCamera

  useEffect(() => {
    applyViewportCameraToDom(canvasRef.current, camera)
  }, [camera.x, camera.y, camera.z])

  // Hand the effective camera to whoever composites a layer over this panel.
  // Keyed on the three numbers rather than the object, because `plannedCamera`
  // is recomputed each render and a new reference with the same values would
  // otherwise re-notify on every render.
  useEffect(() => {
    onCamera?.(camera)
  }, [onCamera, camera.x, camera.y, camera.z])

  useEffect(() => {
    setInteractiveCamera(null)
    setSyncedCamera(null)
  }, [plannedCamera])

  useEffect(() => {
    setInteractiveCamera(null)
  }, [cameraOverride?.x, cameraOverride?.y, cameraOverride?.z])

  useEffect(() => {
    if (!wmSurface) return
    const frameLayerId = viewportFrameLayerId(viewportId as TLViewportId)
    const coordinateLayerId = viewportCoordinateLayerId(viewportId as TLViewportId)
    const readFrame = () => clipPanelFrame(panelRef.current, fullViewport)
    ensureViewLayer(wmSurface.wm, frameLayerId, {
      parent: wmSurface.wm.rootLayerId,
      policy: { x: 'pin', y: 'pin', zoom: 'lock' },
      transform: readFrame(),
    })
    ensureViewLayer(wmSurface.wm, coordinateLayerId, {
      parent: frameLayerId,
      policy: { x: 'pin', y: 'pin', zoom: 'lock' },
      transform: cameraToCoordinateTransform(camera),
      camera: { x: 0, y: 0, z: 1 },
    })
    const registration = {
      viewportId: viewportId as TLViewportId,
      wm: wmSurface.wm,
      frameLayerId,
      coordinateLayerId,
      surfaceLayerId: wmSurface.layerId,
      readFrame,
    }
    registerViewportLayer(mainEditor, registration)
    return () => {
      unregisterViewportLayer(mainEditor, viewportId as TLViewportId, registration)
      removeLayers(wmSurface.wm, [coordinateLayerId, frameLayerId])
    }
  }, [mainEditor, wmSurface, viewportId, fullViewport, camera.x, camera.y, camera.z])

  // Panel height: at least 5 lines, at most maxHeightFraction of viewport
  const canvasHeight = useMemo(() => {
    if (!bounds) return 100
    const zoom = panelWidth / bounds.w
    const contentH = bounds.h * zoom
    const minH = MIN_VISIBLE_LINES * LINE_HEIGHT_ESTIMATE * zoom
    return Math.max(minH, Math.min(contentH, window.innerHeight * maxHeightFraction))
  }, [bounds, panelWidth, maxHeightFraction])

  // The same document can have several mounted iframes. Only the one in
  // this viewport is under the reader's finger or wheel.
  const markdownShapeId = requestedShapeIds?.length === 1 ? requestedShapeIds[0] : null
  const isMarkdownClip = !!markdownShapeId && !!mainEditor.getShape(markdownShapeId as TLShape['id'])?.meta?.temporaryMarkdownColumn
  const projectName = useContext(ProjectContext)?.projectName
  const hasCover = !!bounds && panInteractionEnabled && !fullViewport
  useEffect(() => {
    const panel = panelRef.current
    if (!hasCover || !panel || !projectName || !markdownShapeId || interactionMode !== 'pinned') return
    const cover = panel.querySelector('.clip-panel-wheel-capture')
    if (!cover) return
    // An enclosing viewer can stop pointer events in capture. Observe the press
    // without taking it from the pan handler. Open only on a completed click.
    let press: PointerEvent | null = null
    const cancel = () => {
      press = null
      document.removeEventListener('pointermove', move, true)
      document.removeEventListener('pointercancel', cancel, true)
    }
    const move = (e: PointerEvent) => {
      if (press && e.pointerId === press.pointerId && (!e.buttons ||
        (e.clientX - press.clientX) ** 2 + (e.clientY - press.clientY) ** 2 > mainEditor.options.dragDistanceSquared)) cancel()
    }
    const down = (e: PointerEvent) => {
      if (press) cancel()
      if (e.target !== cover || e.pointerType !== 'mouse' || e.button !== 0 || !(e.ctrlKey || e.metaKey) || e.altKey ||
        mainEditor.getCurrentToolId() !== 'select' || document.body.classList.contains('tlda-pan-mode')) return
      press = e
      document.addEventListener('pointermove', move, true)
      document.addEventListener('pointercancel', cancel, true)
    }
    const click = (e: MouseEvent) => {
      if (!press) return
      const moved = (e.clientX - press.clientX) ** 2 + (e.clientY - press.clientY) ** 2 > mainEditor.options.dragDistanceSquared
      cancel()
      if (moved || (e.target !== cover && e.target !== panel) || !(e.metaKey || e.ctrlKey) || e.altKey ||
        document.elementFromPoint(e.clientX, e.clientY) !== cover) return
      const shape = mainEditor.getShape(markdownShapeId as TLShape['id'])
      if (!shape || String(shape.type) !== 'html-page') return
      const frame = Array.from(panel.querySelectorAll('iframe')).find(f => f.style.visibility !== 'hidden'
        && f.closest('[data-shape-id]')?.getAttribute('data-shape-id') === markdownShapeId)
      const doc = frame?.contentDocument
      if (!doc) return
      const source = filedSourcePath({ props: shape.props as { url?: string; source?: string }, meta: shape.meta },
        projectName, new URL(doc.URL), !!panel.closest('.doc-card-content'))
      if (source) htmlSourceClick(doc, projectName, source, document)(e, targetInFrame(frame, e))
    }
    document.addEventListener('pointerdown', down, true)
    panel.addEventListener('click', click, true)
    return () => {
      document.removeEventListener('pointerdown', down, true)
      cancel()
      panel.removeEventListener('click', click, true)
    }
  }, [hasCover, mainEditor, markdownShapeId, projectName, interactionMode])
  const dragFence = useRef<ReturnType<typeof beginMarkdownFenceDrag>>(null)
  const markdownFrame = useCallback(() => {
    if (!isMarkdownClip || !markdownShapeId) return null
    const frame = canvasRef.current?.querySelector<HTMLIFrameElement>(`[data-shape-id="${CSS.escape(markdownShapeId)}"] iframe`)
    return frame?.contentDocument?.body?.hasAttribute('data-tlda-markdown') ? frame : null
  }, [isMarkdownClip, markdownShapeId])

  useEffect(() => {
    if (!readOnlyCameraInteraction || !bounds) return
    const panel = panelRef.current
    if (!panel) return
    const active = new Map<number, { x: number; y: number }>()
    let lastCenter: { x: number; y: number } | null = null

    const center = () => {
      const points = [...active.values()]
      if (points.length === 0) return null
      return {
        x: points.reduce((sum, p) => sum + p.x, 0) / points.length,
        y: points.reduce((sum, p) => sum + p.y, 0) / points.length,
      }
    }
    // Pan only for input that means "move the view". A finger always pans. The
    // pen never does: a stroke with a drawing tool out has to reach the canvas
    // through this panel (draw-through). The mouse pans with the select or hand
    // tool, or while pan mode is on, and otherwise draws like the pen. This
    // used to take every press regardless of tool, so a pen stroke in a pinned
    // viewer moved the view instead of marking the document.
    const shouldHandle = (e: PointerEvent) => {
      if (!(e.target instanceof Element) || isEditableWheelTarget(e.target)) return false
      if (e.pointerType === 'touch') return true
      if (e.pointerType === 'pen') return false
      if (e.pointerType !== 'mouse' || e.button !== 0) return false
      if (document.body.classList.contains('tlda-pan-mode')) return true
      const tool = mainEditor.getCurrentToolId()
      return tool === 'select' || tool === 'hand'
    }

    const onPointerDown = (e: PointerEvent) => {
      if (!shouldHandle(e)) return
      active.set(e.pointerId, { x: e.clientX, y: e.clientY })
      lastCenter = center()
      dragFence.current = e.pointerType === 'touch' && e.isPrimary && active.size === 1 && !wheelToMain
        ? beginMarkdownFenceDrag(markdownFrame(), e) : null
      try { panel.setPointerCapture(e.pointerId) } catch {
        // Pointer capture can fail for synthetic/cancelled touches; panel listeners still pan without it.
      }
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
    }
    const onPointerMove = (e: PointerEvent) => {
      // Bounds may settle and rebind these listeners while a finger is down.
      // Keep its fence until release, cancellation, or another contact.
      if (e.pointerType === 'touch' && e.isPrimary && dragFence.current?.(e)) {
        active.set(e.pointerId, { x: e.clientX, y: e.clientY })
        lastCenter = center()
        e.preventDefault()
        e.stopImmediatePropagation()
        return
      }
      if (!active.has(e.pointerId)) return
      active.set(e.pointerId, { x: e.clientX, y: e.clientY })
      const nextCenter = center()
      if (!lastCenter || !nextCenter) {
        lastCenter = nextCenter
        return
      }
      const dx = nextCenter.x - lastCenter.x
      const dy = nextCenter.y - lastCenter.y
      lastCenter = nextCenter
      const soft = axisDeltas(dx, dy)
      setInteractiveCamera(prev => {
        const base = prev ?? restingCameraRef.current
        return canvasClipPanCamera(base, -soft.dx, -soft.dy, bounds, panelWidth, canvasHeight, {
          unboundedPan: unboundedPanning,
          cameraOptions,
        })
      })
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
    }
    const onPointerUp = (e: PointerEvent) => {
      dragFence.current = null
      if (!active.has(e.pointerId)) return
      active.delete(e.pointerId)
      lastCenter = center()
      try { panel.releasePointerCapture(e.pointerId) } catch {
        // Release can fail after browser-cancelled touches; there is no retained capture to clean up.
      }
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
    }
    panel.addEventListener('pointerdown', onPointerDown, { capture: true })
    panel.addEventListener('pointermove', onPointerMove, { capture: true })
    panel.addEventListener('pointerup', onPointerUp, { capture: true })
    panel.addEventListener('pointercancel', onPointerUp, { capture: true })
    return () => {
      panel.removeEventListener('pointerdown', onPointerDown, { capture: true })
      panel.removeEventListener('pointermove', onPointerMove, { capture: true })
      panel.removeEventListener('pointerup', onPointerUp, { capture: true })
      panel.removeEventListener('pointercancel', onPointerUp, { capture: true })
    }
  }, [bounds, cameraOptions, canvasHeight, mainEditor, markdownFrame, panelWidth, plannedCamera, readOnlyCameraInteraction, unboundedPanning, wheelToMain])

  const handleReadOnlyWheelCapture = useCallback((e: WheelEvent) => {
    if (!readOnlyCameraInteraction || !bounds) return
    e.preventDefault()
    e.stopPropagation()
    if (wheelToMain) {
      dispatchMainCanvasWheel(mainEditor, e)
      return
    }
    const zoom = e.ctrlKey || e.metaKey
    let dx = e.deltaX
    const sideways = markdownFenceWheelX(e)
    if (sideways && scrollMarkdownFenceInFrame(markdownFrame(), e, sideways)) {
      if (e.shiftKey || !e.deltaY) return
      dx = 0
    }
    const soft = zoom ? { dx, dy: e.deltaY } : axisDeltas(dx, e.deltaY)
    setInteractiveCamera(prev => {
      const base = prev ?? restingCameraRef.current
      return canvasClipWheelCamera(base, soft.dx, soft.dy, bounds, panelWidth, canvasHeight, {
        zoom: e.ctrlKey || e.metaKey,
        unboundedPan: unboundedPanning,
        cameraOptions,
        screenPoint: {
          x: e.clientX - (panelRef.current?.getBoundingClientRect().left ?? 0),
          y: e.clientY - (panelRef.current?.getBoundingClientRect().top ?? 0),
        },
      })
    })
  }, [bounds, cameraOptions, canvasHeight, mainEditor, markdownFrame, panelWidth, plannedCamera, readOnlyCameraInteraction, unboundedPanning, wheelToMain])

  useEffect(() => {
    const panel = panelRef.current
    if (!panel || !readOnlyCameraInteraction || !bounds) return
    panel.addEventListener('wheel', handleReadOnlyWheelCapture, { capture: true, passive: false })
    return () => panel.removeEventListener('wheel', handleReadOnlyWheelCapture, { capture: true })
  }, [bounds, handleReadOnlyWheelCapture, readOnlyCameraInteraction])

  const requestedShapeIdsKey = useMemo(
    () => (requestedShapeIds || []).join('\0'),
    [requestedShapeIds],
  )

  useEffect(() => {
    if (!readOnly || (!wheelToMain && !requestedShapeIds?.length)) return
    const ids = new Set(requestedShapeIds)
    const onMessage = (e: MessageEvent) => {
      // A current-document view renders all document shapes, rather than one
      // requested shape. Only an iframe inside this panel may send wheel input.
      const frame = wheelToMain ? Array.from(canvasRef.current?.querySelectorAll('iframe') || [])
        .find(iframe => iframe.contentWindow === e.source) : undefined
      const frameShapeId = frame?.closest('[data-shape-id]')?.getAttribute('data-shape-id')
      if (wheelToMain && !frameShapeId) return
      if (!isCanvasClipWheelMessage(e.data, viewportId, wheelToMain ? new Set([frameShapeId!]) : ids)) return
      const deltaX = Number(e.data.deltaX || 0)
      const deltaY = Number(e.data.deltaY || 0)
      if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)) return
      if (wheelToMain && frame) {
        const x = Number(e.data.clientX), y = Number(e.data.clientY)
        if (!Number.isFinite(x) || !Number.isFinite(y)) return
        const rect = frame.getBoundingClientRect()
        const scale = frame.offsetWidth > 0 ? rect.width / frame.offsetWidth : 1
        dispatchMainCanvasWheel(mainEditor, {
          deltaX, deltaY, clientX: rect.left + x * scale, clientY: rect.top + y * scale,
          ctrlKey: !!e.data.ctrlKey, metaKey: !!e.data.metaKey, shiftKey: false, altKey: false,
        })
        return
      }
      const zoom = !!e.data.ctrlKey || !!e.data.metaKey
      const soft = zoom ? { dx: deltaX, dy: deltaY } : axisDeltas(deltaX, deltaY)
      setInteractiveCamera(prev => {
        const base = prev ?? restingCameraRef.current
        return canvasClipWheelCamera(base, soft.dx, soft.dy, bounds, panelWidth, canvasHeight, {
          zoom: !!e.data.ctrlKey || !!e.data.metaKey,
          unboundedPan: unboundedPanning,
          cameraOptions,
        })
      })
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [bounds, cameraOptions, canvasHeight, mainEditor, panelWidth, plannedCamera, readOnly, requestedShapeIdsKey, unboundedPanning, viewportId, wheelToMain])

  useEffect(() => {
    if (!readOnly) return
    const canvas = canvasRef.current
    if (!canvas) return
    let raf = 0
    const postOwner = (owner: 'clip' | 'page') => {
      const iframes = canvas.querySelectorAll('iframe')
      for (const iframe of iframes) {
        iframe.contentWindow?.postMessage({
          type: 'tlda-wheel-owner',
          owner,
          viewportId,
        }, '*')
      }
    }
    const scheduleClipOwner = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => postOwner('clip'))
    }
    const onLoad = (event: Event) => {
      if (event.target instanceof HTMLIFrameElement) scheduleClipOwner()
    }
    const observer = new MutationObserver(scheduleClipOwner)
    canvas.addEventListener('load', onLoad, true)
    observer.observe(canvas, { childList: true, subtree: true })
    scheduleClipOwner()
    return () => {
      cancelAnimationFrame(raf)
      observer.disconnect()
      canvas.removeEventListener('load', onLoad, true)
      postOwner('page')
    }
  }, [readOnly, viewportId, requestedShapeIdsKey])

  // Shape predicate: filter shapes based on mode
  const shapePredicate = useMemo(() => {
    return createCanvasClipShapePredicate<TLShape>({
      lockCamera,
      readOnly,
      hostShapePredicate,
    })
  }, [hostShapePredicate, lockCamera, readOnly])

  if (!bounds && !wmSurface) return null

  const viewportEl = (
    <VisibilityViewportProvider viewportId={viewportId} keepMounted={disableCulling} fullDetail={fullDetail}>
      <TldrawViewport
        id={viewportId}
        camera={camera}
        className={className}
        disableCulling={disableCulling}
        shapePredicate={shapePredicate}
        onCameraChange={lockCamera ? undefined : (newCam) => {
          setInteractiveCamera(prev => sameCanvasClipCamera(prev, newCam) ? prev : newCam)
        }}
      />
    </VisibilityViewportProvider>
  )

  if (fullViewport) {
    return (
      <div
        ref={panelRef}
        className={`clip-panel clip-panel-fullvp ${className || ''}`}
        data-viewport-id={viewportId}
        data-wm-surface-id={wmSurface?.surfaceId}
        data-wm-layer-id={wmSurface?.layerId}
        style={{
          position: 'fixed',
          inset: 0,
          width: '100vw',
          height: '100vh',
          pointerEvents: 'none',
          background: 'transparent',
          boxShadow: 'none',
          borderRadius: 0,
          overflow: 'visible',
        }}
      >
        {children}
        <div
          ref={canvasRef}
          className="clip-panel-canvas clip-panel-canvas-fullvp"
          style={{
            height: '100vh',
            width: '100vw',
            background: 'transparent',
            overflow: 'visible',
            clipPath: 'none',
          }}
        >
          {viewportEl}
          {canvasOverlay}
        </div>
      </div>
    )
  }

  return (
    <div
      ref={panelRef}
      className={`clip-panel ${className || ''}`}
      data-viewport-id={viewportId}
      data-wm-surface-id={wmSurface?.surfaceId}
      data-wm-layer-id={wmSurface?.layerId}
      style={{ width: panelWidth }}
      onPointerDown={stopEventPropagation}
    >
      {children}
      <div
        ref={canvasRef}
        className="clip-panel-canvas"
        style={{ height: canvasHeight, overflow: 'hidden', position: 'relative' }}
      >
        {viewportEl}
        {canvasOverlay}
        {panInteractionEnabled && bounds && (
          <div
            className="clip-panel-wheel-capture"
            aria-hidden="true"
            style={{
              position: 'absolute',
              inset: 0,
              zIndex: 10,
              // Over the content, this layer took every press, so a stroke
              // with a drawing tool out never reached the canvas under it and
              // draw-through drew nothing. It catches input only while the tool
              // is one that moves the view.
              pointerEvents: drawingToolOut ? 'none' : 'auto',
              // The clip handles one finger. Let the browser retain pinch
              // zoom without cancelling a fence drag halfway through.
              touchAction: !wheelToMain && isMarkdownClip ? 'pinch-zoom' : undefined,
              background: 'transparent',
            }}
          />
        )}
      </div>
    </div>
  )
}
