/**
 * AnnotationViewer — hover/pinnable canvas viewer for annotation ref-chips.
 *
 * States:
 * 1. Hovering — preview shown, dismiss on mouseleave
 * 2. Pinned — faint forward arrow (top-left) + × (top-right) overlaid
 * 3. Navigated — back arrow replaces forward, × stays
 *
 * Rendered in bottomPanelsContent.
 * Triggered by custom DOM events from FleetChatShape ref-chip hover.
 */
import { useEffect, useState, useCallback, useRef, useMemo } from 'react'
import { stopEventPropagation, useValue, type Editor, type TLShapeId } from 'tldraw'
import { CanvasClipPanel, type ClipBounds } from '../CanvasClipPanel'
import { isDocumentClipContentShape } from '../canvas-clip-shape-predicate'
import { SlideIframePreview } from './SlideIframePreview'
import type {
  AnnotationViewerDeckPlace,
  AnnotationViewerSlideFrame,
  AnnotationViewerSurfaceKind,
  AnnotationViewerSurfacePayload,
} from '../wm/annotation-viewer-surface'
import type {
  ManagedSurfaceHitPolicy,
  ManagedSurfaceOwner,
  ManagedSurfacePlacement,
  ManagedSurfaceRequest,
} from '../wm/managed-surfaces'
import { requestManagedSurface } from '../wm/managed-surfaces'
import { dispatchManagedAnnotationViewerHide } from '../wm/annotation-viewer-surface'
import { sendCanvasPageShapesToBack } from '../shapes/document-pages'
import { suppressFleetHudCameraTracking } from '../wm/fleet-hud-state'
import { recordPlaceDeparture } from '../placeStack'
import {
  activateSpatialDocument,
  currentSpatialDocument,
  recordSpatialTraversalToShape,
  spatialWorldDocuments,
} from '../spatialDocumentWorld'
import { annotationViewerCanvasOwnsEvent } from './annotation-viewer-event-ownership'
import { getReadabilityProfile } from '../readabilityProfile'
import { subscribePref } from '../preferences'
import { goToDeckPlace } from '../sourceSlideHover'
import { openAnnotationFrame } from '../shapes/fleet-chat-markdown-open'
import { getHudEditor } from '../wm/editor-host-bridge'
import './AnnotationViewer.css'

type ViewerState = 'hovering' | 'pinned' | 'navigated'

/** The text field under a point, beneath whatever annotation viewer covers it. */
function textFieldBeneath(x: number, y: number): HTMLElement | null {
  const under = document.elementsFromPoint(x, y).find(el => !el.closest('.annotation-viewer'))
  const field = under?.closest('textarea, input, [contenteditable="true"], [contenteditable=""]') as HTMLElement | null
  if (!field || (field instanceof HTMLInputElement && ['button', 'checkbox', 'radio', 'submit', 'range', 'file', 'image', 'reset', 'color'].includes(field.type))) return null
  return field
}

const RETURN_HUD_RIGHT = 'calc(10px + env(safe-area-inset-right))'
const RETURN_HUD_MARGIN = 10
const RETURN_HUD_SIZE = 72

interface AnnotationViewerProps {
  mainEditor: Editor
}

interface ViewerData {
  managedRequest: ManagedSurfaceRequest<AnnotationViewerSurfacePayload, AnnotationViewerSurfaceKind, ManagedSurfaceOwner, 'session'>
  bounds: ClipBounds
  shapeIds?: string[]
  label?: string
  color?: string
  chipRect?: { left: number; top: number; right: number; bottom: number; width: number; height: number }
  managedSurfaceId?: string
  managedLayerId?: string
  managedPlacement?: ManagedSurfacePlacement
  managedHitPolicy: ManagedSurfaceHitPolicy
  managedCleanup?: unknown
  useFullBounds?: boolean
  pinned?: boolean
  bulletIdx?: number
  deckPlace?: AnnotationViewerDeckPlace
  frame?: AnnotationViewerSlideFrame
}

