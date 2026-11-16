import type { Editor, TLViewportId } from 'tldraw'
import { htmlIframeElements, htmlIframeLayoutReady } from './htmlIframeRegistry'
import { clientPointToPage } from './wm/viewport-coordinates'
import type { SourceLocation } from './sourceLocation'
import { normalizeSourceFile, type SourceLocationReason } from './sourceLocation'

export type HtmlSourceLineAnchor =
  | (Extract<SourceLocation, { anchored: true }> & {
      page: 0
      shapeId: string
    })
  | (Extract<SourceLocation, { anchored: false }> & {
      file: string
      page: 0
      shapeId: string
    })

function unanchoredHtmlAnchor(
  reason: SourceLocationReason,
  file: string,
  shapeId: string,
): Exclude<HtmlSourceLineAnchor, { anchored: true }> {
  return { anchored: false, reason, file, page: 0, shapeId }
}

/**
 * Where a rendered block says which source line it came from.
 *
 * `id="line-N"` is what tlda's own markdown renderer emits. Quarto renders its
 * own HTML and emits nothing; where its blocks carry `data-source-line` — the
 * attribute `htmlSelection` already reads — both spellings are the same fact,
 * so both are read here.
 */
const SOURCE_LINE_SELECTOR = '[id^="line-"], [data-source-line]'

function sourceLineOfElement(el: HTMLElement): number | null {
  const raw = el.id.match(/^line-(\d+)$/)?.[1] ?? el.getAttribute('data-source-line')
  const line = raw == null ? NaN : Number(raw)
  return Number.isFinite(line) && line > 0 ? Math.floor(line) : null
}

/**
 * The source file a marked block came from. A Quarto build stamps
 * `data-source-file` on blocks from an included file; every other block is
 * the page's own source.
 */
function sourceFileOfElement(el: Element, pageFile: string): string {
  return normalizeSourceFile(el.getAttribute('data-source-file') || '') || pageFile
}

/** The rendered block for a file's source line, or null. */
export function htmlSourceLineElement(doc: Document, pageFile: string, file: string, line: number): HTMLElement | null {
  const wanted = normalizeSourceFile(file) || pageFile
  if (wanted === pageFile) {
    const byId = doc.getElementById(`line-${line}`)
    if (byId) return byId
  }
  for (const el of Array.from(doc.querySelectorAll<HTMLElement>(`[data-source-line="${line}"]`))) {
    if (sourceFileOfElement(el, pageFile) === wanted) return el
  }
  // Quarto and the Markdown renderer mark blocks, not every line of a
  // paragraph or code fence. Blocks nest (a list holds its items), and the line
  // belongs to the innermost one that holds it: the latest start, then the
  // nearest end.
  let best: { el: HTMLElement; start: number; end: number } | null = null
  for (const el of Array.from(doc.querySelectorAll<HTMLElement>('[data-source-end-line]'))) {
    const start = sourceLineOfElement(el)
    const end = Number(el.getAttribute('data-source-end-line'))
    if (start === null || start > line || !(end >= line) || sourceFileOfElement(el, pageFile) !== wanted) continue
    if (!best || start > best.start || (start === best.start && end < best.end)) best = { el, start, end }
  }
  return best?.el ?? null
}

/** Whether the page holds any block from `file`. */
export function htmlDocumentHasSourceFile(doc: Document, file: string): boolean {
  const wanted = normalizeSourceFile(file)
  if (!wanted) return false
  return Array.from(doc.querySelectorAll('[data-source-file]'))
    .some((el) => normalizeSourceFile(el.getAttribute('data-source-file') || '') === wanted)
}

/**
 * Whether the element occupies space on the page right now.
 *
 * A Quarto callout can render collapsed, and a collapsed block reports
 * `offsetTop` 0 — measured on a real chapter, one marked paragraph from line 819
 * sat at 0 while the block above it was at 19819. Sorted by position that block
 * becomes the FIRST anchor in the document, so an annotation dropped at the top
 * of the chapter anchors to a line near the end. Markdown never hit this because
 * its renderer emits no collapsible blocks.
 */
