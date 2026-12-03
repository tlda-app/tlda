import { RangeSetBuilder, StateEffect, StateField, type EditorState, type Extension, type Range, type Text } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { foldable, foldedRanges, foldEffect, unfoldEffect } from '@codemirror/language'
import { createRoot, type Root } from 'react-dom/client'
import { type KatexMacroMap } from '../deckOutlineRichText'
import { SlidePicture } from '../SlidePicture'
import { STORE_HTTP } from '../activeConfig'
import { appendToken } from '../authToken'
import { documentBase } from '../pageSource'

interface ReadingOptions {
  project: string
  file: string
  pictures: boolean
  notes?: boolean
  macros: KatexMacroMap
  jump: (line: number) => void
}

// Outline is the file, edited as text, laid out as an outline. Skip,
// 2026-12-01: "this is supposed to just be editing a file"; "I expected it
// would actually look like the headers"; "it's like quasi-rendered,
// transforming all the time". Every character stays real, editable text and
// nothing changes form under the caret or after a pause:
//
// - headings are styled as headings, their `#` markers dimmed;
// - each line is indented for display by the heading it sits under (`#` at
//   the left, `##` one step in, a slide's body one further), on top of the
//   file's own leading spaces -- nobody types it and the source never has it;
// - a bullet with children is its own fold arrow (the `-` stays in the text);
// - images are shown beside the text that names them: a Markdown image after
//   its line, an R chunk's built figure above the chunk, which stays folded
//   until its own toggle asks for the code.
//
// Folding is CodeMirror's: the heading arrows in the gutter, and the Depth
// control folds everything to a level.

const HEADING = /^(#{1,6})[ \t]+/
const FENCE = /^\s*(```|~~~)/
const R_FENCE = /^\s*```\s*\{\s*r\b/i
const QUOTE = /^\s*>/
const BULLET = /^(\s*)([-*])\s+\S/
const IMAGE = /!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g
const SLIDE_ID = /\{[^}]*#([\w:.-]+)[^}]*\}\s*$/
const STEP_EM = 1.5
const DIV_OPEN = /^\s*:{3,}\s*\S/
const DIV_CLOSE = /^\s*:{3,}\s*$/
const R_STACK = /\.r-stack\b/
const FRAGMENT_INDEX = /fragment-index\s*=\s*"?(\d+)/
const NOTES_OR_DISCUSSION = /\.(?:notes|discussion)\b/

export type FencedDiv = {
  open: number
  close: number
  rawOpen: string
  label: string
  kind: 'center' | 'notes' | 'block'
  /** First non-blank, non-fence, non-code/math content line inside (open, close), or 0 if none. */
  anchorLine: number
}

/** Distill a Pandoc/Quarto fenced-div opener (`::: { ... }` or `::: name`) into a tiny quiet label. */
export function fenceAnnotation(openText: string): { label: string; kind: FencedDiv['kind'] } {
  const body = openText.replace(/^\s*:{3,}\s*/, '').trim()
  const inner = body.startsWith('{') && body.endsWith('}') ? body.slice(1, -1).trim() : body
  const classes = [...inner.matchAll(/\.([A-Za-z0-9_-]+)/g)].map(m => m[1])
  if (!classes.length && /^[A-Za-z][A-Za-z0-9_-]*$/.test(inner)) classes.push(inner)
  const lower = classes.map(c => c.toLowerCase())
  if (lower.includes('notes')) return { label: 'notes', kind: 'notes' }
  if (lower.includes('discussion')) return { label: 'discussion', kind: 'notes' }
  if (lower.includes('center') || lower.includes('centered') || /text-align\s*:\s*center\b/i.test(inner)) {
    return { label: 'center', kind: 'center' }
  }
  if (lower.includes('fragment')) {
    const idx = FRAGMENT_INDEX.exec(inner)?.[1]
    return { label: idx !== undefined ? `step ${idx}` : 'fragment', kind: 'block' }
  }
  if (lower.includes('column')) {
    const width = /\bwidth\s*=\s*"?([^"\s}]+)"?/i.exec(inner)?.[1]
    return { label: width ? `col ${width}` : 'col', kind: 'block' }
  }
  if (lower.includes('r-stack')) return { label: 'stack', kind: 'block' }
  const callout = lower.find(c => c.startsWith('callout-'))
  if (callout) return { label: callout.slice('callout-'.length) || 'callout', kind: 'block' }
  if (classes.length) return { label: classes[0], kind: 'block' }
  const id = /#([A-Za-z0-9_:-]+)/.exec(inner)?.[1]
  if (id) return { label: `#${id}`, kind: 'block' }
  return { label: 'block', kind: 'block' }
}

