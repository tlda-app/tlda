import { createShapeId } from 'tldraw'
import type { Editor, TLShapeId } from 'tldraw'
import { htmlIframeElements } from './htmlIframeRegistry'
import { htmlSourceLineElement } from './htmlSourceAnchors'
import { anchoredSourceLocation, normalizeSourceFile, unanchoredSourceLocation } from './sourceLocation'
import { locateSpanInLine, spanFromCharHits } from './htmlHighlightSpan.mjs'

type HtmlSelectionRect = {
  offsetLeft: number
  offsetTop: number
  width: number
  height: number
}

type HtmlSelectionDocSize = {
  width?: number
  height?: number
}

type HtmlTextSelection = {
  shapeId: string
  text: string
  line?: number
  // `file` is set for a line from a file the page includes; absent, the line
  // is the page's own source.
  sourceLines?: Array<{ line: number; file?: string; text: string; hlStart?: number; hlEnd?: number; ambiguous?: boolean }>
  rect?: HtmlSelectionRect
  docSize?: HtmlSelectionDocSize
  createdAt: number
}

type RawHtmlTextSelection = {
  shapeId?: unknown
  text?: unknown
  line?: unknown
  rect?: {
    offsetLeft?: unknown
    offsetTop?: unknown
    width?: unknown
    height?: unknown
  }
  docSize?: {
    width?: unknown
    height?: unknown
  }
}

type HtmlPageShapeLike = {
  id: TLShapeId
  type: string
  parentId?: string
  x: number
  y: number
  props: { w: number; h?: number; source?: string }
}

const RECENT_SELECTION_MS = 2 * 60 * 1000
const htmlTextSelections = new Map<string, HtmlTextSelection>()
const SHARE_CARD_W = 300
const SHARE_CARD_MIN_H = 96
const SHARE_CARD_MAX_H = 260

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function recordHtmlTextSelection(data: unknown) {
  if (!data || typeof data !== 'object') return
  const raw = data as RawHtmlTextSelection
  const shapeId = typeof raw.shapeId === 'string' ? raw.shapeId : ''
  const text = typeof raw.text === 'string' ? raw.text.trim() : ''
  if (!shapeId || !text) return

  const rect = raw.rect && typeof raw.rect === 'object'
    ? {
        offsetLeft: asNumber(raw.rect.offsetLeft) ?? 0,
        offsetTop: asNumber(raw.rect.offsetTop) ?? 0,
        width: asNumber(raw.rect.width) ?? 0,
        height: asNumber(raw.rect.height) ?? 0,
      }
    : undefined
  const line = asNumber(raw.line)

  htmlTextSelections.set(shapeId, {
    shapeId,
    text,
    line,
    rect,
    docSize: raw.docSize && typeof raw.docSize === 'object'
      ? { width: asNumber(raw.docSize.width), height: asNumber(raw.docSize.height) }
      : undefined,
    createdAt: Date.now(),
  })
}

export function clearHtmlTextSelection(shapeId: string) {
  htmlTextSelections.delete(shapeId)
}

function isHtmlPageShapeLike(shape: unknown): shape is HtmlPageShapeLike {
  if (!shape || typeof shape !== 'object') return false
  const candidate = shape as Partial<HtmlPageShapeLike>
  return candidate.type === 'html-page' &&
    typeof candidate.id === 'string' &&
    typeof candidate.x === 'number' &&
    typeof candidate.y === 'number' &&
    !!candidate.props &&
    typeof candidate.props.w === 'number'
}

function expandedIntersects(a: { minX: number; minY: number; maxX: number; maxY: number }, b: { minX: number; minY: number; maxX: number; maxY: number }, pad: number) {
  return a.maxX + pad >= b.minX && a.minX - pad <= b.maxX &&
    a.maxY + pad >= b.minY && a.minY - pad <= b.maxY
}

function estimateShareCardHeight(text: string) {
  const lineCount = text.split(/\r?\n/).length
  const wrappedLines = Math.ceil(text.length / 44)
  return Math.min(SHARE_CARD_MAX_H, Math.max(SHARE_CARD_MIN_H, (lineCount + wrappedLines) * 18 + 36))
}

