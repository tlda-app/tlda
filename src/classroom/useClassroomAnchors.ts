import { useEffect } from 'react'
import type { Editor, TLShape, TLShapeId } from 'tldraw'
import { htmlIframeElements } from '../htmlIframeRegistry'
import type { StickyAnchor } from './stickyAnchor'

/** Same local placement/drag offsets as stickyAnchor, from existing frame geometry. */
export function useClassroomAnchors(layer: Editor | null, documentEditor: Editor | null) {
  useEffect(() => {
    if (!layer || !documentEditor) return
    const positions = new Map<string, { x: number; y: number }>()
    let placing = false
    const anchor = (shape: TLShape) => (shape.meta as { anchor?: StickyAnchor }).anchor
    const apply = () => {
      if (placing || layer.isDisposed || documentEditor.isDisposed) return
      const updates: TLShape[] = []
      for (const shape of layer.getCurrentPageShapes()) {
        if ((shape.type as string) !== 'av-sticky') continue
        const at = anchor(shape)
        const position = at && (positions.get(at.exerciseId) || positions.get(`ans-${at.exerciseId}`))
        if (!at || !position || !Number.isFinite(at.dy)) continue
        const x = at.dx === undefined ? shape.x : position.x + at.dx
        const y = position.y + at.dy
        if (Math.abs(x - shape.x) > 0.5 || Math.abs(y - shape.y) > 0.5) updates.push({ ...shape, x, y })
      }
      if (updates.length) {
        placing = true
        try { layer.store.mergeRemoteChanges(() => layer.store.put(updates)) } finally { placing = false }
      }
    }
    const receive = (event: MessageEvent) => {
      if (event.data?.type !== 'tlda-headings' || !event.data.markingPositions) return
      const frame = htmlIframeElements.get(event.data.shapeId)
      const page = documentEditor.getShape(event.data.shapeId as TLShapeId)
      if (!frame || !page || event.source !== frame.contentWindow || event.origin !== new URL(frame.src).origin || !frame.offsetWidth) return
      const frameRect = frame.getBoundingClientRect()
      for (const [id, value] of Object.entries(event.data.markingPositions)) {
        const rect = value as { x: number; y: number; w: number; h: number }
        if (!rect || ![rect.x, rect.y, rect.w, rect.h].every(Number.isFinite) || rect.w <= 0 || rect.h <= 0) continue
        const scale = frameRect.width / frame.offsetWidth
        positions.set(id, layer.screenToPage({ x: frameRect.left + (frame.clientLeft + rect.x) * scale, y: frameRect.top + (frame.clientTop + rect.y) * scale }))
      }
      apply()
    }
    const stop = layer.store.listen(({ source, changes }) => {
      if (placing) return
      if (source === 'user') for (const [before, after] of Object.values(changes.updated)) {
        if (before.typeName !== 'shape' || after.typeName !== 'shape' || (after.type as string) !== 'av-sticky' || (before.x === after.x && before.y === after.y)) continue
        const at = anchor(after)
        const position = at && (positions.get(at.exerciseId) || positions.get(`ans-${at.exerciseId}`))
        if (!at || !position) continue
        layer.updateShape({ id: after.id, type: after.type, meta: { ...after.meta,
          anchor: { ...at, dy: after.y - position.y, ...(at.dx === undefined ? {} : { dx: after.x - position.x }) } } })
      }
      apply()
    }, { scope: 'document' })
    window.addEventListener('message', receive)
    for (const [id, frame] of htmlIframeElements) if (documentEditor.getShape(id as TLShapeId))
      frame.contentWindow?.postMessage({ type: 'tlda-request-figures' }, new URL(frame.src).origin)
    return () => { stop(); window.removeEventListener('message', receive) }
  }, [layer, documentEditor])
}
