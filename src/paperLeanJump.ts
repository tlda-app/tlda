import type { Editor, TLShapeId } from 'tldraw'
import { paperLeanAnchor } from '../shared/paper-lean-anchor.mjs'
import { describeHtmlIframeLayout, htmlIframeElements, whenHtmlIframeLoaded } from './htmlIframeRegistry'
import { ANCHOR_RESOLVE_TIMEOUT_MS } from './html-page-navigation-helpers'
import { getPaperLeanSections, revealPaperLeanForEditor } from './paperLeanVisibility'
import type { SvgPage } from './loaders/types'
import type { LeanCheck, ReadingEntry } from './leanReading'

export const PAPER_LEAN_URL_RE = /-paper-lean\//

const CHECK_PRIORITY: Record<LeanCheck['status'], number> = {
  checked: 5,
  partial: 4,
  stale: 3,
  'check-failed': 2,
  'not-checked': 1,
}

export const CHECK_BADGE: Partial<Record<LeanCheck['status'], string>> = {
  checked: '✓',
  partial: '◐',
  stale: '↻',
  'check-failed': '✗',
}

export interface CollapsedLeanLink {
  label: string
  entry: ReadingEntry
  blockIndex: number
  point: { x: number; y: number }
  checkStatus: LeanCheck['status'] | null
  count: number
}

/**
 * When a paper has the readable Paper ⇄ Lean column beside it, collapse all
 * per-block Lean entries for the same label on a page into one clean margin
 * link that jumps into that label's entry in the column.
 */
export function collapsePaperLeanLinks(
  entries: ReadingEntry[],
  points: ({ x: number; y: number } | null)[],
): CollapsedLeanLink[] {
  const byLabel = new Map<string, Array<{ entry: ReadingEntry; index: number; point: { x: number; y: number } | null }>>()
  entries.forEach((entry, index) => {
    const group = byLabel.get(entry.label) ?? []
    group.push({ entry, index, point: points[index] ?? null })
    byLabel.set(entry.label, group)
  })
  const collapsed: CollapsedLeanLink[] = []
  for (const [label, group] of byLabel) {
    // Prefer whole-claim (no part) and higher-priority check status as the primary entry.
    const sorted = [...group].sort((a, b) => {
      const aWhole = a.entry.part ? 0 : 1
      const bWhole = b.entry.part ? 0 : 1
      if (aWhole !== bWhole) return bWhole - aWhole
      const aPrio = a.entry.check ? CHECK_PRIORITY[a.entry.check.status] ?? 0 : 0
      const bPrio = b.entry.check ? CHECK_PRIORITY[b.entry.check.status] ?? 0 : 0
      if (aPrio !== bPrio) return bPrio - aPrio
      return a.index - b.index
    })
    const primary = sorted[0]
    // Pick an in-page anchor point (never a negative y off the top of the page).
    const validPoints = group.filter((g): g is { entry: ReadingEntry; index: number; point: { x: number; y: number } } =>
      g.point !== null && g.point.y >= 0)
    const chosenPoint = (primary.point && primary.point.y >= 0)
      ? primary.point
      : validPoints.sort((a, b) => a.point.y - b.point.y)[0]?.point ?? group.find(g => g.point !== null)?.point ?? null
    if (!chosenPoint) continue
    let bestStatus: LeanCheck['status'] | null = null
    let bestPrio = 0
    for (const g of group) {
      const status = g.entry.check?.status
      if (!status) continue
      const prio = CHECK_PRIORITY[status] ?? 0
      if (prio > bestPrio) { bestPrio = prio; bestStatus = status }
    }
    collapsed.push({
      label,
      entry: primary.entry,
      blockIndex: primary.index,
      point: chosenPoint,
      checkStatus: bestStatus,
      count: group.length,
    })
  }
  return collapsed.sort((a, b) => a.point.y - b.point.y)
}

export function paperLeanSection(sections: readonly SvgPage[], target: string, label: string): SvgPage | undefined {
  return sections.find(section => section.paperLeanEntries?.some(entry => entry.target === target && entry.label === label))
}