function htmlDocumentSize(doc: Document) {
  const body = doc.body
  const root = doc.documentElement
  return {
    width: Math.max(body?.scrollWidth || 0, body?.offsetWidth || 0, root?.scrollWidth || 0, root?.offsetWidth || 0, 800),
    height: Math.max(body?.scrollHeight || 0, body?.offsetHeight || 0, root?.scrollHeight || 0, root?.offsetHeight || 0, 1),
  }
}

function lineFromElement(el: Element): number | undefined {
  const raw = el.getAttribute('data-source-line') || el.getAttribute('data-line') || el.id.match(/^line-(\d+)$/)?.[1]
  const line = raw == null ? NaN : Number(raw)
  return Number.isFinite(line) && line > 0 ? Math.floor(line) : undefined
}

function fileFromElement(el: Element): string | undefined {
  return el.getAttribute('data-source-file') || undefined
}

function sourceLineElement(el: Element): Element | null {
  return el.closest('[data-source-line], [data-line], [id^="line-"]')
}

function textFromElement(el: Element) {
  // Fix-3a seam: KaTeX renders each formula twice (a MathML copy plus the
  // visible HTML), so block text would double every formula. Strip math
  // subtrees here; mapping them back via their annotation nodes is fix 3b.
  const clone = el.cloneNode(true) as Element
  clone.querySelectorAll('.katex').forEach(node => node.remove())
  return (clone.textContent || '').replace(/\s+/g, ' ').trim()
}

function renderedTextLineElements(doc: Document): Element[] {
  const anchored = [...doc.querySelectorAll('[data-source-line], [data-line], [id^="line-"]')]
    .filter(el => textFromElement(el))
  if (anchored.length > 0) return anchored
  return [...doc.querySelectorAll('p, li, h1, h2, h3, h4, h5, h6, blockquote, pre, td, th')]
    .filter(el => textFromElement(el))
}

type ElementSpan = { hlStart: number; hlEnd: number; span: string } | null

type FallbackSource = {
  el: Element
  line?: number
  file?: string
  text: string
  /** True for synthesized KaTeX texts (`$$tex$$`), which have no char mapping. */
  mathOnly?: boolean
  span?: ElementSpan
}

/**
 * Resolve the marked character span of one rendered element: which characters
 * of its text fall under the highlight stroke. Returns columns into the
 * element's normalized text, or null when nothing (or nothing mappable) does —
 * in which case the caller keeps the whole-element behavior.
 */
function elementSpanInHighlight(
  doc: Document,
  el: Element,
  hlDocRect: { minX: number; minY: number; maxX: number; maxY: number },
  scrollX: number,
  scrollY: number,
): ElementSpan {
  // textFromElement strips KaTeX subtrees, so text under them is unmappable.
  if (el.closest('.katex')) return null
  const nodes: Text[] = []
  const walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
    acceptNode(node: Node) {
      if (!node.textContent) return NodeFilter.FILTER_REJECT
      let p: Element | null = node.parentElement
      while (p && p !== el) {
        if (p.classList?.contains('katex')) return NodeFilter.FILTER_REJECT
        p = p.parentElement
      }
      return NodeFilter.FILTER_ACCEPT
    },
  })
  let next: Node | null = walker.nextNode()
  while (next) {
    nodes.push(next as Text)
    next = walker.nextNode()
  }
  if (nodes.length === 0) return null
  const rawText = nodes.map(t => t.textContent || '').join('')
  if (!rawText.trim()) return null

  const range = doc.createRange()
  const toDoc = (r: { left: number; top: number; right: number; bottom: number }) => ({
    minX: r.left + scrollX,
    minY: r.top + scrollY,
    maxX: r.right + scrollX,
    maxY: r.bottom + scrollY,
  })
  const hitFlags = new Array<boolean>(rawText.length).fill(false)
  let offset = 0
  let probes = 0
  const PROBE_CAP = 5000
  for (const node of nodes) {
    const len = (node.textContent || '').length
    if (len === 0) continue
    // Node-level prefilter: skip text that cannot intersect at all.
    range.selectNodeContents(node)
    let nodeHit = false
    for (const r of [...range.getClientRects()]) {
      if (r.width <= 0 || r.height <= 0) continue
      if (expandedIntersects(hlDocRect, toDoc(r), 2)) { nodeHit = true; break }
    }
    if (!nodeHit) { offset += len; continue }
    for (let i = 0; i < len && probes < PROBE_CAP; i += 1) {
      probes += 1
      range.setStart(node, i)
      range.setEnd(node, i + 1)
      const r = range.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) continue
      if (expandedIntersects(hlDocRect, toDoc(r), 2)) hitFlags[offset + i] = true
    }
    offset += len
  }

  const resolved = spanFromCharHits(rawText, hitFlags)
  if (resolved.hlStart == null || resolved.hlEnd == null || !resolved.span) return null
  return { hlStart: resolved.hlStart, hlEnd: resolved.hlEnd, span: resolved.span }
}

