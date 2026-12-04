import { Annotation, EditorState, Transaction, type ChangeSet, type Extension, type StateEffect } from '@codemirror/state'
import { EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view'
import {
  codeFolding,
  ensureSyntaxTree,
  foldEffect,
  foldable,
  foldedRanges,
  syntaxTree,
  syntaxTreeAvailable,
  unfoldEffect,
} from '@codemirror/language'
import { parseDeckOutline, parsePandocAttrs } from '../../shared/deck-outline.mjs'
import { rChunkRanges, rChunkStartingAt } from './source-editor-chunks'

/**
 * Fold depth, numbered as the deck's outline counts it: 1 shows sections,
 * 2 shows slides, 3 shows the top bullets, 4 shows their sub-bullets.
 */
export type FoldDepth = 1 | 2 | 3 | 4

export interface DepthFoldOptions {
  /**
   * When true (used in the Outline face), speaker notes (`::: {.notes}` and
   * top-level `::: {.discussion}` divs) fold on their own line underneath
   * each folded `##` slide heading (and at depth 3) so they can be opened
   * inline without unfolding the slide's body bullets.
   */
  separateNotes?: boolean
  /** Keep notes editable and visible when choosing an outline depth. */
  showNotes?: boolean
}

const HEADING = /^(?:ATX|Setext)Heading(\d)$/
const DIV_OPEN_RE = /^[ \t]*(:{3,})[ \t]*(?:\{([^}]*)\}|([A-Za-z][A-Za-z0-9_-]*))[ \t]*$/

export interface NotesDivSpan {
  openLine: number
  closeLine: number
  from: number
  to: number
  kind: 'notes' | 'discussion'
  blockCount: number
  versions: string[]
  label: string
}

function parseNotesFenceLine(text: string): { colons: number; kind: 'notes' | 'discussion'; version: string | null } | null {
  const m = DIV_OPEN_RE.exec(text)
  if (!m) return null
  const colons = m[1].length
  const attrStr = m[2] !== undefined ? m[2] : `.${m[3]}`
  const parsed = parsePandocAttrs(attrStr)
  if (parsed.classes.has('notes')) {
    return { colons, kind: 'notes', version: parsed.attrs.version || null }
  }
  if (parsed.classes.has('discussion')) {
    return { colons, kind: 'discussion', version: parsed.attrs.version || null }
  }
  return null
}

/**
 * Scan top-level `::: {.notes}` and `::: {.discussion}` fenced divs inside
 * `[startLineNo, endLineNo]` (1-based inclusive), respecting fenced code blocks
 * and nested `:::` divs, and counting inner note/discussion blocks.
 */