function isRendered(el: HTMLElement): boolean {
  return el.getClientRects().length > 0
}

/**
 * Whether the document in the frame is the one this shape shows.
 *
 * A frame can be showing something else: these documents link to other chapters
 * and to external pages, nothing intercepts an ordinary in-frame navigation, and
 * `props.url` is not updated when one happens. "An iframe and a document exist"
 * was the whole check, so a remap against a navigated-away frame read a REAL
 * document, missed the marker in it, and persisted `missing-line-anchor` over a
 * good anchor.
 *
 * **Compared against the shape's own served URL, not its source file.** Deriving
 * the served path from the source by swapping the extension is wrong, and
 * measurably so: of 25 real source→served pairs on this machine, **21 do not
 * follow that rule at all** —
 *
 *     served index.html            source main.md      (markdown projects)
 *     served slides-slide-0.html   source slides.qmd   (a deck, split per slide)
 *
 * — and **0** needed a basename fallback. A source-derived check would therefore
 * have refused to resolve on markdown documents and slide decks, which is a far
 * larger class than the navigated-away case it was added for. `props.url` is the
 * served document, so comparing paths asks the identity question directly and
 * needs no mapping rule.
 *
 * The reload token identifies the build. Ignore presentation parameters such
 * as `_tldaShape`, but never read the previous build while a reload is pending.
 *
 * **Unknown is not mismatch.** With no readable URL on either side this answers
 * `true`. An incorrect mismatch does not destroy anchor state — it returns
 * `null`, which preserves — but it does prevent resolution, so a guard that
 * cannot tell should not block.
 */
function sameDocumentPath(a: string, b: string): boolean {
  const bare = (url: string) => String(url || '').split('#', 1)[0].split('?', 1)[0]
  const rawLeft = bare(a)
  const rawRight = bare(b)
  // Checked BEFORE parsing: `new URL('', base)` yields pathname '/', so an empty
  // url would otherwise become a concrete path and mismatch every real one —
  // turning "I cannot tell" into "definitely different".
  if (!rawLeft || !rawRight) return true
  const path = (url: string) => {
    try {
      return new URL(url, 'https://html-page.invalid').pathname
    } catch {
      return url
    }
  }
  if (path(rawLeft) !== path(rawRight)) return false
  const loaded = new URL(a, 'https://html-page.invalid')
  const requested = new URL(b, 'https://html-page.invalid')
  const token = requested.searchParams.get('_tldaReload')
  return !token || loaded.searchParams.get('_tldaReload') === token
}

/** The document the frame actually holds; `src` when its location is unreadable. */
function loadedDocumentUrl(iframe: HTMLIFrameElement): string {
  try {
    return iframe.contentWindow?.location?.href || iframe.src || ''
  } catch {
    return iframe.src || ''
  }
}

type ScreenToPage = { screenToPage?: (point: { x: number; y: number }) => { x: number; y: number } }

/**
 * The viewport a frame is drawn in: a card's or a viewer's own canvas view,
 * or the main canvas (none). A page parked for a card is drawn only in the
 * card, at the card's camera and zoom; reading its place through the main
 * canvas's camera put a card's line a screenful off.
 */
export function iframeViewportId(iframe: Element): TLViewportId | undefined {
  return (iframe.closest?.('[data-viewport-id]')?.getAttribute('data-viewport-id') || undefined) as TLViewportId | undefined
}

/** The frame's box on the canvas, read from where it is laid out on screen. */
function iframeCanvasPlacement(iframe: HTMLIFrameElement): { x: number; y: number; w: number; h: number } | null {
  const editor = typeof window === 'undefined' ? undefined : (window as Window & { __tldraw_editor__?: ScreenToPage }).__tldraw_editor__
  if (!editor?.screenToPage || typeof iframe.getBoundingClientRect !== 'function') return null
  const rect = iframe.getBoundingClientRect()
  if (!(rect.width > 0) || !(rect.height > 0)) return null
  const viewportId = iframeViewportId(iframe)
  const toPage = (point: { x: number; y: number }) => viewportId
    ? clientPointToPage(editor as unknown as Editor, point, viewportId)
    : editor.screenToPage!(point)
  const topLeft = toPage({ x: rect.left, y: rect.top })
  const bottomRight = toPage({ x: rect.right, y: rect.bottom })
  const w = bottomRight.x - topLeft.x
  const h = bottomRight.y - topLeft.y
  return w > 0 && h > 0 ? { x: topLeft.x, y: topLeft.y, w, h } : null
}

