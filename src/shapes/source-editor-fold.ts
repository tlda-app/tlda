import type { EditorState, StateEffect } from '@codemirror/state'
import { Annotation } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { ensureSyntaxTree, foldEffect, foldable, foldedRanges, syntaxTree, unfoldEffect } from '@codemirror/language'
import { rChunkRanges } from './source-editor-chunks'

/**
 * Fold depth, numbered as the deck's outline counts it: 1 shows sections,
 * 2 shows slides, 3 shows the top bullets.
 */
export type FoldDepth = 1 | 2 | 3

const HEADING = /^(?:ATX|Setext)Heading(\d)$/

/**
 * The fold ranges for one depth, each the range CodeMirror's own fold
 * services give for that line (Markdown's section and list-item folds), plus
 * the R chunks, which start folded on open.
 */
export function depthFoldRanges(state: EditorState, depth: FoldDepth): Array<{ from: number; to: number }> {
  const tree = ensureSyntaxTree(state, state.doc.length, 1000) ?? syntaxTree(state)
  const starts = new Set<number>()
  tree.iterate({
    enter: node => {
      const heading = HEADING.exec(node.name)
      if (heading) {
        if (depth < 3 && Number(heading[1]) === depth) starts.add(state.doc.lineAt(node.from).from)
        return false
      }
      // A top-level bullet with bullets under it: fold it to its first line.
      if (depth === 3 && node.name === 'ListItem') {
        const nested = node.node.getChild('BulletList') || node.node.getChild('OrderedList')
        if (nested) starts.add(state.doc.lineAt(node.from).from)
        return false
      }
      return undefined
    },
  })
  const ranges = [...starts].flatMap(start => {
    const range = foldable(state, start, state.doc.lineAt(start).to)
    return range ? [depth === 3 ? beforeDivFence(state, range) : range] : []
  })
  // CodeMirror adds folds to its range set in document order.
  return [...ranges, ...rChunkRanges(state)].sort((a, b) => a.from - b.from || b.to - a.to)
}

// Markdown does not know Quarto's `:::` divs: it reads a closing fence after
// a nested bullet as more of that bullet, so the bullet's fold would hide the
// div's close. End a list fold before any fence line inside it.
function beforeDivFence(state: EditorState, range: { from: number; to: number }) {
  for (let n = state.doc.lineAt(range.from).number + 1; n <= state.doc.lineAt(range.to).number; n++) {
    const line = state.doc.line(n)
    if (/^\s*:{3,}/.test(line.text)) {
      const end = state.doc.line(n - 1).to
      return end > range.from ? { from: range.from, to: end } : range
    }
  }
  return range
}

/**
 * A fold command's own scroll, marked where the fold is made. The fold moves
 * the editor's scroll to keep the cursor line still; that scroll is the app
 * changing the layout, not the reader scrolling, so the Follow scroll handler
 * ignores exactly it. Like the camera marks in appCameraMoves this names one
 * change rather than a time window: the handler consumes the mark on the
 * first scroll it sees after the fold, and every later scroll is the
 * reader's again.
 */
export const foldAppScroll = Annotation.define<boolean>()

// Keep the cursor line where it is on screen through a fold change; when it
// was off screen, centre it. Measured on the caret's own visual row: the
// restore scrolls that same row, and on a wrapped line the block's top is
// rows above it.
function keepCursorLine(view: EditorView) {
  const head = view.state.selection.main.head
  const scroller = view.scrollDOM.getBoundingClientRect()
  const caret = view.coordsAtPos(head)
  const offset = caret
    ? caret.top - scroller.top
    : view.lineBlockAt(head).top + view.documentTop - scroller.top
  return offset >= 0 && offset < scroller.height
    ? EditorView.scrollIntoView(head, { y: 'start', yMargin: offset })
    : EditorView.scrollIntoView(head, { y: 'center' })
}

function replaceFolds(view: EditorView, ranges: Array<{ from: number; to: number }>) {
  const effects: StateEffect<unknown>[] = []
  foldedRanges(view.state).between(0, view.state.doc.length, (from, to) => { effects.push(unfoldEffect.of({ from, to })) })
  const head = view.state.selection.main.head
  // A fold holding the cursor stays open, so the line being edited stays shown.
  for (const range of ranges) if (!(head > range.from && head <= range.to)) effects.push(foldEffect.of(range))
  view.dispatch({ effects: [...effects, keepCursorLine(view)], annotations: foldAppScroll.of(true) })
}

/** Fold the whole source to a depth, replacing the folds it had. */
export function foldToDepth(view: EditorView, depth: FoldDepth) {
  replaceFolds(view, depthFoldRanges(view.state, depth))
  return true
}

/** Unfold everything. */
export function unfoldToFull(view: EditorView) {
  replaceFolds(view, [])
  return true
}

export const foldDepthKeymap = [
  { key: 'Ctrl-Alt-1', run: (view: EditorView) => foldToDepth(view, 1) },
  { key: 'Ctrl-Alt-2', run: (view: EditorView) => foldToDepth(view, 2) },
  { key: 'Ctrl-Alt-3', run: (view: EditorView) => foldToDepth(view, 3) },
  { key: 'Ctrl-Alt-0', run: unfoldToFull },
]
