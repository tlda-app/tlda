/**
 * Where a marking sticky sits: beside the solution it marks, in THIS reader's
 * rendering of the page.
 *
 * A sticky is stored in page coordinates. The instructor's page shows every
 * solution body and a student's page hides them, so the same exercise sits at
 * a different height for each: measured 2026-10-14 on preview, Student A's
 * returned sticky for exercise 6.1 lay 1,070 px below the exercise, under the
 * end of the page. So a wrapped marking sticky also records the exercise it
 * marks and its offset from that solution callout's top edge (`meta.anchor`),
 * and each layer places anchored stickies against the callout as its own
 * page lays it out. Local only, like `useContentAnchoredMarks`: where a
 * callout sits depends on what this reader has unfolded, and must never
 * become shared truth. The offset is shared, and follows a drag.
 */
import { useEffect } from 'react'
import type { Editor, TLShape, TLShapeId } from 'tldraw'
import { htmlIframeElements } from '../htmlIframeRegistry'
import { anchorContexts, anchorKey, anchorPageY } from './contentAnchor'
import { markingExerciseForId } from './markingExercise'

export interface StickyAnchor {
  /** The exercise whose solution the sticky sits beside: the callout's element id. */
  exerciseId: string
  /** The sticky's top edge, below the solution callout's top edge, in the layer's page units. */
  dy: number
  /** Horizontal offset from the native solution, where the recording supplies it. */
  dx?: number
}

/** The solution callout answering `exerciseId`: the first solution after the exercise's callout. */
export function solutionCalloutFor(doc: Document, exerciseId: string): Element | null {
  const exercise = markingExerciseForId(doc, exerciseId)
  if (!exercise) return null
  let next = exercise.nextElementSibling
  while (next) {
    if (next.id.startsWith('exr-') || next.classList.contains('callout-exercise')) return null
    if (next.classList.contains('callout-solution')) return next
    if (next.classList.contains('tlda-marking-pair')) {
      return next.querySelector(':scope > .callout-solution')
    }
    next = next.nextElementSibling
  }
  return null
}

/**
 * The top edge of the solution to `exerciseId`, in `layer`'s page units, read
 * from the book's mounted page documents. Null while no mounted page shows it.
 */
function solutionPositionInLayer(bookEditor: Editor, layer: Editor, exerciseId: string): { x: number; y: number; solution: HTMLElement; scale: number } | null {
  for (const shapeId of htmlIframeElements.keys()) {
    const page = bookEditor.getShape(shapeId as TLShapeId) as (TLShape & { props: { w: number } }) | undefined
    if (!page) continue
    const { governing } = anchorContexts(page)
    if (!governing) continue
    const solution = solutionCalloutFor(governing.doc, exerciseId)
    if (!solution) continue
    const top = anchorPageY(governing, { key: anchorKey(solution, governing.doc), frac: 0 })
    if (top === null) continue
    // Layers can sit offset from the book; the move goes through the screen.
    const frame = governing.doc.defaultView?.frameElement as HTMLIFrameElement | null
    if (!frame?.offsetWidth) continue
    const frameRect = frame.getBoundingClientRect()
    const rect = solution.getBoundingClientRect()
    const screenX = frameRect.left + (frame.clientLeft + rect.left) * frameRect.width / frame.offsetWidth
    const y = layer.screenToPage(bookEditor.pageToScreen({ x: page.x, y: top })).y
    const scale = governing.scale * bookEditor.getZoomLevel() / layer.getZoomLevel()
    return {
      x: layer.screenToPage({ x: screenX, y: 0 }).x,
      y,
      solution: solution as HTMLElement,
      scale,
    }
  }
  return null
}

export function solutionTopInLayer(bookEditor: Editor, layer: Editor, exerciseId: string): number | null {
  return solutionPositionInLayer(bookEditor, layer, exerciseId)?.y ?? null
}

// Custom shape types sit outside tldraw's shape union.
const isSticky = (record: { typeName?: string; type?: string }): boolean => record.typeName === 'shape' && record.type === 'av-sticky'

const anchorOf = (shape: TLShape): StickyAnchor | null => {
  const anchor = (shape.meta as { anchor?: unknown }).anchor as Partial<StickyAnchor> | undefined
  return anchor && typeof anchor.exerciseId === 'string' && typeof anchor.dy === 'number' && Number.isFinite(anchor.dy)
    ? { exerciseId: anchor.exerciseId, dy: anchor.dy, ...(typeof anchor.dx === 'number' && Number.isFinite(anchor.dx) ? { dx: anchor.dx } : {}) }
    : null
}

/**
 * Keep every anchored sticky on `layer` beside its solution as this reader's
 * page lays it out: on arrival, when the page settles or a solution unfolds,
 * and after a drag, which re-reads the offset rather than fighting the hand.
 */
