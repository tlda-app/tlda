import type { Editor, IndexKey, TLLineShape, TLRecord, TLShape, TLShapeId, TLShapePartial } from 'tldraw'

// The handle a column beside the paper is moved by: a faint, very tall line
// near the column's left edge. Dragging it moves the column up or down; a
// drag that is strongly horizontal moves it left or right instead. The
// history column (usePageColumn) and the paper's Lean (besidePaperRestack)
// use this one handle. A line shape hides its selection bounds, so clicking
// it shows no box; deleted by accident (eraser, a sweep), it comes back.

export const COLUMN_HANDLE_HEIGHT = 99999
const AXIS_RATIO = 3  // a drag must be this much more horizontal than vertical to move sideways

/** The part of a drag the column follows: vertical by default, horizontal only when strongly so. */
export function axisLockedDrag(dx: number, dy: number) {
  return { dx: Math.abs(dx) > Math.abs(dy) * AXIS_RATIO ? dx : 0, dy }
}

type Bounds = { x: number; y: number; w: number; h: number }

export interface ColumnHandleOptions {
  id: TLShapeId
  /** The handle's surface metadata at a position. */
  meta: (bounds: Bounds) => TLShape['meta']
  /** A drag, axis-locked, after the handle has moved to (x, y). Runs outside the store listener. */
  onDrag: (dx: number, dy: number, at: { x: number; y: number }) => void
  /** Resting opacity of the vertical rail (defaults to 0.05). */
  opacity?: number
  /** Line weight of the vertical rail (defaults to 's'). */
  size?: 's' | 'm' | 'l' | 'xl'
}

export class ColumnHandle {
  private pos: { x: number; y: number } | null = null
  private unsub: (() => void) | null = null
  private destroyed = false

  private editor: Editor
  private options: ColumnHandleOptions

  constructor(editor: Editor, options: ColumnHandleOptions) {
    this.editor = editor
    this.options = options
  }

  get id() { return this.options.id }

  private shape(x: number, y: number): TLShapePartial<TLLineShape> {
    return {
      id: this.options.id,
      type: 'line',
      x, y, isLocked: false, opacity: this.options.opacity ?? 0.05,
      props: {
        points: {
          a1: { id: 'a1', index: 'a1' as IndexKey, x: 0, y: 0 },
          a2: { id: 'a2', index: 'a2' as IndexKey, x: 0, y: COLUMN_HANDLE_HEIGHT },
        },
        color: 'grey', dash: 'solid', size: this.options.size ?? 's', spline: 'line', scale: 1,
      },
      meta: this.options.meta({ x, y, w: 1, h: COLUMN_HANDLE_HEIGHT }),
    }
  }

  /** Place the handle with its middle at `middleY`, and start following drags. */
  create(x: number, middleY: number) {
    const y = middleY - COLUMN_HANDLE_HEIGHT / 2
    this.editor.createShape(this.shape(x, y))
    this.pos = { x, y }
    this.unsub = this.editor.store.listen(({ changes }) => {
      if (this.destroyed) return
      for (const r of Object.values(changes.removed) as TLRecord[]) {
        if (r.typeName !== 'shape' || r.id !== this.options.id) continue
        const at = this.pos || { x: r.x, y: r.y }
        setTimeout(() => { if (!this.destroyed) this.editor.createShape(this.shape(at.x, at.y)) }, 50)
      }
      for (const [, rec] of Object.values(changes.updated) as [TLRecord, TLRecord][]) {
        if (rec.typeName !== 'shape' || rec.id !== this.options.id) continue
        const prev = this.pos
        if (!prev) { this.pos = { x: rec.x, y: rec.y }; return }
        const dx = rec.x - prev.x
        const dy = rec.y - prev.y
        this.pos = { x: rec.x, y: rec.y }
        if (Math.abs(dy) < 0.5 && Math.abs(dx) < 0.5) return
        const drag = axisLockedDrag(dx, dy)
        // Store writes cannot happen inside a listener.
        setTimeout(() => {
          if (this.destroyed) return
          this.writeMeta(rec.x, rec.y)
          this.options.onDrag(drag.dx, drag.dy, { x: rec.x, y: rec.y })
        }, 0)
      }
    })
  }

  private writeMeta(x: number, y: number) {
    const handle = this.editor.getShape(this.options.id)
    if (!handle) return
    this.editor.updateShape({ id: handle.id, type: handle.type, meta: { ...handle.meta, ...this.options.meta({ x, y, w: 1, h: COLUMN_HANDLE_HEIGHT }) } })
  }

  /** Move the handle without it counting as a drag. */
  moveTo(x: number, y: number) {
    const handle = this.editor.getShape(this.options.id)
    if (!handle) return
    // Recorded before writing so the drag listener does not apply this move.
    this.pos = { x, y }
    this.editor.updateShape({ id: handle.id, type: handle.type, x, y, meta: { ...handle.meta, ...this.options.meta({ x, y, w: 1, h: COLUMN_HANDLE_HEIGHT }) } })
  }

  moveBy(dx: number, dy: number) {
    const handle = this.editor.getShape(this.options.id)
    if (handle) this.moveTo(handle.x + dx, handle.y + dy)
  }

  destroy() {
    this.destroyed = true
    this.unsub?.()
    this.unsub = null
    const handle = this.editor.getShape(this.options.id)
    if (handle) {
      if (handle.isLocked) this.editor.updateShape({ id: handle.id, type: handle.type, isLocked: false })
      this.editor.deleteShapes([handle.id])
    }
  }
}
