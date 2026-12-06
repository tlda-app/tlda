/**
 * Per-viewer local visibility for the Paper ⇄ Lean column.
 *
 * Visibility is purely local (persisted per project in localStorage and applied
 * via local CSS in besidePaperRestack.ts) so hiding the column never mutates
 * shared tldraw shapes in a collaborative room.
 */
import type { Editor } from 'tldraw'
import type { SvgPage } from './loaders/types'

export interface PaperLeanReturnTarget {
  label: string
  camera: { x: number; y: number; z: number }
}

const STORAGE_PREFIX = 'tlda-paper-lean-visible:'
const memoryVisible = new Map<string, boolean>()
const listeners = new Set<() => void>()
const editorColumn = new WeakMap<Editor, { project: string; sections: readonly SvgPage[] }>()
const emptySections: readonly SvgPage[] = []
const projectEditor = new Map<string, Editor>()
const activeCounts = new Map<string, number>()
const returnTargets = new Map<string, PaperLeanReturnTarget>()

function emit() {
  for (const fn of listeners) fn()
}

export function isPaperLeanVisible(project: string): boolean {
  if (!project) return true
  if (memoryVisible.has(project)) return memoryVisible.get(project)!
  try {
    const raw = globalThis.localStorage?.getItem(`${STORAGE_PREFIX}${project}`)
    if (raw === 'false') {
      memoryVisible.set(project, false)
      return false
    }
  } catch { /* ignore storage errors */ }
  return true
}

export function setPaperLeanVisible(project: string, visible: boolean): void {
  if (!project) return
  const prev = isPaperLeanVisible(project)
  memoryVisible.set(project, visible)
  try {
    globalThis.localStorage?.setItem(`${STORAGE_PREFIX}${project}`, visible ? 'true' : 'false')
  } catch { /* ignore storage errors */ }
  if (!visible) returnTargets.delete(project)
  if (prev !== visible) emit()
}

export function togglePaperLeanVisible(project: string): boolean {
  const next = !isPaperLeanVisible(project)
  setPaperLeanVisible(project, next)
  return next
}

export function subscribePaperLeanVisibility(fn: () => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

/** Record that `editor` currently displays a Paper ⇄ Lean column for `project`. */
export function registerPaperLeanEditor(editor: Editor, project: string, sections: readonly SvgPage[] = emptySections): () => void {
  const column = { project, sections }
  editorColumn.set(editor, column)
  projectEditor.set(project, editor)
  activeCounts.set(project, (activeCounts.get(project) ?? 0) + 1)
  emit()
  let active = true
  return () => {
    if (!active) return
    active = false
    if (editorColumn.get(editor) === column) editorColumn.delete(editor)
    if (projectEditor.get(project) === editor) projectEditor.delete(project)
    const next = (activeCounts.get(project) ?? 1) - 1
    if (next <= 0) {
      activeCounts.delete(project)
      returnTargets.delete(project)
    } else {
      activeCounts.set(project, next)
    }
    emit()
  }
}

export function getPaperLeanSections(editor: Editor): readonly SvgPage[] {
  return editorColumn.get(editor)?.sections ?? emptySections
}

export function hasActivePaperLean(project: string): boolean {
  return (activeCounts.get(project) ?? 0) > 0
}

/** If the Paper ⇄ Lean column on `editor` is locally hidden, reveal it. */
export function revealPaperLeanForEditor(editor: Editor): void {
  const project = editorColumn.get(editor)?.project
  if (project && !isPaperLeanVisible(project)) {
    setPaperLeanVisible(project, true)
  }
}

export function getPaperLeanReturn(project: string): PaperLeanReturnTarget | null {
  return returnTargets.get(project) ?? null
}

export function setPaperLeanReturn(project: string, target: PaperLeanReturnTarget | null): void {
  if (!project) return
  if (target) returnTargets.set(project, target)
  else returnTargets.delete(project)
  emit()
}

export function returnPaperLeanBack(project: string): boolean {
  const saved = returnTargets.get(project)
  const editor = projectEditor.get(project)
  if (!saved || !editor) return false
  returnTargets.delete(project)
  emit()
  editor.setCamera(saved.camera, { animation: { duration: 240 } })
  return true
}
