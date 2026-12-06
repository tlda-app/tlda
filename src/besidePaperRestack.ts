import { createShapeId, type Editor, type TLShape, type TLShapeId } from 'tldraw'
import type { SvgPage } from './loaders/types'
import { BESIDE_PAPER_ROLE, besidePaperX, paperPageTop, stackBesidePaper } from './loaders/besidePaper'
import { ColumnHandle } from './hooks/columnHandle'
import { createPageColumnHandleSurfaceRequest, pageColumnHandleShapeMeta } from './wm/page-column-surface'
import { requestManagedSurface } from './wm/managed-surfaces'
import { getDeviceId, getHumanId, isDeviceReady, whenDeviceReady } from './fleet/fleet-data.mjs'
import { isPaperLeanVisible, registerPaperLeanEditor, subscribePaperLeanVisibility } from './paperLeanVisibility'

// The paper's Lean sections, kept beside their pages. They grow to their
// content once they render; when one does, the sections below it move down so
// none overlaps the next, and each still starts level with its page where
// there is room. The set moves as one by the same handle as the history
// column (columnHandle.ts): up or down, or sideways on a strongly horizontal
// drag. Where it was put is remembered for the project, on this device.

type Offset = { dx: number; dy: number }
const offsetKey = (project: string) => `tlda-paper-lean-offset:${project}`

function readOffset(project: string): Offset {
  try {
    const value = JSON.parse(localStorage.getItem(offsetKey(project)) || 'null')
    if (Number.isFinite(value?.dx) && Number.isFinite(value?.dy)) return { dx: value.dx, dy: value.dy }
  } catch { /* none remembered */ }
  return { dx: 0, dy: 0 }
}

function writeOffset(project: string, offset: Offset) {
  try { localStorage.setItem(offsetKey(project), JSON.stringify(offset)) } catch { /* this visit only */ }
}

function isCompareColumnShape(shape: TLShape | undefined): boolean {
  return (shape?.meta as { managedKind?: string } | undefined)?.managedKind === 'page-column'
}

export function compareColumnRightEdge(editor: Editor): number | null {
  let maxRight: number | null = null
  for (const shape of editor.getCurrentPageShapes()) {
    if (!isCompareColumnShape(shape)) continue
    const w = (shape.props as { w?: number } | undefined)?.w ?? 0
    const right = shape.x + w
    if (Number.isFinite(right)) maxRight = maxRight === null ? right : Math.max(maxRight, right)
  }
  return maxRight
}

const watched = new WeakMap<Editor, () => void>()

