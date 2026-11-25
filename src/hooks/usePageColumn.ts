/**
 * usePageColumn — lazy page column manager.
 *
 * Creates a vertical column of svg-page shapes where only visible pages
 * (plus prefetch) are fetched and rendered. Shape creation is fully
 * imperative (outside React render cycles) to avoid TLDraw hooks crashes.
 */

import { useRef, useCallback } from 'react'
import { createShapeId } from 'tldraw'
import type { Editor, TLShapeId } from 'tldraw'
import { setSvgText, deleteSvgText, svgViewBoxStore } from '../stores'
import { getPageFilename } from '../stores/pageUrlStore'
import { TARGET_WIDTH, PAGE_GAP, PDF_WIDTH, PDF_HEIGHT } from '../layoutConstants'
import {
  createPageColumnHandleSurfaceRequest,
  createPageColumnSurfaceRequest,
  pageColumnHandleShapeMeta,
  pageColumnShapeMeta,
} from '../wm/page-column-surface'
import { requestManagedSurface } from '../wm/managed-surfaces'
import type { ManagedSurfaceOwner } from '../wm/managed-surfaces'

// ── Types ──────────────────────────────────────────────────────────────────

export interface PageSource {
  type: 'live' | 'shadow'
  projectName: string
  ref?: string
  /** Measured historical per-target layout (current target order) for shadow columns. */
  shadowTargets?: { texBase: string; pages: number }[]
}

export interface PageColumnOptions {
  projectName: string
  source: PageSource
  owner?: Partial<ManagedSurfaceOwner>
  columnX: number
  totalPages: number
  prefetch?: number
  opacity?: number
  onDragPosition?: (x: number, y: number) => void
  yOffset?: number
  /**
   * An HTML document's pages, current shapes first: the column then holds each
   * page's old render (an html-page shape) level with its current self instead
   * of PDF rows. Absent for paged documents.
   */
  htmlPages?: Array<{ root: string; shapeId: string }>
}

export interface PageColumnHandle {
  loadTargetPage: (target: string, localPage: number) => Promise<TLShapeId | null>
  loadedPages: ReadonlySet<number>
  destroy: () => void
  setColumnX: (x: number) => void
  setYOffset: (dy: number) => void
}

// ── Constants ──────────────────────────────────────────────────────────────

const PAGE_HEIGHT = PDF_HEIGHT * (TARGET_WIDTH / PDF_WIDTH)

// ── Helpers ────────────────────────────────────────────────────────────────

/** A shadow row no measured-layout block covers. Rendered, never substituted. */
class UnmappableRowError extends Error {
  readonly pageNum: number
  constructor(pageNum: number, message: string) {
    super(message)
    this.name = 'UnmappableRowError'
    this.pageNum = pageNum
  }
}

function pageUrl(source: PageSource, projectName: string, pageNum: number): string {
  const filename = getPageFilename(pageNum - 1) ?? `page-${pageNum}.svg`
  switch (source.type) {
    case 'live':
      return `/docs/${projectName}/${filename}`
    case 'shadow': {
      const hash7 = (source.ref || '').slice(0, 7)
      // Measured layout present: the row either maps to its explicit file
      // or fails explicitly. Falling back to the current-global filename
      // here could serve a wrong existing file, silently.
      if (source.shadowTargets?.length) {
        const explicit = resolveHistoricalFilename(source.shadowTargets, pageNum)
        if (explicit == null) {
          const layout = source.shadowTargets.map(t => `${t.texBase}:${t.pages}`).join(' ')
          throw new UnmappableRowError(
            pageNum,
            `Historical row ${pageNum} is outside the measured layout (${layout})`,
          )
        }
        return `/docs/${projectName}/history/shadow-${hash7}/${explicit}`
      }
      return `/docs/${projectName}/history/shadow-${hash7}/${filename}`
    }
  }
}