function pulseHeadingElement(el: HTMLElement) {
  const target = (el.closest('h1,h2,h3,h4') as HTMLElement | null) || el
  const prevBg = target.style.backgroundColor
  const prevTransition = target.style.transition
  const prevRadius = target.style.borderRadius
  target.style.transition = 'background-color 0.2s ease'
  target.style.backgroundColor = 'rgba(255, 201, 64, 0.45)'
  target.style.borderRadius = '4px'
  window.setTimeout(() => {
    target.style.transition = 'background-color 0.9s ease'
    target.style.backgroundColor = prevBg
    window.setTimeout(() => {
      target.style.transition = prevTransition
      target.style.borderRadius = prevRadius
    }, 950)
  }, 1100)
}

function offsetTopInDoc(el: HTMLElement): number {
  let y = 0
  let node: HTMLElement | null = el
  while (node) {
    y += node.offsetTop || 0
    node = node.offsetParent as HTMLElement | null
  }
  return y
}

function findEntry(section: SvgPage, target: string, label: string): HTMLElement | undefined {
  const doc = htmlIframeElements.get(section.shapeId)?.contentDocument
  if (!doc) return undefined
  const anchor = paperLeanAnchor(label)
  return Array.from(doc.querySelectorAll<HTMLElement>('[data-lean-label]')).find(el =>
    el.id === anchor && el.dataset.leanLabel === label && (el.dataset.leanTarget ?? section.paperPage?.target) === target,
  )
}

const pendingJumps = new WeakMap<Editor, () => void>()

/**
 * Link from a position in the paper into the corresponding item in the
 * readable Paper ⇄ Lean column, bringing paper and Lean cleanly into
 * side-by-side view without spawning a separate floating card.
 */
export async function jumpToPaperLeanEntry(
  editor: Editor,
  {
    target,
    label,
    paperShapeId,
    paperOffsetY,
    onError,
  }: {
    target: string
    label: string
    paperShapeId?: TLShapeId
    paperOffsetY?: number
    onError?: (message: string) => void
  },
): Promise<boolean> {
  const previousJump = pendingJumps.get(editor)
  pendingJumps.delete(editor)
  previousJump?.()
  const section = paperLeanSection(getPaperLeanSections(editor), target, label)
  const initialBounds = section && editor.getShapePageBounds(section.shapeId)
  if (!section || !initialBounds) {
    onError?.(`Paper ⇄ Lean could not locate ${label} for ${target} on the canvas at ${new Date().toISOString()}.`)
    return false
  }
  revealPaperLeanForEditor(editor)

  let element = findEntry(section, target, label)
  if (!element) {
    const waiting = whenHtmlIframeLoaded(section.shapeId, '')
    const timeout = setTimeout(waiting.dispose, ANCHOR_RESOLVE_TIMEOUT_MS)
    pendingJumps.set(editor, waiting.dispose)
    try {
      // Bring the section into the viewport so its iframe mounts. Only the
      // loaded frame can locate a declaration inside a folded proof.
      const viewport = editor.getViewportPageBounds()
      const x = initialBounds.x + Math.min(260, initialBounds.w) / 2
      const y = initialBounds.y + Math.min(120, initialBounds.h) / 2
      if (x < viewport.minX || x > viewport.maxX || y < viewport.minY || y > viewport.maxY) {
        editor.centerOnPoint({ x, y }, { animation: { duration: 220 } })
      }
      const loaded = await waiting.loaded
      if (pendingJumps.get(editor) !== waiting.dispose || editor.isDisposed || !getPaperLeanSections(editor).includes(section)) return false
      if (!loaded) {
        onError?.(`Paper ⇄ Lean could not open ${label} in ${section.file}. Observed at ${new Date().toISOString()}: ${describeHtmlIframeLayout(htmlIframeElements.get(section.shapeId))}.`)
        return false
      }
      element = findEntry(section, target, label)
    } finally {
      clearTimeout(timeout)
      waiting.dispose()
      if (pendingJumps.get(editor) === waiting.dispose) pendingJumps.delete(editor)
    }
  }
  if (!element) {
    onError?.(`Paper ⇄ Lean loaded ${section.file} at ${new Date().toISOString()} without the published entry for ${label}.`)
    return false
  }
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (parent.tagName === 'DETAILS') (parent as HTMLDetailsElement).open = true
  }
  const bounds = editor.getShapePageBounds(section.shapeId)
  if (!bounds) return false
  const leanX = bounds.x
  const leanW = bounds.w
  const leanY = bounds.y + offsetTopInDoc(element)

  const paperBounds = paperShapeId ? editor.getShapePageBounds(paperShapeId) : null
  const vp = editor.getViewportPageBounds()
  const leanReadWidth = Math.min(260, leanW, vp.w)
  const leanVisible = vp
    && leanX + leanReadWidth <= vp.maxX
    && leanX >= vp.minX
    && leanY >= vp.minY
    && leanY <= vp.maxY - 60

  if (!leanVisible) {
    // Frame the midpoint between the paper's right half and the Lean column's left
    // half so both remain readable side by side. When jumping from one Paper ⇄ Lean
    // section to another (no paperShapeId), preserve the current horizontal framing
    // if the column is already horizontally in view.
    const horizontalOk = leanX + leanReadWidth <= vp.maxX && leanX >= vp.minX
    const besidePaper = paperBounds
      ? (paperBounds.x + paperBounds.w * 0.55 + (leanX + Math.min(leanW, 600) * 0.45)) / 2
      : null
    const focusX = besidePaper !== null
      ? Math.max(leanX + leanReadWidth - vp.w / 2, Math.min(besidePaper, leanX + vp.w / 2))
      : horizontalOk
        ? (vp.minX + vp.maxX) / 2
        : leanX + Math.min(leanW, 600) * 0.25
    const offset = paperOffsetY ?? 0
    const focusY = paperBounds && Math.abs(leanY - (paperBounds.y + offset)) < 240
      ? (leanY + paperBounds.y + offset) / 2 + 80
      : leanY + 120
    editor.centerOnPoint({ x: focusX, y: focusY }, { animation: { duration: 220 } })
  }

  pulseHeadingElement(element)
  return true
}