function htmlPageFallbackSelection(
  editor: Editor,
  highlightBounds: { minX: number; minY: number; maxX: number; maxY: number },
  highlightParentId?: string,
): { selection: HtmlTextSelection; htmlShape: HtmlPageShapeLike; distance: number } | null {
  let best: { selection: HtmlTextSelection; htmlShape: HtmlPageShapeLike; distance: number } | null = null

  for (const shape of editor.getCurrentPageShapes()) {
    if (!isHtmlPageShapeLike(shape)) continue
    if (shape.parentId && highlightParentId && shape.parentId !== highlightParentId) continue

    const pageBounds = editor.getShapePageBounds(shape.id)
    if (!pageBounds || !expandedIntersects(highlightBounds, pageBounds, 16)) continue

    const iframe = htmlIframeElements.get(shape.id)
    const doc = iframe?.contentDocument
    if (!doc) continue

    const docSize = htmlDocumentSize(doc)
    const scale = shape.props.w / docSize.width
    const scrollX = doc.defaultView?.scrollX || 0
    const scrollY = doc.defaultView?.scrollY || 0
    const hits: Array<{ line?: number; file?: string; text: string; span: ElementSpan; rect: HtmlSelectionRect; distance: number }> = []

    const sources: FallbackSource[] = []
    for (const el of renderedTextLineElements(doc)) {
      const text = textFromElement(el)
      if (!text) continue
      const lineEl = sourceLineElement(el) || el
      sources.push({ el, line: lineFromElement(lineEl), file: fileFromElement(lineEl), text })
    }
    // Fix 3b: KaTeX carries the source TeX in an annotation node — read it
    // rather than inferring. (Quarto/MathJax output has no equivalent node,
    // so this covers KaTeX-rendered pages only.)
    for (const math of [...doc.querySelectorAll('.katex')]) {
      const tex = math.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim()
      if (!tex) continue
      const lineEl = sourceLineElement(math)
      const display = !!math.closest('.katex-display')
      sources.push({ el: math, line: lineEl ? lineFromElement(lineEl) : undefined, file: lineEl ? fileFromElement(lineEl) : undefined, text: display ? `$$${tex}$$` : `$${tex}$`, mathOnly: true })
    }

    // The stroke in iframe-document coords, for character-level span resolution.
    const hlDocRect = {
      minX: (highlightBounds.minX - shape.x) / scale - scrollX,
      minY: (highlightBounds.minY - shape.y) / scale - scrollY,
      maxX: (highlightBounds.maxX - shape.x) / scale - scrollX,
      maxY: (highlightBounds.maxY - shape.y) / scale - scrollY,
    }

    for (const source of sources) {
      for (const rect of [...source.el.getClientRects()]) {
        if (rect.width <= 0 || rect.height <= 0) continue
        const candidate = {
          minX: shape.x + (rect.left + scrollX) * scale,
          minY: shape.y + (rect.top + scrollY) * scale,
          maxX: shape.x + (rect.right + scrollX) * scale,
          maxY: shape.y + (rect.bottom + scrollY) * scale,
        }
        if (!expandedIntersects(highlightBounds, candidate, 8)) continue
        if (!source.mathOnly && source.span === undefined) {
          // Resolve once per element: the exact marked span, not the block.
          source.span = elementSpanInHighlight(doc, source.el, hlDocRect, scrollX, scrollY)
        }
        const hy = (highlightBounds.minY + highlightBounds.maxY) / 2
        const cy = (candidate.minY + candidate.maxY) / 2
        hits.push({
          line: source.line,
          file: source.file,
          text: source.text,
          span: source.span ?? null,
          rect: {
            offsetLeft: rect.left + scrollX,
            offsetTop: rect.top + scrollY,
            width: rect.width,
            height: rect.height,
          },
          distance: Math.abs(hy - cy),
        })
      }
    }

    if (hits.length === 0) continue
    hits.sort((a, b) => a.rect.offsetTop - b.rect.offsetTop || a.distance - b.distance)
    const top = Math.min(...hits.map(hit => hit.rect.offsetTop))
    const left = Math.min(...hits.map(hit => hit.rect.offsetLeft))
    const right = Math.max(...hits.map(hit => hit.rect.offsetLeft + hit.rect.width))
    const bottom = Math.max(...hits.map(hit => hit.rect.offsetTop + hit.rect.height))
    // One entry per line; a line's distinct texts (e.g. prose plus a formula
    // read from its annotation) join rather than first-wins. Identical texts
    // from wrapped rects still collapse to one, as before.
    // Keyed by file and line: an included file's line 40 is not the page's.
    const textsByLine = new Map<string, { line: number; file?: string; segments: Array<{ text: string; span: ElementSpan }> }>()
    for (const hit of hits) {
      if (hit.line == null) continue
      const key = `${hit.file ?? ''}\u0000${hit.line}`
      if (!textsByLine.has(key)) textsByLine.set(key, { line: hit.line, file: hit.file, segments: [] })
      const segments = textsByLine.get(key)!.segments
      if (!segments.some(seg => seg.text === hit.text)) segments.push({ text: hit.text, span: hit.span })
    }
    const sourceLines = [...textsByLine.values()].map(({ line, file, segments }) => {
      const entry: { line: number; file?: string; text: string; hlStart?: number; hlEnd?: number } = {
        line,
        ...(file ? { file } : {}),
        text: segments.map(seg => seg.text).join('\n'),
      }
      // Span columns only when every segment of the line resolved one, so the
      // bracketed range covers marked text and nothing unmarked.
      if (segments.length > 0 && segments.every(seg => seg.span)) {
        let offset = 0
        let hlStart = -1
        let hlEnd = -1
        for (const seg of segments) {
          const span = seg.span!
          if (hlStart < 0) hlStart = offset + span.hlStart
          hlEnd = offset + span.hlEnd
          offset += seg.text.length + 1 // +1 for the '\n' join
        }
        entry.hlStart = hlStart
        entry.hlEnd = hlEnd
      }
      return entry
    })
    // The marked text itself: exact spans where resolved, whole texts where not.
    const markedTexts: string[] = []
    for (const hit of hits) {
      const marked = hit.span?.span ?? hit.text
      if (!markedTexts.includes(marked)) markedTexts.push(marked)
    }
    const selection: HtmlTextSelection = {
      shapeId: shape.id,
      text: markedTexts.join('\n'),
      line: sourceLines[0]?.line,
      sourceLines,
      rect: {
        offsetLeft: left,
        offsetTop: top,
        width: right - left,
        height: bottom - top,
      },
      docSize,
      createdAt: Date.now(),
    }
    const distance = Math.min(...hits.map(hit => hit.distance))
    if (!best || distance < best.distance) best = { selection, htmlShape: shape, distance }
  }

  return best
}