function htmlAnchorContext(
  shape: { id: string; props?: { h?: number; source?: string; url?: string } },
) {
  const file = normalizeSourceFile(shape?.props?.source || '')
  if (!file) return null

  const shapeId = String(shape.id)
  const iframe = htmlIframeElements.get(shapeId)
  const doc = iframe?.contentDocument
  if (!iframe || !doc) {
    return {
      ok: false as const,
      anchor: unanchoredHtmlAnchor('missing-iframe', file, shapeId),
    }
  }

  // Reading the wrong document is not an answer about this one.
  if (!sameDocumentPath(loadedDocumentUrl(iframe), shape?.props?.url || '')) {
    return {
      ok: false as const,
      anchor: unanchoredHtmlAnchor('missing-iframe', file, shapeId),
    }
  }
  if (!htmlIframeLayoutReady(iframe)) return {
    ok: false as const,
    anchor: unanchoredHtmlAnchor('missing-iframe', file, shapeId),
  }

  // Where the frame itself sits on the canvas. A deck's frame is larger than
  // its shape (it keeps a margin past the strip so slides never clip), so the
  // shape's bounds are not the frame's: scaling by them shrank a 1290-wide
  // slide to 315 and put it 270 units high. The frame is measured where it is
  // laid out. A frame that cannot be measured cannot answer yet, like one that
  // has not loaded; guessing from the shape gave a plausible, misplaced answer.
  const placed = iframeCanvasPlacement(iframe)
  if (!placed) return {
    ok: false as const,
    anchor: unanchoredHtmlAnchor('missing-iframe', file, shapeId),
  }
  const { x: pageX, y: pageY, w: pageW, h: pageH } = placed
  const iframeH = iframe.clientHeight || pageH
  const scrollY = iframe.contentWindow?.scrollY || doc.documentElement?.scrollTop || doc.body?.scrollTop || 0
  const iframeW = iframe.clientWidth || pageW
  const scrollX = iframe.contentWindow?.scrollX || 0
  return { ok: true as const, file, shapeId, iframe, doc, pageX, pageY, pageW, pageH, iframeW, iframeH, scrollX, scrollY }
}

export function htmlSourceLineAnchorAtCanvasY(
  shape: { id: string; props?: { h?: number; source?: string } },
  _bounds: unknown, // unused: the frame is measured where it is laid out
  canvasY: number,
): HtmlSourceLineAnchor | null {
  const context = htmlAnchorContext(shape)
  if (!context) return null
  if (!context.ok) return context.anchor

  const localY = Math.max(0, Math.min(canvasY - context.pageY, context.pageH))
  const iframeY = context.iframeH && context.pageH ? localY * (context.iframeH / context.pageH) : localY
  const targetY = iframeY + context.scrollY

  const anchors = Array.from(context.doc.querySelectorAll<HTMLElement>(SOURCE_LINE_SELECTOR))
    .map((el) => {
      const line = sourceLineOfElement(el)
      if (line == null || !isRendered(el)) return null
      return { line, file: sourceFileOfElement(el, context.file), top: el.getBoundingClientRect().top + context.scrollY }
    })
    .filter((entry): entry is { line: number; file: string; top: number } => !!entry)
    .sort((a, b) => a.top - b.top)

  if (!anchors.length) {
    return unanchoredHtmlAnchor('missing-line-anchor', context.file, context.shapeId)
  }

  let best = anchors[0]
  for (const anchor of anchors) {
    if (anchor.top > targetY) break
    best = anchor
  }
  return { anchored: true, file: best.file, line: best.line, page: 0, shapeId: context.shapeId }
}