export function scanNotesDivsInRange(
  doc: EditorState['doc'],
  startLineNo = 1,
  endLineNo = doc.lines,
): NotesDivSpan[] {
  const spans: NotesDivSpan[] = []
  const maxLine = Math.min(doc.lines, endLineNo)
  let codeFence: { char: string; len: number } | null = null

  for (let n = Math.max(1, startLineNo); n <= maxLine; n++) {
    const text = doc.line(n).text
    if (!codeFence) {
      const cf = text.match(/^[ \t]*(`{3,}|~{3,})/)
      if (cf) {
        codeFence = { char: cf[1][0], len: cf[1].length }
        continue
      }
    } else {
      const closeRe = new RegExp(`^[ \\t]*${codeFence.char}{${codeFence.len},}[ \\t]*$`)
      if (closeRe.test(text)) codeFence = null
      continue
    }

    const opened = parseNotesFenceLine(text)
    if (!opened) continue

    const openLine = n
    let depth = 0
    let innerCode: { char: string; len: number } | null = null
    let closeLine = -1

    for (let k = n + 1; k <= doc.lines; k++) {
      const kt = doc.line(k).text
      if (!innerCode) {
        const cf = kt.match(/^[ \t]*(`{3,}|~{3,})/)
        if (cf) {
          innerCode = { char: cf[1][0], len: cf[1].length }
          continue
        }
        const fence = /^[ \t]*(:{3,})(.*)$/.exec(kt)
        if (fence) {
          if (/\S/.test(fence[2])) {
            depth += 1
          } else if (depth > 0) {
            depth -= 1
          } else if (fence[1].length >= opened.colons) {
            closeLine = k
            break
          }
        }
      } else {
        const closeRe = new RegExp(`^[ \\t]*${innerCode.char}{${innerCode.len},}[ \\t]*$`)
        if (closeRe.test(kt)) innerCode = null
      }
    }

    if (closeLine < 0) continue

    // Count inner blocks (nested `.discussion` divs + top-level prose/list blocks)
    let blockCount = 0
    const versions: string[] = []
    if (opened.kind === 'discussion') {
      blockCount = 1
      if (opened.version) versions.push(opened.version)
    } else {
      let inPara = false
      let nestedDepth = 0
      let nestedCode: { char: string; len: number } | null = null
      for (let k = openLine + 1; k < closeLine; k++) {
        const kt = doc.line(k).text
        if (!nestedCode) {
          const cf = kt.match(/^[ \t]*(`{3,}|~{3,})/)
          if (cf) {
            nestedCode = { char: cf[1][0], len: cf[1].length }
            if (nestedDepth === 0 && !inPara) {
              blockCount += 1
              inPara = true
            }
            continue
          }
        } else {
          const closeRe = new RegExp(`^[ \\t]*${nestedCode.char}{${nestedCode.len},}[ \\t]*$`)
          if (closeRe.test(kt)) nestedCode = null
          continue
        }

        const fence = /^[ \t]*(:{3,})(.*)$/.exec(kt)
        if (fence) {
          if (/\S/.test(fence[2])) {
            if (nestedDepth === 0) {
              inPara = false
              blockCount += 1
              const innerParsed = parseNotesFenceLine(kt)
              if (innerParsed?.version) versions.push(innerParsed.version)
            }
            nestedDepth += 1
          } else if (nestedDepth > 0) {
            nestedDepth -= 1
          }
          continue
        }

        if (nestedDepth > 0) continue
        if (!kt.trim()) {
          inPara = false
        } else if (!inPara) {
          blockCount += 1
          inPara = true
        }
      }
    }

    const countText = blockCount > 0 ? `${blockCount} ${blockCount === 1 ? 'block' : 'blocks'}` : 'empty'
    const prefix = opened.kind === 'discussion' ? 'discussion' : 'notes'
    const verSuffix = versions.length > 0 ? ` · ${versions.slice(0, 2).join(', ')}` : ''
    const label = blockCount > 0 ? `${prefix} (${countText}${verSuffix})` : prefix

    spans.push({
      openLine,
      closeLine,
      from: doc.line(openLine).to,
      to: doc.line(closeLine).to,
      kind: opened.kind,
      blockCount,
      versions,
      label,
    })

    n = closeLine
  }

  return spans
}

/**
 * If `range` is a `##` slide fold that contains a `::: {.notes}` or
 * `::: {.discussion}` div, return the truncated slide-body fold ending right
 * before the first notes div (or `null` if there is no non-blank slide body
 * before the notes div).
 */
export function beforeNotesDiv(
  state: EditorState,
  range: { from: number; to: number },
): { bodyRange: { from: number; to: number } | null; notesSpans: NotesDivSpan[] } | null {
  const startLine = state.doc.lineAt(range.from)
  const endLine = state.doc.lineAt(range.to)
  if (endLine.number <= startLine.number) return null
  const spans = scanNotesDivsInRange(state.doc, startLine.number + 1, endLine.number)
  if (spans.length === 0) return null

  const firstNotesLine = spans[0].openLine
  let hasBodyBeforeNotes = false
  for (let n = startLine.number + 1; n < firstNotesLine; n++) {
    if (state.doc.line(n).text.trim()) {
      hasBodyBeforeNotes = true
      break
    }
  }
  const bodyEnd = state.doc.line(firstNotesLine - 1).to
  const bodyRange = hasBodyBeforeNotes && bodyEnd > range.from ? { from: range.from, to: bodyEnd } : null
  return { bodyRange, notesSpans: spans }
}

// A heading-looking line in a code fence is not a slide boundary. Read the
// same Markdown tree that supplies the enclosing native heading fold.
function sectionIntroEndLine(state: EditorState, range: { from: number; to: number }) {
  let end = state.doc.lineAt(range.to).number
  let firstSlide = range.to
  syntaxTree(state).iterate({ from: range.from, to: range.to, enter: node => {
    // Paragraph children are inline syntax, and nothing after the first
    // slide can change where the section's introduction ends.
    if (node.from > firstSlide || node.name === 'FencedCode' || node.name === 'CodeBlock' || node.name === 'Paragraph') return false
    if (HEADING.exec(node.name)?.[1] === '2') {
      firstSlide = node.from
      end = Math.min(end, state.doc.lineAt(node.from).number - 1)
      return false
    }
    return undefined
  } })
  return end
}

// At section depth, only the section's own notes are shown. Slide notes stay
// inside their collapsed slides, just as in the reading outline.
function sectionNotesFoldRanges(state: EditorState, range: { from: number; to: number }) {
  const start = state.doc.lineAt(range.from).number
  const end = sectionIntroEndLine(state, range)
  const notes = scanNotesDivsInRange(state.doc, start + 1, end)
  if (!notes.length) return null
  const ranges = []
  let from = range.from
  for (const note of notes) {
    const to = state.doc.line(note.openLine - 1).to
    if (to > from) ranges.push({ from, to })
    from = note.to
  }
  if (range.to > from) ranges.push({ from, to: range.to })
  return ranges
}

// At slide depth, a section's introductory beats collapse too, while its
// slide headings remain visible. Use the same native heading range and notes
// split as the section-depth fold, ending before the first slide.
function sectionIntroFoldRanges(state: EditorState, range: { from: number; to: number }, showNotes: boolean) {
  const to = Math.min(range.to, state.doc.line(sectionIntroEndLine(state, range)).to)
  // A blank-only intro has nothing to hide; folding it leaves an unfold
  // control on the section heading that opens onto empty lines.
  if (to <= range.from || !state.sliceDoc(range.from, to).trim()) return []
  const intro = { from: range.from, to }
  return showNotes ? sectionNotesFoldRanges(state, intro) || [intro] : [intro]
}

/**
 * Custom CodeMirror `codeFolding` configuration that renders folded
 * `::: {.notes}` and `::: {.discussion}` blocks as dim `notes (N blocks)` pills,
 * clickable to unfold just the notes without unfolding the slide's bullets.
 */
export function quartoCodeFolding(): Extension {
  return codeFolding({
    preparePlaceholder(state, range) {
      const startLine = state.doc.lineAt(range.from)
      if (range.from !== startLine.to) return null
      const opened = parseNotesFenceLine(startLine.text)
      if (!opened) return null
      const endLine = state.doc.lineAt(range.to)
      const spans = scanNotesDivsInRange(state.doc, startLine.number, endLine.number)
      const match = spans.find(s => s.openLine === startLine.number)
      return {
        kind: opened.kind,
        label: match?.label ?? (opened.kind === 'discussion' ? 'discussion' : 'notes'),
      }
    },
    placeholderDOM(view, _onclick, prepared: { kind?: string; label?: string } | null) {
      const el = document.createElement('span')
      if (prepared && prepared.label) {
        el.className = 'cm-foldPlaceholder cm-foldPlaceholder--notes'
        el.textContent = prepared.label
        el.title = 'Click to unfold notes'
      } else {
        el.className = 'cm-foldPlaceholder'
        el.textContent = '…'
        el.title = 'unfold'
      }
      el.setAttribute('aria-label', el.title)
      el.addEventListener('click', event => {
        // Reading decorations can join several source lines into one visual
        // block. Unfold this placeholder, not the first fold in that block.
        const pos = view.posAtDOM(el)
        foldedRanges(view.state).between(pos, pos, (from, to) => {
          if (from !== pos) return
          view.dispatch({ effects: unfoldEffect.of({ from, to }) })
          return false
        })
        event.preventDefault()
      })
      return el
    },
  })
}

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
export function depthFoldRanges(
  state: EditorState,
  depth: FoldDepth,
  options?: DepthFoldOptions,
): {
  ranges: Array<{ from: number; to: number }>
  complete: boolean
} {
  const separateNotes = Boolean(options?.separateNotes)
  ensureSyntaxTree(state, state.doc.length, 1000)
  const parsed = state.update({}).state
  const tree = syntaxTree(parsed)
  const complete = tree.length >= parsed.doc.length
  const notes = separateNotes ? scanNotesDivsInRange(parsed.doc) : []
  const starts = new Set<number>()
  tree.iterate({
    enter: node => {
      const heading = HEADING.exec(node.name)
      if (heading) {
        if (depth < 3 && (Number(heading[1]) === depth || (separateNotes && depth === 2 && heading[1] === '1'))) {
          starts.add(parsed.doc.lineAt(node.from).from)
        }
        return false
      }
      // A top-level bullet with bullets under it: fold it to its first line.
      if (depth >= 3 && node.name === 'ListItem') {
        // Preview's fourth level exposes the whole nested beat hierarchy.
        // Raw folding keeps its existing one-level-at-a-time behavior.
        if (separateNotes && depth === 4) return false
        if (options?.showNotes && notes.some(note => node.from > note.from && node.from < note.to)) return false
        let listDepth = 0
        for (let parent = node.node.parent; parent; parent = parent.parent) {
          if (parent.name === 'ListItem') listDepth++
        }
        if (listDepth < depth - 3) return undefined
        const nested = node.node.getChild('BulletList') || node.node.getChild('OrderedList')
        if (nested) starts.add(parsed.doc.lineAt(node.from).from)
        return false
      }
      return undefined
    },
  })
  const ranges = [...starts].flatMap(start => {
    const range = foldable(parsed, start, parsed.doc.lineAt(start).to)
    if (!range) return []
    if (separateNotes && depth === 2 && /^#\s/.test(parsed.doc.lineAt(start).text)) {
      return sectionIntroFoldRanges(parsed, range, Boolean(options?.showNotes))
    }
    if (separateNotes && depth === 1 && options?.showNotes) {
      return sectionNotesFoldRanges(parsed, range) || [range]
    }
    if (depth >= 3) return [beforeDivFence(parsed, range)]
    if (separateNotes && depth === 2) {
      const split = beforeNotesDiv(parsed, range)
      if (split) {
        return [
          ...(split.bodyRange ? [split.bodyRange] : []),
          ...(options?.showNotes ? [] : split.notesSpans.map(s => ({ from: s.from, to: s.to }))),
        ]
      }
    }
    return [range]
  })
  const extraNotes =
    separateNotes && depth >= 2 && !options?.showNotes
      ? notes.map(s => ({ from: s.from, to: s.to }))
      : []

  const dedup = new Map<string, { from: number; to: number }>()
  for (const r of [...ranges, ...extraNotes, ...rChunkRanges(parsed)]) {
    dedup.set(rangeKey(r), r)
  }
  // CodeMirror adds folds to its range set in document order.
  return {
    ranges: [...dedup.values()].sort((a, b) => a.from - b.from || b.to - a.to),
    complete,
  }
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

// Editing words inside a prose/list line cannot move a structural boundary.
// Keep this narrow: only one local typed change, beyond the unchanged line
// prefix, with no fence/heading/HTML syntax or newline on either side. Remote
// replacements, undo, indentation and structural edits still reconcile folds.
function editsOnlyWords(tr: Transaction): boolean {
  if (!tr.isUserEvent('input.type')) return false
  let count = 0
  let safe = false
  tr.changes.iterChanges((from, to, fromB, toB, inserted) => {
    if (++count !== 1) { safe = false; return }
    const before = tr.startState.doc.lineAt(from)
    const after = tr.newDoc.lineAt(fromB)
    if (to > before.to || toB > after.to || inserted.lines !== 1) return
    const prefix = /^[ \t]*(?:(?:[-+*]|\d+[.)])[ \t]+)?[\p{L}\p{N}]/u.exec(before.text)
    if (!prefix || from < before.from + prefix[0].length) return
    if (/[#:`~<>{}[\]\\]/.test(before.text + after.text)) return
    if (!/^[\p{L}\p{N} ]*$/u.test(inserted.toString())
      || !/^[\p{L}\p{N} ]*$/u.test(tr.startState.doc.sliceString(from, to))) return
    safe = before.text.slice(0, prefix[0].length) === after.text.slice(0, prefix[0].length)
  })
  return count === 1 && safe
}

/**
 * The fold repairs a structural change needs: folds whose span no longer
 * matches the structure open or move, and (for changes that did not come from
 * this editor's own input) newly arrived R chunks fold.
 */
function structuralFoldEffects(startState: EditorState, state: EditorState, changes: ChangeSet, fromUser: boolean): StateEffect<unknown>[] {
  const effects: StateEffect<unknown>[] = []
  const additions: { from: number; to: number }[] = []
  const folded = new Set<string>()
  foldedRanges(state).between(0, state.doc.length, (from, to) => {
    const startLine = state.doc.lineAt(from)
    if (from === startLine.to) {
      // A section fold split around visible notes can resume at a notes close.
      // Recompute from its real heading so edits never preserve arbitrary spans.
      if (/^\s*(?:#\s|:{3,}\s*$)/.test(startLine.text)) {
        let headingLine = 0
        let headingLevel = 0
        syntaxTree(state).iterate({ to: startLine.from, enter: node => {
          if (node.name === 'FencedCode' || node.name === 'CodeBlock' || node.name === 'Paragraph') return false
          const level = Number(HEADING.exec(node.name)?.[1])
          if (level === 1 || level === 2) {
            if (node.from <= startLine.from) {
              headingLine = state.doc.lineAt(node.from).number
              headingLevel = level
            }
            return false
          }
          return undefined
        } })
        if (headingLevel === 1) {
          const heading = state.doc.line(headingLine)
          const section = foldable(state, heading.from, heading.to)
          const matches = (ranges: { from: number; to: number }[] | null) => ranges?.some(r => r.from === from && r.to === to)
          if (section && (matches(sectionNotesFoldRanges(state, section))
            || matches(sectionIntroFoldRanges(state, section, false))
            || matches(sectionIntroFoldRanges(state, section, true)))) {
            folded.add(rangeKey({ from, to }))
            return
          }
        }
      }
      const chunk = rChunkStartingAt(state, startLine.number)
      if (chunk) {
        if (chunk.to !== to) {
          effects.push(unfoldEffect.of({ from, to }))
          additions.push({ from: chunk.from, to: chunk.to })
        }
        folded.add(rangeKey(chunk))
        return
      }
      const fold = foldable(state, startLine.from, startLine.to)
      if (
        fold &&
        fold.from === from &&
        (fold.to === to ||
          beforeDivFence(state, fold).to === to ||
          beforeNotesDiv(state, fold)?.bodyRange?.to === to)
      ) {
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
  if (!fromUser) {
    const head = state.selection.main.head
    const before = new Set<string>()
    foldedRanges(startState).between(0, startState.doc.length, (from, to) => { before.add(rangeKey({ from, to })) })
    const keptOpen = new Set(rChunkRanges(startState)
      .filter(chunk => !before.has(rangeKey(chunk)))
      .map(chunk => rangeKey({ from: changes.mapPos(chunk.from, 1), to: changes.mapPos(chunk.to, -1) })))
    for (const chunk of rChunkRanges(state)) {
      const key = rangeKey(chunk)
      if (folded.has(key) || keptOpen.has(key) || (head > chunk.from && head <= chunk.to)) continue
      additions.push(chunk)
      folded.add(key)
    }
  }
  // Repaired mapped folds and newly arrived chunks can interleave. Remove old
  // spans first, then give CodeMirror all additions in document order.
  additions.sort((a, b) => a.from - b.from || b.to - a.to)
  effects.push(...additions.map(range => foldEffect.of(range)))
  return effects
}

/**
 * Folds follow the document's structure through every change, inside the
 * change's own transaction. Kept for state-only callers; the editor uses
 * `deferredStructuralFolds`, which keeps this work off the keystroke.
 */
export const structuralFolds: Extension = EditorState.transactionExtender.of(tr => {
  if (!tr.docChanged) return null
  if (editsOnlyWords(tr)) return null
  const effects = structuralFoldEffects(tr.startState, tr.state, tr.changes, !!tr.annotation(Transaction.userEvent))
  return effects.length ? { effects } : null
})

const STRUCTURAL_FOLD_DELAY_MS = 200

/**
 * The same fold repairs, after the keystroke instead of inside it. A
 * structural change (Enter, a heading, a fence, a paste, a remote edit) is
 * remembered; once edits pause, the repairs for everything since the last
 * pass are computed against the current state and dispatched as their own
 * transaction. CodeMirror maps the existing folds through each edit in the
 * meantime, so nothing waits on this and nothing is refused.
 */
export const deferredStructuralFolds: Extension = ViewPlugin.fromClass(class {
  pending: { startState: EditorState, changes: ChangeSet, fromUser: boolean } | null = null
  timer: ReturnType<typeof setTimeout> | null = null
  view: EditorView
  constructor(view: EditorView) { this.view = view }
  update(update: ViewUpdate) {
    if (!update.docChanged) return
    const structural = update.transactions.some(tr => tr.docChanged && !editsOnlyWords(tr))
    const remote = update.transactions.some(tr => tr.docChanged && !tr.annotation(Transaction.userEvent))
    if (this.pending) {
      this.pending.changes = this.pending.changes.compose(update.changes)
      if (remote) this.pending.fromUser = false
    } else if (structural) {
      this.pending = { startState: update.startState, changes: update.changes, fromUser: !remote }
    } else {
      return
    }
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => this.run(), STRUCTURAL_FOLD_DELAY_MS)
  }
  run() {
    this.timer = null
    const pending = this.pending
    this.pending = null
    if (!pending) return
    const effects = structuralFoldEffects(pending.startState, this.view.state, pending.changes, pending.fromUser)
    if (effects.length) this.view.dispatch({ effects })
  }
  destroy() { if (this.timer) clearTimeout(this.timer) }
})

/** A change to chapter-track visibility also changes the source layout. */
export const foldLayoutChange = Annotation.define<boolean>()

/**
 * Stillness for every fold: gutter chevrons, placeholders, CodeMirror's own
 * fold shortcuts, R chunks on open, and the depth commands all dispatch
 * CodeMirror fold effects.
 */
export function foldStillness(onFold: () => void): Extension {
  return EditorView.updateListener.of(update => {
    for (const tr of update.transactions) {
      if (tr.annotation(foldLayoutChange) || tr.effects.some(e => e.is(foldEffect) || e.is(unfoldEffect))) { onFold(); return }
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
export function foldToDepth(view: EditorView, depth: FoldDepth, options?: DepthFoldOptions) {
  const { ranges, complete } = depthFoldRanges(view.state, depth, options)
  if (!complete) return false
  replaceFolds(view, ranges)
  return true
}

/** Unfold everything. */
export function unfoldToFull(view: EditorView) {
  replaceFolds(view, [])
  return true
}

/**
 * Restore Raw-face folding on a Quarto file: unfold heading/bullet/notes folds
 * while keeping R chunks folded (unless the cursor sits inside one), preserving
 * the cursor's screen position.
 */
export function unfoldOutlineToRaw(view: EditorView) {
  replaceFolds(view, rChunkRanges(view.state))
  return true
}

/**
 * Find the visible outline anchor line (`#` section at depth 1, `##` slide or
 * `#` section at depth 2, top-level beat or heading at depth 3) enclosing
 * `cursorLine` so switching Raw ↔ Outline keeps the active slide/section
 * folded cleanly and centered in view instead of leaving one slide splayed open.
 */
export function anchorLineForOutlineDepth(
  sourceOrState: string | EditorState,
  cursorLine: number,
  depth: FoldDepth,
): number {
  const source = typeof sourceOrState === 'string' ? sourceOrState : sourceOrState.doc.toString()
  const outline = parseDeckOutline({ source })
  const sections = [
    ...outline.sections,
    ...outline.library.filter(e => e.kind === 'section'),
  ].sort((a, b) => a.sourceLine - b.sourceLine)
  const slides = [
    ...outline.orphanSlides,
    ...outline.sections.flatMap(s => s.slides),
    ...outline.librarySlides,
  ].sort((a, b) => a.sourceLine - b.sourceLine)

  if (depth === 1) {
    const sec = [...sections].reverse().find(s => s.sourceLine <= cursorLine)
    return sec ? sec.sourceLine : Math.max(1, cursorLine)
  }

  const slide = [...slides].reverse().find(s => s.sourceLine <= cursorLine && cursorLine <= s.endLine)
  const sec = [...sections].reverse().find(s => s.sourceLine <= cursorLine && cursorLine <= s.endLine)

  if (depth === 2) {
    if (slide) return slide.sourceLine
    if (sec) return sec.sourceLine
    return Math.max(1, cursorLine)
  }

  // depth === 3: top-level beat if cursor sits inside a nested bullet or block, else slide/section heading
  if (slide) {
    const beat = slide.items.find(it => cursorLine >= it.sourceLine && cursorLine <= it.endLine)
    if (beat) {
      const child = depth === 4 ? (beat.children || []).find(it => cursorLine >= it.sourceLine && cursorLine <= it.endLine) : null
      return child?.sourceLine ?? beat.sourceLine
    }
    const note = slide.notes.find(nt => cursorLine >= nt.sourceLine && cursorLine <= nt.endLine)
    if (note) return note.sourceLine
    return slide.sourceLine
  }
  if (sec) return sec.sourceLine
  return Math.max(1, cursorLine)
}

export const foldDepthKeymap = [
  // A refused fold still handles its keystroke: nothing folds, and nothing types.
  { key: 'Ctrl-Alt-1', run: (view: EditorView) => { foldToDepth(view, 1); return true } },
  { key: 'Ctrl-Alt-2', run: (view: EditorView) => { foldToDepth(view, 2); return true } },
  { key: 'Ctrl-Alt-3', run: (view: EditorView) => { foldToDepth(view, 3); return true } },
  { key: 'Ctrl-Alt-4', run: (view: EditorView) => { foldToDepth(view, 4); return true } },
  { key: 'Ctrl-Alt-0', run: unfoldToFull },
]