type Outline = {
  /** Heading level of each line (1-based index), 0 when not a heading. */
  heading: Uint8Array
  /** Level of the heading each line sits under, 0 above the first. */
  context: Uint8Array
  /** Lines inside front matter, a code fence or display math, their delimiters included. */
  inFence: Uint8Array
  /** Lines that open or close a matched `:::` fenced div. */
  isDivDelimiter: Uint8Array
  /** Lines that open an R chunk, in document order. */
  rChunks: number[]
  /** The fragment-index of the innermost fragment div around each R chunk, or -1. */
  chunkFragment: number[]
  /** Outermost `::: {.r-stack}` blocks: their opening and closing lines, and the chunks inside. */
  stacks: { open: number; close: number; chunks: number[] }[]
  /** Matched `::: ... :::` fenced divs in opening order. */
  fencedDivs: FencedDiv[]
}

/** One pass over the lines: headings, R fences, and matched fenced divs outside code and front matter. */
function scanOutline(doc: Text): Outline {
  const heading = new Uint8Array(doc.lines + 1)
  const context = new Uint8Array(doc.lines + 1)
  const inFence = new Uint8Array(doc.lines + 1)
  const isDivDelimiter = new Uint8Array(doc.lines + 1)
  const rChunks: number[] = []
  const chunkFragment: number[] = []
  const stacks: Outline['stacks'] = []
  const fencedDivs: FencedDiv[] = []
  const divs: { line: number; stack: boolean; fragment: number; divIndex: number }[] = []
  let level = 0
  let fence: string | null = null
  let math = false
  let frontMatter = doc.lines > 0 && doc.line(1).text.trim() === '---'
  for (let n = 1; n <= doc.lines; n++) {
    const text = doc.line(n).text
    if (frontMatter) {
      inFence[n] = 1
      if (n > 1 && text.trim() === '---') frontMatter = false
      continue
    }
    const mathMarks = (text.match(/\$\$/g) || []).length
    if (math) {
      inFence[n] = 1
      context[n] = level
      if (mathMarks % 2) math = false
      continue
    }
    const fenceMatch = FENCE.exec(text)
    if (fence) {
      inFence[n] = 1
      if (fenceMatch && fenceMatch[1] === fence) fence = null
      context[n] = level
      continue
    }
    if (fenceMatch) {
      fence = fenceMatch[1]
      inFence[n] = 1
      if (R_FENCE.test(text)) {
        rChunks.push(n)
        chunkFragment.push([...divs].reverse().find(d => d.fragment >= 0)?.fragment ?? -1)
        const stack = divs.find(d => d.stack)
        if (stack) stacks.find(s => s.open === stack.line)?.chunks.push(rChunks.length - 1)
      }
      context[n] = level
      continue
    }
    if (mathMarks % 2) {
      math = true
      inFence[n] = 1
      context[n] = level
      continue
    }
    if (DIV_CLOSE.test(text)) {
      const div = divs.pop()
      if (div) {
        isDivDelimiter[div.line] = 1
        isDivDelimiter[n] = 1
        fencedDivs[div.divIndex].close = n
        if (div.stack) {
          const stack = stacks.find(s => s.open === div.line)
          if (stack) stack.close = n
        }
      }
    } else if (DIV_OPEN.test(text)) {
      const stack = R_STACK.test(text) && !divs.some(d => d.stack)
      if (stack) stacks.push({ open: n, close: 0, chunks: [] })
      const { label, kind } = fenceAnnotation(text)
      const divIndex = fencedDivs.length
      fencedDivs.push({ open: n, close: 0, rawOpen: text.trim(), label, kind, anchorLine: 0 })
      divs.push({ line: n, stack, fragment: Number(FRAGMENT_INDEX.exec(text)?.[1] ?? -1), divIndex })
    }
    const h = HEADING.exec(text)
    if (h) {
      level = h[1].length
      heading[n] = level
    }
    context[n] = level
  }
  const matchedDivs = fencedDivs.filter(d => d.close > d.open)
  for (const div of matchedDivs) {
    if (div.kind === 'notes' || NOTES_OR_DISCUSSION.test(div.rawOpen)) continue
    for (let n = div.open + 1; n < div.close; n++) {
      if (isDivDelimiter[n] || inFence[n]) continue
      if (doc.line(n).text.trim()) {
        div.anchorLine = n
        break
      }
    }
  }
  return { heading, context, inFence, isDivDelimiter, rChunks, chunkFragment, stacks: stacks.filter(s => s.close > s.open), fencedDivs: matchedDivs }
}