export function AnnotationViewer({
  mainEditor,
}: AnnotationViewerProps) {
  type ViewSnapshot = {
    pageId: ReturnType<Editor['getCurrentPageId']>
    camera: { x: number; y: number; z: number }
    spatialDocumentId?: string
    selectedShapeIds?: TLShapeId[]
  }
  const [data, setData] = useState<ViewerData | null>(null)
  const [state, setState] = useState<ViewerState>('hovering')
  const [size, setSize] = useState({ w: 650, h: 450 })
  const [opening, setOpening] = useState(false)
  const [openError, setOpenError] = useState<string | null>(null)
  const openingRef = useRef(false)
  const openSequenceRef = useRef(0)
  // Back/forward over visited views. `back` holds where you came from, `forward`
  // holds where Back took you away from — the same pair a browser keeps. Back
  // used to pop and discard, which is why forward could not exist.
  const prevViewStackRef = useRef<ViewSnapshot[]>([])
  const forwardViewStackRef = useRef<ViewSnapshot[]>([])
  const [navDepth, setNavDepth] = useState({ back: 0, forward: 0 })
  const syncNavDepth = useCallback(() => {
    setNavDepth({ back: prevViewStackRef.current.length, forward: forwardViewStackRef.current.length })
  }, [])
  const dismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clickStartRef = useRef<{ x: number; y: number } | null>(null)
  // The `faint` readability preference governs this overlay's nav buttons the
  // same way it governs the chat shape, which is the only other place it is
  // applied. Read through subscribePref so toggling it takes effect live.
  const [faint, setFaint] = useState(() => getReadabilityProfile().faint)
  useEffect(() => subscribePref(() => setFaint(getReadabilityProfile().faint)), [])
  const faintClass = faint ? ' fleet-faint' : ''

  // Listen for show/hide events from FleetChatShape
  useEffect(() => {
    function onManagedSurface(e: Event) {
      const request = (e as CustomEvent).detail?.request as ManagedSurfaceRequest<AnnotationViewerSurfacePayload, AnnotationViewerSurfaceKind, ManagedSurfaceOwner, 'session'> | undefined
      if (!request || request.kind !== 'annotation-viewer') return
      openSequenceRef.current++
      openingRef.current = false
      setOpening(false)
      setOpenError(null)
      const payload = request.payload
      setData({
        managedRequest: request,
        bounds: payload.bounds,
        shapeIds: payload.shapeIds,
        label: payload.label,
        color: payload.color,
        chipRect: payload.chipRect,
        managedSurfaceId: request.surfaceId,
        managedLayerId: request.layerId,
        managedPlacement: request.placement,
        managedHitPolicy: request.hitPolicy,
        managedCleanup: request.cleanup,
        useFullBounds: payload.useFullBounds,
        pinned: payload.pinned,
        bulletIdx: payload.bulletIdx,
        deckPlace: payload.deckPlace,
        frame: payload.frame,
      })
      setSize({ w: request.extent.w, h: request.extent.h })
      setState(request.persistence.pinned ? 'pinned' : 'hovering')
      prevViewStackRef.current = []
      forwardViewStackRef.current = []
      syncNavDepth()
      if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current)
      requestAnimationFrame(() => sendCanvasPageShapesToBack(mainEditor))
    }
	    function onHide() {
	      // Only auto-hide when hovering (not pinned/navigated)
	      dismissTimerRef.current = setTimeout(() => {
	        setState(cur => {
          if (cur === 'hovering') {
            setData(null)
            return 'hovering'
          }
          return cur
	        })
	      }, 200)
	    }
	    function onManagedDismiss(e: Event) {
	      const detail = (e as CustomEvent).detail
	      if (detail?.kind && detail.kind !== 'annotation-viewer') return
	      onHide()
	    }
	    function onCancelHide() {
	      if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current)
	    }
	    window.addEventListener('wm-managed-surface-request', onManagedSurface)
	    window.addEventListener('wm-managed-surface-dismiss', onManagedDismiss)
	    window.addEventListener('annotation-viewer-cancel-hide', onCancelHide)
	    return () => {
      openSequenceRef.current++
	      window.removeEventListener('wm-managed-surface-request', onManagedSurface)
	      window.removeEventListener('wm-managed-surface-dismiss', onManagedDismiss)
      window.removeEventListener('annotation-viewer-cancel-hide', onCancelHide)
      if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current)
    }
  }, [mainEditor])

  const canvasWrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (data?.bulletIdx == null) return
    const el = canvasWrapRef.current
    if (!el) return
    const timer = setTimeout(() => {
      const shapeId = data.shapeIds?.[0]
      if (!shapeId) return
      const noteEl = el.querySelector(`[data-shape-id="${CSS.escape(shapeId)}"]`)
      if (!noteEl) return
      const lis = noteEl.querySelectorAll('.math-note-prose li')
      const li = lis[data.bulletIdx!]
      if (!li) return
      ;(li as HTMLElement).style.background = 'rgba(124, 58, 237, 0.2)'
      ;(li as HTMLElement).style.borderRadius = '4px'
      li.scrollIntoView({ block: 'nearest' })
    }, 600)
    return () => clearTimeout(timer)
  }, [data])
  useEffect(() => {
    if (!data) return
    const onNavigationStart = (e: Event) => {
      const shapeId = (e as CustomEvent).detail?.shapeId
      if (shapeId && !data.shapeIds?.includes(shapeId)) return
      const cam = mainEditor.getCamera()
      const currentDocument = currentSpatialDocument(mainEditor, spatialWorldDocuments(mainEditor))
      prevViewStackRef.current = [
        ...prevViewStackRef.current,
        {
          pageId: mainEditor.getCurrentPageId(),
          camera: { x: cam.x, y: cam.y, z: cam.z },
          spatialDocumentId: currentDocument?.id,
        },
      ]
      // A fresh move abandons any forward history, same as a browser.
      forwardViewStackRef.current = []
      syncNavDepth()
      setState('navigated')
    }
    window.addEventListener('annotation-viewer-navigation-start', onNavigationStart)
    return () => {
      window.removeEventListener('annotation-viewer-navigation-start', onNavigationStart)
    }
  }, [data, mainEditor, syncNavDepth])
  const pinPreview = useCallback(() => {
    if (!data || data.managedHitPolicy !== 'preview-readonly') return
    requestManagedSurface(window, {
      ...data.managedRequest,
      hitPolicy: 'chrome-catches-content-pans',
      persistence: { ...data.managedRequest.persistence, pinned: true },
      payload: { ...data.managedRequest.payload, pinned: true },
    })
  }, [data])
  useEffect(() => {
    const el = canvasWrapRef.current
    if (!el || !data) return
    const onDown = (e: PointerEvent) => {
      clickStartRef.current = { x: e.clientX, y: e.clientY }
    }
    const onUp = (e: PointerEvent) => {
      if (!clickStartRef.current) return
      const dx = e.clientX - clickStartRef.current.x
      const dy = e.clientY - clickStartRef.current.y
      clickStartRef.current = null
      if (Math.sqrt(dx * dx + dy * dy) < 5) {
        pinPreview()
      }
    }
    el.addEventListener('pointerdown', onDown, { capture: true })
    el.addEventListener('pointerup', onUp, { capture: true })
    return () => {
      el.removeEventListener('pointerdown', onDown, { capture: true })
      el.removeEventListener('pointerup', onUp, { capture: true })
    }
  }, [data, pinPreview])

  // A preview closes on a press outside it, by mouse, touch or pen, and on Esc,
  // whatever opened it: a touch screen sends no leave when the next tap lands
  // elsewhere, and a keyboard has no pointer to move off. An eye's press is
  // left to the eye's own binding (src/previewEye.ts), which opens or keeps
  // its preview. A pinned or navigated viewer keeps its own close.
  const hovering = !!data && state === 'hovering'
  useEffect(() => {
    if (!hovering) return
    const onDown = (e: PointerEvent) => {
      const target = e.target instanceof Element ? e.target : null
      if (target?.closest('.annotation-viewer, .tlda-preview-eye')) return
      dispatchManagedAnnotationViewerHide()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') dispatchManagedAnnotationViewerHide()
    }
    document.addEventListener('pointerdown', onDown, true)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('pointerdown', onDown, true)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [hovering])

  const shapeIdsKey = useMemo(() => (data?.shapeIds || []).join('\0'), [data?.shapeIds])
  const liveHtmlPageBounds = useValue('annotation-viewer-live-html-page-bounds', () => {
    if (!data?.useFullBounds || !data.shapeIds?.length) return null
    const shapeId = data.shapeIds[0] as TLShapeId
    const shape = mainEditor.getShape(shapeId) as { type?: string } | undefined
    if (shape?.type !== 'html-page') return null
    const bounds = mainEditor.getShapePageBounds(shapeId)
    return bounds ? { x: bounds.x, y: bounds.y, w: bounds.w, h: bounds.h } : null
  }, [data?.useFullBounds, shapeIdsKey, mainEditor])
  const targetBounds = liveHtmlPageBounds || data?.bounds || null

  const handleGo = useCallback(async (e: React.MouseEvent) => {
    stopEventPropagation(e)
    if (openingRef.current) return
    if (data?.frame) {
      const sequence = ++openSequenceRef.current
      openingRef.current = true
      setOpening(true)
      setOpenError(null)
      try {
        mainEditor.markHistoryStoppingPoint()
        const opened = await openAnnotationFrame(mainEditor, {
          x: Math.max(8, (window.innerWidth - size.w) / 2),
          y: Math.max(8, (window.innerHeight - size.h) / 2),
        }, data.frame, data.label || 'Document', () => {
          if (sequence !== openSequenceRef.current) throw new Error('The preview was closed or replaced before the document opened.')
        })
        // Closing or replacing a preview must not let an old completion move
        // the reader or replace the new preview's history.
        if (sequence !== openSequenceRef.current) return
        if (opened.externalUrl && !opened.shapeId) {
          dispatchManagedAnnotationViewerHide()
          setData(null)
          setState('hovering')
          return
        }
        const shapeId = opened.shapeId
        const shape = shapeId ? mainEditor.getShape(shapeId) : undefined
        const bounds = shape && shapeId ? mainEditor.getShapePageBounds(shapeId) : undefined
        if (!shape || !bounds || !shapeId) throw new Error('The opened document has no visible canvas destination.')
        if (data.frame.reading) {
          mainEditor.select(shapeId)
          dispatchManagedAnnotationViewerHide()
          setData(null)
          setState('hovering')
          return
        }
        const cam = mainEditor.getCamera()
        const documents = spatialWorldDocuments(mainEditor)
        const sourceDocument = currentSpatialDocument(mainEditor, documents)
        const targetDocument = documents.find(document => document.id === shapeId)
        recordPlaceDeparture(mainEditor)
        prevViewStackRef.current = [...prevViewStackRef.current, {
          pageId: mainEditor.getCurrentPageId(),
          camera: { x: cam.x, y: cam.y, z: cam.z },
          spatialDocumentId: sourceDocument?.id,
          selectedShapeIds: mainEditor.getSelectedShapeIds(),
        }]
        sendCanvasPageShapesToBack(mainEditor)
        suppressFleetHudCameraTracking()
        if (sourceDocument && targetDocument) {
          activateSpatialDocument(mainEditor, sourceDocument, targetDocument, cam)
        }
        // Markdown's existing panel placement uses the HUD when present.
        // Moving the document camera cannot focus a HUD panel. Cards and
        // panels without the HUD are ordinary canvas destinations.
        if ((shape.type as string) !== 'fleet-docview' || !getHudEditor()) {
          mainEditor.centerOnPoint(bounds.center, { animation: { duration: 300 } })
        }
        mainEditor.select(shapeId)
        forwardViewStackRef.current = []
        syncNavDepth()
        setState('navigated')
      } catch (error) {
        if (sequence === openSequenceRef.current) {
          setOpenError(`Could not open ${data.label || 'this document'}: ${error instanceof Error ? error.message : String(error)}`)
        }
      } finally {
        if (sequence === openSequenceRef.current) {
          openingRef.current = false
          setOpening(false)
        }
      }
      return
    }
    if (!data || !targetBounds) return
    const cam = mainEditor.getCamera()
    const targetShapeId = data.shapeIds?.[0] as TLShapeId | undefined
    if (targetShapeId) recordSpatialTraversalToShape(mainEditor, targetShapeId)
    const spatialDocuments = spatialWorldDocuments(mainEditor)
    const sourceDocument = currentSpatialDocument(mainEditor, spatialDocuments)
    const targetDocument = targetShapeId
      ? spatialDocuments.find(document => document.id === targetShapeId)
      : undefined
    recordPlaceDeparture(mainEditor)
    prevViewStackRef.current = [
      ...prevViewStackRef.current,
      {
        pageId: mainEditor.getCurrentPageId(),
        camera: { x: cam.x, y: cam.y, z: cam.z },
        spatialDocumentId: sourceDocument?.id,
      },
    ]
    sendCanvasPageShapesToBack(mainEditor)
    suppressFleetHudCameraTracking()
    if (sourceDocument && targetDocument) {
      activateSpatialDocument(mainEditor, sourceDocument, targetDocument, cam)
    }
    if (data.useFullBounds) {
      const cx = targetBounds.x + targetBounds.w / 2
      const cy = targetBounds.y + targetBounds.h / 2
      mainEditor.centerOnPoint({ x: cx, y: cy }, { animation: { duration: 300 } })
    } else {
      // 100 is a screen-pixel top inset, so it converts at the current zoom.
      const targetY = 100 / cam.z - targetBounds.y
      // Move x by the least amount that brings the target's horizontal extent
      // into view. The reader is not necessarily over the target's document —
      // spatial-world documents sit WORLD_GAP apart in page space — so holding
      // cam.x lands the camera on empty canvas. When the target is already in
      // view this clamp is the identity and x does not move.
      const viewport = mainEditor.getViewportPageBounds()
      const alignedLeft = targetBounds.x + targetBounds.w - viewport.w
      const lo = Math.min(targetBounds.x, alignedLeft)
      const hi = Math.max(targetBounds.x, alignedLeft)
      const targetX = -Math.min(hi, Math.max(lo, -cam.x))
      mainEditor.setCamera(
        { x: targetX, y: targetY, z: cam.z },
        { animation: { duration: 300 } }
      )
    }
    // A deck slide: the live deck goes to that slide and fragment step too,
    // which the hover that opened the viewer never does.
    if (data.deckPlace) goToDeckPlace(data.deckPlace)
    window.setTimeout(() => sendCanvasPageShapesToBack(mainEditor), 350)
    forwardViewStackRef.current = []
    syncNavDepth()
    setState('navigated')
  }, [data, mainEditor, targetBounds, syncNavDepth, size])

  // Restore a stored view. Returns a snapshot of the view being left, so the
  // opposite stack can bring the reader back to it.
  const enterView = useCallback((view: ViewSnapshot): ViewSnapshot => {
    const cam = mainEditor.getCamera()
    const spatialDocuments = spatialWorldDocuments(mainEditor)
    const sourceDocument = currentSpatialDocument(mainEditor, spatialDocuments)
    const departing: ViewSnapshot = {
      pageId: mainEditor.getCurrentPageId(),
      camera: { x: cam.x, y: cam.y, z: cam.z },
      spatialDocumentId: sourceDocument?.id,
      ...(view.selectedShapeIds ? { selectedShapeIds: mainEditor.getSelectedShapeIds() } : {}),
    }
    sendCanvasPageShapesToBack(mainEditor)
    suppressFleetHudCameraTracking()
    if (mainEditor.getCurrentPageId() !== view.pageId) {
      mainEditor.setCurrentPage(view.pageId)
    }
    const targetDocument = view.spatialDocumentId
      ? spatialDocuments.find(document => document.id === view.spatialDocumentId)
      : undefined
    if (sourceDocument && targetDocument) {
      activateSpatialDocument(mainEditor, sourceDocument, targetDocument, cam)
    }
    mainEditor.setCamera(view.camera, { animation: { duration: 300 } })
    if (view.selectedShapeIds) {
      mainEditor.setSelectedShapes(view.selectedShapeIds.filter(id => mainEditor.getShape(id)))
    }
    window.setTimeout(() => sendCanvasPageShapesToBack(mainEditor), 350)
    return departing
  }, [mainEditor])

  // Go back
  const handleBack = useCallback((e: React.MouseEvent) => {
    stopEventPropagation(e)
    const prevView = prevViewStackRef.current.pop()
    if (!prevView) return
    const departed = enterView(prevView)
    forwardViewStackRef.current = [...forwardViewStackRef.current, departed]
    syncNavDepth()
    setState('navigated')
  }, [enterView, syncNavDepth])

  // Go forward
  const handleForward = useCallback((e: React.MouseEvent) => {
    stopEventPropagation(e)
    const nextView = forwardViewStackRef.current.pop()
    if (!nextView) return
    prevViewStackRef.current = [...prevViewStackRef.current, enterView(nextView)]
    syncNavDepth()
    setState('navigated')
  }, [enterView, syncNavDepth])

  const closeViewer = useCallback(() => {
    openSequenceRef.current++
    openingRef.current = false
    setOpening(false)
    setOpenError(null)
    if (data?.managedCleanup && typeof data.managedCleanup === 'object' && 'onClose' in data.managedCleanup) {
      const cleanup = data.managedCleanup as { onClose?: string }
      if (cleanup.onClose === 'remove-surface') {
        const removable = (data.shapeIds || [])
          .filter((shapeId) => {
            const shape = mainEditor.getShape(shapeId as TLShapeId)
            return !!shape?.meta?.temporaryMarkdownColumn
          }) as TLShapeId[]
        if (removable.length > 0) {
          mainEditor.store.remove(removable)
        }
      }
    }
    setData(null)
    setState('hovering')
    prevViewStackRef.current = []
    forwardViewStackRef.current = []
    syncNavDepth()
  }, [data, mainEditor, syncNavDepth])

  // Close
  const handleClose = useCallback((e: React.MouseEvent) => {
    stopEventPropagation(e)
    closeViewer()
  }, [closeViewer])

  // Resize drag
  const resizeRef = useRef<{ startX: number; startY: number; startW: number; startH: number } | null>(null)
  const handleResizeStart = useCallback((e: React.PointerEvent) => {
    e.preventDefault()
    stopEventPropagation(e)
    resizeRef.current = { startX: e.clientX, startY: e.clientY, startW: size.w, startH: size.h }
    const onMove = (ev: PointerEvent) => {
      if (!resizeRef.current) return
      const dw = ev.clientX - resizeRef.current.startX
      const dh = ev.clientY - resizeRef.current.startY
      setSize({
        w: Math.max(300, resizeRef.current.startW + dw),
        h: Math.max(200, resizeRef.current.startH + dh),
      })
    }
    const onUp = () => {
      resizeRef.current = null
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }, [size])

  // Stable bounds reference for CanvasClipPanel. The inner clip panel has a
  // useEffect that resets its camera whenever `bounds` changes; with an inline
  // object literal the prop reference changes on every render, so any other
  // state update would snap the camera back and undo any pan the user did.
  const clipBounds = useMemo<ClipBounds | null>(() => {
    if (!data || !targetBounds) return null
    return data.useFullBounds ? {
      x: targetBounds.x - 20,
      y: targetBounds.y - 20,
      w: targetBounds.w + 40,
      h: targetBounds.h + 40,
    } : {
      x: 0,
      y: targetBounds.y - 200,
      w: 800,
      h: 1035,
    }
  }, [data, targetBounds])

  if (!data || !clipBounds) return null

  function returnHudTop() {
    const fallbackTop = 66
    if (typeof window === 'undefined') return fallbackTop
    const chrome = window.document.querySelector('.doc-panel-open, .doc-panel')
    const bottom = chrome?.getBoundingClientRect().bottom ?? Number.NaN
    const top = Number.isFinite(bottom) ? bottom + RETURN_HUD_MARGIN : fallbackTop
    return Math.max(8, Math.min(top, window.innerHeight - RETURN_HUD_SIZE - 8))
  }

  const isPinnedOrNav = state === 'pinned' || state === 'navigated'
  // A frame naming no document (a file shown as text) has nowhere for Go to go.
  const hasDestination = !data?.frame || Boolean(data.frame.reading || data.frame.markdownSource || data.frame.href)
  const shouldLetCanvasOwnEvent = (event: { target: EventTarget | null }) =>
    annotationViewerCanvasOwnsEvent(data.managedHitPolicy, event.target)
  const shouldLetPreviewCanvasPan = (event: React.PointerEvent<HTMLDivElement>) =>
    state === 'hovering' &&
    (event.pointerType === 'touch' || event.pointerType === 'pen') &&
    event.target instanceof Element &&
    !!event.target.closest('.annotation-viewer-canvas')
  const shouldLetResizeHandleOwnEvent = (event: React.PointerEvent<HTMLDivElement>) =>
    event.target instanceof Element &&
    !!event.target.closest('.annotation-viewer-resize')
  const backArrowPath = (
    <path d="M238 125 H12 M80 12 L12 125 L80 238" fill="none" stroke="currentColor"
      strokeWidth="48" strokeLinecap="square" strokeLinejoin="miter" />
  )
  const forwardArrowPath = (
    <path d="M12 125 H238 M170 12 L238 125 L170 238" fill="none" stroke="currentColor"
      strokeWidth="48" strokeLinecap="square" strokeLinejoin="miter" />
  )

  // Position on top of the chip — viewer overlaps, chip roughly centered vertically.
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1200
  const vh = typeof window !== 'undefined' ? window.innerHeight : 800
  const totalH = size.h
  const chip = data.chipRect
  let left: number
  let top: number
  if (data.managedPlacement?.left != null && data.managedPlacement?.top != null) {
    left = data.managedPlacement.left
    top = data.managedPlacement.top
  } else if (chip) {
    // Horizontal: center the viewer in the viewport; vertical still follows the chip.
    left = (vw - size.w) / 2
    if (left + size.w > vw - 8) left = vw - size.w - 8
    if (left < 8) left = 8
    // Vertical: center viewer on chip, clamp to viewport
    const chipMid = chip.top + chip.height / 2
    top = chipMid - totalH / 2
    if (top < 8) top = 8
    if (top + totalH > vh - 8) top = vh - totalH - 8
  } else {
    // Fallback: center of viewport
    left = (vw - size.w) / 2
    top = (vh - totalH) / 2
  }

  if (state === 'navigated') {
    return (
      <div
        className={`annotation-viewer-return-hud${faintClass}`}
        data-managed-surface-id={data.managedSurfaceId}
        data-managed-layer-id={data.managedLayerId}
        data-managed-hit-policy={data.managedHitPolicy}
        style={{ top: returnHudTop(), right: RETURN_HUD_RIGHT }}
        onPointerDown={stopEventPropagation}
        onPointerMove={stopEventPropagation}
        onPointerUp={stopEventPropagation}
        onWheel={stopEventPropagation}
      >
        {navDepth.back > 0 && (
          <button
            className="annotation-viewer-nav-btn annotation-viewer-nav-left"
            aria-label="Back"
            onPointerDown={stopEventPropagation}
            onClick={handleBack}
          >
            <svg width="250" height="250" viewBox="0 0 250 250">
              {backArrowPath}
            </svg>
          </button>
        )}
        {navDepth.forward > 0 && (
          <button
            className="annotation-viewer-nav-btn annotation-viewer-nav-left"
            aria-label="Forward"
            onPointerDown={stopEventPropagation}
            onClick={handleForward}
          >
            <svg width="250" height="250" viewBox="0 0 250 250">
              {forwardArrowPath}
            </svg>
          </button>
        )}
      </div>
    )
  }

  return (
    <div
      className={`annotation-viewer annotation-viewer--${state}${faintClass}`}
      data-managed-surface-id={data.managedSurfaceId}
      data-managed-layer-id={data.managedLayerId}
      data-managed-hit-policy={data.managedHitPolicy}
      style={{ width: size.w, position: 'fixed', left, top, zIndex: 9999, pointerEvents: 'auto' }}
      onMouseEnter={() => {
        if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current)
      }}
      onMouseLeave={() => {
        if (state === 'hovering') {
          dismissTimerRef.current = setTimeout(() => {
            setData(null)
            setState('hovering')
          }, 200)
        }
      }}
      onPointerDownCapture={(e) => {
        if (shouldLetCanvasOwnEvent(e)) return
        // A preview never blocks typing: one that opened over a text field
        // (the chat's composer, when the chip sits low) gives a press there to
        // the field and closes, rather than pinning.
        const field = state === 'hovering' ? textFieldBeneath(e.clientX, e.clientY) : null
        if (field) {
          e.preventDefault()
          stopEventPropagation(e)
          dispatchManagedAnnotationViewerHide()
          field.focus()
          return
        }
        if (shouldLetResizeHandleOwnEvent(e)) return
        if (shouldLetPreviewCanvasPan(e)) {
          clickStartRef.current = { x: e.clientX, y: e.clientY }
          return
        }
        if (state === 'hovering' && e.target instanceof Element && e.target.closest('.annotation-viewer-canvas')) {
          clickStartRef.current = { x: e.clientX, y: e.clientY }
        }
        stopEventPropagation(e)
      }}
      onPointerMoveCapture={(e) => {
        if (shouldLetCanvasOwnEvent(e)) return
        if (shouldLetResizeHandleOwnEvent(e)) return
        if (shouldLetPreviewCanvasPan(e)) return
        stopEventPropagation(e)
      }}
      onPointerUpCapture={(e) => {
        if (shouldLetCanvasOwnEvent(e)) return
        if (shouldLetResizeHandleOwnEvent(e)) return
        if (state === 'hovering' && clickStartRef.current) {
          const dx = e.clientX - clickStartRef.current.x
          const dy = e.clientY - clickStartRef.current.y
          clickStartRef.current = null
          if (Math.sqrt(dx * dx + dy * dy) < 5) pinPreview()
        }
        if (shouldLetPreviewCanvasPan(e)) return
        stopEventPropagation(e)
      }}
      onPointerCancelCapture={(e) => {
        if (shouldLetCanvasOwnEvent(e)) return
        if (shouldLetResizeHandleOwnEvent(e)) return
        clickStartRef.current = null
        if (shouldLetPreviewCanvasPan(e)) return
        stopEventPropagation(e)
      }}
      onWheel={(e) => {
        if (shouldLetCanvasOwnEvent(e)) return
        stopEventPropagation(e)
      }}
    >
      {/* Canvas — read-only, full page width, click anywhere to pin */}
      <div ref={canvasWrapRef} className="annotation-viewer-canvas" style={{ height: size.h }}>
        {data.frame ? (
          <SlideIframePreview key={data.managedSurfaceId} frame={data.frame} width={size.w} height={size.h} />
        ) : (
        <CanvasClipPanel
          mainEditor={mainEditor}
          bounds={clipBounds}
          panelWidth={size.w}
          maxHeightFraction={0.5}
          emphasizeShapeIds={data.shapeIds}
          readOnly={state === 'hovering'}
          panInteraction
          className="annotation-viewer-clip"
          requestedShapeIds={data.shapeIds}
          shapePredicate={isDocumentClipContentShape}
          interactionMode={state === 'hovering' ? 'preview' : 'pinned'}
          unboundedPanning
          softAxisLock
        />
        )}
      </div>

      {opening && <div className="annotation-viewer-open-status" role="status">Opening document…</div>}
      {openError && <div className="annotation-viewer-open-status" role="alert">{openError}</div>}

      {/* Nav buttons — positioned on top of the canvas */}
      {isPinnedOrNav && (
        <>
          {(state !== 'pinned' || hasDestination) && <button
            className="annotation-viewer-nav-btn annotation-viewer-nav-left"
            aria-label={state === 'pinned' ? 'Open document' : 'Back'}
            disabled={opening}
            aria-busy={opening}
            onPointerDown={stopEventPropagation}
            onClick={state === 'pinned' ? handleGo : handleBack}
          >
            <svg width="250" height="250" viewBox="0 0 250 250">
              {state === 'pinned' ? (
                <path d="M12 125 H238 M170 12 L238 125 L170 238" fill="none" stroke="currentColor"
                  strokeWidth="48" strokeLinecap="square" strokeLinejoin="miter" />
              ) : (
                backArrowPath
              )}
            </svg>
          </button>}

          <button
            className="annotation-viewer-nav-btn annotation-viewer-nav-right"
            aria-label="Close viewer"
            onPointerDown={stopEventPropagation}
            onClick={handleClose}
          >
            <svg width="250" height="250" viewBox="0 0 250 250">
              <path d="M12 12 L238 238 M238 12 L12 238" fill="none" stroke="currentColor"
                strokeWidth="48" strokeLinecap="square" />
            </svg>
          </button>
        </>
      )}

      {/* Resize handle */}
      {state === 'pinned' && (
        <div
          className="annotation-viewer-resize"
          onPointerDown={handleResizeStart}
        />
      )}
    </div>
  )
}
