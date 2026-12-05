/**
 * Source Map — unified bidirectional mapping between source and rendered positions.
 *
 * Loads one file: source-map.json (generated at build time from synctex + aux).
 * Contains:
 *   - labels: all \label{} items with page, type, number
 *   - pages: per-page sorted line index (y → file:line) for forward/reverse lookup
 *
 * One file, one module, one API. Replaces lookup.json, theorem-map.json, labels.json,
 * anchorIndex, and buildReverseIndex.
 */

import { appendToken } from './authToken'
import { THEOREM_REF_TYPES } from '../shared/doc-refs.mjs'
import { parseDocPlace } from '../shared/doc-place.mjs'

export interface Label {
  label: string       // "cor:scalar-duality"
  type: string        // "cor"
  number: string      // "B.2"
  page: number        // 1-indexed PDF page
  title: string       // "Scalar specialization"
  file?: string       // "bregman-lower-bound.tex"
  line?: number       // source line
  anchor?: string     // compiled hyperref destination (not the label prefix)
  targetName?: string
  yTop?: number
  yBottom?: number
}

interface PageEntry {
  y: number           // PDF y position
  file: string        // relative source file
  line: number        // source line number
}

let _labels: Label[] = []
let _labelsByName = new Map<string, Label>()
let _labelsByNumber = new Map<string, Label>()
let _pages: Record<string, PageEntry[]> = {}  // page number → sorted entries
let _docName = ''
let _loaded = false
let _loading: Promise<void> | null = null
let _generation = 0

/**
 * Load source maps for a document. For multi-target docs, fetches per-target
 * source-maps and merges them with global page offsets. For single-target docs,
 * fetches the bare source-map.json alias (which resolves to the primary target).
 */
export function load(projectName: string, targets?: Array<{ name: string; pages: number }>): Promise<void> {
  if (_loaded && _docName === projectName) return Promise.resolve()
  if (_loading) return _loading
  _docName = projectName
  const generation = _generation
  _loading = (async () => {
    try {
      if (targets && targets.length > 1) {
        // Multi-target: load each target's source-map and merge with page offsets
        const allLabels: Label[] = []
        const allPages: Record<string, PageEntry[]> = {}
        let pageOffset = 0
        for (const target of targets) {
          try {
            const r = await fetch(appendToken(`/docs/${projectName}/${target.name}-source-map.json`))
            if (!r.ok) { pageOffset += target.pages; continue }
            const data = await r.json()
            for (const l of (data.labels || []) as Label[]) {
              allLabels.push({ ...l, page: l.page + pageOffset, targetName: target.name })
            }
            for (const [pageStr, entries] of Object.entries(data.pages || {})) {
              const globalPage = parseInt(pageStr) + pageOffset
              allPages[String(globalPage)] = entries as PageEntry[]
            }
          } catch { /* skip failed target */ }
          pageOffset += target.pages
        }
        if (generation !== _generation) return
        _labels = allLabels
        _pages = allPages
      } else {
        // Single-target or fallback: bare alias resolves to primary target's file
        const r = await fetch(appendToken(`/docs/${projectName}/source-map.json`))
        if (!r.ok) throw new Error(`${r.status}`)
        const data = await r.json()
        if (generation !== _generation) return
        _labels = (data.labels || []).map((l: Label) => ({ ...l, targetName: targets?.[0]?.name }))
        _pages = data.pages || {}
      }
      _labelsByName.clear()
      _labelsByNumber.clear()
      for (const l of _labels) {
        _labelsByName.set(l.label, l)
        if (l.number) _labelsByNumber.set(l.number, l)
      }
      _loaded = true
      console.log(`[sourceMap] Loaded: ${_labels.length} labels, ${Object.keys(_pages).length} pages`)
    } catch (e: any) {
      console.warn(`[sourceMap] Failed to load: ${e.message}`)
    }
  })()
  return _loading
}

// --- Label lookups ---

/**
 * Resolve a label to its page and metadata.
 * Accepts label name ("cor:scalar-duality") or display number ("B.2").
 */
export function resolveLabel(query: string): Label | null {
  return _labelsByName.get(query) || _labelsByNumber.get(query) || null
}

