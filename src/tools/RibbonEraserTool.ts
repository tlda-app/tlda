/**
 * RibbonEraserTool — custom eraser that handles locked understanding-line shapes.
 *
 * TLDraw's built-in eraser excludes locked shapes from hit testing entirely.
 * Understanding-line shapes are locked (to prevent selection/move interference),
 * but the eraser should delete them (bare lane = unchecked).
 *
 * Approach: extend TLDraw's Erasing/Pointing child states to additionally track
 * understanding-line shapes the scribble passes over. On complete, those shapes
 * are deleted via store.remove() (deleteShapes silently skips locked shapes).
 */
import {
  StateNode,
  pointInPolygon,
} from '@tldraw/editor'
import type {
  TLStateNodeConstructor,
  TLPointerEventInfo,
  TLShapeId,
  TLViewportId,
} from '@tldraw/editor'
import { getHumanId } from '../fleet/fleet-data.mjs'
import { distance, hasInternalPointerCapture, isPlainPencil, PENCIL_HOLD_DRIFT_PX, togglePencilBrowse } from './pencilGestures'
import { beginPenToolWheel, ensureEditorPenWheel } from './penToolWheel'

// Not in type declarations but exists at runtime
const isAccelKey = (inputs: any): boolean =>
  navigator.platform.toLowerCase().includes('mac') ? inputs.metaKey : inputs.ctrlKey

class RibbonEraserIdle extends StateNode {
  static override id = 'idle'

  override onPointerDown(info: TLPointerEventInfo) {
    this.parent.transition('pointing', info)
  }

  override onCancel() {
    this.editor.setCurrentTool('select')
  }
}

class RibbonEraserPointing extends StateNode {
  static override id = 'pointing'
  private wheel?: ReturnType<typeof beginPenToolWheel>
  private origin = { x: 0, y: 0 }

  _isHoldingAccelKey = false

  override onEnter(info: TLPointerEventInfo) {
    const tool = this.parent as RibbonEraserTool
    tool.viewportId = info.viewportId
    this._isHoldingAccelKey = isAccelKey(this.editor.inputs)
    this.origin = { ...this.editor.inputs.getCurrentScreenPoint() }
    if (isPlainPencil(info) && !tool.isTemporary()) this.wheel = beginPenToolWheel(this.editor, {
      pointerId: info.pointerId, start: { x: info.point.x, y: info.point.y }, sources: [window],
      toScreen: event => ({ x: event.clientX, y: event.clientY }), consume: true, onSolid: () => this.cancel(),
    })

    const zoomLevel = tool.getInputZoom()
    const currentPageShapesSorted = tool.getInputShapes()
    const currentPagePoint = this.editor.inputs.getCurrentPagePoint()

    const erasing = new Set<TLShapeId>()
    const initialSize = erasing.size

    for (let n = currentPageShapesSorted.length, i = n - 1; i >= 0; i--) {
      const shape = currentPageShapesSorted[i]
      if (this.editor.isShapeOrAncestorLocked(shape) || this.editor.isShapeOfType(shape, 'group')) {
        continue
      }
      if (
        this.editor.isPointInShape(shape, currentPagePoint, {
          hitInside: false,
          margin: this.editor.options.hitTestMargin / zoomLevel,
        })
      ) {
        const hitShape = this.editor.getOutermostSelectableShape(shape)
        if (this.editor.isShapeOfType(hitShape, 'frame') && erasing.size > initialSize) break
        erasing.add(hitShape.id)
        if (this._isHoldingAccelKey) break
      }
    }

    this.editor.setErasingShapes([...erasing])

    // Point-erase understanding-line shapes (locked, so invisible to normal eraser)
    const userId = getHumanId()
    if (userId) {
      for (const shape of this.editor.getCurrentPageShapes()) {
        if ((shape.type as string) !== 'understanding-line') continue
        const p = shape.props as Record<string, unknown>
        if (p.userId !== userId || p.status === 'unchecked') continue
        const bounds = this.editor.getShapePageBounds(shape.id)
        if (!bounds) continue
        if (currentPagePoint.x <= bounds.maxX + 10 &&
            currentPagePoint.y >= bounds.minY && currentPagePoint.y <= bounds.maxY) {
          ;(this.parent as RibbonEraserTool)._ribbonShapesToReset.add(shape.id)
        }
      }
    }
  }

