import type { Editor, TLShape, TLShapeId } from 'tldraw'
import { paperLeanAnchor } from '../shared/paper-lean-anchor.mjs'
import { htmlIframeElements } from './htmlIframeRegistry'
import { revealPaperLeanForEditor } from './paperLeanVisibility'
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

function paperLeanShapes(editor: Editor): TLShape[] {
  return editor.getCurrentPageShapes().filter(shape =>
    (shape.type as string) === 'html-page' &&
    PAPER_LEAN_URL_RE.test(String((shape.props as { url?: string } | undefined)?.url || '')),
  )
}

export function hasPaperLeanColumn(editor: Editor): boolean {
  return paperLeanShapes(editor).length > 0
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

function findAnchorInMountedSections(
  sections: TLShape[],
  anchor: string,
  label: string,
): { shape: TLShape; offsetY: number; element: HTMLElement } | null {
  for (const shape of sections) {
    const doc = htmlIframeElements.get(shape.id)?.contentDocument
    if (!doc) continue
    const el = doc.getElementById(anchor)
      || (Array.from(doc.querySelectorAll<HTMLElement>('[data-lean-label]')).find(node => node.dataset.leanLabel === label) ?? null)
    if (!el) continue
    // If this item is folded inside a proof <details>, unfold it so the user sees it.
    let parent: HTMLElement | null = el.parentElement
    while (parent) {
      if (parent.tagName === 'DETAILS' && !(parent as HTMLDetailsElement).open) {
        (parent as HTMLDetailsElement).open = true
      }
      parent = parent.parentElement
    }
    return { shape, offsetY: offsetTopInDoc(el), element: el }
  }
  return null
}

/**
 * Link from a position in the paper into the corresponding item in the
 * readable Paper ⇄ Lean column, bringing paper and Lean cleanly into
 * side-by-side view without spawning a separate floating card.
 */
export function jumpToPaperLeanEntry(
  editor: Editor,
  {
    target,
    page,
    label,
    paperShapeId,
    paperOffsetY,
    getHeadingY,
  }: {
    target: string
    page: number
    label: string
    paperShapeId?: TLShapeId
    paperOffsetY?: number
    getHeadingY?: (shapeId: string, anchor: string) => number | undefined
  },
): boolean {
  const sections = paperLeanShapes(editor)
  if (!sections.length) return false
  // If the viewer locally hid the Paper ⇄ Lean column, reveal it so the link lands visibly.
  revealPaperLeanForEditor(editor)

  const anchor = paperLeanAnchor(label)
  let match: { shape: TLShape; offsetY: number; element?: HTMLElement } | null =
    findAnchorInMountedSections(sections, anchor, label)

  if (!match && getHeadingY) {
    for (const shape of sections) {
      const y = getHeadingY(shape.id, anchor)
      if (typeof y === 'number' && Number.isFinite(y)) {
        match = { shape, offsetY: y }
        break
      }
    }
  }

  if (!match) {
    const suffix = `/${target}-p${page}.html`
    const section = sections.find(shape => {
      const url = String((shape.props as { url?: string } | undefined)?.url || '').split('?', 1)[0]
      return url.endsWith(suffix)
    })
    if (section) match = { shape: section, offsetY: 0 }
  }

  if (!match) return false

  const leanX = match.shape.x
  const leanW = (match.shape.props as { w?: number } | undefined)?.w ?? 800
  const leanY = match.shape.y + match.offsetY

  const paperBounds = paperShapeId ? editor.getShapePageBounds(paperShapeId) : null
  const vp = editor.getViewportPageBounds()
  const leanVisible = vp
    && leanX + Math.min(260, leanW) <= vp.maxX
    && leanX >= vp.minX
    && leanY >= vp.minY
    && leanY <= vp.maxY - 60

  if (!leanVisible) {
    // Frame the midpoint between the paper's right half and the Lean column's left
    // half so both remain readable side by side. When jumping from one Paper ⇄ Lean
    // section to another (no paperShapeId), preserve the current horizontal framing
    // if the column is already horizontally in view.
    const horizontalOk = vp && leanX + Math.min(260, leanW) <= vp.maxX && leanX >= vp.minX
    const focusX = paperBounds
      ? (paperBounds.x + paperBounds.w * 0.55 + (leanX + Math.min(leanW, 600) * 0.45)) / 2
      : horizontalOk && vp
        ? (vp.minX + vp.maxX) / 2
        : leanX + Math.min(leanW, 600) * 0.25
    const offset = paperOffsetY ?? 0
    const focusY = paperBounds && Math.abs(leanY - (paperBounds.y + offset)) < 240
      ? (leanY + paperBounds.y + offset) / 2 + 80
      : leanY + 120
    editor.centerOnPoint({ x: focusX, y: focusY }, { animation: { duration: 220 } })
  }

  if (match.element) pulseHeadingElement(match.element)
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
