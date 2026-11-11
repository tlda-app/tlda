import type { EditorState, StateEffect } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { ensureSyntaxTree, foldEffect, foldable, foldedRanges, forceParsing, syntaxTree, unfoldEffect } from '@codemirror/language'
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
 *
 * Traversal and folding service read one tree: this state's parse, advanced
 * and installed first, so a heading the traversal sees is one the service
 * can fold. A heading outside a partial tree is skipped by both, never
 * half-folded.
 */
export function depthFoldRanges(state: EditorState, depth: FoldDepth): Array<{ from: number; to: number }> {
  ensureSyntaxTree(state, state.doc.length, 1000)
  const parsed = state.update({}).state
  const tree = syntaxTree(parsed)
  const starts = new Set<number>()
  tree.iterate({
    enter: node => {
      const heading = HEADING.exec(node.name)
      if (heading) {
        if (depth < 3 && Number(heading[1]) === depth) starts.add(parsed.doc.lineAt(node.from).from)
        return false
      }
      // A top-level bullet with bullets under it: fold it to its first line.
      if (depth === 3 && node.name === 'ListItem') {
        const nested = node.node.getChild('BulletList') || node.node.getChild('OrderedList')
        if (nested) starts.add(parsed.doc.lineAt(node.from).from)
        return false
      }
      return undefined
    },
  })
  const ranges = [...starts].flatMap(start => {
    const range = foldable(parsed, start, parsed.doc.lineAt(start).to)
    return range ? [depth === 3 ? beforeDivFence(parsed, range) : range] : []
  })
  // CodeMirror adds folds to its range set in document order.
  return [...ranges, ...rChunkRanges(parsed)].sort((a, b) => a.from - b.from || b.to - a.to)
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
 * The scroll positions fold commands made, by scroller. After a fold moves
 * the editor's scroll to keep the cursor line still, the resulting position
 * is the app's, not the reader's: the Follow scroll handler ignores exactly
 * a scroll at that position. Like the camera marks in appCameraMoves this
 * names the change itself, never a window — a different position is the
 * reader's and expires the mark, including a return to it afterwards. A fold
 * that moves no scroll records nothing, so there is never a pending mark to
 * swallow a later reader scroll. Keyed by scroller, so replacing the view
 * invalidates the mark with it.
 */
const foldScrollMarks = new WeakMap<object, { sequence: number; scrollTop: number }>()
let nextFoldSequence = 1

/** The fold generation for this scroller; a queued follow yields when it changes. */
export function foldSequence(scrollDOM: object) {
  return foldScrollMarks.get(scrollDOM)?.sequence ?? 0
}

/**
 * Whether this scroller position is a fold's own scroll. Consumes the mark
 * either way: a match is the fold's, anything else is the reader's and the
 * mark expires with it.
 */
export function consumeFoldScroll(scrollDOM: object, scrollTop: number) {
  const mark = foldScrollMarks.get(scrollDOM)
  if (!mark) return false
  foldScrollMarks.delete(scrollDOM)
  return mark.scrollTop === scrollTop
}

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
  const scroller = view.scrollDOM
  const before = scroller.scrollTop
  view.dispatch({ effects: [...effects, keepCursorLine(view)] })
  // Complete the fold's own scroll operation now: this read flushes the
  // scheduled measurement, so CodeMirror applies the scroll synchronously and
  // the position read after it is the operation's observed result. A fold
  // that moved no scroll leaves no mark.
  view.coordsAtPos(head)
  const after = scroller.scrollTop
  if (after !== before) foldScrollMarks.set(scroller, { sequence: nextFoldSequence++, scrollTop: after })
}

/** Fold the whole source to a depth, replacing the folds it had. */
export function foldToDepth(view: EditorView, depth: FoldDepth) {
  // Bring the view's own parse current first; the ranges below install what
  // they read too, so they agree with the folding service with or without a
  // view. The default budget applies, nothing longer.
  forceParsing(view, view.state.doc.length)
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
