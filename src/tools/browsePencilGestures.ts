import { tlenv, type Editor, type TLPointerEventInfo, type TLShapeId, type TLViewportId } from 'tldraw'
import { beginPenToolWheel, ensureEditorPenWheel, penToolWheel } from './penToolWheel'
import { distance, hasInternalPointerCapture, pencilHoldGestures, PENCIL_HOLD_MS, PENCIL_HOLD_DRIFT_PX } from './pencilGestures'
import { clientPointToPage } from '../wm/viewport-coordinates'

const CONTROLS = 'a,button,input,select,textarea,[contenteditable="true"],[role="button"],[role="slider"],[role="tab"],[data-bs-toggle],.CodeMirror,.cm-editor,.fleet-shape,.fleet-chat-shape,.tlui-layout'

/** Native Browse input is untouched until a Pencil hold starts erasing or a canvas shape is hit over an iframe. */
export function attachBrowsePencilGestures(editor: Editor, surface: HTMLElement | Document, frame?: HTMLIFrameElement) {
  ensureEditorPenWheel(editor)
  let active: { down: PointerEvent; last: PointerEvent; point: { x: number; y: number }; erasing: boolean; selecting?: boolean; capture?: Element; viewportId?: string } | undefined
  let holdTimer: ReturnType<typeof setTimeout> | undefined
  let wheel: ReturnType<typeof beginPenToolWheel>
  const inFrame = (event: PointerEvent) => {
    if (!frame) return false
    const t = event.target as (Node & { ownerDocument?: Document | null }) | null
    const frameDoc = frame.contentDocument
    return !!t && (t === frameDoc || (!!frameDoc && t.ownerDocument === frameDoc))
  }
  const point = (event: PointerEvent) => {
    if (!inFrame(event)) return { x: event.clientX, y: event.clientY, z: event.pressure }
    const rect = frame!.getBoundingClientRect()
    return { x: rect.left + event.clientX * rect.width / frame!.clientWidth, y: rect.top + event.clientY * rect.height / frame!.clientHeight, z: event.pressure }
  }
  const info = (event: PointerEvent, name: 'pointer_down' | 'pointer_move' | 'pointer_up'): TLPointerEventInfo => ({
    type: 'pointer', name, target: 'canvas', point: point(event), pointerId: event.pointerId, viewportId: active?.viewportId,
    button: 0, isPen: event.pointerType === 'pen', isPenDirect: tlenv.isTouchDevice && event.pointerType === 'pen',
    shiftKey: event.shiftKey, altKey: event.altKey, ctrlKey: event.ctrlKey, metaKey: event.metaKey, accelKey: event.metaKey || event.ctrlKey,
  })
  const consume = (event: Event) => { event.preventDefault(); event.stopImmediatePropagation() }
  const captureElement = (target: Element, pointerId: number) => {
    let capture = target
    for (let element: Element | null = target; element; element = element.parentElement) {
      if (element.hasPointerCapture(pointerId)) {
        capture = element
        break
      }
    }
    capture.setPointerCapture(pointerId)
    return capture
  }
  const cancel = () => {
    clearTimeout(holdTimer)
    if (active?.erasing && editor.getCurrentToolId() === 'eraser') editor.cancel()
    const capture = active?.capture
    const id = active?.down.pointerId
    active = undefined
    if (capture && id !== undefined && capture.hasPointerCapture(id)) capture.releasePointerCapture(id)
  }
  const down = (event: Event) => {
    const e = event as PointerEvent
    const target = e.target as Element | null
    const toolId = editor.getCurrentToolId()
    const isSelect = toolId === 'select'
    if (!e.isPrimary || e.button !== 0 || !target?.closest || target.closest(CONTROLS)) return
    const canvas = target.closest('canvas')
    if (canvas && !canvas.classList.contains('tl-canvas-overlays')) return
    if (!frame && !target.closest('.tl-canvas')) return
    const shapeId = !frame && target.closest('[data-shape-id]')?.getAttribute('data-shape-id')
    const shapeType = shapeId ? editor.getShape(shapeId as TLShapeId)?.type as string | undefined : undefined
    const docviewContent = target.closest('.fleet-docview .clip-panel-canvas')
    if (!docviewContent && target.closest('.tl-canvas__in-front')) return
    if ((shapeType?.startsWith('fleet-') && !docviewContent) || shapeType === 'terminal' || shapeType === 'playback-frame') return
    const viewportId = (frame ?? target).closest('[data-viewport-id]')?.getAttribute('data-viewport-id') ?? undefined
    const screenPt = point(e)
    const plainPen = e.pointerType === 'pen' && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey
    const holdAllowed = isSelect && pencilHoldGestures.enabled && plainPen
    const selfManaged = !frame && (toolId === 'draw' || toolId === 'highlight' || toolId === 'eraser')
    const wheelAllowed = !selfManaged && penToolWheel.enabled() && plainPen
    // When clicking/dragging inside an HtmlPageShape iframe in Browse mode,
    // unlocked canvas shapes (pen strokes, highlights, notes) sit in the SVG
    // layer with pointer-events:none so the iframe receives the pointerdown.
    // Hit-test selectable canvas shapes first and forward to the editor so
    // grabbing a pen line over a slide figure drags the stroke instead of the
    // underlying <img>. When pencilHoldGestures is enabled on a stationary
    // Pencil, keep the hold-to-erase timer armed as well.
    let selecting = false
    let capture: Element | undefined
    if (frame && isSelect) {
      const pagePt = clientPointToPage(editor, screenPt, viewportId as TLViewportId | undefined)
      const hitMargin = (e.pointerType === 'coarse' || e.pointerType === 'touch' ? 16 : editor.options.hitTestMargin) / editor.getZoomLevel()
      const hitShape = editor.getShapeAtPoint(pagePt, {
        hitInside: false,
        margin: hitMargin,
        hitLabels: true,
        renderingOnly: false,
        filter: (s) => !s.isLocked && (s.type as string) !== 'svg-page' && (s.type as string) !== 'html-page',
      })
      if (hitShape) {
        selecting = true
        capture = captureElement(target, e.pointerId)
        consume(e)
        active = { down: e, last: e, point: screenPt, erasing: false, selecting: true, capture, viewportId }
        editor.dispatch(info(e, 'pointer_down'))
        if (!holdAllowed && !wheelAllowed) return
      }
    }
    if (!selecting && !holdAllowed && !wheelAllowed) return
    if (!selecting) {
      active = { down: e, last: e, point: screenPt, erasing: false, viewportId }
    }
    clearTimeout(holdTimer)
    // A one-second motionless hold opens the tool wheel; moving first leaves
    // Browse exactly as it was. Include `window` in sources so dragging across
    // an iframe edge onto the parent document still tracks and selects cleanly.
    wheel?.cancel()
    if (wheelAllowed) wheel = beginPenToolWheel(editor, {
      pointerId: e.pointerId,
      start: screenPt,
      sources: surface === (window as unknown as EventTarget) ? [window] : [surface, window],
      toScreen: point,
      consume: true,
      currentTool: toolId,
      onSolid: () => editor.cancel(),
    })
    if (!holdAllowed) return
    holdTimer = setTimeout(() => {
      if (!active || editor.getCurrentToolId() !== 'select') return
      editor.cancel()
      editor.setCurrentTool('eraser', { returnToTool: 'select', pointerId: e.pointerId })
      active.erasing = true
      active.selecting = false
      active.capture = active.capture ?? captureElement(target, e.pointerId)
      editor.dispatch(info(active.last, 'pointer_down'))
    }, PENCIL_HOLD_MS)
  }
  const move = (event: Event) => {
    const e = event as PointerEvent
    if (!active || active.down.pointerId !== e.pointerId) return
    active.last = e
    if (distance(active.point, point(e)) > PENCIL_HOLD_DRIFT_PX) {
      clearTimeout(holdTimer)
      if (!active.erasing && !active.selecting) {
        cancel()
        return
      }
    }
    if (active.erasing || active.selecting) {
      consume(e)
      editor.dispatch(info(e, 'pointer_move'))
    }
  }
  const up = (event: Event) => {
    const e = event as PointerEvent
    if (!active || active.down.pointerId !== e.pointerId) return
    clearTimeout(holdTimer)
    const stroke = active
    const upInfo = info(e, 'pointer_up')
    active = undefined
    if (stroke.erasing || stroke.selecting) {
      consume(e)
      editor.dispatch(upInfo)
      if (stroke.capture?.hasPointerCapture(e.pointerId)) stroke.capture.releasePointerCapture(e.pointerId)
    }
  }
  const context = (e: Event) => { if (active) consume(e) }
  // Entering an iframe blurs the parent window while the app still has focus.
  const blur = () => { if (!document.hasFocus()) cancel() }
  const visibility = () => { if (document.hidden) cancel() }
  const cancelPointer = (event: Event) => {
    const e = event as PointerEvent
    if (active?.down.pointerId !== e.pointerId) return
    if (e.type === 'lostpointercapture' && hasInternalPointerCapture(e.target, e.pointerId, surface instanceof Element ? surface : undefined)) return
    cancel()
  }
  const listeners = { pointerdown: down, pointermove: move, pointerup: up, pointercancel: cancelPointer, lostpointercapture: cancelPointer, contextmenu: context }
  for (const [name, handler] of Object.entries(listeners)) surface.addEventListener(name, handler, true)
  window.addEventListener('blur', blur)
  document.addEventListener('visibilitychange', visibility)
  return () => {
    wheel?.cancel()
    cancel()
    for (const [name, handler] of Object.entries(listeners)) surface.removeEventListener(name, handler, true)
    window.removeEventListener('blur', blur)
    document.removeEventListener('visibilitychange', visibility)
  }
}