/** Resolve within the slide under the reader in the originating arrangement,
 * then use that slide's visible block positions to find the passage. */
export function htmlSourceLineAnchorAtCanvasPoint(
  shape: { id: string; props?: { h?: number; source?: string; url?: string } },
  bounds: any,
  point: { x: number; y: number },
  followCurrentFragment = true,
): HtmlSourceLineAnchor | null {
  if (!shape.props?.url?.includes('_tldaDeck=1')) return htmlSourceLineAnchorAtCanvasY(shape, bounds, point.y)
  const context = htmlAnchorContext(shape)
  if (!context) return null
  if (!context.ok) return context.anchor
  const x = (point.x - context.pageX) * context.iframeW / context.pageW - context.scrollX
  const y = (point.y - context.pageY) * context.iframeH / context.pageH - context.scrollY
  const slides = Array.from(context.doc.querySelectorAll<HTMLElement>('.scroll-page'))
  const writing = shape.props.url.includes('_tldaWriting=1')
  const distance = (rect: DOMRect) => writing
    ? Math.abs(y - Math.max(rect.top, Math.min(y, rect.bottom)))
    : Math.abs(x - Math.max(rect.left, Math.min(x, rect.right)))
  const slide = slides.map(el => ({ el, rect: el.getBoundingClientRect() }))
    .sort((a, b) => distance(a.rect) - distance(b.rect))[0]?.el
  if (!slide) return null
  // Fragment navigation changes the reading passage without moving the
  // camera. Follow the newly revealed passage, including list-item markers.
  const currentFragment = slide.querySelector<HTMLElement>('.fragment.visible.current-fragment')
  const fragmentAnchor = currentFragment?.matches(SOURCE_LINE_SELECTOR)
    ? currentFragment : currentFragment?.querySelector<HTMLElement>(SOURCE_LINE_SELECTOR)
  const fragmentLine = fragmentAnchor && sourceLineOfElement(fragmentAnchor)
  if (followCurrentFragment && fragmentLine) return {
    anchored: true, file: sourceFileOfElement(fragmentAnchor!, context.file),
    line: fragmentLine, page: 0, shapeId: context.shapeId,
  }
  const anchors = Array.from(slide.querySelectorAll<HTMLElement>(SOURCE_LINE_SELECTOR))
    .filter(el => isRendered(el) && !el.closest('.fragment:not(.visible)'))
    .map(el => ({ line: sourceLineOfElement(el), file: sourceFileOfElement(el, context.file), top: el.getBoundingClientRect().top }))
    .filter((entry): entry is { line: number; file: string; top: number } => entry.line !== null)
    .sort((a, b) => a.top - b.top)
  if (!anchors.length) return unanchoredHtmlAnchor('missing-line-anchor', context.file, context.shapeId)
  let best = anchors[0]
  for (const anchor of anchors) {
    if (anchor.top > y) break
    best = anchor
  }
  return { anchored: true, file: best.file, line: best.line, page: 0, shapeId: context.shapeId }
}

/**
 * The marked blocks behind a vertical stretch of a rendered page: the line the
 * block at `minY` starts on, and the line the block at `maxY` starts on. Where
 * that last block ends is a question for the source (its blank line or closing
 * fence), not for the page, which may hide what follows. Null while the page
 * cannot answer.
 */