type BestHtmlSelection = { selection: HtmlTextSelection; htmlShape: HtmlPageShapeLike; distance: number }

function findBestHtmlSelection(
  editor: Editor,
  highlightBounds: { minX: number; minY: number; maxX: number; maxY: number },
  highlightParentId?: string,
): BestHtmlSelection | null {
  const now = Date.now()
  let best: BestHtmlSelection | null = null

  for (const selection of htmlTextSelections.values()) {
    if (now - selection.createdAt > RECENT_SELECTION_MS) continue
    const htmlShape = editor.getShape(selection.shapeId as TLShapeId)
    if (!isHtmlPageShapeLike(htmlShape)) continue
    if (htmlShape.parentId && highlightParentId && htmlShape.parentId !== highlightParentId) continue

    const pageBounds = editor.getShapePageBounds(htmlShape.id)
    if (!pageBounds || !expandedIntersects(highlightBounds, pageBounds, 16)) continue

    let distance = 0
    if (selection.rect) {
      const docWidth = selection.docSize?.width && selection.docSize.width > 0 ? selection.docSize.width : 800
      const scale = htmlShape.props.w / docWidth
      const selected = {
        minX: htmlShape.x + selection.rect.offsetLeft * scale,
        minY: htmlShape.y + selection.rect.offsetTop * scale,
        maxX: htmlShape.x + (selection.rect.offsetLeft + selection.rect.width) * scale,
        maxY: htmlShape.y + (selection.rect.offsetTop + selection.rect.height) * scale,
      }
      if (!expandedIntersects(highlightBounds, selected, 32)) continue
      const hy = (highlightBounds.minY + highlightBounds.maxY) / 2
      const sy = (selected.minY + selected.maxY) / 2
      distance = Math.abs(hy - sy)
    }

    if (!best || distance < best.distance) best = { selection, htmlShape, distance }
  }

  return best ?? htmlPageFallbackSelection(editor, highlightBounds, highlightParentId)
}