/** Resolve a document hyperlink in its target's namespace, before considering
 * old artifacts that did not retain compiled destinations. Never pick the last
 * of several results sharing a printed number. */
export function resolveReference(anchor: string, title: string, targetName?: string): Label | null {
  const labels = _labels.filter(l => !targetName || l.targetName === targetName)
  const destination = (title || anchor).split('#').pop()!
  const exact = labels.filter(l => l.anchor === anchor || l.anchor === destination || l.label === anchor)
  if (exact.length) return exact[0]
  const match = /^([^.]+)\.(.+)$/.exec(destination)
  const kind = match?.[1]
  const types = kind === 'equation' ? ['eq'] : ['section', 'subsection', 'subsubsection'].includes(kind || '') ? ['sec']
    : THEOREM_REF_TYPES.find((row: any) => row.envType === kind || row.types.includes(kind))?.types
  const number = types ? match![2] : destination
  const candidates = labels.filter(l => l.number === number && (!types || types.includes(l.type)))
  return candidates.length === 1 ? candidates[0] : null
}

/** Get all labels. */
export function allLabels(): Label[] { return _labels }

/** Find labels on a specific page. */
export function labelsOnPage(page: number): Label[] {
  return _labels.filter(l => l.page === page)
}

/** Search labels by partial match. */
export function searchLabels(query: string): Label[] {
  const q = query.toLowerCase()
  return _labels.filter(l =>
    l.label.toLowerCase().includes(q) ||
    l.number.toLowerCase().includes(q) ||
    l.title.toLowerCase().includes(q)
  )
}

// --- Forward lookup: source → page ---

/**
 * Forward lookup: source file:line → rendered page + y position.
 */
export function sourceToPage(file: string, line: number): { page: number; y: number } | null {
  for (const [page, entries] of Object.entries(_pages)) {
    for (const e of entries) {
      if (e.line === line && (e.file === file || file === '' || e.file.endsWith(file))) {
        return { page: parseInt(page), y: e.y }
      }
    }
  }
  return null
}

/** The first line of `file` that typesets anything, or null when none does (a macros file). */
export function firstTypesetLine(file: string): number | null {
  let first: number | null = null
  for (const entries of Object.values(_pages)) {
    for (const e of entries) {
      if ((e.file === file || e.file.endsWith(`/${file}`)) && (first === null || e.line < first)) first = e.line
    }
  }
  return first
}

/** A source-line link into the open TeX document names a rendered PDF place,
 * not a standalone HTML file. Resolve it only from this document's source map. */
export function resolveSourcePlace(href: string): { page: number; y: number; file: string; line: number } | null {
  let address: URL
  try { address = new URL(href, window.location.href) } catch { return null }
  if (address.origin !== window.location.origin) return null
  const place = parseDocPlace(`${address.pathname}${address.hash}`)
  if (!place || place.project !== _docName || place.version || place.place?.kind !== 'line') return null
  const file = place.place.file || place.file.replace(/\.html$/i, '.tex')
  if (!file.endsWith('.tex')) return null
  const position = sourceToPage(file, place.place.line)
  return position ? { ...position, file, line: place.place.line } : null
}

// --- Reverse lookup: page → source ---

/**
 * Reverse lookup: page + y position → nearest source file:line.
 */
export function pageToSource(page: number, y: number): { file: string; line: number } | null {
  const entries = _pages[String(page)]
  if (!entries || entries.length === 0) return null
  // Binary search for nearest y
  let lo = 0, hi = entries.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (entries[mid].y < y) lo = mid + 1
    else hi = mid
  }
  // Check lo and lo-1 for closest
  let best = entries[lo]
  if (lo > 0 && Math.abs(entries[lo - 1].y - y) < Math.abs(best.y - y)) {
    best = entries[lo - 1]
  }
  return { file: best.file, line: best.line }
}

// --- Lifecycle ---

/** Clear cached data (call on rebuild). */
export function clear() {
  _generation++
  _labels = []
  _labelsByName.clear()
  _labelsByNumber.clear()
  _pages = {}
  _loaded = false
  _loading = null
  _docName = ''
}