  override onKeyUp() { this._isHoldingAccelKey = isAccelKey(this.editor.inputs) }
  override onKeyDown() { this._isHoldingAccelKey = isAccelKey(this.editor.inputs) }

  override onLongPress(info: TLPointerEventInfo) {
    if (!this.wheel) this.parent.transition('erasing', info)
  }

  override onExit(_info: any, to: string) {
    if (!this.wheel?.isSolid()) this.wheel?.cancel()
    this.wheel = undefined
    if (to !== 'erasing') {
      this.editor.setErasingShapes([])
    }
  }

  override onPointerMove(info: TLPointerEventInfo) {
    if (this._isHoldingAccelKey) return
    if (this.wheel) {
      if (distance(this.origin, this.editor.inputs.getCurrentScreenPoint()) > PENCIL_HOLD_DRIFT_PX) {
        this.parent.transition('erasing', info)
      }
      return
    }
    if (this.editor.inputs.getIsDragging()) {
      this.parent.transition('erasing', info)
    }
  }

  override onPointerUp() { this.complete(true) }
  override onCancel() { this.cancel() }
  override onComplete() { this.complete() }
  override onInterrupt() { this.cancel() }

  complete(released = false) {
    const tool = this.parent as RibbonEraserTool
    const erasingShapeIds = this.editor.getErasingShapeIds()
    let erased = false
    if (erasingShapeIds.length) {
      this.editor.markHistoryStoppingPoint('erase end')
      erased = tool.deleteHits(erasingShapeIds)
    }

    // Delete ribbon shapes (locked, so use store.remove directly)
    if (tool._ribbonShapesToReset.size > 0) {
      erased = tool.deleteHits([...tool._ribbonShapesToReset], true) || erased
      tool._ribbonShapesToReset.clear()
    }

    tool.finish(released ? erased : undefined)
  }

  cancel() {
    (this.parent as RibbonEraserTool)._ribbonShapesToReset.clear()
    this.editor.setErasingShapes([])
    ;(this.parent as RibbonEraserTool).finish()
  }
}

class RibbonErasing extends StateNode {
  static override id = 'erasing'

  private scribbleId = 'id'
  private markId = ''
  private excludedShapeIds = new Set<TLShapeId>()

  _isHoldingAccelKey = false
  _firstErasingShapeId: TLShapeId | null = null
  _erasingShapeIds: TLShapeId[] = []

  override onEnter() {
    this._isHoldingAccelKey = isAccelKey(this.editor.inputs)
    this._firstErasingShapeId = this.editor.getErasingShapeIds()[0]
    this._erasingShapeIds = this.editor.getErasingShapeIds()

    this.markId = this.editor.markHistoryStoppingPoint('erase scribble begin')

    const originPagePoint = this.editor.inputs.getOriginPagePoint()
    this.excludedShapeIds = new Set(
      this.editor
        .getCurrentPageShapes()
        .filter((shape) => {
          if (this.editor.isShapeOrAncestorLocked(shape)) return true
          if (
            this.editor.isShapeOfType(shape, 'group') ||
            this.editor.isShapeOfType(shape, 'frame')
          ) {
            const pointInShapeShape = this.editor.getPointInShapeSpace(shape, originPagePoint)
            const geometry = this.editor.getShapeGeometry(shape)
            return geometry.bounds.containsPoint(pointInShapeShape)
          }
          return false
        })
        .map((shape) => shape.id)
    )

    const scribble = this.editor.scribbles.addScribble({
      color: 'muted-1',
      size: 12,
    })
    this.scribbleId = scribble.id

    this.update()
  }