/**
 * Expand an exact selected span into its full rendered line, so the annotation
 * shows the span bracketed in context rather than the span alone. Falls back to
 * the span-only entry when the line cannot be resolved (no doc, no line
 * element, or the span is not found in it) — never worse than before.
 */
function expandSelectionToLineContext(
  sourceAnchor: { anchored: true; file: string; line: number },
  selection: HtmlTextSelection,
  doc: Document | null,
  pageFile: string,
) {
  const base = { ...sourceAnchor, content: selection.text, highlighted: true }
  const line = selection.line
  if (!doc || line == null || !selection.text) return base
  const lineEl = htmlSourceLineElement(doc, pageFile, sourceAnchor.file, line)
  if (!lineEl) return base
  const fullText = textFromElement(lineEl)
  if (!fullText) return base
  const located = locateSpanInLine(fullText, selection.text)
  if (!located) return base
  return {
    ...sourceAnchor,
    content: fullText,
    highlighted: true,
    hlStart: located.hlStart,
    hlEnd: located.hlEnd,
    ...(located.occurrences > 1 ? { ambiguous: true } : {}),
  }
}

function buildHtmlHighlightMeta(htmlShape: HtmlPageShapeLike, selection: HtmlTextSelection, doc?: Document | null) {
  const sourceFile = normalizeSourceFile(htmlShape.props.source || '')
  const anchoredSelectionLines = selection.sourceLines && sourceFile
    ? selection.sourceLines
      .map(line => {
        const location = anchoredSourceLocation(line.file || sourceFile, line.line, sourceFile)
        if (!location) return null
        const entry: Record<string, unknown> = { ...location, content: line.text, highlighted: true }
        if (line.hlStart != null && line.hlEnd != null && line.hlEnd > line.hlStart) {
          entry.hlStart = line.hlStart
          entry.hlEnd = line.hlEnd
        }
        if (line.ambiguous === true) entry.ambiguous = true
        return entry
      })
      .filter((line): line is NonNullable<typeof line> => line != null)
    : []
  const firstFile = selection.sourceLines?.[0]?.file
  const sourceAnchor = selection.line && sourceFile
    ? anchoredSourceLocation(firstFile || sourceFile, selection.line, sourceFile) || unanchoredSourceLocation('unresolved')
    : unanchoredSourceLocation(selection.line ? 'unresolved' : 'missing-line-anchor')
  const sourceLines = anchoredSelectionLines.length > 0
    ? anchoredSelectionLines
    : sourceAnchor.anchored
    ? [expandSelectionToLineContext(sourceAnchor, selection, doc ?? null, sourceFile)]
    : [sourceAnchor]
  const lines = selection.text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  return { sourceFile, sourceLines, sourceAnchor, lines }
}

