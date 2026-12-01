import { EditorState, Prec, StateEffect, StateField, type Extension, type Range } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { createRoot, type Root } from 'react-dom/client'
import { parseDeckOutline, type DeckOutlineItem, type DeckOutlineNote } from '../../shared/deck-outline.mjs'
import { parseDeckOutlineOffThread } from './deck-outline-parse'
import { createOutlineRichHtmlRenderer, escapeHtml, extractQmdMacros, type KatexMacroMap } from '../deckOutlineRichText'
import { SlidePicture } from '../SlidePicture'

interface ReadingOptions {
  project: string
  file: string
  pictures: boolean
  notes?: boolean
  macros: KatexMacroMap
  jump: (line: number) => void
}

// These are decorations of the existing source document. Selecting a rendered
// line exposes its original text in the same editor, with the same history,
// locks and collaboration transaction filters.
// A click also jumps the deck to the row's slide through the same jump the
// slide pictures use. The slide is stored as an offset from the row so that
// mapped decorations keep pointing at it.
class ReadingText extends WidgetType {
  readonly html: string
  readonly kind: string
  readonly slideOffset: number
  readonly jump: (line: number) => void
  constructor(html: string, kind: string, slideOffset: number, jump: (line: number) => void) {
    super(); this.html = html; this.kind = kind; this.slideOffset = slideOffset; this.jump = jump
  }
  override eq(other: ReadingText) {
    return this.html === other.html && this.kind === other.kind
      && this.slideOffset === other.slideOffset && this.jump === other.jump
  }
  override toDOM(view: EditorView) {
    const span = document.createElement('span')
    span.className = `cm-outline-reading-text cm-outline-reading-${this.kind}`
    span.innerHTML = this.html
    span.addEventListener('mousedown', event => {
      if (event.button !== 0) return
      event.preventDefault()
      const line = view.state.doc.lineAt(view.posAtDOM(span))
      view.dispatch({ selection: { anchor: line.from }, userEvent: 'select.pointer' })
      view.focus()
      this.jump(line.number - this.slideOffset)
    })
    return span
  }
  override ignoreEvent() { return true }
}

const pictureRoots = new WeakMap<HTMLElement, Root>()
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
      pictureRoots.set(host, root)
      root.render(<SlidePicture project={this.options.project} file={this.options.file}
        slideId={this.id} title={this.title}
        onClick={() => this.options.jump(view.state.doc.lineAt(view.posAtDOM(host)).number)} />)
    })
    return host
  }
  override destroy(host: HTMLElement) {
    const root = pictureRoots.get(host)
    if (root) queueMicrotask(() => root.unmount())
    pictureRoots.delete(host)
  }
  override ignoreEvent() { return true }
}

