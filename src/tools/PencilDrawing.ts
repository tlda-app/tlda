import { DrawShapeTool, type Editor, type StateNode, type TLDrawShape, type TLHighlightShape, type TLPointerEventInfo } from 'tldraw'
import {
  beginPencilErase, distance, isPlainPencil, rememberDrawingTool, togglePencilBrowse,
  PENCIL_HOLD_MS, PENCIL_DRIFT_PX, PENCIL_TAP_MS, PENCIL_DOUBLE_TAP_MS, PENCIL_DOUBLE_TAP_PX,
} from './pencilGestures'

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

type Tap = { shape: TLDrawShape | TLHighlightShape; at: number; point: { x: number; y: number }; mark: string | null }

/** Ink starts immediately. Only completion of a short dab waits for a possible
 * second tap. A hold removes its own provisional ink before entering eraser. */
export class PencilDrawing extends Drawing {
  static override id = 'drawing'
  private down?: TLPointerEventInfo
  private downAt = 0
  private origin = { x: 0, y: 0 }
  private moved = false
  private holdTimer?: ReturnType<typeof setTimeout>
  private tapTimer?: ReturnType<typeof setTimeout>
  private firstTap?: Tap
  private waitingForTap = false

  override onEnter(info: TLPointerEventInfo) {
    super.onEnter(info)
    rememberDrawingTool(this.editor)
    this.startPointer(info)
    window.addEventListener('blur', this.onBlur)
    document.addEventListener('visibilitychange', this.onVisibility)
    window.addEventListener('pointercancel', this.onPointerLost, true)
    window.addEventListener('lostpointercapture', this.onPointerLost, true)
  }

  private startPointer(info: TLPointerEventInfo) {
    this.down = isPlainPencil(info) ? info : undefined
    this.downAt = Date.now()
    this.origin = { ...this.editor.inputs.getCurrentScreenPoint() }
    this.moved = false
    this.waitingForTap = false
    if (!this.down) return
    this.holdTimer = setTimeout(() => {
      if (!this.getIsActive() || !this.editor.inputs.getIsPointing() || this.moved || !this.down) return
      this.commitFirstTap()
      this.removeProvisionalInk()
      beginPencilErase(this.editor, this.down)
    }, PENCIL_HOLD_MS)
  }

  override onPointerDown(info: TLPointerEventInfo) {
    if (!this.waitingForTap) return
    clearTimeout(this.tapTimer)
    const point = this.editor.inputs.getCurrentScreenPoint()
    if (!this.firstTap || !isPlainPencil(info) || Date.now() - this.firstTap.at > PENCIL_DOUBLE_TAP_MS ||
        distance(point, this.firstTap.point) > PENCIL_DOUBLE_TAP_PX) {
      this.commitFirstTap()
    }
    // A second ordinary stroke also starts immediately; if it stays a brief
    // tap, only these two provisional shapes are removed on release.
    this.initialShape = undefined
    super.onEnter(info)
    this.startPointer(info)
  }

  override onPointerMove(info: TLPointerEventInfo) {
    if (this.waitingForTap || !this.editor.inputs.getIsPointing()) return
    if (distance(this.origin, this.editor.inputs.getCurrentScreenPoint()) > PENCIL_DRIFT_PX) {
      this.moved = true
      clearTimeout(this.holdTimer)
      this.commitFirstTap()
    }
    super.onPointerMove(info)
  }

  override onPointerUp(info: TLPointerEventInfo) {
    clearTimeout(this.holdTimer)
    const quickTap = this.down && !this.moved &&
      distance(this.origin, this.editor.inputs.getCurrentScreenPoint()) <= PENCIL_DRIFT_PX &&
      Date.now() - this.downAt <= PENCIL_TAP_MS
    if (!quickTap || !this.initialShape) {
      this.commitFirstTap()
      super.onPointerUp(info)
      return
    }
    if (this.firstTap) {
      const mark = this.firstTap.mark
      this.editor.deleteShapes([this.firstTap.shape.id, this.initialShape.id])
      if (mark) this.editor.squashToMark(mark)
      this.firstTap = undefined
      this.initialShape = undefined
      this.editor.cancelDoubleClick()
      togglePencilBrowse(this.editor)
      return
    }
    this.firstTap = { shape: this.initialShape, at: Date.now(), point: { ...this.origin }, mark: this.markId }
    this.waitingForTap = true
    this.tapTimer = setTimeout(() => {
      this.firstTap = undefined
      this.waitingForTap = false
      this.complete()
    }, PENCIL_DOUBLE_TAP_MS)
  }

  private commitFirstTap() {
    if (!this.firstTap) return
    this.editor.updateShape({ id: this.firstTap.shape.id, type: this.firstTap.shape.type, props: { isComplete: true } })
    this.firstTap = undefined
    clearTimeout(this.tapTimer)
  }

  private removeProvisionalInk() {
    if (!this.initialShape) return
    this.editor.deleteShape(this.initialShape.id)
    if (this.markId) this.editor.squashToMark(this.markId)
    this.initialShape = undefined
  }

  private onBlur = () => {
    if (!this.down) return
    if (!this.moved && this.editor.inputs.getIsPointing()) this.removeProvisionalInk()
    this.editor.cancel()
  }
  private onVisibility = () => { if (document.hidden) this.onBlur() }
  private onPointerLost = (event: PointerEvent) => {
    if (this.down?.pointerId === event.pointerId && this.editor.inputs.getIsPointing()) this.onBlur()
  }

  override onExit() {
    clearTimeout(this.holdTimer)
    clearTimeout(this.tapTimer)
    this.commitFirstTap()
    this.down = undefined
    this.waitingForTap = false
    window.removeEventListener('blur', this.onBlur)
    document.removeEventListener('visibilitychange', this.onVisibility)
    window.removeEventListener('pointercancel', this.onPointerLost, true)
    window.removeEventListener('lostpointercapture', this.onPointerLost, true)
    super.onExit()
  }
}