export function applyHtmlSelectionToHighlight(editor: Editor, highlightId: TLShapeId): boolean {
  const highlight = editor.getShape(highlightId)
  if (!highlight || (highlight.type as string) !== 'highlight') return false
  const highlightBounds = editor.getShapePageBounds(highlightId)
  if (!highlightBounds) return false

  const best = findBestHtmlSelection(editor, highlightBounds, highlight.parentId)
  if (!best) return false

  const { selection, htmlShape } = best
  const iframeDoc = htmlIframeElements.get(htmlShape.id)?.contentDocument ?? null
  const { sourceLines, sourceAnchor, lines } = buildHtmlHighlightMeta(htmlShape, selection, iframeDoc)
  const shareCardId = createShapeId()
  const shareCardH = estimateShareCardHeight(selection.text)
  const shareCardX = Math.min(
    htmlShape.x + htmlShape.props.w - SHARE_CARD_W - 20,
    Math.max(htmlShape.x + 20, highlightBounds.maxX + 24)
  )
  const shareCardY = Math.max(htmlShape.y + 20, highlightBounds.minY - 12)

  editor.createShape({
    id: shareCardId,
    type: 'math-note',
    x: shareCardX,
    y: shareCardY,
    opacity: 1,
    parentId: htmlShape.parentId,
    props: {
      w: SHARE_CARD_W,
      h: shareCardH,
      text: selection.text,
      color: 'light-violet',
      autoSize: true,
      collapsed: false,
    },
    meta: {
      createdAt: Date.now(),
      copiedFromShapeId: highlight.id,
      highlightText: selection.text,
      sourceLines,
      sourceAnchor,
      htmlPageShapeId: htmlShape.id,
      shareKind: 'highlight-text',
    },
  } as unknown as Parameters<Editor['createShape']>[0])

  editor.updateShape({
    id: highlight.id,
    type: highlight.type,
    meta: {
      ...highlight.meta,
      highlightText: selection.text,
      highlightedText: selection.text,
      highlightLines: lines.length > 0 ? lines : [selection.text],
      sourceLines,
      sourceAnchor,
      htmlPageShapeId: htmlShape.id,
      shareCardId,
    },
  } as unknown as Parameters<Editor['updateShape']>[0])

  return true
}

/**
 * Snap an HTML/markdown highlight stroke to the rendered text beneath it.
 * Same selection resolution as applyHtmlSelectionToHighlight, but writes only
 * the highlight's own metadata — no share card, so ordinary highlights never
 * spawn sticky notes. No-op (returns false) when the stroke overlaps no
 * html-page shape, which makes it safe to call unconditionally after the
 * SyncTeX snap on every highlight completion.
 */
export function snapHtmlHighlightToText(editor: Editor, highlightId: TLShapeId): boolean {
  const highlight = editor.getShape(highlightId)
  if (!highlight || (highlight.type as string) !== 'highlight') return false
  const highlightBounds = editor.getShapePageBounds(highlightId)
  if (!highlightBounds) return false

  const best = findBestHtmlSelection(editor, highlightBounds, highlight.parentId)
  if (!best) return false

  const { selection, htmlShape } = best
  const iframeDoc = htmlIframeElements.get(htmlShape.id)?.contentDocument ?? null
  const { sourceLines, sourceAnchor, lines } = buildHtmlHighlightMeta(htmlShape, selection, iframeDoc)

  editor.updateShape({
    id: highlight.id,
    type: highlight.type,
    meta: {
      ...highlight.meta,
      highlightText: selection.text,
      highlightedText: selection.text,
      highlightLines: lines.length > 0 ? lines : [selection.text],
      sourceLines,
      sourceAnchor,
      htmlPageShapeId: htmlShape.id,
    },
  } as unknown as Parameters<Editor['updateShape']>[0])

  return true
}