const outlineField = StateField.define<Outline>({
  create: state => scanOutline(state.doc),
  update: (value, tr) => (tr.docChanged ? scanOutline(tr.newDoc) : value),
})

const headingLine = [0, 1, 2, 3, 4, 5, 6].map(level => Decoration.line({
  class: `cm-outline-heading cm-outline-h${level}`,
  attributes: { style: `padding-left: ${Math.max(0, level - 1) * STEP_EM}em` },
}))
const bodyLine = [0, 1, 2, 3, 4, 5, 6].map(level => level === 0 ? null : Decoration.line({
  attributes: { style: `padding-left: ${level * STEP_EM}em` },
}))
const quoteLine = [0, 1, 2, 3, 4, 5, 6].map(level => Decoration.line({
  class: 'cm-outline-quote',
  attributes: { style: `padding-left: ${level * STEP_EM}em` },
}))
const marker = Decoration.mark({ class: 'cm-outline-marker' })

class BulletArrow extends WidgetType {
  readonly folded: boolean
  constructor(folded: boolean) { super(); this.folded = folded }
  override eq(other: BulletArrow) { return other.folded === this.folded }
  override toDOM() {
    const span = document.createElement('span')
    span.className = 'cm-outline-bullet-arrow'
    span.textContent = this.folded ? '▸' : '▾'
    span.setAttribute('aria-hidden', 'true')
    return span
  }
  override ignoreEvent() { return false }
}

/** Line styling for the visible lines: cheap, synchronous, and the same on every keystroke. */
const outlineLines = ViewPlugin.fromClass(class {
  decorations: DecorationSet
  constructor(view: EditorView) { this.decorations = this.build(view) }
  update(update: ViewUpdate) {
    const folds = foldedRanges(update.startState) !== foldedRanges(update.state)
    if (update.docChanged || update.viewportChanged || folds) this.decorations = this.build(update.view)
  }
  build(view: EditorView) {
    const { heading, context, inFence, isDivDelimiter } = view.state.field(outlineField)
    const folded = foldedRanges(view.state)
    const builder = new RangeSetBuilder<Decoration>()
    for (const { from, to } of view.visibleRanges) {
      for (let pos = from; pos <= to;) {
        const line = view.state.doc.lineAt(pos)
        const n = line.number
        if (heading[n]) {
          builder.add(line.from, line.from, headingLine[heading[n]])
          const m = HEADING.exec(line.text)!
          builder.add(line.from, line.from + m[0].length, marker)
        } else {
          const quote = QUOTE.test(line.text) && !inFence[n]
          const body = (quote ? quoteLine : bodyLine)[context[n]]
          if (body) builder.add(line.from, line.from, body)
          const bullet = inFence[n] ? null : BULLET.exec(line.text)
          const range = bullet ? foldable(view.state, line.from, line.to) : null
          let hasRealChild = false
          if (bullet && range) {
            const endLine = view.state.doc.lineAt(range.to).number
            for (let k = n + 1; k <= endLine; k++) {
              if (!isDivDelimiter[k] && view.state.doc.line(k).text.trim()) { hasRealChild = true; break }
            }
          }
          if (bullet && range && hasRealChild) {
            const at = line.from + bullet[1].length
            let isFolded = false
            folded.between(range.from, range.from, (a, b) => { if (a === range.from && b === range.to) isFolded = true })
            builder.add(at, at + 1, Decoration.replace({ widget: new BulletArrow(isFolded) }))
          }
        }
        pos = line.to + 1
      }
    }
    return builder.finish()
  }
}, {
  decorations: plugin => plugin.decorations,
  eventHandlers: {
    mousedown(event, view) {
      const target = event.target as HTMLElement | null
      if (!target?.classList.contains('cm-outline-bullet-arrow')) return false
      const line = view.state.doc.lineAt(view.posAtDOM(target))
      const range = foldable(view.state, line.from, line.to)
      if (!range) return false
      let isFolded = false
      foldedRanges(view.state).between(range.from, range.from, (a, b) => { if (a === range.from && b === range.to) isFolded = true })
      view.dispatch({ effects: (isFolded ? unfoldEffect : foldEffect).of(range) })
      event.preventDefault()
      return true
    },
  },
})

