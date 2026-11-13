import { DrawShapeTool, type Editor, type StateNode, type TLDrawShape, type TLHighlightShape, type TLPointerEventInfo } from 'tldraw'
import { beginPenToolWheel } from './penToolWheel'
import { beginPencilErase, distance, hasInternalPointerCapture, isPlainPencil, pencilHoldGestures, rememberDrawingTool, PENCIL_HOLD_MS, PENCIL_HOLD_DRIFT_PX } from './pencilGestures'

const Drawing = DrawShapeTool.children().find(child => child.id === 'drawing')! as unknown as {
  new (editor: Editor, parent?: StateNode): StateNode & {
    initialShape?: TLDrawShape | TLHighlightShape
    markId: string | null
    onEnter(info: TLPointerEventInfo): void
    onExit(): void
    onPointerMove(info: TLPointerEventInfo): void
    onPointerUp(info: TLPointerEventInfo): void
    complete(): void
  }
  id: string
  isLockable: boolean
  useCoalescedEvents: boolean
  trackPerformance: boolean
}

/** Ink starts immediately; a stationary hold removes only its own provisional
 * stroke before entering the temporary eraser. Ordinary taps complete normally. */
export class PencilDrawing extends Drawing {
  static override id = 'drawing'
  private down?: TLPointerEventInfo
  private origin = { x: 0, y: 0 }
  private moved = false
  private holdTimer?: ReturnType<typeof setTimeout>
  private wheel?: ReturnType<typeof beginPenToolWheel>

  override onEnter(info: TLPointerEventInfo) {
    super.onEnter(info)
    rememberDrawingTool(this.editor)
    this.down = isPlainPencil(info) ? info : undefined
    this.origin = { ...this.editor.inputs.getCurrentScreenPoint() }
    this.moved = false
    if (this.down && pencilHoldGestures.enabled) this.holdTimer = setTimeout(() => {
      if (!this.getIsActive() || !this.editor.inputs.getIsPointing() || this.moved || !this.down) return
      this.removeProvisionalInk()
      beginPencilErase(this.editor, this.down)
    }, PENCIL_HOLD_MS)
    // A one-second motionless hold opens the tool wheel. Ink has been going
    // since pen-down; at that point the provisional stroke is removed and the
    // pen leaves this tool. Moving first keeps the stroke exactly as drawn.
    if (this.down) this.wheel = beginPenToolWheel(this.editor, {
      pointerId: this.down.pointerId,
      start: { x: this.down.point.x, y: this.down.point.y },
      sources: [window],
      toScreen: e => ({ x: e.clientX, y: e.clientY }),
      consume: true,
      onSolid: () => this.cancelPencil(),
    })
    window.addEventListener('blur', this.onBlur)
    document.addEventListener('visibilitychange', this.onVisibility)
    window.addEventListener('pointercancel', this.onPointerLost, true)
    window.addEventListener('lostpointercapture', this.onPointerLost, true)
  }

  override onPointerMove(info: TLPointerEventInfo) {
    if (distance(this.origin, this.editor.inputs.getCurrentScreenPoint()) > PENCIL_HOLD_DRIFT_PX) {
      this.moved = true
      clearTimeout(this.holdTimer)
    }
    super.onPointerMove(info)
  }

  override onPointerUp(info: TLPointerEventInfo) {
    clearTimeout(this.holdTimer)
    super.onPointerUp(info)
  }

  private removeProvisionalInk() {
    if (!this.initialShape) return
    this.editor.deleteShape(this.initialShape.id)
    if (this.markId) this.editor.squashToMark(this.markId)
    this.initialShape = undefined
  }

  private cancelPencil = () => {
    if (!this.down) return
    if (!this.moved && this.editor.inputs.getIsPointing()) this.removeProvisionalInk()
    this.editor.cancel()
  }
  // Moving focus into an app iframe blurs the window without leaving the app.
  private onBlur = () => { if (!document.hasFocus()) this.cancelPencil() }
  private onVisibility = () => { if (document.hidden) this.cancelPencil() }
  private onPointerLost = (event: PointerEvent) => {
    if (this.down?.pointerId !== event.pointerId || !this.editor.inputs.getIsPointing()) return
    if (event.type === 'lostpointercapture' && hasInternalPointerCapture(event.target, event.pointerId, this.editor.getContainer())) return
    this.cancelPencil()
  }

  override onExit() {
    clearTimeout(this.holdTimer)
    // A solid wheel outlives this tool: it removed the ink and exited on purpose.
    if (!this.wheel?.isSolid()) this.wheel?.cancel()
    this.wheel = undefined
    this.down = undefined
    window.removeEventListener('blur', this.onBlur)
    document.removeEventListener('visibilitychange', this.onVisibility)
    window.removeEventListener('pointercancel', this.onPointerLost, true)
    window.removeEventListener('lostpointercapture', this.onPointerLost, true)
    super.onExit()
  }
}