export function htmlSourceLineRangeInCanvasY(
  shape: { id: string; props?: { h?: number; source?: string; url?: string } },
  _bounds: unknown, // unused: the frame is measured where it is laid out
  minY: number,
  maxY: number,
): { file: string; startLine: number; lastBlockLine: number } | null {
  const context = htmlAnchorContext(shape)
  if (!context || !context.ok) return null
  const toDocY = (canvasY: number) => {
    const localY = Math.max(0, Math.min(canvasY - context.pageY, context.pageH))
    const iframeY = context.iframeH && context.pageH ? localY * (context.iframeH / context.pageH) : localY
    return iframeY + context.scrollY
  }
  const win = context.doc.defaultView
  const scroll = win?.scrollY || 0
  // Measured from the document's top, not offsetTop: a block inside a callout
  // or a list has a positioned parent, and its offsetTop is relative to that.
  const anchors = Array.from(context.doc.querySelectorAll<HTMLElement>(SOURCE_LINE_SELECTOR))
    .map((el) => {
      const line = sourceLineOfElement(el)
      if (line == null || !isRendered(el)) return null
      return { line, file: sourceFileOfElement(el, context.file), top: el.getBoundingClientRect().top + scroll }
    })
    .filter((entry): entry is { line: number; file: string; top: number } => !!entry)
    .sort((a, b) => a.top - b.top || a.line - b.line)
  if (!anchors.length) return null
  const top = toDocY(minY)
  const bottom = toDocY(maxY)
  let first = anchors[0]
  let last = anchors[0]
  for (const a of anchors) {
    if (a.top <= top) first = a
    if (a.top <= bottom) last = a
  }
  const lastBlockLine = last.file === first.file ? Math.max(last.line, first.line) : first.line
  return { file: first.file, startLine: first.line, lastBlockLine }
}

export function htmlSourceLineCanvasPosition(
  shape: { id: string; props?: { h?: number; source?: string } },
  _bounds: unknown, // unused: the frame is measured where it is laid out
  line: number,
  file?: string,
): (Extract<HtmlSourceLineAnchor, { anchored: true }> & {
  canvasX: number; canvasY: number
  slideLeft?: number; slideRight?: number
  slide?: { indexh: number; indexv: number; canvasTop: number; fragmentCount?: number }
}) | Exclude<HtmlSourceLineAnchor, { anchored: true }> | null {
  const context = htmlAnchorContext(shape)
  if (!context) return null
  // `null` means "cannot answer right now", and the caller must treat it that
  // way: `remapAnnotations` skips a null without writing, where an unanchored
  // value is PERSISTED into the note's meta and never reconsidered — it filters
  // to `sourceAnchor.anchored !== false`. So returning an unanchored value for a
  // transient condition does not report a failure, it destroys the anchor.
  //
  // Measured: a remap running while the iframe was mid-refresh turned a good
  // `{anchored: true, line: 29}` into `{anchored: false, reason:
  // 'missing-iframe'}`, permanently, on one reload.
  if (!context.ok) return null

  const sourceLine = Math.max(1, Math.floor(Number(line)))
  if (!Number.isFinite(sourceLine)) {
    return unanchoredHtmlAnchor('unresolved', context.file, context.shapeId)
  }

  const sourceFile = normalizeSourceFile(file || '') || context.file
  const el = htmlSourceLineElement(context.doc, context.file, sourceFile, sourceLine)

  // The line is genuinely gone from the render — the source moved on. That is a
  // real answer about the source and it is kept.
  if (!el) {
    return unanchoredHtmlAnchor('missing-line-anchor', sourceFile, context.shapeId)
  }

  // The block exists but has no layout box: collapsed inside a callout, or the
  // document has not finished laying out. Both are states the anchor outlives,
  // so hold the position rather than answer — the anchor stays valid and
  // resolves once the block is laid out again.
  if (!isRendered(el)) return null

  const rect = el.getBoundingClientRect()
  const localY = rect.top * (context.pageH / (context.iframeH || context.pageH || 1))
  const slide = el.closest<HTMLElement>('.scroll-page')
  const slideRect = slide?.getBoundingClientRect()
  const section = slide?.querySelector('section[data-index-h]')
  const fragment = el.closest('.fragment')
  const fragmentIndex = fragment?.getAttribute('data-fragment-index')
  const localX = (slideRect ? slideRect.left + slideRect.width / 2 : rect.left)
    * (context.pageW / (context.iframeW || context.pageW || 1))
  return {
    anchored: true,
    file: sourceFile,
    line: sourceLine,
    page: 0,
    shapeId: context.shapeId,
    canvasX: context.pageX + localX,
    canvasY: context.pageY + localY,
    ...(slideRect ? {
      slideLeft: context.pageX + slideRect.left * (context.pageW / (context.iframeW || context.pageW || 1)),
      slideRight: context.pageX + (slideRect.left + slideRect.width) * (context.pageW / (context.iframeW || context.pageW || 1)),
    } : {}),
    ...(section ? { slide: {
      indexh: Number(section.getAttribute('data-index-h')),
      indexv: Number(section.getAttribute('data-index-v') || 0),
      canvasTop: context.pageY + (slideRect?.top ?? rect.top) * (context.pageH / (context.iframeH || context.pageH || 1)),
      ...(fragmentIndex !== null && fragmentIndex !== undefined ? { fragmentCount: Number(fragmentIndex) + 1 } : {}),
    } } : {}),
  }
}

