import { tlenv, type Editor, type TLPointerEventInfo, type TLShapeId } from 'tldraw'
import { beginPenToolWheel, penToolWheel } from './penToolWheel'
import { distance, pencilHoldGestures, PENCIL_HOLD_MS, PENCIL_HOLD_DRIFT_PX } from './pencilGestures'

const CONTROLS = 'a,button,input,select,textarea,[contenteditable="true"],[role="button"],[role="slider"],[role="tab"],[data-bs-toggle],.fleet-chat-shape,.tlui-layout'

/** Native Browse input is untouched until a Pencil hold starts erasing. */
export function attachBrowsePencilGestures(editor: Editor, surface: HTMLElement | Document, frame?: HTMLIFrameElement) {
  let active: { down: PointerEvent; last: PointerEvent; point: { x: number; y: number }; erasing: boolean; capture?: Element; viewportId?: string } | undefined
  let holdTimer: ReturnType<typeof setTimeout> | undefined
  let wheel: ReturnType<typeof beginPenToolWheel>
  const point = (event: PointerEvent) => {
    if (!frame) return { x: event.clientX, y: event.clientY, z: event.pressure }
    const rect = frame.getBoundingClientRect()
    return { x: rect.left + event.clientX * rect.width / frame.clientWidth, y: rect.top + event.clientY * rect.height / frame.clientHeight, z: event.pressure }
  }
  const info = (event: PointerEvent, name: 'pointer_down' | 'pointer_move' | 'pointer_up'): TLPointerEventInfo => ({
    type: 'pointer', name, target: 'canvas', point: point(event), pointerId: event.pointerId, viewportId: active?.viewportId,
    button: 0, isPen: true, isPenDirect: tlenv.isTouchDevice, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, accelKey: false,
  })
  const consume = (event: Event) => { event.preventDefault(); event.stopImmediatePropagation() }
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
    if (!(pencilHoldGestures.enabled || penToolWheel.enabled()) || e.pointerType !== 'pen' || !e.isPrimary || e.button !== 0 || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey ||
        editor.getCurrentToolId() !== 'select' || !target?.closest || target.closest(CONTROLS)) return
    const canvas = target.closest('canvas')
    if (canvas && !canvas.classList.contains('tl-canvas-overlays')) return
    if (!frame && !target.closest('.tl-canvas')) return
    const shapeId = !frame && target.closest('[data-shape-id]')?.getAttribute('data-shape-id')
    const shapeType = shapeId ? editor.getShape(shapeId as TLShapeId)?.type as string | undefined : undefined
    const docviewContent = target.closest('.fleet-docview .clip-panel-canvas')
    if (!docviewContent && target.closest('.tl-canvas__in-front')) return
    if ((shapeType?.startsWith('fleet-') && !docviewContent) || shapeType === 'terminal' || shapeType === 'playback-frame') return
    active = { down: e, last: e, point: point(e), erasing: false,
      viewportId: (frame ?? target).closest('[data-viewport-id]')?.getAttribute('data-viewport-id') ?? undefined }
    clearTimeout(holdTimer)
    // A one-second motionless hold opens the tool wheel; moving first leaves
    // Browse exactly as it was. Over a slide, the iframe's events are the pen's.
    wheel?.cancel()
    wheel = beginPenToolWheel(editor, {
      pointerId: e.pointerId,
      start: point(e),
      sources: [surface],
      toScreen: point,
      consume: !!frame,
      onSolid: () => editor.cancel(),
    })
    if (!pencilHoldGestures.enabled) return
    holdTimer = setTimeout(() => {
      if (!active || editor.getCurrentToolId() !== 'select') return
      editor.cancel()
      editor.setCurrentTool('eraser', { returnToTool: 'select', pointerId: e.pointerId })
      active.erasing = true
      // Keep native/implicit capture on its existing owner. Transferring it
      // from an ancestor emits lostpointercapture and cancels this hold.
      let capture = target
      for (let element: Element | null = target; element; element = element.parentElement) {
        if (element.hasPointerCapture(e.pointerId)) {
          capture = element
          break
        }
      }
      capture.setPointerCapture(e.pointerId)
      active.capture = capture
      editor.dispatch(info(active.last, 'pointer_down'))
    }, PENCIL_HOLD_MS)
  }
  const move = (event: Event) => {
    const e = event as PointerEvent
    if (!active || active.down.pointerId !== e.pointerId) return
    active.last = e
    if (active.erasing) {
      consume(e)
      editor.dispatch(info(e, 'pointer_move'))
    } else if (distance(active.point, point(e)) > PENCIL_HOLD_DRIFT_PX) {
      cancel()
    }
  }
  const up = (event: Event) => {
    const e = event as PointerEvent
    if (!active || active.down.pointerId !== e.pointerId) return
    clearTimeout(holdTimer)
    const stroke = active
    const upInfo = info(e, 'pointer_up')
    active = undefined
    if (stroke.erasing) {
      consume(e)
      editor.dispatch(upInfo)
      if (stroke.capture?.hasPointerCapture(e.pointerId)) stroke.capture.releasePointerCapture(e.pointerId)
    }
  }
  const context = (e: Event) => { if (active) consume(e) }
  // Entering an iframe blurs the parent window while the app still has focus.
  const blur = () => { if (!document.hasFocus()) cancel() }
  const visibility = () => { if (document.hidden) cancel() }
  const cancelPointer = (event: Event) => { if (active?.down.pointerId === (event as PointerEvent).pointerId) cancel() }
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