export function useAnchoredStickies(layer: Editor | null, bookEditor: Editor | null, visible: boolean): void {
  useEffect(() => {
    if (!layer || !bookEditor) return
    let raf: number | null = null
    let disposed = false
    const observers = new Map<Document, MutationObserver>()
    const loading = new Set<HTMLIFrameElement>()
    const reserved = new Map<HTMLElement, { value: string; priority: string; minimum: number }>()
    const restore = (solution: HTMLElement) => {
      const original = reserved.get(solution)
      if (!original) return
      if (original.value) solution.style.setProperty('min-height', original.value, original.priority)
      else solution.style.removeProperty('min-height')
      reserved.delete(solution)
    }

    const watch = () => {
      for (const shapeId of htmlIframeElements.keys()) {
        const page = bookEditor.getShape(shapeId as TLShapeId) as (TLShape & { props: { w: number } }) | undefined
        if (!page) continue
        const { all, pending } = anchorContexts(page)
        for (const context of all) {
          if (observers.has(context.doc)) continue
          const observer = new MutationObserver(schedule)
          observer.observe(context.doc.documentElement, { attributes: true, childList: true, subtree: true })
          observers.set(context.doc, observer)
        }
        for (const frame of pending) {
          if (loading.has(frame)) continue
          loading.add(frame)
          frame.addEventListener('load', () => { loading.delete(frame); schedule() }, { once: true })
        }
      }
    }

    const place = () => {
      raf = null
      if (disposed || layer.isDisposed || bookEditor.isDisposed) return
      watch()
      // A returned recording carries its whole frozen pair. A collapsed or
      // shorter live solution must leave room for that plane before the next
      // exercise, without resizing or rewriting anything in the recording.
      const heights = new Map<HTMLElement, number>()
      if (visible) for (const shape of layer.getCurrentPageShapes() as TLShape[]) {
        if (!isSticky(shape) || !shape.meta.thread || layer.isShapeHidden(shape)) continue
        const anchor = anchorOf(shape)
        if (!anchor) continue
        const position = solutionPositionInLayer(bookEditor, layer, anchor.exerciseId)
        const h = (shape.props as { h?: number }).h
        if (!position || position.scale <= 0 || !Number.isFinite(position.scale) || typeof h !== 'number' || !Number.isFinite(h)) continue
        // A negative top offset must not shorten the space between two pairs.
        const height = (h + Math.max(0, anchor.dy)) / position.scale
        heights.set(position.solution, Math.max(heights.get(position.solution) ?? 0, height))
      }
      for (const solution of reserved.keys()) if (!heights.has(solution)) restore(solution)
      for (const [solution, height] of heights) {
        const css = solution.ownerDocument.defaultView!.getComputedStyle(solution)
        // min-height applies to the content box unless the callout says otherwise.
        const inset = css.boxSizing === 'border-box' ? 0
          : [css.paddingTop, css.paddingBottom, css.borderTopWidth, css.borderBottomWidth]
            .reduce((sum, value) => sum + (parseFloat(value) || 0), 0)
        if (!reserved.has(solution)) {
          const minimum = parseFloat(css.minHeight) || 0
          if (height - inset <= minimum) continue
          reserved.set(solution, {
            value: solution.style.getPropertyValue('min-height'),
            priority: solution.style.getPropertyPriority('min-height'),
            minimum,
          })
        }
        const value = `${Math.ceil(Math.max(0, reserved.get(solution)!.minimum, height - inset))}px`
        if (solution.style.getPropertyValue('min-height') !== value) solution.style.setProperty('min-height', value, 'important')
      }
      const updates: TLShape[] = []
      for (const shape of layer.getCurrentPageShapes() as TLShape[]) {
        if (!isSticky(shape)) continue
        const anchor = anchorOf(shape)
        if (!anchor) continue
        const position = solutionPositionInLayer(bookEditor, layer, anchor.exerciseId)
        if (!position) continue
        const y = position.y + anchor.dy
        const x = anchor.dx === undefined ? shape.x : position.x + anchor.dx
        if (Math.abs(y - shape.y) > 0.5 || Math.abs(x - shape.x) > 0.5) updates.push({ ...shape, x, y })
      }
      // Local only: where this reader's page lays the callout out.
      if (updates.length) layer.store.mergeRemoteChanges(() => { layer.store.put(updates) })
    }
    const schedule = () => { if (raf === null && !disposed) raf = requestAnimationFrame(place) }

    const stopStore = layer.store.listen(({ changes, source }) => {
      let arrived = false
      for (const record of Object.values(changes.added)) {
        if (isSticky(record as { typeName?: string; type?: string })) arrived = true
      }
      for (const record of Object.values(changes.removed)) {
        if (isSticky(record as { typeName?: string; type?: string })) arrived = true
      }
      for (const [, record] of Object.values(changes.updated)) {
        if (isSticky(record as { typeName?: string; type?: string })) arrived = true
      }
      if (source === 'user') {
        // Dragged by hand: the offset follows, so the sticky stays where it was put.
        for (const pair of Object.values(changes.updated)) {
          const [before, after] = pair as unknown as [TLShape, TLShape]
          if (!isSticky(after as { typeName?: string; type?: string })) continue
          if (before.y === after.y && before.x === after.x) continue
          const anchor = anchorOf(after)
          if (!anchor) continue
          const position = solutionPositionInLayer(bookEditor, layer, anchor.exerciseId)
          if (!position) continue
          const dy = after.y - position.y
          const dx = anchor.dx === undefined ? undefined : after.x - position.x
          if (Math.abs(dy - anchor.dy) <= 0.5 && (dx === undefined || Math.abs(dx - anchor.dx!) <= 0.5)) continue
          layer.updateShape({ id: after.id, type: after.type, meta: { ...after.meta, anchor: { ...anchor, dy, ...(dx !== undefined ? { dx } : {}) } } })
        }
      }
      if (arrived) schedule()
    }, { scope: 'document' })

    schedule()
    return () => {
      disposed = true
      if (raf !== null) cancelAnimationFrame(raf)
      stopStore()
      for (const observer of observers.values()) observer.disconnect()
      for (const solution of reserved.keys()) restore(solution)
    }
  }, [layer, bookEditor, visible])
}