export function watchBesidePaper(editor: Editor, parts: SvgPage[], paper: SvgPage[], project: string) {
  watched.get(editor)?.()
  watched.delete(editor)
  const sections = parts.filter(part => part.tldaRole === BESIDE_PAPER_ROLE)
  if (!sections.length || !paper.length) return
  const ids = sections.map(part => part.shapeId as TLShapeId)
  const tops = sections.map(part => paperPageTop(paper, part.paperPage))
  const start = paper[0].bounds.y
  const offset = readOffset(project)
  const currentX = () => besidePaperX(paper, { compareColumnRight: compareColumnRightEdge(editor) }) + offset.dx

  let handle: ColumnHandle | null = null
  let disposed = false
  const handleId = createShapeId(`paper-lean-handle-${project}`)
  const unregisterEditor = registerPaperLeanEditor(editor, project, sections)

  // Local-only visibility & drag-rail hover styling: never mutates shared Yjs shapes.
  const styleEl = typeof window !== 'undefined' && window.document?.head
    ? (() => {
        const el = window.document.createElement('style')
        el.dataset.paperLeanVisibility = project
        window.document.head.appendChild(el)
        return el
      })()
    : null

  const applyLocalVisibility = () => {
    if (!styleEl || disposed) return
    if (!isPaperLeanVisible(project)) {
      const selectors = [...ids, handleId].map(id => `[data-shape-id="${id}"]`).join(',\n')
      styleEl.textContent = `${selectors} {\n  visibility: hidden !important;\n  opacity: 0 !important;\n  pointer-events: none !important;\n}\n`
      return
    }
    // Visible state: give the drag rail a discoverable hover cue and grab cursor.
    styleEl.textContent = `[data-shape-id="${handleId}"] {\n  cursor: grab;\n  transition: opacity 0.15s ease;\n}\n[data-shape-id="${handleId}"]:hover {\n  opacity: 0.78 !important;\n}\n`
  }
  const unsubVisibility = subscribePaperLeanVisibility(applyLocalVisibility)
  applyLocalVisibility()

  const syncHandleX = (x: number) => {
    if (!handle) return
    const shape = editor.getShape(handle.id)
    const targetX = x - 10
    if (shape && Math.abs(shape.x - targetX) > 0.5) {
      handle.moveTo(targetX, shape.y)
    }
  }

  const restack = () => {
    if (disposed) return
    const shapes = ids.map(id => editor.getShape(id))
    if (shapes.some(shape => !shape)) return
    const ys = stackBesidePaper(tops.map(top => top === null ? null : top + offset.dy), shapes.map(shape => (shape!.props as { h: number }).h), start + offset.dy)
    const x = currentX()
    const moves = shapes.flatMap((shape, i) => shape!.y === ys[i] && shape!.x === x ? [] : [{ id: shape!.id, type: shape!.type, x, y: ys[i] }])
    if (moves.length) editor.run(() => editor.updateShapes(moves), { history: 'ignore', ignoreShapeLock: true })
    syncHandleX(x)
  }

  let scheduled = false
  const scheduleRestack = () => {
    if (scheduled || disposed) return
    scheduled = true
    queueMicrotask(() => { scheduled = false; restack() })
  }

  const stops = [
    editor.store.sideEffects.registerAfterChangeHandler('shape', (before, after) => {
      if (ids.includes(after.id)) {
        if ((before.props as { h?: number }).h !== (after.props as { h?: number }).h) restack()
        return
      }
      if (isCompareColumnShape(after) && (before.x !== after.x || (before.props as { w?: number }).w !== (after.props as { w?: number }).w)) {
        scheduleRestack()
      }
    }),
    editor.store.sideEffects.registerAfterCreateHandler('shape', shape => {
      if (isCompareColumnShape(shape)) scheduleRestack()
    }),
    editor.store.sideEffects.registerAfterDeleteHandler('shape', shape => {
      if (isCompareColumnShape(shape)) scheduleRestack()
    }),
  ]

  // The handle needs its viewer's identity, as the history column's does;
  // identity can resolve after the parts are laid out.
  const createHandle = () => {
    if (disposed || handle || !isDeviceReady() || !getHumanId() || !getDeviceId()) return
    const owner = { userId: getHumanId(), deviceId: getDeviceId() }
    const source = `paper-lean:${project}`
    handle = new ColumnHandle(editor, {
      id: handleId,
      opacity: 0.3,
      meta: bounds => pageColumnHandleShapeMeta(requestManagedSurface(window, createPageColumnHandleSurfaceRequest({ columnKey: `paper-lean-${project}`, bounds, owner, source }))),
      onDrag: (dx, dy) => {
        offset.dx += dx
        offset.dy += dy
        writeOffset(project, offset)
        restack()
      },
    })
    const existing = editor.getShape(handle.id)
    if (existing) editor.deleteShapes([existing.id])
    handle.create(currentX() - 10, start + offset.dy)
  }
  if (isDeviceReady()) createHandle()
  else void whenDeviceReady().then(createHandle)

  watched.set(editor, () => {
    disposed = true
    stops.forEach(s => s())
    unsubVisibility()
    unregisterEditor()
    styleEl?.remove()
    handle?.destroy()
  })
  restack()
}