/**
 * Where `line` lands on a rendered page, or the nearest line near it that the
 * render marks: a fence like `::: {#exr-…}` carries no marker of its own, and
 * the block it opens is where the reader means. Null while the page has not
 * drawn the place yet.
 */
export function nearestMarkedLine(page: any, bounds: any, line: number, file?: string) {
  for (let d = 0; d <= 30; d++) {
    for (const candidate of d === 0 ? [line] : [line + d, line - d]) {
      if (candidate < 1) continue
      const at = htmlSourceLineCanvasPosition(page, bounds, candidate, file)
      if (at === null) return null
      if ('canvasY' in at) {
        return {
          line: candidate,
          canvasY: at.canvasY,
          canvasX: at.canvasX,
          ...(typeof at.slideLeft === 'number' && typeof at.slideRight === 'number'
            ? { slideLeft: at.slideLeft, slideRight: at.slideRight }
            : {}),
        }
      }
    }
  }
  return null
}

export type HtmlSlideBox = {
  shapeId: string
  x: number; y: number; w: number; h: number
  indexh: number; indexv: number
  id: string
  title: string
}

/**
 * A deck slide on the canvas: its box and its address. `pick` chooses the
 * slide's page from the frame's document. Null while the page cannot answer.
 */
export function htmlSlideCanvasBox(
  shape: { id: string; props?: { h?: number; source?: string; url?: string } },
  _bounds: unknown, // unused: the frame is measured where it is laid out
  pick: (doc: Document, pageFile: string) => Element | null,
): HtmlSlideBox | null {
  const context = htmlAnchorContext(shape)
  if (!context || !context.ok) return null
  const page = pick(context.doc, context.file)?.closest<HTMLElement>('.scroll-page')
  const section = page?.querySelector<HTMLElement>('section[data-index-h]') || page?.querySelector<HTMLElement>('section')
  if (!page || !section || !isRendered(page)) return null
  const rect = page.getBoundingClientRect()
  const sx = context.pageW / (context.iframeW || context.pageW || 1)
  const sy = context.pageH / (context.iframeH || context.pageH || 1)
  return {
    shapeId: context.shapeId,
    x: context.pageX + rect.left * sx,
    y: context.pageY + rect.top * sy,
    w: rect.width * sx,
    h: rect.height * sy,
    indexh: Number(section.getAttribute('data-index-h') || 0),
    indexv: Number(section.getAttribute('data-index-v') || 0),
    id: section.id || '',
    title: (section.querySelector('h1,h2')?.textContent || '').trim(),
  }
}

/** The marked block for a source line, or the nearest marked block below it in the same page. */
export function htmlMarkedElementNear(doc: Document, pageFile: string, file: string, line: number, reach = 20): HTMLElement | null {
  for (let d = 0; d <= reach; d++) {
    const el = htmlSourceLineElement(doc, pageFile, file, line + d)
    if (el) return el
  }
  return null
}

/** The source lines a rendered block came from, inclusive. */
export type HtmlSourceBlock = { file: string; startLine: number; endLine: number }

/**
 * What a reader would point at for a marked block: the slide for its title,
 * a callout for its title, a figure for its image, a list item or fragment,
 * or the block itself. "Shit isn't just lines" (Skip, chat#10448950): the
 * pointer names rendered things, not y-coordinates.
 */
export type HtmlRenderedElementKind = 'slide' | 'callout' | 'figure' | 'item' | 'fragment' | 'block'