const imageHosts = new WeakMap<HTMLElement, Root>()

class OutlineImage extends WidgetType {
  readonly urls: string[]
  readonly label: string
  readonly toggle: (() => void) | null
  constructor(urls: string[], label: string, toggle: (() => void) | null) {
    super(); this.urls = urls; this.label = label; this.toggle = toggle
  }
  override eq(other: OutlineImage) {
    return other.label === this.label && other.urls.length === this.urls.length
      && other.urls.every((url, i) => url === this.urls[i]) && !!other.toggle === !!this.toggle
  }
  override toDOM() {
    const host = document.createElement('div')
    host.className = 'cm-outline-image'
    host.title = this.label
    for (const url of this.urls) {
      const img = document.createElement('img')
      img.src = url
      img.alt = this.label
      img.loading = 'lazy'
      host.appendChild(img)
    }
    if (this.toggle) {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'cm-outline-image-toggle'
      button.textContent = 'code'
      button.title = 'Show the code that makes this figure'
      const toggle = this.toggle
      button.addEventListener('mousedown', event => { event.preventDefault(); toggle() })
      host.appendChild(button)
    }
    return host
  }
  override ignoreEvent() { return true }
}

/** A whole r-stack as one row: one thumbnail per fragment step, in fragment order, and one code toggle. */
class StackStrip extends WidgetType {
  readonly steps: { urls: string[]; label: string; html: boolean }[]
  readonly toggle: () => void
  constructor(steps: { urls: string[]; label: string; html: boolean }[], toggle: () => void) {
    super(); this.steps = steps; this.toggle = toggle
  }
  override eq(other: StackStrip) {
    return JSON.stringify(other.steps) === JSON.stringify(this.steps)
  }
  override toDOM() {
    const host = document.createElement('div')
    host.className = 'cm-outline-stack'
    host.title = this.steps.map(s => s.label).filter(Boolean).join(' · ')
    // The toggle leads, so a long strip never pushes it out of view.
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'cm-outline-image-toggle'
    button.textContent = 'code'
    button.title = 'Show the source of this block'
    button.addEventListener('mousedown', event => { event.preventDefault(); this.toggle() })
    host.appendChild(button)
    for (const step of this.steps) {
      if (!step.urls.length && step.html) {
        // An `output: asis` chunk writes HTML into the page, not an image file.
        const box = document.createElement('div')
        box.className = 'cm-outline-stack-html'
        box.textContent = 'HTML figure'
        box.title = step.label
        host.appendChild(box)
      }
      for (const url of step.urls) {
        const img = document.createElement('img')
        img.src = url
        img.alt = step.label
        img.title = step.label
        img.loading = 'lazy'
        host.appendChild(img)
      }
    }
    return host
  }
  override ignoreEvent() { return true }
}

class FigureToggle extends WidgetType {
  readonly toggle: () => void
  constructor(toggle: () => void) { super(); this.toggle = toggle }
  override eq() { return true }
  override toDOM() {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'cm-outline-image-toggle'
    button.textContent = 'figure'
    button.title = 'Show the figure this code makes'
    button.addEventListener('mousedown', event => { event.preventDefault(); this.toggle() })
    return button
  }
  override ignoreEvent() { return true }
}

class HiddenFenceLine extends WidgetType {
  override eq() { return true }
  override toDOM() {
    const el = document.createElement('div')
    el.className = 'cm-outline-fence-hidden'
    el.setAttribute('aria-hidden', 'true')
    return el
  }
  override ignoreEvent() { return true }
}
const hiddenFenceLine = new HiddenFenceLine()

class FenceBadge extends WidgetType {
  readonly label: string
  readonly rawOpen: string
  readonly revealed: boolean
  readonly standalone: boolean
  readonly toggle: () => void
  constructor(label: string, rawOpen: string, revealed: boolean, standalone: boolean, toggle: () => void) {
    super()
    this.label = label
    this.rawOpen = rawOpen
    this.revealed = revealed
    this.standalone = standalone
    this.toggle = toggle
  }
  override eq(other: FenceBadge) {
    return other.label === this.label && other.rawOpen === this.rawOpen
      && other.revealed === this.revealed && other.standalone === this.standalone
  }
  override toDOM() {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'cm-outline-fence-badge'
      + (this.revealed ? ' cm-outline-fence-badge--raw' : '')
      + (this.standalone ? ' cm-outline-fence-badge--line' : '')
    button.textContent = this.revealed ? 'hide fence' : this.label
    button.title = this.revealed ? `Collapse ${this.rawOpen}` : `${this.rawOpen} — click to show raw fence`
    const toggle = this.toggle
    button.addEventListener('mousedown', event => { event.preventDefault(); toggle() })
    return button
  }
  override ignoreEvent() { return true }
}

