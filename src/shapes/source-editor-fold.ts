import { EditorState, Transaction, type Extension, type StateEffect } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { ensureSyntaxTree, foldEffect, foldable, foldedRanges, syntaxTree, syntaxTreeAvailable, unfoldEffect } from '@codemirror/language'
import { rChunkRanges, rChunkStartingAt } from './source-editor-chunks'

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

const rangeKey = (range: { from: number; to: number }) => `${range.from}:${range.to}`

// A line that opens a fold only Markdown's parse can measure: a heading, a
// list item, or a code fence.
const MARKDOWN_FOLD_OPENER = /^\s*(?:#{1,6}(?:\s|$)|(?:[-+*]|\d+[.)])\s|`{3,}|~{3,})/

/**
 * Folds follow the document's structure through every change.
 *
 * A fold is stored as a character range and mapped through each change, and
 * nothing tied it back to the structure it stood for: a remote edit that
 * rewrote around a folded R chunk left the fold on whatever the offsets landed
 * on -- the middle of a prose sentence through half of a new chunk (Skip,
 * homework-07 at 9dec1ab4: "folding my fucking text and not folding my
 * fucking R code") -- and chunks that arrived from elsewhere stayed open,
 * because R chunks were folded only when the file opened.
 *
 * So, in the same transaction as the change:
 * - every fold must still be a fold of the document as it now is: it starts
 *   at the end of a line that opens an R chunk, a `:::` div or a Markdown
 *   heading or list item, and ends where that opener's fold ends. An R chunk
 *   whose fold drifted while its opening fence stayed is folded to the chunk
 *   again; anything else is unfolded.
 * - a change the reader did not make (one with no `userEvent`: another
 *   editor's edit arriving through the shared document) folds every R chunk,
 *   as opening the file does, except the chunk holding the cursor and a chunk
 *   the reader had opened that the change left in place.
 */
export const structuralFolds: Extension = EditorState.transactionExtender.of(tr => {
  if (!tr.docChanged) return null
  const state = tr.state
  const effects: StateEffect<unknown>[] = []
  const folded = new Set<string>()
  foldedRanges(state).between(0, state.doc.length, (from, to) => {
    const startLine = state.doc.lineAt(from)
    if (from === startLine.to) {
      const chunk = rChunkStartingAt(state, startLine.number)
      if (chunk) {
        if (chunk.to !== to) effects.push(unfoldEffect.of({ from, to }), foldEffect.of({ from: chunk.from, to: chunk.to }))
        folded.add(rangeKey(chunk))
        return
      }
      const fold = foldable(state, startLine.from, startLine.to)
      if (fold && fold.from === from && (fold.to === to || beforeDivFence(state, fold).to === to)) {
        folded.add(rangeKey({ from, to }))
        return
      }
      // A heading, list item or code fence past the parsed part of a long
      // document has no fold service answer yet; keep a whole-line fold on
      // such an opener rather than open it. R chunks and `:::` divs are read
      // from their lines and never wait on the parse, and a prose or blank
      // line opens nothing, parsed or not.
      if (!fold && !syntaxTreeAvailable(state, to) && MARKDOWN_FOLD_OPENER.test(startLine.text)
        && to === state.doc.lineAt(to).to && to > from) {
        folded.add(rangeKey({ from, to }))
        return
      }
    }
    effects.push(unfoldEffect.of({ from, to }))
  })
  if (!tr.annotation(Transaction.userEvent)) {
    const head = state.selection.main.head
    const before = new Set<string>()
    foldedRanges(tr.startState).between(0, tr.startState.doc.length, (from, to) => { before.add(rangeKey({ from, to })) })
    const keptOpen = new Set(rChunkRanges(tr.startState)
      .filter(chunk => !before.has(rangeKey(chunk)))
      .map(chunk => rangeKey({ from: tr.changes.mapPos(chunk.from, 1), to: tr.changes.mapPos(chunk.to, -1) })))
    for (const chunk of rChunkRanges(state)) {
      const key = rangeKey(chunk)
      if (folded.has(key) || keptOpen.has(key) || (head > chunk.from && head <= chunk.to)) continue
      effects.push(foldEffect.of(chunk))
      folded.add(key)
    }
  }
  return effects.length ? { effects } : null
})

/**
 * Stillness for every fold: gutter chevrons, placeholders, CodeMirror's own
 * fold shortcuts, R chunks on open, and the depth commands all dispatch
 * CodeMirror fold effects. The effect-free native paths (the head entering
 * a fold, a delete touching one) only ever remove folds, and adding one
 * always carries foldEffect, so a smaller folded count after the update
 * means a fold closed or opened with no effect. Mapping surviving folds
 * through a document change keeps the count, so typing before a shut fold
 * does nothing. An update that folds nothing fires nothing. A fold pauses
 * Follow until the reader's next wheel.
 */
export function foldStillness(onFold: () => void): Extension {
  return EditorView.updateListener.of(update => {
    for (const tr of update.transactions) {
      if (tr.effects.some(e => e.is(foldEffect) || e.is(unfoldEffect))) { onFold(); return }
    }
    if (foldedRanges(update.state).size < foldedRanges(update.startState).size) onFold()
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
