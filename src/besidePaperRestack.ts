import type { Editor, TLShapeId } from 'tldraw'
import type { SvgPage } from './loaders/types'
import { BESIDE_PAPER_ROLE, paperPageTop, stackBesidePaper } from './loaders/besidePaper'

// The paper's Lean sections grow to their content once they render. When one
// does, the sections below it move down so none overlaps the next, and each
// still starts level with its page where there is room.
const watched = new WeakMap<Editor, () => void>()

export function watchBesidePaper(editor: Editor, parts: SvgPage[], paper: SvgPage[]) {
  watched.get(editor)?.()
  watched.delete(editor)
  const sections = parts.filter(part => part.tldaRole === BESIDE_PAPER_ROLE)
  if (!sections.length || !paper.length) return
  const ids = sections.map(part => part.shapeId as TLShapeId)
  const tops = sections.map(part => paperPageTop(paper, part.paperPage))
  const start = paper[0].bounds.y
  const restack = () => {
    const shapes = ids.map(id => editor.getShape(id))
    if (shapes.some(shape => !shape)) return
    const ys = stackBesidePaper(tops, shapes.map(shape => (shape!.props as { h: number }).h), start)
    const moves = shapes.flatMap((shape, i) => shape!.y === ys[i] ? [] : [{ id: shape!.id, type: shape!.type, y: ys[i] }])
    if (moves.length) editor.run(() => editor.updateShapes(moves), { history: 'ignore', ignoreShapeLock: true })
  }
  const stop = editor.store.sideEffects.registerAfterChangeHandler('shape', (before, after) => {
    if (!ids.includes(after.id)) return
    if ((before.props as { h?: number }).h !== (after.props as { h?: number }).h) restack()
  })
  watched.set(editor, stop)
  restack()
}
