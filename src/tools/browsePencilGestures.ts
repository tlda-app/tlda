import { tlenv, type Editor, type TLPointerEventInfo, type TLShapeId } from 'tldraw'
import { distance, togglePencilBrowse, PENCIL_HOLD_MS, PENCIL_DRIFT_PX, PENCIL_TAP_MS, PENCIL_DOUBLE_TAP_MS, PENCIL_DOUBLE_TAP_PX } from './pencilGestures'

const CONTROLS = 'a,button,input,select,textarea,canvas,[contenteditable="true"],[role="button"],[role="slider"],[role="tab"],[data-bs-toggle],.fleet-chat-shape,.tlui-layout,.tl-canvas__in-front'

/** Browse events originate in either the canvas or the page's own document.
 * Native controls keep their events. Drawing tools use PencilDrawing instead. */
export function attachBrowsePencilGestures(editor: Editor, surface: HTMLElement | Document, frame?: HTMLIFrameElement) {
  let active: { down: PointerEvent; point: { x: number; y: number }; at: number; moved: boolean; paired: boolean; erasing: boolean; capture?: Element } | undefined
  let tap: { point: { x: number; y: number }; at: number } | undefined
  let holdTimer: ReturnType<typeof setTimeout> | undefined
  let clickTimer: ReturnType<typeof setTimeout> | undefined
  let suppressClick = false
  const point = (event: PointerEvent) => {
    if (!frame) return { x: event.clientX, y: event.clientY, z: event.pressure }
    const rect = frame.getBoundingClientRect()
    return { x: rect.left + event.clientX * rect.width / frame.clientWidth, y: rect.top + event.clientY * rect.height / frame.clientHeight, z: event.pressure }
  }
  const info = (event: PointerEvent, name: 'pointer_down' | 'pointer_move' | 'pointer_up'): TLPointerEventInfo => ({
    type: 'pointer', name, target: 'canvas', point: point(event), pointerId: event.pointerId,
    button: 0, isPen: true, isPenDirect: tlenv.isTouchDevice, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, accelKey: false,
  })
  const consume = (event: Event) => { event.preventDefault(); event.stopImmediatePropagation() }
  const cancel = () => {
    clearTimeout(holdTimer)
    if (active?.erasing && editor.getCurrentToolId() === 'eraser') editor.cancel()
    const capture = active?.capture
    const id = active?.down.pointerId
    active = undefined
    tap = undefined
    if (capture && id !== undefined && capture.hasPointerCapture(id)) capture.releasePointerCapture(id)
  }
  const down = (event: Event) => {
    const e = event as PointerEvent
    const target = e.target as Element | null
    if (e.pointerType !== 'pen' || !e.isPrimary || e.button !== 0 || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey ||
        editor.getCurrentToolId() !== 'select' || !target?.closest || target.closest(CONTROLS)) return
    if (!frame && !target.closest('.tl-canvas')) return
    const shapeId = !frame && target.closest('[data-shape-id]')?.getAttribute('data-shape-id')
    const shape = shapeId ? editor.getShape(shapeId as TLShapeId) : undefined
    const shapeType = shape?.type as string | undefined
    if (shapeType?.startsWith('fleet-') || shapeType === 'terminal' || shapeType === 'playback-frame') return
    const origin = point(e)
    const paired = !!tap && Date.now() - tap.at <= PENCIL_DOUBLE_TAP_MS && distance(origin, tap.point) <= PENCIL_DOUBLE_TAP_PX
    active = { down: e, point: origin, at: Date.now(), moved: false, paired, erasing: false }
    // Keep tldraw's native double-click from creating/editing a shape before
    // the second tap is classified. A moving second press is resumed below.
    if (paired) consume(e)
    clearTimeout(holdTimer)
    holdTimer = setTimeout(() => {
      if (!active || active.moved || editor.getCurrentToolId() !== 'select') return
      tap = undefined
      editor.cancel()
      editor.setCurrentTool('eraser', { returnToTool: 'select', pointerId: e.pointerId })
      active.erasing = true
      const capture = target
      capture.setPointerCapture(e.pointerId)
      active.capture = capture
      editor.dispatch(info(e, 'pointer_down'))
    }, PENCIL_HOLD_MS)
  }
  const move = (event: Event) => {
    const e = event as PointerEvent
    if (!active || active.down.pointerId !== e.pointerId) return
    if (active.erasing) {
      consume(e)
      editor.dispatch(info(e, 'pointer_move'))
      return
    }
    if (distance(active.point, point(e)) > PENCIL_DRIFT_PX) {
      clearTimeout(holdTimer)
      tap = undefined
      if (active.paired && !active.moved && !frame) editor.dispatch(info(active.down, 'pointer_down'))
      active.paired = false
      active.moved = true
    }
  }
  const up = (event: Event) => {
    const e = event as PointerEvent
    if (!active || active.down.pointerId !== e.pointerId) return
    clearTimeout(holdTimer)
    const stroke = active
    active = undefined
    if (stroke.erasing) {
      consume(e)
      editor.dispatch(info(e, 'pointer_up'))
      if (stroke.capture?.hasPointerCapture(e.pointerId)) stroke.capture.releasePointerCapture(e.pointerId)
      return
    }
    const quick = !stroke.moved && Date.now() - stroke.at <= PENCIL_TAP_MS && distance(stroke.point, point(e)) <= PENCIL_DRIFT_PX
    if (quick && stroke.paired && editor.getCurrentToolId() === 'select') {
      tap = undefined
      consume(e)
      editor.cancel()
      editor.cancelDoubleClick()
      togglePencilBrowse(editor)
      suppressClick = true
      clickTimer = setTimeout(() => { suppressClick = false }, 0)
    } else tap = quick ? { point: stroke.point, at: Date.now() } : undefined
  }
  const click = (e: Event) => { if (suppressClick) consume(e) }
  const context = (e: Event) => { if (active && !active.moved) consume(e) }
  // Entering an iframe blurs the parent window while the app still has focus.
  const blur = () => { if (!document.hasFocus()) cancel() }
  const visibility = () => { if (document.hidden) cancel() }
  const cancelPointer = (event: Event) => { if (active?.down.pointerId === (event as PointerEvent).pointerId) cancel() }
  const listeners = { pointerdown: down, pointermove: move, pointerup: up, pointercancel: cancelPointer, lostpointercapture: cancelPointer, click, dblclick: click, contextmenu: context }
  for (const [name, handler] of Object.entries(listeners)) surface.addEventListener(name, handler, true)
  window.addEventListener('blur', blur)
  document.addEventListener('visibilitychange', visibility)
  return () => {
    cancel()
    clearTimeout(clickTimer)
    for (const [name, handler] of Object.entries(listeners)) surface.removeEventListener(name, handler, true)
    window.removeEventListener('blur', blur)
    document.removeEventListener('visibilitychange', visibility)
  }
}