function unmappableRowSvg(width: number, height: number, message: string) {
  const escaped = message
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="#fff5f5"/><text x="24" y="42" fill="#991b1b" font-family="system-ui, sans-serif" font-size="16">Historical row unavailable</text><text x="24" y="70" fill="#7f1d1d" font-family="system-ui, sans-serif" font-size="12">${escaped}</text></svg>`
}

/**
 * Historical global row → explicit `<texBase>-page-<local>.svg`.
 * Same target names and order as the current column; counts are the
 * measured historical ones. Null when the row falls outside the layout
 * (the caller fails explicitly; there is no filename fallback).
 */
/** Stable signature of a measured historical layout (block order + counts). */
function layoutSignature(targets: { texBase: string; pages: number }[] | undefined): string {
  if (!targets || targets.length === 0) return ''
  return targets.map(t => `${t.texBase}=${t.pages}`).join(',')
}

function resolveHistoricalFilename(
  targets: { texBase: string; pages: number }[],
  pageNum: number,
): string | null {
  let remaining = pageNum
  for (const t of targets) {
    if (!Number.isInteger(t.pages) || t.pages < 1) return null
    if (remaining <= t.pages) return `${t.texBase}-page-${remaining}.svg`
    remaining -= t.pages
  }
  return null
}

let columnSession = 0

function makeShapeId(columnId: string, pageNum: number): TLShapeId {
  return `shape:col-${columnId}-p${pageNum}` as TLShapeId
}

function sourceKey(source: PageSource): string {
  return `${source.type}:${source.projectName}:${source.ref || 'live'}`
}

/** Find minimum x coordinate of <text> elements in SVG (PDF points), or null if none found */
function parseSvgTextMinX(svgText: string): number | null {
  const matches = [...svgText.matchAll(/<text[^>]+\bx="([\d.]+)"/g)]
  if (matches.length === 0) return null
  const xs = matches.map(m => parseFloat(m[1])).filter(x => x > 0)
  return xs.length > 0 ? Math.min(...xs) : null
}

function parseSvgDimensions(svgText: string) {
  const vbMatch = svgText.match(/viewBox="([^"]+)"/)
  if (vbMatch) {
    const parts = vbMatch[1].split(/[\s,]+/).map(Number)
    if (parts.length === 4) {
      return {
        width: parts[2], height: parts[3],
        viewBox: { minX: parts[0], minY: parts[1], width: parts[2], height: parts[3] },
      }
    }
  }
  const w = parseFloat(svgText.match(/width="([\d.]+)"/)?.[1] || '') || PDF_WIDTH
  const h = parseFloat(svgText.match(/height="([\d.]+)"/)?.[1] || '') || PDF_HEIGHT
  return { width: w, height: h, viewBox: { minX: 0, minY: 0, width: w, height: h } }
}

function visiblePageRange(
  editor: Editor, columnX: number, totalPages: number, yOffset: number, prefetch: number,
): { first: number; last: number } | null {
  const vp = editor.getViewportPageBounds()
  const columnRight = columnX + TARGET_WIDTH
  if (columnRight < vp.x - TARGET_WIDTH || columnX > vp.x + vp.w + TARGET_WIDTH) return null

  const pageStride = PAGE_HEIGHT + PAGE_GAP
  const first = Math.max(1, Math.floor((vp.y - yOffset) / pageStride) + 1 - prefetch)
  const last = Math.min(totalPages, Math.floor((vp.y + vp.h - yOffset) / pageStride) + 1 + prefetch)
  if (first > totalPages || last < 1) return null
  return { first, last }
}

// ── Imperative column manager ──────────────────────────────────────────────

const AXIS_RATIO = 3  // must exceed this ratio for horizontal movement
const HANDLE_HEIGHT = 99999

class PageColumn {
  editor: Editor
  options: PageColumnOptions
  columnId: string
  loaded = new Set<number>()
  private fetching = new Map<number, Promise<void>>()
  destroyed = false
  columnX: number
  private yOffset: number
  handleId: TLShapeId | null = null
  private handlePos: { x: number; y: number } | null = null
  private handleUnsub: (() => void) | null = null
  private textLeftMarginPx: number | null = null  // set from page-1 SVG; null = use fallback

  constructor(editor: Editor, options: PageColumnOptions) {
    columnSession++
    this.editor = editor
    this.options = options
    this.columnId = `${columnSession}-${options.source.type}-${(options.source.ref || 'live').slice(0, 7)}`
    this.columnX = options.columnX
    this.yOffset = options.yOffset ?? 0
    // An HTML page has no PDF margin to measure; the handle sits at its edge.
    if (options.htmlPages) this.textLeftMarginPx = 0
    // Expose compare ref for chat metadata
    if (options.source.ref) {
      ;(window as any).__tlda_compare_ref__ = options.source.ref.slice(0, 7)
    }
  }

  private handleXFromMargin(): number {
    // Use parsed SVG text margin if available; fall back to geometry margin=1.2in
    const marginPx = this.textLeftMarginPx ?? (1.2 * 72 * (TARGET_WIDTH / PDF_WIDTH))
    return this.columnX + marginPx - 10
  }

  private pageMeta(pageNum: number, bounds: { x: number; y: number; w: number; h: number }) {
    const request = createPageColumnSurfaceRequest({
      columnKey: this.columnId,
      pageNum,
      bounds,
      owner: this.options.owner,
      source: sourceKey(this.options.source),
    })
    const activeRequest = requestManagedSurface(window, request)
    return pageColumnShapeMeta(activeRequest)
  }

  private handleMeta(bounds: { x: number; y: number; w: number; h: number }) {
    const request = createPageColumnHandleSurfaceRequest({
      columnKey: this.columnId,
      bounds,
      owner: this.options.owner,
      source: sourceKey(this.options.source),
    })
    const activeRequest = requestManagedSurface(window, request)
    return pageColumnHandleShapeMeta(activeRequest)
  }

  private updatePageMeta(pageNum: number, shape: any, patch: { x?: number; y?: number } = {}) {
    const x = patch.x ?? shape.x
    const y = patch.y ?? shape.y
    const w = Number(shape.props?.w) || TARGET_WIDTH
    const h = Number(shape.props?.h) || PAGE_HEIGHT
    return {
      ...shape.meta,
      ...this.pageMeta(pageNum, { x, y, w, h }),
    }
  }

  private updateHandleMeta(x: number, y: number) {
    if (!this.handleId) return
    const h = this.editor.getShape(this.handleId)
    if (!h) return
    this.editor.updateShape({
      id: this.handleId,
      type: h.type,
      meta: {
        ...h.meta,
        ...this.handleMeta({ x, y, w: 1, h: HANDLE_HEIGHT }),
      },
    })
  }

  /** Create a draggable handle line near the left text edge of the shadow column */
  createHandle(_mainRightEdge: number) {
    const handleX = this.handleXFromMargin()

    // Deterministic ID based on source ref — stable across sessions so Yjs doesn't accumulate
    const hash7 = (this.options.source.ref || 'live').slice(0, 7)
    this.handleId = createShapeId(`shadow-col-handle-${hash7}`)

    // Sweep ALL existing shadow column handles (any hash7, any session) before creating new one
    for (const s of this.editor.getCurrentPageShapes()) {
      if ((s.id as string).startsWith('shape:shadow-col-handle-')) {
        if (s.isLocked) this.editor.updateShape({ id: s.id, type: s.type, isLocked: false })
        this.editor.deleteShapes([s.id])
      }
    }

    // Render as a TLDraw line — line shapes hide their selection bounds by default,
    // so clicking the handle won't show a bounding box.
    const handleH = HANDLE_HEIGHT
    const handleY = this.yOffset - handleH / 2
    const handleSurface = createPageColumnHandleSurfaceRequest({
      columnKey: this.columnId,
      bounds: { x: handleX, y: handleY, w: 1, h: handleH },
      owner: this.options.owner,
      source: sourceKey(this.options.source),
    })
    this.editor.createShape({
      id: this.handleId,
      type: 'line' as any,
      x: handleX, y: handleY,
      isLocked: false, opacity: 0.05,
      props: {
        points: {
          a1: { id: 'a1', index: 'a1', x: 0, y: 0 },
          a2: { id: 'a2', index: 'a2', x: 0, y: handleH },
        },
        color: 'grey', dash: 'solid', size: 's', spline: 'line', scale: 1,
      },
      meta: pageColumnHandleShapeMeta(handleSurface),
    })
    this.handlePos = { x: handleX, y: handleY }

    // Listen for handle drag — apply Y offset (default) or X gap (if strongly horizontal)
    // Also recreate the handle if it gets accidentally deleted (eraser, etc.)
    this.handleUnsub = this.editor.store.listen(({ changes }) => {
      if (this.destroyed || !this.handleId) return

      // Handle deleted — recreate it
      for (const rec of Object.values(changes.removed)) {
        const r = rec as any
        if (r.typeName !== 'shape' || r.id !== this.handleId) continue
        const pos = this.handlePos || { x: r.x, y: r.y }
        setTimeout(() => {
          // No loaded-empty exception: a live column rebuilds its handle
          // after any out-of-band deletion (startup sweep, eraser).
          // Post-destroy safety is listener removal + handleId nulling.
          if (this.destroyed) return
          this.editor.createShape({
            id: this.handleId!, type: 'line' as any,
            x: pos.x, y: pos.y, isLocked: false, opacity: 0.05,
            props: {
              points: { a1: { id: 'a1', index: 'a1', x: 0, y: 0 }, a2: { id: 'a2', index: 'a2', x: 0, y: HANDLE_HEIGHT } },
              color: 'grey', dash: 'solid', size: 's', spline: 'line', scale: 1,
            },
            meta: this.handleMeta({ x: pos.x, y: pos.y, w: 1, h: HANDLE_HEIGHT }),
          })
        }, 50)
      }

      for (const [, to] of Object.values(changes.updated)) {
        const rec = to as any
        if (rec.typeName !== 'shape' || rec.id !== this.handleId) continue
        const prev = this.handlePos
        if (!prev) { this.handlePos = { x: rec.x, y: rec.y }; return }

        const dx = rec.x - prev.x
        const dy = rec.y - prev.y
        this.handlePos = { x: rec.x, y: rec.y }
        if (Math.abs(dy) < 0.5 && Math.abs(dx) < 0.5) return

        // Axis lock: vertical by default, horizontal only if strongly horizontal
        const applyDx = Math.abs(dx) > Math.abs(dy) * AXIS_RATIO ? dx : 0
        const applyDy = dy

        // Defer store mutations (can't write inside a listener)
        setTimeout(() => {
          if (this.destroyed) return
          this.updateHandleMeta(rec.x, rec.y)
          // Apply Y offset to all column pages
          if (Math.abs(applyDy) > 0.5) {
            this.yOffset += applyDy
            for (const p of this.loaded) {
              const shapeId = makeShapeId(this.columnId, p)
              const shape = this.editor.getShape(shapeId)
              if (shape) {
                if (shape.isLocked) this.editor.updateShape({ id: shapeId, type: shape.type, isLocked: false })
                const nextY = shape.y + applyDy
                this.editor.updateShape({ id: shapeId, type: shape.type, y: nextY, meta: this.updatePageMeta(p, shape, { y: nextY }) })
                this.editor.updateShape({ id: shapeId, type: shape.type, isLocked: true })
              }
            }
          }
          // Apply X gap change to all column pages
          if (Math.abs(applyDx) > 0.5) {
            this.columnX += applyDx
            for (const p of this.loaded) {
              const shapeId = makeShapeId(this.columnId, p)
              const shape = this.editor.getShape(shapeId)
              if (shape) {
                if (shape.isLocked) this.editor.updateShape({ id: shapeId, type: shape.type, isLocked: false })
                this.editor.updateShape({ id: shapeId, type: shape.type, x: this.columnX, meta: this.updatePageMeta(p, shape, { x: this.columnX }) })
                this.editor.updateShape({ id: shapeId, type: shape.type, isLocked: true })
              }
            }
          }
          this.options.onDragPosition?.(this.columnX, this.yOffset)
        }, 0)
      }
    })
  }

  private removePages(pages: number[]) {
    if (pages.length === 0) return
    for (const p of pages) {
      const shapeId = makeShapeId(this.columnId, p)
      deleteSvgText(shapeId as string)
      svgViewBoxStore.delete(shapeId as string)
      this.loaded.delete(p)
      const shape = this.editor.getShape(shapeId)
      if (shape) {
        if (shape.isLocked) this.editor.updateShape({ id: shapeId, type: shape.type, isLocked: false })
        this.editor.deleteShapes([shapeId])
      }
    }
  }

  /**
   * One old HTML page: ask the server for that version's render of the root
   * (it renders it on first use), then put it beside its current self. A
   * version that does not render shows its failure in the column, as a PDF
   * row that cannot be mapped does.
   */
  private async createHtmlPage(pageNum: number) {
    const page = this.options.htmlPages?.[pageNum - 1]
    const hash7 = (this.options.source.ref || '').slice(0, 7)
    if (!page || !hash7) return
    const current = this.editor.getShape(page.shapeId as TLShapeId) as any
    const first = this.editor.getShape((this.options.htmlPages?.[0]?.shapeId || page.shapeId) as TLShapeId) as any
    if (!current || !first) return
    let url: string
    try {
      const resp = await fetch(`/api/projects/${encodeURIComponent(this.options.projectName)}/history/shadow/${hash7}/quarto?root=${encodeURIComponent(page.root)}`)
      const body = await resp.json().catch(() => ({}))
      if (!resp.ok || !body?.url) throw new Error(body?.error || `the server answered ${resp.status}`)
      url = body.url
    } catch (e) {
      const message = String(e instanceof Error ? e.message : e).replace(/[<&]/g, c => (c === '<' ? '&lt;' : '&amp;'))
      url = `data:text/html,${encodeURIComponent(`<body style="font:14px system-ui;color:#991b1b;background:#fff5f5;padding:24px"><b>Version ${hash7} of ${page.root} is unavailable</b><p>${message}</p></body>`)}`
    }
    const currentQuery = new URL(String(current.props.url || ''), window.location.origin).searchParams
    if (currentQuery.get('_tldaDeck') === '1' && !url.startsWith('data:')) {
      const historicalUrl = new URL(url, window.location.origin)
      historicalUrl.searchParams.set('_tldaDeck', '1')
      historicalUrl.searchParams.set('view', 'scroll')
      url = `${historicalUrl.pathname}${historicalUrl.search}`
    }
    if (this.destroyed) return
    const shapeId = makeShapeId(this.columnId, pageNum)
    if (!this.editor.getShape(shapeId)) {
      const x = this.columnX + (current.x - first.x)
      const y = current.y + this.yOffset
      const bounds = { x, y, w: current.props.w, h: current.props.h }
      this.editor.createShape({
        id: shapeId, type: 'html-page' as any,
        x, y,
        isLocked: true, opacity: this.options.opacity ?? 0.9,
        // No `source`: the old page is not where the document's source lives,
        // so the editor, annotations and the highlighter never anchor to it.
        props: { w: current.props.w, h: current.props.h, url, source: '' },
        meta: this.pageMeta(pageNum, bounds),
      })
    }
    this.loaded.add(pageNum)
  }

  async loadTargetPage(target: string, localPage: number) {
    const filename = target + '-page-' + localPage + '.svg'
    for (let row = 1; row <= this.options.totalPages; row++) {
      const actual = this.options.source.shadowTargets?.length
        ? resolveHistoricalFilename(this.options.source.shadowTargets, row)
        : getPageFilename(row - 1)
      if (actual !== filename) continue
      await this.createPage(row)
      const id = makeShapeId(this.columnId, row)
      return !this.destroyed && this.editor.getShape(id) ? id : null
    }
    return null
  }

  private async createPage(pageNum: number) {
    if (this.destroyed || this.loaded.has(pageNum)) return
    const active = this.fetching.get(pageNum)
    if (active) return active
    const request = this.fetchPage(pageNum)
    this.fetching.set(pageNum, request)
    try { await request } finally { this.fetching.delete(pageNum) }
  }

  private async fetchPage(pageNum: number) {
    try {
      if (this.options.htmlPages) {
        await this.createHtmlPage(pageNum)
        return
      }
      let svgText: string
      let isErrorRow = false
      try {
        const url = pageUrl(this.options.source, this.options.projectName, pageNum)
        const resp = await fetch(url)
        if (!resp.ok || this.destroyed) return
        svgText = await resp.text()
      } catch (e) {
        // An explicitly unmappable shadow row renders its failure visibly
        // instead of substituting another file or leaving a silent gap.
        if (!(e instanceof UnmappableRowError) || this.destroyed) throw e
        isErrorRow = true
        svgText = unmappableRowSvg(TARGET_WIDTH, PAGE_HEIGHT, e.message)
      }
      if (this.destroyed) return

      const dims = parseSvgDimensions(svgText)
      const scale = TARGET_WIDTH / dims.width
      const shapeId = makeShapeId(this.columnId, pageNum)
      setSvgText(shapeId as string, svgText)

      // On page 1, compute text left margin from SVG and update handle if needed
      // (error rows carry no real text geometry, so they never set the margin)
      if (pageNum === 1 && !isErrorRow && this.textLeftMarginPx === null) {
        const minX = parseSvgTextMinX(svgText)
        if (minX !== null) {
          this.textLeftMarginPx = minX * (TARGET_WIDTH / dims.width)
          if (this.handleId) {
            const h = this.editor.getShape(this.handleId)
            if (h) {
              const x = this.handleXFromMargin()
              this.handlePos = { x, y: h.y }
              this.editor.updateShape({ id: this.handleId, type: h.type, x, meta: { ...h.meta, ...this.handleMeta({ x, y: h.y, w: 1, h: HANDLE_HEIGHT }) } })
            }
          }
        }
      }
      svgViewBoxStore.set(shapeId as string, dims.viewBox)

      if (this.destroyed) return  // final check before creating shape
      const pageY = this.yOffset + (pageNum - 1) * (PAGE_HEIGHT + PAGE_GAP)
      if (!this.editor.getShape(shapeId)) {
        const pageBounds = { x: this.columnX, y: pageY, w: TARGET_WIDTH, h: dims.height * scale }
        this.editor.createShape({
          id: shapeId, type: 'svg-page' as any,
          x: this.columnX, y: pageY,
          isLocked: true, opacity: this.options.opacity ?? 0.9,
          props: {
            w: TARGET_WIDTH,
            h: dims.height * scale,
            pageIndex: pageNum - 1,
            ...(this.options.source.type === 'shadow' && this.options.source.ref
              ? {
                  compareRef: this.options.source.ref,
                  compareHash7: this.options.source.ref.slice(0, 7),
                }
              : {}),
          },
          meta: this.pageMeta(pageNum, pageBounds),
        })
      }
      this.loaded.add(pageNum)
    } catch (e) {
      console.warn(`[page-column] fetch page ${pageNum} failed:`, e)
    }
  }

  sync() {
    if (this.destroyed) return
    // Repair shapes deleted out from under us (startup sweep, eraser):
    // loaded accrues only after successful creation, so a missing shape
    // is genuinely gone — drop it so it re-creates below.
    for (const p of this.loaded) {
      if (!this.editor.getShape(makeShapeId(this.columnId, p))) this.loaded.delete(p)
    }
    // An HTML document has a page per root, not hundreds of PDF rows: the
    // column holds all of them.
    if (this.options.htmlPages) {
      for (let p = 1; p <= this.options.htmlPages.length; p++) {
        if (!this.loaded.has(p) && !this.fetching.has(p)) void this.createPage(p)
      }
      return
    }
    const range = visiblePageRange(
      this.editor, this.columnX, this.options.totalPages,
      this.yOffset, this.options.prefetch ?? 1,
    )
    if (!range) {
      if (this.loaded.size > 0) this.removePages([...this.loaded])
      return
    }

    // Remove pages far from viewport
    const toRemove: number[] = []
    for (const p of this.loaded) {
      if (p < range.first - 3 || p > range.last + 3) toRemove.push(p)
    }
    if (toRemove.length > 0) this.removePages(toRemove)

    // Add missing pages (sequential fetch)
    const toAdd: number[] = []
    for (let p = range.first; p <= range.last; p++) {
      if (!this.loaded.has(p) && !this.fetching.has(p)) toAdd.push(p)
    }
    if (toAdd.length > 0) {
      ;(async () => {
        for (const p of toAdd) {
          if (this.destroyed) break
          await this.createPage(p)
        }
      })()
    }
  }

  destroy() {
    this.destroyed = true
    // Clear compare ref from chat metadata
    delete (window as any).__tlda_compare_ref__
    // Stop listening for handle drags
    this.handleUnsub?.()
    this.handleUnsub = null
    // Remove handle shape
    if (this.handleId) {
      const h = this.editor.getShape(this.handleId)
      if (h) {
        if (h.isLocked) this.editor.updateShape({ id: this.handleId, type: h.type, isLocked: false })
        this.editor.deleteShapes([this.handleId])
      }
      this.handleId = null
    }
    // Clean up orphan handles from old session-counter-based naming scheme
    for (const s of this.editor.getCurrentPageShapes()) {
      if (/^shape:col-\d+.*-handle$/.test(s.id as string)) {
        if (s.isLocked) this.editor.updateShape({ id: s.id, type: s.type, isLocked: false })
        this.editor.deleteShapes([s.id])
      }
    }
    // Remove tracked pages
    if (this.loaded.size > 0) this.removePages([...this.loaded])
    // Scan for orphan shapes from in-flight fetches
    const prefix = `shape:col-${this.columnId}-`
    const orphans = this.editor.getCurrentPageShapes()
      .filter(s => (s.id as string).startsWith(prefix))
    for (const s of orphans) {
      deleteSvgText(s.id as string)
      svgViewBoxStore.delete(s.id as string)
      if (s.isLocked) this.editor.updateShape({ id: s.id, type: s.type, isLocked: false })
      this.editor.deleteShapes([s.id])
    }
    this.loaded = new Set()
    this.fetching.clear()
  }

  setColumnX(x: number) {
    const delta = x - this.columnX
    this.columnX = x
    for (const p of this.loaded) {
      const shapeId = makeShapeId(this.columnId, p)
      const shape = this.editor.getShape(shapeId)
      if (shape) {
        if (shape.isLocked) this.editor.updateShape({ id: shapeId, type: shape.type, isLocked: false })
        const nextX = shape.x + delta
        this.editor.updateShape({ id: shapeId, type: shape.type, x: nextX, meta: this.updatePageMeta(p, shape, { x: nextX }) })
        this.editor.updateShape({ id: shapeId, type: shape.type, isLocked: true })
      }
    }
    this.moveHandle(delta, 0)
  }

  setYOffset(dy: number) {
    const delta = dy - this.yOffset
    this.yOffset = dy
    for (const p of this.loaded) {
      const shapeId = makeShapeId(this.columnId, p)
      const shape = this.editor.getShape(shapeId)
      if (shape) {
        if (shape.isLocked) this.editor.updateShape({ id: shapeId, type: shape.type, isLocked: false })
        const nextY = shape.y + delta
        this.editor.updateShape({ id: shapeId, type: shape.type, y: nextY, meta: this.updatePageMeta(p, shape, { y: nextY }) })
        this.editor.updateShape({ id: shapeId, type: shape.type, isLocked: true })
      }
    }
    this.moveHandle(0, delta)
  }

  private moveHandle(dx: number, dy: number) {
    if (!this.handleId || !this.handlePos) return
    const handle = this.editor.getShape(this.handleId)
    if (!handle) return
    const x = handle.x + dx
    const y = handle.y + dy
    // Update before writing so the drag listener does not apply this move twice.
    this.handlePos = { x, y }
    this.editor.updateShape({ id: handle.id, type: handle.type, x, y, meta: { ...handle.meta, ...this.handleMeta({ x, y, w: 1, h: HANDLE_HEIGHT }) } })
  }
}

// ── React hook ─────────────────────────────────────────────────────────────

export function usePageColumn(
  editor: Editor | null,
  options: PageColumnOptions | null,
): PageColumnHandle | null {
  // Manage column imperatively via refs — render-time reconciliation avoids
  // React Strict Mode double-fire issues that destroy columns mid-fetch.
  const columnRef = useRef<PageColumn | null>(null)
  // '__startup__' sentinel so the first null→null transition fires reconcile for orphan cleanup
  const activeKeyRef = useRef<string | null>('__startup__')
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const unsubRef = useRef<(() => void) | null>(null)

  // A shadow column's identity includes its measured layout: meta resolution
  // recreates the column with the measured rows, and a new hash instantiates
  // from its reset state first — never from another version's counts. The
  // live key is byte-identical to before.
  const optionsKey = options
    ? options.source.type === 'shadow'
      ? `shadow:${options.source.ref || 'live'}:${options.projectName}:${options.totalPages}:${layoutSignature(options.source.shadowTargets)}:${(options.htmlPages || []).map(p => p.root).join(',')}`
      : `${options.source.type}:${options.source.ref || 'live'}:${options.projectName}`
    : null

  // Reconcile column state on every render.
  // Key equality alone must not sustain an absent column: when inputs are
  // present but no column object exists, enter reconciliation so the key's
  // column is constructed. Existing-column and null-input renders are unchanged.
  if (optionsKey !== activeKeyRef.current || (editor && options && !columnRef.current)) {
    // Destroy previous column.
    // Unsub camera listener synchronously (prevents new shape creation).
    // Defer shape deletion to avoid mutating TLDraw store during render.
    const prevCol = columnRef.current
    if (unsubRef.current) { unsubRef.current(); unsubRef.current = null }
    if (prevCol) {
      columnRef.current = null
      prevCol.destroyed = true  // stop in-flight fetches immediately
      // Defer shape deletion — must happen after React finishes rendering.
      // Use requestAnimationFrame (not setTimeout/queueMicrotask) because
      // React may still be in its commit phase during setTimeout(0).
      requestAnimationFrame(() => { if (prevCol.destroyed) prevCol.destroy() })
    }
    if (syncTimerRef.current) {
      clearTimeout(syncTimerRef.current)
      syncTimerRef.current = null
    }
    activeKeyRef.current = optionsKey

    // Startup orphan cleanup: on the first transition (from '__startup__' sentinel to null),
    // sweep handle shapes AND page column shapes left over from previous sessions.
    if (!options && editor) {
      requestAnimationFrame(() => {
        if (columnRef.current) return  // column was created before rAF fired
        for (const s of editor.getCurrentPageShapes()) {
          const id = s.id as string
          const shouldDelete =
            id.startsWith('shape:shadow-col-handle-') ||
            /^shape:col-\d+-shadow-/.test(id)
          if (shouldDelete) {
            if (s.isLocked) editor.updateShape({ id: s.id, type: s.type, isLocked: false })
            editor.deleteShapes([s.id])
          }
        }
      })
    }

    // Create new column
    if (editor && options) {
      const col = new PageColumn(editor, options)
      columnRef.current = col

      // Deferred initial sync + handle creation
      syncTimerRef.current = setTimeout(() => {
        syncTimerRef.current = null
        if (col.destroyed) return
        col.sync()
        // Create handle after first sync — compute main document edge
        if (!col.handleId) {
          const mainPages = editor.getCurrentPageShapes()
            .filter(s => (s as any).type === 'svg-page' && !(s.id as string).includes('col-'))
          let mainEdge = 0
          for (const p of mainPages) {
            const b = editor.getShapePageBounds(p.id)
            if (b && b.x + b.w > mainEdge) mainEdge = b.x + b.w
          }
          col.createHandle(mainEdge)
        }
      }, 100)

      // Store listener (throttled): camera moves AND document changes.
      // Scope 'all' (not 'session') so this column's own swept/deleted
      // shapes invoke sync() — a session-scoped listener never fires on
      // pure shape changes, leaving swept pages unrestored while the
      // camera is still. Remote changes stay excluded (source 'user').
      let timer: ReturnType<typeof setTimeout> | null = null
      const unsub = editor.store.listen(() => {
        if (timer || col.destroyed) return
        timer = setTimeout(() => {
          timer = null
          if (!col.destroyed) col.sync()
        }, 150)
      }, { source: 'user', scope: 'all' })
      unsubRef.current = () => {
        if (timer) clearTimeout(timer)
        unsub()
      }
    }
  }

  // Propagate yOffset changes to an existing column without destroying it.
  // The optionsKey doesn't include yOffset, so this handles SyncTeX alignment updates.
  const col = columnRef.current
  if (col && options && col.options.onDragPosition !== options.onDragPosition) {
    col.options = { ...col.options, onDragPosition: options.onDragPosition }
  }
  if (col && options && options.columnX !== col.options.columnX) {
    const newX = options.columnX
    col.options = { ...col.options, columnX: newX }
    requestAnimationFrame(() => { if (!col.destroyed) col.setColumnX(newX) })
  }
  if (col && options && options.yOffset !== undefined && options.yOffset !== col.options.yOffset) {
    const newOffset = options.yOffset
    col.options = { ...col.options, yOffset: newOffset }
    requestAnimationFrame(() => { if (!col.destroyed) col.setYOffset(newOffset) })
  }

  // No useEffect for cleanup — React Strict Mode double-fires effects,
  // which destroys columns mid-fetch. Cleanup happens via reconciliation
  // when optionsKey changes to null (consumer sets options to null).

  const destroy = useCallback(() => {
    const col = columnRef.current
    const unsub = unsubRef.current
    columnRef.current = null
    unsubRef.current = null
    if (syncTimerRef.current) clearTimeout(syncTimerRef.current)
    activeKeyRef.current = null
    // Defer store mutations to avoid crashing during React render
    setTimeout(() => {
      col?.destroy()
      unsub?.()
    }, 0)
  }, [])

  const setColumnX = useCallback((x: number) => { columnRef.current?.setColumnX(x) }, [])
  const setYOffset = useCallback((dy: number) => { columnRef.current?.setYOffset(dy) }, [])

  const loadTargetPage = useCallback(async (target: string, page: number) =>
    columnRef.current?.loadTargetPage(target, page) ?? null, [])

  if (!editor || !options) return null

  return {
    loadTargetPage,
    loadedPages: columnRef.current?.loaded ?? new Set(),
    destroy,
    setColumnX,
    setYOffset,
  }
}
