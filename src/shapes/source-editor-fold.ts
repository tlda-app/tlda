import type { EditorState, Extension, StateEffect } from '@codemirror/state'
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
 *
 * Traversal and folding service read one tree: this state's parse, advanced
 * and installed first, so a heading the traversal sees is one the service
 * can fold. `complete` tells whether that Markdown tree spans the document;
 * nested languages still loading do not matter to it, but without a full
 * tree the caller must not replace the fold set from these ranges.
 */
export function depthFoldRanges(state: EditorState, depth: FoldDepth): {
  ranges: Array<{ from: number; to: number }>
  complete: boolean
} {
  ensureSyntaxTree(state, state.doc.length, 1000)
  const parsed = state.update({}).state
  const tree = syntaxTree(parsed)
  const complete = tree.length >= parsed.doc.length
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
  return { ranges: [...ranges, ...rChunkRanges(parsed)].sort((a, b) => a.from - b.from || b.to - a.to), complete }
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
 * Stillness for every fold: gutter chevrons, placeholders, CodeMirror's own
 * fold shortcuts, R chunks on open, and the depth commands all dispatch
 * CodeMirror fold effects, and moving the head into a fold or deleting
 * across one changes the folded set with no effect at all. One observer on
 * the effects and on the folded set itself keeps the Follow wheel window
 * honest no matter which control folded; an update that folds nothing fires
 * nothing. A fold pauses Follow until the reader's next wheel.
 */
function foldedSignature(state: EditorState) {
  const parts: string[] = []
  foldedRanges(state).between(0, state.doc.length, (from, to) => { parts.push(`${from}-${to}`) })
  return parts.join(',')
}

export function foldStillness(onFold: () => void): Extension {
  return EditorView.updateListener.of(update => {
    for (const tr of update.transactions) {
      if (tr.effects.some(e => e.is(foldEffect) || e.is(unfoldEffect))) { onFold(); return }
    }
    if (foldedSignature(update.startState) !== foldedSignature(update.state)) onFold()
  })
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
  // An empty replacement dispatches nothing and scrolls nothing: with no
  // fold changing there is no layout for Follow to mistake.
  if (effects.length === 0) return
  view.dispatch({ effects: [...effects, keepCursorLine(view)] })
}

/**
 * Fold the whole source to a depth, replacing the folds it had. When the
 * parse is still incomplete after the budget, the existing folds are left as
 * they are and the command reports false, so the keystroke visibly does
 * nothing rather than half of it.
 */
export function foldToDepth(view: EditorView, depth: FoldDepth) {
  const { ranges, complete } = depthFoldRanges(view.state, depth)
  if (!complete) return false
  replaceFolds(view, ranges)
  return true
}

/** Unfold everything. */
export function unfoldToFull(view: EditorView) {
  replaceFolds(view, [])
  return true
}

export const foldDepthKeymap = [
  // A refused fold still handles its keystroke: nothing folds, and nothing types.
  { key: 'Ctrl-Alt-1', run: (view: EditorView) => { foldToDepth(view, 1); return true } },
  { key: 'Ctrl-Alt-2', run: (view: EditorView) => { foldToDepth(view, 2); return true } },
  { key: 'Ctrl-Alt-3', run: (view: EditorView) => { foldToDepth(view, 3); return true } },
  { key: 'Ctrl-Alt-0', run: unfoldToFull },
]