  private pushPointToScribble() {
    const { x, y } = this.editor.inputs.getCurrentPagePoint()
    this.editor.scribbles.addPoint(this.scribbleId, x, y)
  }

  override onExit() {
    this.editor.setErasingShapes([])
    this.editor.scribbles.stop(this.scribbleId)
  }

  override onPointerMove() { this.update() }
  override onPointerUp() { this.complete(true) }
  override onCancel() { this.cancel() }
  override onInterrupt() { if ((this.parent as RibbonEraserTool).isTemporary()) this.cancel() }
  override onComplete() { this.complete() }
  override onKeyUp() { this._isHoldingAccelKey = isAccelKey(this.editor.inputs); this.update() }
  override onKeyDown() { this._isHoldingAccelKey = isAccelKey(this.editor.inputs); this.update() }

  update() {
    const { editor, excludedShapeIds } = this
    const erasingShapeIds = editor.getErasingShapeIds()
    const tool = this.parent as RibbonEraserTool
    const zoomLevel = tool.getInputZoom()
    const currentPageShapes = tool.getInputShapes()
    const currentPagePoint = editor.inputs.getCurrentPagePoint()
    const previousPagePoint = editor.inputs.getPreviousPagePoint()

    this.pushPointToScribble()

    const erasing = new Set<TLShapeId>(erasingShapeIds)
    const minDist = this.editor.options.hitTestMargin / zoomLevel

    for (const shape of currentPageShapes) {
      if (editor.isShapeOfType(shape, 'group')) continue
      const pageMask = editor.getShapeMask(shape.id)
      if (pageMask && !pointInPolygon(currentPagePoint, pageMask)) continue

      const geometry = editor.getShapeGeometry(shape)
      const pageTransform = editor.getShapePageTransform(shape)
      if (!geometry || !pageTransform) continue
      const pt = pageTransform.clone().invert()
      const A = pt.applyToPoint(previousPagePoint)
      const B = pt.applyToPoint(currentPagePoint)

      const { bounds } = geometry
      if (
        bounds.minX - minDist > Math.max(A.x, B.x) ||
        bounds.minY - minDist > Math.max(A.y, B.y) ||
        bounds.maxX + minDist < Math.min(A.x, B.x) ||
        bounds.maxY + minDist < Math.min(A.y, B.y)
      ) {
        continue
      }

      if (geometry.hitTestLineSegment(A, B, minDist)) {
        erasing.add(editor.getOutermostSelectableShape(shape).id)
      }

      this._erasingShapeIds = [...erasing]
    }

    if (this._isHoldingAccelKey && this._firstErasingShapeId) {
      if (this._firstErasingShapeId && this.editor.getShape(this._firstErasingShapeId)) {
        editor.setErasingShapes([this._firstErasingShapeId])
      }
      return
    }

    this.editor.setErasingShapes(this._erasingShapeIds.filter((id) => !excludedShapeIds.has(id)))

    // Track understanding-line shapes the scribble passes over (locked, invisible to normal eraser)
    const userId = getHumanId()
    if (userId) {
      const tool = this.parent as RibbonEraserTool
      for (const shape of this.editor.getCurrentPageShapes()) {
        if ((shape.type as string) !== 'understanding-line') continue
        const p = shape.props as Record<string, unknown>
        if (p.userId !== userId || p.status === 'unchecked') continue
        const bounds = this.editor.getShapePageBounds(shape.id)
        if (!bounds) continue
        if (currentPagePoint.x <= bounds.maxX + 10 &&
            currentPagePoint.y >= bounds.minY && currentPagePoint.y <= bounds.maxY) {
          tool._ribbonShapesToReset.add(shape.id)
        }
      }
    }
  }

