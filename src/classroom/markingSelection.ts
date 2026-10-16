/**
 * Which student's marking is on screen, per exercise.
 *
 * Skip, 2026-10-14: "one thing this doesn't do is like, save your marked thing
 * and associate it with students so you can like, swap?" — and, asked what a
 * pick of a student who already has a wrapped sticky should do, "as-is with
 * option to continue". So the ✎ list on a solution callout drives what is
 * visible: picking a student shows that student's wrapped sticky for that
 * exercise and hides the others; picking one with no sticky starts a new one;
 * picking the shown student again hides it. Nothing is deleted, nothing is
 * moved: a hidden sticky is still on the marker's layer, it is just not drawn.
 * Continuing is the sticky's own Reply.
 *
 * Only on the instructor's marking page (`enable`). Elsewhere — a student's
 * page with a returned sticky in their layer, a lecture — every sticky draws.
 */
import type { Editor, TLShape } from 'tldraw'

let enabled = false
const shown = new Map<string, string>()
const listeners = new Set<() => void>()
let version = 0
let markingLayer: Editor | null = null
let controlsHost: { problemId: string; element: HTMLElement } | null = null

/** The current panel receives the saved take's existing actions. */
export function setMarkingControlsHost(problemId: string, element: HTMLElement | null): void {
  controlsHost = element ? { problemId, element } : null
  notify()
}

export function markingControlsHost(problemId: string): HTMLElement | null {
  return controlsHost?.problemId === problemId ? controlsHost.element : null
}

function notify() {
  version += 1
  for (const listener of listeners) listener()
}

export function subscribeMarkingSelection(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** A snapshot for `useSyncExternalStore`: changes whenever the selection does. */
export function markingSelectionVersion(): number {
  return version
}

/** The instructor's marking page is open: stickies follow the picks. */
export function enableMarkingSelection(on: boolean): void {
  if (enabled === on) return
  enabled = on
  notify()
}

export function isMarkingSelectionEnabled(): boolean {
  return enabled
}

/** The layer the marker's stickies live on, when it is mounted. */
export function setMarkingLayerEditor(editor: Editor | null): void {
  markingLayer = editor
}

export function showMarkingStudent(problemId: string, studentId: string | null): void {
  if ((shown.get(problemId) ?? null) === studentId) return
  if (studentId) shown.set(problemId, studentId)
  else shown.delete(problemId)
  notify()
}

export function shownMarkingStudent(problemId: string): string | null {
  return shown.get(problemId) ?? null
}

/** Whether a wrapped sticky marking this student's answer is on the layer. */
export function hasWrappedMarking(problemId: string, studentId: string): boolean {
  return !!wrappedMarking(problemId, studentId)
}

export function wrappedMarking(problemId: string, studentId: string): { editor: Editor; shape: TLShape } | null {
  if (!markingLayer || markingLayer.isDisposed) return null
  const shape = markingLayer.getCurrentPageShapes().find(shape => isWrappedMarkingOf(shape, problemId, studentId))
  return shape ? { editor: markingLayer, shape } : null
}

function isWrappedMarkingOf(shape: TLShape, problemId: string, studentId: string): boolean {
  // `av-sticky` is this app's own shape, outside tldraw's shape union.
  if ((shape as { type: string }).type !== 'av-sticky') return false
  const marks = (shape.meta as { marks?: { problemId?: string; studentId?: string } }).marks
  return marks?.problemId === problemId && marks?.studentId === studentId
}