function renderedElementFor(marked: HTMLElement): { el: HTMLElement; kind: HtmlRenderedElementKind } {
  const section = marked.closest('section')
  if (/^H[1-6]$/.test(marked.tagName) && section && marked.parentElement === section && section.matches('.slide, [data-index-h]')) {
    return { el: section, kind: 'slide' }
  }
  const callout = marked.closest<HTMLElement>('.callout')
  if (callout && marked.closest('.callout-header, .callout-title-container')) return { el: callout, kind: 'callout' }
  const figure = marked.closest<HTMLElement>('figure, .quarto-figure')
  if (figure || marked.tagName === 'IMG') return { el: figure || marked, kind: 'figure' }
  if (marked.tagName === 'LI') return { el: marked, kind: marked.classList.contains('fragment') ? 'fragment' : 'item' }
  const fragment = marked.closest<HTMLElement>('.fragment')
  if (fragment && section?.contains(fragment)) return { el: fragment, kind: 'fragment' }
  return { el: marked, kind: 'block' }
}

function blockOfElement(el: HTMLElement, pageFile: string): HtmlSourceBlock | null {
  const startLine = sourceLineOfElement(el)
  if (startLine == null) return null
  const end = Number(el.getAttribute('data-source-end-line'))
  return { file: sourceFileOfElement(el, pageFile), startLine, endLine: Number.isFinite(end) && end >= startLine ? Math.floor(end) : startLine }
}

export type HtmlRenderedElementBox = {
  shapeId: string
  x: number; y: number; w: number; h: number
  kind: HtmlRenderedElementKind
  block: HtmlSourceBlock
}

/**
 * The rendered element a source line belongs to, as a canvas box: what the
 * source cursor points at on a Quarto page or Reveal deck. Only a block that
 * contains the line (or starts on it) counts, so a line between blocks points
 * at nothing rather than at a neighbour. Null while the page cannot answer.
 */
export function htmlRenderedElementForSourceLine(
  shape: { id: string; props?: { h?: number; source?: string; url?: string } },
  file: string,
  line: number,
): HtmlRenderedElementBox | null {
  const context = htmlAnchorContext(shape)
  if (!context || !context.ok) return null
  const marked = htmlSourceLineElement(context.doc, context.file, file, line)
  if (!marked || !isRendered(marked)) return null
  const { el, kind } = renderedElementFor(marked)
  const block = blockOfElement(marked, context.file)
  const rect = el.getBoundingClientRect()
  if (!block || !(rect.width > 0) || !(rect.height > 0)) return null
  const sx = context.pageW / (context.iframeW || context.pageW || 1)
  const sy = context.pageH / (context.iframeH || context.pageH || 1)
  return {
    shapeId: context.shapeId,
    x: context.pageX + rect.left * sx,
    y: context.pageY + rect.top * sy,
    w: rect.width * sx,
    h: rect.height * sy,
    kind,
    block,
  }
}

/** The source block of the marked element `target` is in, if any. */
export function htmlSourceBlockOfTarget(target: Element | null, pageFile: string): HtmlSourceBlock | null {
  const marked = target?.closest<HTMLElement>(SOURCE_LINE_SELECTOR)
  return marked ? blockOfElement(marked, normalizeSourceFile(pageFile)) : null
}

/** The source block of the rendered element under a canvas point on this page. */
export function htmlSourceBlockAtCanvasPoint(
  shape: { id: string; props?: { h?: number; source?: string; url?: string } },
  point: { x: number; y: number },
): HtmlSourceBlock | null {
  const context = htmlAnchorContext(shape)
  if (!context || !context.ok) return null
  const sx = context.pageW / (context.iframeW || context.pageW || 1)
  const sy = context.pageH / (context.iframeH || context.pageH || 1)
  const x = (point.x - context.pageX) / sx
  const y = (point.y - context.pageY) / sy
  if (x < 0 || y < 0 || x > context.iframeW || y > context.iframeH) return null
  return htmlSourceBlockOfTarget(context.doc.elementFromPoint(x, y), context.file)
}