class ReadingPicture extends WidgetType {
  readonly options: ReadingOptions
  readonly id: string
  readonly title: string
  constructor(options: ReadingOptions, id: string, title: string) {
    super(); this.options = options; this.id = id; this.title = title
  }
  override eq(other: ReadingPicture) {
    return this.options.project === other.options.project && this.options.file === other.options.file
      && this.id === other.id && this.title === other.title
  }
  override toDOM(view: EditorView) {
    const host = document.createElement('div')
    host.className = 'cm-outline-reading-picture'
    // CodeMirror may construct/destroy a widget during a React update. Mount
    // after that update and unmount when CodeMirror releases this actual DOM.
    queueMicrotask(() => {
      if (!host.isConnected) return
      const root = createRoot(host)
      imageHosts.set(host, root)
      root.render(<SlidePicture project={this.options.project} file={this.options.file}
        slideId={this.id} title={this.title}
        onClick={() => this.options.jump(view.state.doc.lineAt(view.posAtDOM(host)).number)} />)
    })
    return host
  }
  override destroy(host: HTMLElement) {
    const root = imageHosts.get(host)
    if (root) queueMicrotask(() => root.unmount())
    imageHosts.delete(host)
  }
  override ignoreEvent() { return true }
}

/** A chunk's label, from `{r label}` or `#| label:` -- shown only as a tooltip (Skip: "labels ... as sugar, probably tooltip only"). */
function chunkLabel(doc: Text, fenceLine: number) {
  const inline = /^\s*```\s*\{\s*r[\s,]+([^\s,}=]+)\s*[,}]/i.exec(doc.line(fenceLine).text)?.[1]
  if (inline) return inline
  for (let n = fenceLine + 1; n <= doc.lines; n++) {
    const text = doc.line(n).text
    if (!/^\s*#\|/.test(text)) break
    const label = /^\s*#\|\s*label:\s*["']?([^"'\s]+)/.exec(text)?.[1]
    if (label) return label
  }
  return ''
}

/** Whether a chunk writes its output into the page as-is (HTML or SVG) rather than as an image file. */
function chunkIsAsis(doc: Text, fenceLine: number) {
  if (/results\s*=\s*['"]asis['"]/i.test(doc.line(fenceLine).text)) return true
  for (let n = fenceLine + 1; n <= doc.lines; n++) {
    const text = doc.line(n).text
    if (!/^\s*#\|/.test(text)) break
    if (/^\s*#\|\s*(?:output|results)\s*:\s*["']?asis/.test(text)) return true
  }
  return false
}

function fileDir(file: string) {
  const at = file.lastIndexOf('/')
  return at < 0 ? '' : file.slice(0, at + 1)
}

/** A Markdown image's URL: absolute and data URLs as written, a project path through the source route. */
function sourceImageUrl(project: string, file: string, src: string) {
  if (/^(?:[a-z]+:|\/\/)/i.test(src)) return src
  const parts: string[] = []
  for (const part of (fileDir(file) + src).split('/')) {
    if (part === '..') parts.pop()
    else if (part && part !== '.') parts.push(part)
  }
  return appendToken(`${STORE_HTTP}/api/projects/${encodeURIComponent(project)}/source/${encodeURIComponent(parts.join('/'))}`)
}

/** The fold currently hiding the chunk that opens at `lineEnd`, if any. */
function foldedChunkAt(state: EditorState, lineEnd: number) {
  let found: { from: number; to: number } | null = null
  foldedRanges(state).between(lineEnd, lineEnd, (from, to) => { if (from === lineEnd) found = { from, to } })
  return found as { from: number; to: number } | null
}

const setFigures = StateEffect.define<string[][]>()
const toggleChunkCode = StateEffect.define<number>()
const toggleStackCode = StateEffect.define<number>()
const toggleFenceCode = StateEffect.define<number>()

/**
 * The outline as the file, styled. See the comment at the top of this module.
 */
export function outlineReading(options: ReadingOptions): Extension {
  // The R chunks whose code was asked for, by their order in the file, and the
  // built figures of each chunk in the same order.
  const figureState = StateField.define<{ figures: string[][]; showingCode: Set<number>; stackCode: Set<number>; fenceCode: Set<number> }>({
    create: () => ({ figures: [], showingCode: new Set(), stackCode: new Set(), fenceCode: new Set() }),
    update(value, tr) {
      let next = value
      for (const effect of tr.effects) {
        if (effect.is(setFigures)) next = { ...next, figures: effect.value }
        if (effect.is(toggleChunkCode)) {
          const showingCode = new Set(next.showingCode)
          if (showingCode.has(effect.value)) showingCode.delete(effect.value)
          else showingCode.add(effect.value)
          next = { ...next, showingCode }
        }
        if (effect.is(toggleStackCode)) {
          const stackCode = new Set(next.stackCode)
          if (stackCode.has(effect.value)) stackCode.delete(effect.value)
          else stackCode.add(effect.value)
          next = { ...next, stackCode }
        }
        if (effect.is(toggleFenceCode)) {
          const fenceCode = new Set(next.fenceCode)
          if (fenceCode.has(effect.value)) fenceCode.delete(effect.value)
          else fenceCode.add(effect.value)
          next = { ...next, fenceCode }
        }
      }
      return next
    },
  })

  const blocks = (state: EditorState, view: () => EditorView | null): DecorationSet => {
    const { heading, rChunks, chunkFragment, stacks, fencedDivs } = state.field(outlineField)
    const { figures, showingCode, stackCode, fenceCode } = state.field(figureState)
    const ranges: Range<Decoration>[] = []
    const inStack = new Set<number>()
    const activeStackRanges: { open: number; close: number }[] = []
    stacks.forEach((stack, index) => {
      for (const ordinal of stack.chunks) inStack.add(ordinal)
      const steps = stack.chunks
        .map((ordinal, i) => ({ ordinal, i, fragment: chunkFragment[ordinal] }))
        .sort((a, b) => (a.fragment < 0 || b.fragment < 0 ? 0 : a.fragment - b.fragment) || a.i - b.i)
        .map(({ ordinal }) => ({ urls: figures[ordinal] || [], label: chunkLabel(state.doc, rChunks[ordinal]), html: chunkIsAsis(state.doc, rChunks[ordinal]) }))
        .filter(step => step.urls.length || step.html)
      if (!steps.some(step => step.urls.length)) return
      activeStackRanges.push({ open: stack.open, close: stack.close })
      const open = state.doc.line(stack.open)
      if (stackCode.has(index)) {
        // The source was asked for: the opening line carries the way back.
        ranges.push(Decoration.widget({ widget: new FigureToggle(() => view()?.dispatch({ effects: toggleStackCode.of(index) })), side: 1 }).range(open.to))
        return
      }
      const toggle = () => {
        const v = view()
        if (!v) return
        // Open the block's own folds too, so its whole source is there to edit.
        const now = v.state.field(outlineField).stacks[index]
        const from = now ? v.state.doc.line(now.open).from : open.from
        const to = now ? v.state.doc.line(now.close).to : state.doc.line(stack.close).to
        const unfold: StateEffect<unknown>[] = []
        foldedRanges(v.state).between(from, to, (a, b) => { unfold.push(unfoldEffect.of({ from: a, to: b })) })
        v.dispatch({ effects: [toggleStackCode.of(index), ...unfold] })
      }
      ranges.push(Decoration.replace({ widget: new StackStrip(steps, toggle), block: true }).range(open.from, state.doc.line(stack.close).to))
    })
    fencedDivs.forEach((div, index) => {
      // An r-stack handled by StackStrip owns all fences inside it (collapsed strip or raw code view).
      if (activeStackRanges.some(s => div.open >= s.open && div.close <= s.close)) return
      const open = state.doc.line(div.open)
      const close = state.doc.line(div.close)
      const toggle = () => view()?.dispatch({ effects: toggleFenceCode.of(index) })
      if (fenceCode.has(index)) {
        ranges.push(Decoration.widget({ widget: new FenceBadge(div.label, div.rawOpen, true, false, toggle), side: 1 }).range(open.to))
        return
      }
      if (div.anchorLine) {
        // Text-bearing div: hide both `:::` delimiter lines and annotate the first content line.
        ranges.push(Decoration.replace({ widget: hiddenFenceLine, block: true }).range(open.from, open.to))
        ranges.push(Decoration.replace({ widget: hiddenFenceLine, block: true }).range(close.from, close.to))
        const anchor = state.doc.line(div.anchorLine)
        ranges.push(Decoration.widget({ widget: new FenceBadge(div.label, div.rawOpen, false, false, toggle), side: 1 }).range(anchor.to))
      } else {
        // Notes/discussion (which fold at `open.to`) or code/math-only/empty divs:
        // replace the opening fence inline with a quiet badge and hide the closing `:::`.
        ranges.push(Decoration.replace({ widget: new FenceBadge(div.label, div.rawOpen, false, true, toggle) }).range(open.from, open.to))
        ranges.push(Decoration.replace({ widget: hiddenFenceLine, block: true }).range(close.from, close.to))
      }
    })
    rChunks.forEach((lineNo, ordinal) => {
      const urls = figures[ordinal]
      if (!urls?.length || inStack.has(ordinal)) return
      const line = state.doc.line(lineNo)
      if (showingCode.has(ordinal)) {
        // The code was asked for: the fence line carries the way back.
        const back = () => {
          const v = view()
          if (!v) return
          const l = v.state.doc.line(v.state.field(outlineField).rChunks[ordinal] ?? lineNo)
          const body = foldable(v.state, l.from, l.to)
          v.dispatch({ effects: [toggleChunkCode.of(ordinal), ...(body ? [foldEffect.of(body)] : [])] })
        }
        ranges.push(Decoration.widget({ widget: new FigureToggle(back), side: 1 }).range(line.to))
        return
      }
      const toggle = () => {
        const v = view()
        if (!v) return
        const l = v.state.doc.line(v.state.field(outlineField).rChunks[ordinal] ?? lineNo)
        const body = foldedChunkAt(v.state, l.to) ?? foldable(v.state, l.from, l.to)
        v.dispatch({ effects: [toggleChunkCode.of(ordinal), ...(body ? [unfoldEffect.of(body)] : [])] })
      }
      ranges.push(Decoration.widget({ widget: new OutlineImage(urls, chunkLabel(state.doc, lineNo) || `figure ${ordinal + 1}`, toggle), block: true, side: -1 }).range(line.from))
    })
    for (let n = 1; n <= state.doc.lines; n++) {
      const line = state.doc.line(n)
      if (line.text.includes('![')) {
        const urls: string[] = []
        let label = ''
        for (const m of line.text.matchAll(IMAGE)) { urls.push(sourceImageUrl(options.project, options.file, m[2])); label ||= m[1] }
        if (urls.length) ranges.push(Decoration.widget({ widget: new OutlineImage(urls, label, null), block: true, side: 1 }).range(line.to))
      }
      if (options.pictures && heading[n] >= 2) {
        const id = SLIDE_ID.exec(line.text)?.[1]
        if (id) ranges.push(Decoration.widget({ widget: new ReadingPicture(options, id, line.text.replace(HEADING, '').replace(SLIDE_ID, '').trim()), block: true, side: 1 }).range(line.to))
      }
    }
    return Decoration.set(ranges, true)
  }

  let currentView: EditorView | null = null
  const blockField = StateField.define<DecorationSet>({
    create: state => blocks(state, () => currentView),
    update(value, tr) {
      const touched = tr.docChanged || tr.effects.some(e => e.is(setFigures) || e.is(toggleChunkCode) || e.is(toggleStackCode) || e.is(toggleFenceCode))
      return touched ? blocks(tr.state, () => currentView) : value
    },
    provide: field => [
      EditorView.decorations.from(field),
      // A collapsed block is one row to the caret as well: arrows step over it.
      EditorView.atomicRanges.of(view => view.state.field(field)),
    ],
  })

  // The built figures: the cells of the last build, by the line each chunk
  // opened on in the accepted source, mapped to chunks by order so editing
  // above a chunk does not detach its figure. A chunk with no built figure
  // yet shows its code.
  const figureLoader = ViewPlugin.fromClass(class {
    alive = true
    constructor(view: EditorView) {
      currentView = view
      void this.load(view)
    }
    async load(view: EditorView) {
      if (!/\.qmd$/i.test(options.file) || !options.project) return
      try {
        const page = `${documentBase(options.project)}${options.file.replace(/\.qmd$/i, '.html')}`
        const [html, source] = await Promise.all([
          fetch(appendToken(page)).then(r => (r.ok ? r.text() : '')),
          fetch(appendToken(`${STORE_HTTP}/api/projects/${encodeURIComponent(options.project)}/source/${encodeURIComponent(options.file)}`)).then(r => (r.ok ? r.text() : '')),
        ])
        if (!this.alive || !html || !source) return
        const built = new DOMParser().parseFromString(html, 'text/html')
        const chunkLines: number[] = []
        source.split('\n').forEach((text, i) => { if (R_FENCE.test(text)) chunkLines.push(i + 1) })
        const pageDir = page.slice(0, page.lastIndexOf('/') + 1)
        const figures: string[][] = chunkLines.map(() => [])
        // A chunk's output is its own cell (or an image carrying the line).
        // Other elements carry source lines too, and not always their own: a
        // fragment div after an `output: asis` chunk is tagged with that
        // chunk's lines while holding the next chunk's figure.
        for (const cell of built.querySelectorAll('.cell[data-source-line], img[data-source-line]')) {
          const ordinal = chunkLines.indexOf(Number(cell.getAttribute('data-source-line')))
          if (ordinal < 0) continue
          const images = cell.tagName === 'IMG' ? [cell] : [...cell.querySelectorAll('img')]
          for (const img of images) {
            const src = img.getAttribute('data-src') || img.getAttribute('src')
            if (src && !figures[ordinal].includes(src)) figures[ordinal].push(src)
          }
        }
        const resolved = figures.map(list => list.map(src => (/^(?:[a-z]+:|\/\/|\/)/i.test(src) ? src : appendToken(pageDir + src))))
        if (this.alive && resolved.some(list => list.length)) view.dispatch({ effects: setFigures.of(resolved) })
      } catch {
        // No build yet, or none reachable: every chunk shows its code.
      }
    }
    update(update: ViewUpdate) { currentView = update.view }
    destroy() { this.alive = false; if (currentView) currentView = null }
  })

  return [outlineField, figureState, blockField, outlineLines, figureLoader, EditorView.theme({
    '.cm-outline-heading': { fontFamily: 'var(--font-ui, sans-serif)', color: 'var(--text-bright)' },
    // Size and weight together mark the level, so neither is heavy
    // (Skip, 2026-12-01: "heavy ... not our thing").
    '.cm-outline-h1': { fontWeight: '600', fontSize: '1.15em' },
    '.cm-outline-h2': { fontWeight: '500', fontSize: '1.05em' },
    '.cm-outline-h3, .cm-outline-h4, .cm-outline-h5, .cm-outline-h6': { fontWeight: '500' },
    '.cm-outline-quote': { borderLeft: '3px solid var(--border, #8884)', fontStyle: 'italic' },
    '.cm-outline-marker': { opacity: '0.35' },
    '.cm-outline-bullet-arrow': { cursor: 'pointer', display: 'inline-block', width: '1ch', opacity: '0.7' },
    '.cm-outline-image': { display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'flex-start', margin: '4px 0 8px 3em' },
    // A fixed box, so an image arriving never moves the text under the caret or the pointer.
    '.cm-outline-image img': { width: 'min(100%, 320px)', height: '200px', objectFit: 'contain', background: 'white' },
    '.cm-outline-stack': { display: 'flex', gap: '6px', alignItems: 'flex-start', overflowX: 'auto', margin: '4px 0 8px 3em' },
    '.cm-outline-stack img': { flex: 'none', width: '144px', height: '90px', objectFit: 'contain', background: 'white' },
    '.cm-outline-stack .cm-outline-image-toggle': { flex: 'none' },
    '.cm-outline-stack-html': { flex: 'none', width: '144px', height: '90px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '11px', opacity: '0.7', border: '1px dashed var(--border, #8886)' },
    '.cm-outline-image-toggle': { fontSize: '11px', opacity: '0.7', cursor: 'pointer' },
    '.cm-outline-fence-hidden': { height: '0', overflow: 'hidden', margin: '0', padding: '0', lineHeight: '0' },
    '.cm-outline-fence-badge': {
      display: 'inline-block',
      marginLeft: '0.5em',
      padding: '0 4px',
      fontSize: '10px',
      lineHeight: '1.35',
      fontFamily: 'var(--font-ui, sans-serif)',
      color: 'var(--text-muted, #666)',
      background: 'transparent',
      border: '1px solid var(--border, #8884)',
      borderRadius: '3px',
      opacity: '0.7',
      cursor: 'pointer',
      verticalAlign: 'middle',
    },
    '.cm-outline-fence-badge:hover': { opacity: '1' },
    '.cm-outline-fence-badge--raw': { opacity: '0.85' },
    '.cm-outline-fence-badge--line': { marginLeft: '0' },
    '.cm-outline-reading-picture': { width: 'min(100%, 320px)', margin: '6px 0 12px 20px' },
  })]
}