  complete(released = false) {
    const { editor } = this
    const tool = this.parent as RibbonEraserTool
    let erased = tool.deleteHits(editor.getCurrentPageState().erasingShapeIds)

    // Delete ribbon shapes (bare lane = unchecked)
    if (tool._ribbonShapesToReset.size > 0) {
      erased = tool.deleteHits([...tool._ribbonShapesToReset], true) || erased
      tool._ribbonShapesToReset.clear()
    }

    tool.finish(released ? erased : undefined)
    this._erasingShapeIds = []
    this._firstErasingShapeId = null
  }

  cancel() {
    this.editor.bailToMark(this.markId)
    ;(this.parent as RibbonEraserTool)._ribbonShapesToReset.clear()
    ;(this.parent as RibbonEraserTool).finish()
  }
}

export class RibbonEraserTool extends StateNode {
  static override id = 'eraser'
  static override initial = 'idle'
  static override isLockable = false
  static override children(): TLStateNodeConstructor[] {
    return [RibbonEraserIdle, RibbonEraserPointing, RibbonErasing]
  }

  _ribbonShapesToReset = new Set<TLShapeId>()
  viewportId?: TLViewportId
  private returnToTool?: string
  private pointerId?: number

  override onEnter(info?: { returnToTool?: string; pointerId?: number }) {
    ensureEditorPenWheel(this.editor)
    this.returnToTool = info?.returnToTool
    this.pointerId = info?.pointerId
    this.editor.setCursor({ type: 'cross', rotation: 0 })
    window.addEventListener('blur', this.onBlur)
    document.addEventListener('visibilitychange', this.onVisibility)
    window.addEventListener('pointercancel', this.onPointerLost, true)
    window.addEventListener('lostpointercapture', this.onPointerLost, true)
  }

  isTemporary() { return !!this.returnToTool }

  getInputZoom() {
    return this.viewportId ? this.editor.getViewport(this.viewportId).camera.z : this.editor.getZoomLevel()
  }

  getInputShapes() {
    if (!this.viewportId) return this.editor.getCurrentPageRenderingShapesSorted()
    const culled = this.editor.getCulledShapes({ viewportId: this.viewportId })
    return this.editor.getCurrentPageShapesSorted().filter(shape => !culled.has(shape.id) && !this.editor.isShapeHidden(shape.id))
  }

  deleteHits(ids: TLShapeId[], locked = false) {
    const existing = ids.filter(id => this.editor.getShape(id))
    if (locked) this.editor.store.remove(existing)
    else this.editor.deleteShapes(existing)
    return existing.some(id => !this.editor.getShape(id))
  }

  finish(erased?: boolean) {
    const tool = this.returnToTool
    this.returnToTool = undefined
    if (tool) {
      this.editor.setCurrentTool(tool)
      if (erased === false) togglePencilBrowse(this.editor)
    }
    else this.transition('idle')
  }

  private cancelTemporary = () => {
    if (this.returnToTool) this.editor.cancel()
  }
  // Match Browse: iframe focus is internal; only leaving the app cancels.
  private onBlur = () => { if (!document.hasFocus()) this.cancelTemporary() }
  private onVisibility = () => { if (document.hidden) this.cancelTemporary() }
  private onPointerLost = (event: PointerEvent) => {
    if (!this.returnToTool || this.pointerId !== event.pointerId || !this.editor.inputs.getIsPointing()) return
    if (event.type === 'lostpointercapture' && hasInternalPointerCapture(event.target, event.pointerId, this.editor.getContainer())) return
    this.cancelTemporary()
  }

  override onExit() {
    this.viewportId = undefined
    this.returnToTool = undefined
    this.pointerId = undefined
    this._ribbonShapesToReset.clear()
    this.editor.setErasingShapes([])
    window.removeEventListener('blur', this.onBlur)
    document.removeEventListener('visibilitychange', this.onVisibility)
    window.removeEventListener('pointercancel', this.onPointerLost, true)
    window.removeEventListener('lostpointercapture', this.onPointerLost, true)
  }
}