export function outlineReading(options: ReadingOptions): Extension {
  const readSource = (source: string, previous?: { macroKey: string; rendered: Map<string, string> }) =>
    rowsFrom(parseDeckOutline({ source, sourceFile: options.file }), source, previous)
  const rowsFrom = (outline: ReturnType<typeof parseDeckOutline>, source: string, previous?: { macroKey: string; rendered: Map<string, string> }) => {
    const rows = new Map<number, { text: string; kind: string; endLine: number; slideLine: number }>()
    const pictures = new Map<number, { id: string; title: string }>()
    const notes = (entries: DeckOutlineNote[], slideLine: number) => {
      if (!options.notes) return
      for (const note of entries) for (const block of note.blocks?.length ? note.blocks : [note]) {
        rows.set(block.sourceLine, { text: block.text, kind: 'note', endLine: block.endLine, slideLine })
      }
    }
    const items = (entries: DeckOutlineItem[], slideLine: number) => {
      for (const item of entries) {
        // Children have their own decorations. Selecting any part of this
        // source span exposes the entire original block for direct editing.
        const childLines = [...(item.children || []), ...(item.frameItems || [])].map(child => child.sourceLine)
        const endLine = Math.min(item.endLine, ...childLines.map(line => line - 1))
        rows.set(item.sourceLine, { text: item.text, kind: 'beat', endLine, slideLine })
        items(item.children || [], slideLine)
        items(item.frameItems || [], slideLine)
      }
    }
    const sections = [...outline.sections, ...outline.library.filter(e => e.kind === 'section')]
    const slides = [...outline.orphanSlides, ...outline.sections.flatMap(s => s.slides), ...outline.librarySlides]
    for (const section of sections) {
      rows.set(section.sourceLine, { text: section.title, kind: 'section', endLine: section.sourceLine, slideLine: section.sourceLine })
      items(section.epigraphItems, section.sourceLine)
      notes(section.notes, section.sourceLine)
    }
    for (const slide of slides) {
      rows.set(slide.sourceLine, { text: slide.title, kind: 'slide', endLine: slide.sourceLine, slideLine: slide.sourceLine })
      items(slide.items, slide.sourceLine)
      notes(slide.notes, slide.sourceLine)
      if (!slide.library) pictures.set(slide.sourceLine, { id: slide.id, title: slide.title })
    }
    const localMacros = extractQmdMacros(source)
    const macroKey = JSON.stringify(localMacros)
    const render = createOutlineRichHtmlRenderer({ ...options.macros, ...localMacros })
    const rendered = new Map<string, string>()
    for (const row of rows.values()) {
      rendered.set(row.text, (previous?.macroKey === macroKey ? previous.rendered.get(row.text) : undefined)
        ?? render(row.text).__html)
    }
    return { rows, pictures, macroKey, rendered }
  }
  type ReadingSource = ReturnType<typeof readSource>
  type ReadingRow = ReadingSource['rows'] extends Map<number, infer R> ? R : never
  const selectedRow = (state: EditorState, source: ReadingSource) => {
    if (state.selection.ranges.length !== 1 || !state.selection.main.empty) return null
    const number = state.doc.lineAt(state.selection.main.head).number
    for (const [start, row] of source.rows) if (number >= start && number <= row.endLine) return start
    return null
  }
  type Span = { from: number; to: number }
  // Overlap with the region's inside. Rows sit one newline apart, and that
  // newline is itself a hidden gap: counting shared endpoints would chain from
  // row to gap to row across the whole deck. A region of no width (a pure
  // deletion) holds whatever contains its point.
  const overlaps = (item: Span, region: Span) => region.from === region.to
    ? item.from <= region.from && item.to >= region.from
    : item.from < region.to && item.to > region.from
  // The decorations of the rows, scaffolding gaps and pictures that touch
  // `span` (the whole document when omitted), and the full extent they cover.
  // Gaps are found over the whole document: that is line arithmetic only.
  const decorateSpan = (state: EditorState, source: ReadingSource, span?: Span) => {
    const visible: Span[] = []
    const rows: { number: number; row: ReadingRow; from: number; to: number }[] = []
    for (const [number, row] of source.rows) {
      const line = state.doc.line(number)
      const to = state.doc.line(Math.max(number, row.endLine)).to
      visible.push({ from: line.from, to })
      rows.push({ number, row, from: line.from, to })
    }
    // The parser already decides what the reading outline contains. Source
    // between those blocks is scaffolding, not another row: front matter,
    // hidden/setup chunks, div fences, comments, and notes when switched off.
    // Keep it in the same document; Raw still exposes every byte.
    const hidden: Span[] = []
    if (visible.length) {
      let end = 0
      for (const row of visible.sort((a, b) => a.from - b.from)) {
        if (row.from > end) hidden.push({ from: end, to: row.from })
        end = Math.max(end, row.to)
      }
      if (end < state.doc.length) hidden.push({ from: end, to: state.doc.length })
    }
    const pictures = options.pictures
      ? [...source.pictures].map(([number, picture]) => ({ picture, at: state.doc.line(number).to }))
      : []
    // Regions are whole rows or whole slides, so nothing drawn straddles one.
    const region: Span | null = span ?? null
    const inRegion = (item: Span) => !region || overlaps(item, region)
    const ranges: Range<Decoration>[] = []
    for (const { number, row, from, to } of rows) {
      if (!inRegion({ from, to })) continue
      const line = state.doc.line(number)
      const selected = state.selection.ranges.some(r => r.from <= to && r.to >= from)
      if (!selected && line.length) {
        const prefix = row.kind === 'beat' ? line.text.match(/^\s*(?:[-+*]|\d+[.)])\s+/)?.[0] || '' : ''
        const html = `<span class="cm-outline-reading-prefix">${escapeHtml(prefix)}</span>${source.rendered.get(row.text)}`
        ranges.push(Decoration.replace({ widget: new ReadingText(html, row.kind, number - row.slideLine, options.jump) }).range(from, to))
      }
    }
    for (const gap of hidden) if (inRegion(gap)) ranges.push(Decoration.replace({ block: true, inclusive: false }).range(gap.from, gap.to))
    for (const { picture, at } of pictures) if (inRegion({ from: at, to: at })) {
      ranges.push(Decoration.widget({ widget: new ReadingPicture(options, picture.id, picture.title), block: true, side: -1 }).range(at))
    }
    return { ranges, hidden, region }
  }
  const decorate = (state: EditorState, source: ReadingSource) => {
    const { ranges, hidden } = decorateSpan(state, source)
    return { decorations: Decoration.set(ranges, true), hidden }
  }
  // Rebuild only what `span` touches; every other decoration stays the same
  // object, so CodeMirror compares and redraws that region alone. A whole-set
  // rebuild made it diff and redraw every row of a long deck (Skip's: ~40 ms).
  const redecorate = (state: EditorState, source: ReadingSource, decorations: DecorationSet, span: Span) => {
    const { ranges, hidden, region } = decorateSpan(state, source, span)
    const r = region ?? span
    return {
      decorations: decorations.update({ filterFrom: r.from, filterTo: r.to, filter: (from, to) => !overlaps({ from, to }, r), add: ranges, sort: true }),
      hidden,
    }
  }
  // A slide's beats are numbered from its heading, so an edit inside a slide
  // reaches every later row of that slide: widen a span to whole slides.
  const slideSpan = (state: EditorState, source: ReadingSource, span: Span): Span => {
    const heads = [...source.rows].filter(([, row]) => row.kind === 'slide' || row.kind === 'section')
      .map(([number]) => state.doc.line(number).from).sort((a, b) => a - b)
    let from = 0, to = state.doc.length
    for (const head of heads) { if (head <= span.from) from = head; else if (head > span.to) { to = head; break } }
    return { from, to }
  }
  // CodeMirror owns the keystroke. An edit maps the rows already drawn through
  // the change and marks the reading stale; the whole-deck parse, the row
  // rendering and the re-decoration run once typing pauses, as their own
  // transaction. Skip, 2026-11-30: "it locks up all the time doing stuff
  // synchronously so you fight it trying to type".
  type ReadingValue = { source: ReadingSource; stale: boolean; dirty: Span | null; decorations: DecorationSet; hidden: Span[] }
  const refresh = StateEffect.define<ReadingValue>()
  const field = StateField.define<ReadingValue>({
    create(state) {
      const source = readSource(state.doc.toString())
      return { source, stale: false, dirty: null, ...decorate(state, source) }
    },
    update(value, tr) {
      for (const effect of tr.effects) if (effect.is(refresh)) return effect.value
      if (tr.docChanged) {
        // Where the document changed, in its new coordinates: the span the next
        // re-read redraws.
        let dirty = value.dirty ? { from: tr.changes.mapPos(value.dirty.from, -1), to: tr.changes.mapPos(value.dirty.to, 1) } : null
        tr.changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
          dirty = dirty ? { from: Math.min(dirty.from, fromB), to: Math.max(dirty.to, toB) } : { from: fromB, to: toB }
        })
        // The caret's rows show as raw source, so where it was and where it is
        // are redrawn too.
        for (const r of [...tr.startState.selection.ranges.map(r => ({ from: tr.changes.mapPos(r.from, -1), to: tr.changes.mapPos(r.to, 1) })), ...tr.state.selection.ranges]) {
          dirty = dirty ? { from: Math.min(dirty.from, r.from), to: Math.max(dirty.to, r.to) } : { from: r.from, to: r.to }
        }
        return { ...value, stale: true, dirty, decorations: value.decorations.map(tr.changes),
          hidden: value.hidden.map(gap => ({ from: tr.changes.mapPos(gap.from, 1), to: tr.changes.mapPos(gap.to, -1) })) }
      }
      if (!tr.selection) return value
      if (value.stale) {
        // The re-read redraws by the dirty span; the caret's old and new rows join it.
        let dirty = value.dirty
        for (const r of [...tr.startState.selection.ranges, ...tr.state.selection.ranges]) {
          dirty = dirty ? { from: Math.min(dirty.from, r.from), to: Math.max(dirty.to, r.to) } : { from: r.from, to: r.to }
        }
        return { ...value, dirty }
      }
      // The caret moved over a reading whose rows match the document: show the
      // row it is now in as raw source, and the row it left as reading. No
      // parse; only those two rows are redrawn.
      const before = selectedRow(tr.startState, value.source), after = selectedRow(tr.state, value.source)
      if (before === after) return value
      const rowSpan = (number: number | null): Span | null => {
        if (number === null) return null
        const row = value.source.rows.get(number)!
        return { from: tr.state.doc.line(number).from, to: tr.state.doc.line(Math.max(number, row.endLine)).to }
      }
      const spans = [rowSpan(before), rowSpan(after), ...tr.startState.selection.ranges, ...tr.state.selection.ranges]
        .filter((x): x is Span => !!x)
      const span = { from: Math.min(...spans.map(x => x.from)), to: Math.max(...spans.map(x => x.to)) }
      return { ...value, ...redecorate(tr.state, value.source, value.decorations, span) }
    },
    // A folded body's control must win where its range starts at the same
    // boundary as omitted setup source, including after Notes reconfiguration.
    provide: f => Prec.low(EditorView.decorations.from(f, value => value.decorations)),
  })
  // A real pause, then the browser's idle time: Skip, 2026-12-01, "150ms is not
  // a lot, maybe it should chill a little". The parse itself runs in a worker,
  // so a key pressed while it runs lands at once; only mapping its result to
  // rows and decorations is done here, and a result for a document that has
  // changed since is dropped -- the next pause reads again.
  const REFRESH_QUIET_MS = 600
  const REFRESH_IDLE_TIMEOUT_MS = 1000
  const refresher = ViewPlugin.fromClass(class {
    view: EditorView
    timer: ReturnType<typeof setTimeout> | null = null
    idle: number | null = null
    reading = 0
    destroyed = false
    constructor(view: EditorView) { this.view = view }
    update(update: ViewUpdate) {
      if (!update.state.field(field, false)?.stale) return
      if (!update.docChanged && (this.timer || this.idle !== null)) return
      this.cancel()
      this.timer = setTimeout(() => {
        this.timer = null
        if (typeof requestIdleCallback === 'function') this.idle = requestIdleCallback(() => { this.idle = null; this.run() }, { timeout: REFRESH_IDLE_TIMEOUT_MS })
        else this.run()
      }, REFRESH_QUIET_MS)
    }
    cancel() {
      if (this.timer) clearTimeout(this.timer)
      if (this.idle !== null && typeof cancelIdleCallback === 'function') cancelIdleCallback(this.idle)
      this.timer = null
      this.idle = null
    }
    run() {
      const value = this.view.state.field(field, false)
      if (!value?.stale) return
      const doc = this.view.state.doc
      const source = doc.toString()
      const reading = ++this.reading
      void parseDeckOutlineOffThread(source, options.file).then(outline => {
        if (this.destroyed || reading !== this.reading || this.view.state.doc !== doc) return
        const current = this.view.state.field(field, false)
        if (!current?.stale) return
        const read = rowsFrom(outline, source, current.source)
        const state = this.view.state
        // New macros re-render every row; otherwise only the edited slides change.
        const next = current.dirty && read.macroKey === current.source.macroKey
          ? redecorate(state, read, current.decorations, slideSpan(state, read, current.dirty))
          : decorate(state, read)
        this.view.dispatch({ effects: refresh.of({ source: read, stale: false, dirty: null, ...next }) })
      }, () => {})
    }
    destroy() { this.destroyed = true; this.cancel() }
  })
  return [field, refresher, EditorState.transactionFilter.of(tr => {
    // Move a caret across omitted source without making that source an atomic
    // deletion range. Document changes, history and range selections retain
    // CodeMirror's ordinary source-editing behavior.
    if (tr.docChanged || tr.newSelection.ranges.length !== 1 || !tr.newSelection.main.empty) return tr
    const value = tr.state.field(field, false)
    if (!value) return tr
    const head = tr.newSelection.main.head
    const gap = value.hidden.find(r => (head > r.from || r.from === 0) && (head < r.to || r.to === tr.newDoc.length))
    if (!gap) return tr
    const forward = gap.from === 0 || (gap.to < tr.newDoc.length && head >= tr.startState.selection.main.head)
    const anchor = forward ? gap.to : gap.from
    if (anchor === head) return tr
    return [tr, { selection: { anchor }, sequential: true }]
  }), EditorView.theme({
    '.cm-outline-reading-text': { fontFamily: 'var(--font-ui, sans-serif)', whiteSpace: 'normal', cursor: 'text', color: 'var(--text-bright)' },
    // Section and slide headings mark the outline by size and weight together,
    // so neither needs to be heavy (Skip, 2026-12-01: "heavy ... not our thing").
    '.cm-outline-reading-section': { fontWeight: '600', fontSize: '1.15em' },
    '.cm-outline-reading-slide': { fontWeight: '500' },
    '.cm-outline-reading-prefix': { whiteSpace: 'pre' },
    '.cm-outline-reading-picture': { width: 'min(100%, 320px)', margin: '6px 0 12px 20px' },
  })]
}
