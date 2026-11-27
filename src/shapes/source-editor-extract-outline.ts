import type { EditorState } from '@codemirror/state'

// "Extract to outline" from the source editor: the same action the highlight
// source card offers (highlighterSnap extractToOutline), starting from a
// selection made in the editor instead of on the rendered page. The span is
// the selection's exact (line, column) bounds: 1-indexed lines, 0-indexed
// columns, as GET /outline takes them. Only TeX sources have an outline.
export type OutlineSelectionSpan = { startLine: number; startCol: number; endLine: number; endCol: number }

export function selectionOutlineSpan(state: EditorState, file: string | null | undefined): OutlineSelectionSpan | null {
  if (!file || !/\.tex$/i.test(file)) return null
  const { from, to } = state.selection.main
  if (from === to) return null
  const a = state.doc.lineAt(from)
  const b = state.doc.lineAt(to)
  return { startLine: a.number, startCol: from - a.from, endLine: b.number, endCol: to - b.from }
}

// The line list extractToOutline takes: the first and last selected lines
// with the selection's columns.
export function outlineSpanLines(span: OutlineSelectionSpan) {
  return [
    { line: span.startLine, hlStart: span.startCol },
    { line: span.endLine, hlEnd: span.endCol },
  ]
}
