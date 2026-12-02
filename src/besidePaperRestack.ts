import { createShapeId, type Editor, type TLShapeId } from 'tldraw'
import type { SvgPage } from './loaders/types'
import { BESIDE_PAPER_ROLE, besidePaperX, paperPageTop, stackBesidePaper } from './loaders/besidePaper'
import { ColumnHandle } from './hooks/columnHandle'
import { createPageColumnHandleSurfaceRequest, pageColumnHandleShapeMeta } from './wm/page-column-surface'
import { requestManagedSurface } from './wm/managed-surfaces'
import { getDeviceId, getHumanId, isDeviceReady, whenDeviceReady } from './fleet/fleet-data.mjs'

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

const watched = new WeakMap<Editor, () => void>()

export function watchBesidePaper(editor: Editor, parts: SvgPage[], paper: SvgPage[], project: string) {
  watched.get(editor)?.()
  watched.delete(editor)
  const sections = parts.filter(part => part.tldaRole === BESIDE_PAPER_ROLE)
  if (!sections.length || !paper.length) return
  const ids = sections.map(part => part.shapeId as TLShapeId)
  const tops = sections.map(part => paperPageTop(paper, part.paperPage))
  const start = paper[0].bounds.y
  const baseX = besidePaperX(paper)
  const offset = readOffset(project)

  const restack = () => {
    const shapes = ids.map(id => editor.getShape(id))
    if (shapes.some(shape => !shape)) return
    const ys = stackBesidePaper(tops.map(top => top === null ? null : top + offset.dy), shapes.map(shape => (shape!.props as { h: number }).h), start + offset.dy)
    const x = baseX + offset.dx
    const moves = shapes.flatMap((shape, i) => shape!.y === ys[i] && shape!.x === x ? [] : [{ id: shape!.id, type: shape!.type, x, y: ys[i] }])
    if (moves.length) editor.run(() => editor.updateShapes(moves), { history: 'ignore', ignoreShapeLock: true })
  }

  const stop = editor.store.sideEffects.registerAfterChangeHandler('shape', (before, after) => {
    if (!ids.includes(after.id)) return
    if ((before.props as { h?: number }).h !== (after.props as { h?: number }).h) restack()
  })

  // The handle needs its viewer's identity, as the history column's does;
  // identity can resolve after the parts are laid out.
  let handle: ColumnHandle | null = null
  let disposed = false
  const createHandle = () => {
    if (disposed || handle || !isDeviceReady() || !getHumanId() || !getDeviceId()) return
    const owner = { userId: getHumanId(), deviceId: getDeviceId() }
    const source = `paper-lean:${project}`
    handle = new ColumnHandle(editor, {
      id: createShapeId(`paper-lean-handle-${project}`),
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
    handle.create(baseX + offset.dx - 10, start + offset.dy)
  }
  if (isDeviceReady()) createHandle()
  else void whenDeviceReady().then(createHandle)

  watched.set(editor, () => { disposed = true; stop(); handle?.destroy() })
  restack()
}