/**
 * Click/Enter handler inside Paper ⇄ Lean sections:
 * - quiet file:line references (`[data-lean-file][data-lean-line]`) open the
 *   real Lean source file at that exact line on demand;
 * - "Uses" chips (`[data-lean-jump-label]`) jump smoothly within the Paper ⇄ Lean
 *   column to the referenced assumption/definition.
 */
export function attachPaperLeanSourceClick(
  doc: Document,
  projectName: string,
  openFile: (project: string, file: string, line: number, column?: number, alternate?: boolean) => unknown,
  onJumpLabel?: (target: string, page: number, label: string, fromLabel: string) => void,
) {
  const activate = (target: EventTarget | null, shiftKey: boolean, event: Event) => {
    const jumpEl = onJumpLabel
      ? (target as Element | null)?.closest?.<HTMLElement>('[data-lean-jump-label]')
      : null
    if (jumpEl && onJumpLabel) {
      const label = jumpEl.dataset.leanJumpLabel
      const docTarget = jumpEl.dataset.leanJumpTarget || ''
      const page = Number(jumpEl.dataset.leanJumpPage) || 0
      const fromLabel = jumpEl.dataset.leanFrom || ''
      if (label) {
        event.preventDefault()
        event.stopImmediatePropagation()
        onJumpLabel(docTarget, page, label, fromLabel)
        return
      }
    }
    const el = (target as Element | null)?.closest?.<HTMLElement>('[data-lean-file][data-lean-line]')
    if (!el) return
    const file = el.dataset.leanFile
    const line = Number(el.dataset.leanLine)
    if (!file || !Number.isInteger(line) || line < 1) return
    event.preventDefault()
    event.stopImmediatePropagation()
    void openFile(projectName, file, line, undefined, shiftKey)
  }
  const onClick = (event: MouseEvent) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey) return
    activate(event.target, event.shiftKey, event)
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    activate(event.target, event.shiftKey, event)
  }
  doc.addEventListener('click', onClick, true)
  doc.addEventListener('keydown', onKeyDown, true)
  return () => {
    doc.removeEventListener('click', onClick, true)
    doc.removeEventListener('keydown', onKeyDown, true)
  }
}
