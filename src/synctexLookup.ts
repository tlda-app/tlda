// Static synctex lookup (for hosted deployments)
// Falls back to server-based lookup for local development

import type { SourceAnchor, PdfPosition } from './synctexAnchor'
import { onReloadSignal } from './useYjsSync'
import { optionalJson } from './optionalJson'
import { documentBase } from './pageSource'
export { lookupLineEntry } from './lookupLine'

export interface LookupEntry {
  page: number
  x: number
  y: number
  content: string
}

export interface LookupData {
  meta: {
    texFile: string
    generated: string
    totalLines: number
    inputFiles?: string[]
    appendixLine?: { line: number; file?: string }
  }
  lines: Record<string, LookupEntry>
}

// Promise cache: concurrent first-callers share one in-flight request
const lookupCache = new Map<string, Promise<LookupData | null>>()

/**
 * The TeX documents of a project in their canvas page order: each texBase and
 * its page count. The page column numbers pages globally across them; every
 * caller of a lookup speaks those global pages.
 */
export type TexLayout = Array<{ texBase: string; pages: number }>
const texLayouts = new Map<string, TexLayout>()

/** Record the project's TeX documents and their page counts, as the page column lays them out. */
export function setTexLayout(projectName: string, layout: TexLayout) {
  const next = layout.filter(t => t?.texBase && Number.isInteger(t.pages) && t.pages >= 0)
  const prev = texLayouts.get(projectName)
  if (prev && prev.length === next.length && prev.every((t, i) => t.texBase === next[i].texBase && t.pages === next[i].pages)) return
  texLayouts.set(projectName, next)
  lookupCache.delete(projectName)
}

/**
 * Every TeX document's own lookup, merged on the canvas's global page numbering.
 *
 * Each document has its own `<texBase>-lookup.json`, local pages from 1. The
 * bare `lookup.json` is the server's alias for the *first* target only, so a
 * second document's page asked of it was answered from the wrong document.
 * Here each document's entries keep their own file (every key qualified
 * `file:line`) and move to the document's place in the column (its page
 * offset). No document is primary: they are merged in layout order.
 */
export function mergeTexLookups(parts: Array<{ lookup: LookupData | null; pageOffset: number }>): LookupData | null {
  const present = parts.filter(part => part.lookup)
  if (!present.length) return null
  const lines: Record<string, LookupEntry> = {}
  const inputFiles = new Set<string>()
  let totalLines = 0
  for (const { lookup, pageOffset } of present) {
    const own = String(lookup!.meta?.texFile || '').replace(/^\.\//, '')
    if (own) inputFiles.add(own)
    for (const file of lookup!.meta?.inputFiles || []) inputFiles.add(String(file).replace(/^\.\//, ''))
    totalLines += Number(lookup!.meta?.totalLines) || 0
    for (const [key, entry] of Object.entries(lookup!.lines || {})) {
      const qualified = key.includes(':') ? key : `${own}:${key}`
      // A file two documents both input keeps the first document's place.
      if (!(qualified in lines)) lines[qualified] = { ...entry, page: entry.page + pageOffset }
    }
  }
  const first = present[0].lookup!
  return {
    meta: { ...first.meta, inputFiles: [...inputFiles], totalLines },
    lines,
  }
}

/**
 * Load lookup table for a document. Results are cached for the session;
 * concurrent callers share one fetch rather than each issuing their own.
 */
export function loadLookup(projectName: string): Promise<LookupData | null> {
  if (!lookupCache.has(projectName)) {
    const fetchLookup = (file: string) => fetch(`${documentBase(projectName)}${file}`)
      .then(resp => optionalJson<LookupData>(resp))
      .catch(() => {
        console.warn(`[SyncTeX] Could not load ${file} for ${projectName}`)
        return null
      })
    const layout = texLayouts.get(projectName)
    // One document: its own lookup is the bare alias, as it always was.
    if (!layout || layout.length < 2) {
      lookupCache.set(projectName, fetchLookup('lookup.json'))
    } else {
      let offset = 0
      const parts = layout.map(target => {
        const pageOffset = offset
        offset += target.pages
        return fetchLookup(`${target.texBase}-lookup.json`).then(lookup => ({ lookup, pageOffset }))
      })
      lookupCache.set(projectName, Promise.all(parts).then(mergeTexLookups))
    }
  }
  return lookupCache.get(projectName)!
}

/**
 * Check if static lookup is available for a document
 */
export async function hasStaticLookup(projectName: string): Promise<boolean> {
  const lookup = await loadLookup(projectName)
  return lookup !== null
}

/**
 * Find source anchor for PDF position using static lookup
 * Returns null if no lookup available (caller should fall back to server)
 */
export async function getSourceAnchorStatic(
  projectName: string,
  page: number,
  _x: number,
  _y: number
): Promise<SourceAnchor | null> {
  const lookup = await loadLookup(projectName)
  if (!lookup) return null

  // Find lines on this page AND adjacent pages (synctex page boundaries
  // don't always match rendered page boundaries — content near the bottom
  // of rendered page N may be mapped to synctex page N+1).
  // Keys may be "42" (main file) or "appendix.tex:42" (input file)
  const candidates: Array<{ line: number; file: string; entry: LookupEntry; pageOffset: number }> = []
  for (const [key, entry] of Object.entries(lookup.lines)) {
    const pageOffset = entry.page - page
    if (pageOffset < -1 || pageOffset > 1) continue // only this page ± 1
    const colonIdx = key.indexOf(':')
    const file = colonIdx >= 0 ? `./${key.slice(0, colonIdx)}` : `./${lookup.meta?.texFile ?? ''}`
    const line = colonIdx >= 0 ? parseInt(key.slice(colonIdx + 1)) : parseInt(key)
    candidates.push({ line, file, entry, pageOffset })
  }

  if (candidates.length === 0) return null

  // For lines on this page: match by y distance.
  // For lines on adjacent pages: they're candidates only if nothing on
  // this page is close (within 50 PDF points). Adjacent page lines use
  // a penalty to prefer same-page matches.
  const thisPage = candidates.filter(c => c.pageOffset === 0)
  const ADJACENT_PENALTY = 100 // PDF points — prefer same-page

  let closest = candidates[0]
  let minDist = Infinity
  for (const item of candidates) {
    const dist = Math.abs(_y - item.entry.y) + (item.pageOffset !== 0 ? ADJACENT_PENALTY : 0)
    if (dist < minDist) {
      minDist = dist
      closest = item
    }
  }

  // If we picked an adjacent page line, check if the y position is near
  // the page edge (top 50pt for prev page, bottom 50pt for next page)
  if (closest.pageOffset !== 0 && thisPage.length > 0) {
    const bestThisPage = thisPage.reduce((a, b) =>
      Math.abs(_y - a.entry.y) < Math.abs(_y - b.entry.y) ? a : b)
    // Only use adjacent if the this-page match is very far (>200pt)
    if (Math.abs(_y - bestThisPage.entry.y) < 200) {
      closest = bestThisPage
    }
  }

  return {
    file: closest.file,
    line: closest.line,
    content: closest.entry.content
  }
}

/**
 * Resolve anchor to PDF position using static lookup
 * Returns null if no lookup available (caller should fall back to server)
 */
export async function resolveAnchorStatic(
  projectName: string,
  anchor: SourceAnchor
): Promise<PdfPosition | null> {
  const lookup = await loadLookup(projectName)
  if (!lookup) return null

  let resolvedLine = anchor.line

  // If we have content, search for it
  if (anchor.content) {
    const searchContent = anchor.content
    let bestMatch: { line: number; distance: number } | null = null

    for (const [lineStr, entry] of Object.entries(lookup.lines)) {
      const lineNum = parseInt(lineStr)
      // Check if content matches (exact substring)
      if (entry.content.includes(searchContent) || searchContent.includes(entry.content)) {
        const distance = Math.abs(lineNum - anchor.line)
        if (!bestMatch || distance < bestMatch.distance) {
          bestMatch = { line: lineNum, distance }
        }
      }
    }

    // Also try normalized match (collapse whitespace)
    if (!bestMatch) {
      const normalizedSearch = searchContent.replace(/\s+/g, ' ').trim()
      for (const [lineStr, entry] of Object.entries(lookup.lines)) {
        const lineNum = parseInt(lineStr)
        const normalizedContent = entry.content.replace(/\s+/g, ' ').trim()
        if (normalizedContent.includes(normalizedSearch) || normalizedSearch.includes(normalizedContent)) {
          const distance = Math.abs(lineNum - anchor.line)
          if (!bestMatch || distance < bestMatch.distance) {
            bestMatch = { line: lineNum, distance }
          }
        }
      }
    }

    if (bestMatch) {
      if (bestMatch.line !== anchor.line) {
        console.log(`[SyncTeX] Content found at line ${bestMatch.line} (was ${anchor.line})`)
      }
      resolvedLine = bestMatch.line
    } else {
      console.warn(`[SyncTeX] Content not found in lookup, using original line ${anchor.line}`)
    }
  }

  // Determine lookup key — use "file:line" for input files, plain line for main file
  const anchorFile = anchor.file?.replace(/^\.\//, '')
  const isInputFile = anchorFile && lookup.meta.inputFiles?.includes(anchorFile)
  const keyPrefix = isInputFile ? `${anchorFile}:` : ''

  // Look up the resolved line
  const entry = lookup.lines[`${keyPrefix}${resolvedLine}`]
  if (!entry) {
    // Try nearby lines
    for (let offset = 1; offset <= 5; offset++) {
      const nearby = lookup.lines[`${keyPrefix}${resolvedLine + offset}`] ||
                     lookup.lines[`${keyPrefix}${resolvedLine - offset}`]
      if (nearby) {
        return { page: nearby.page, x: nearby.x, y: nearby.y }
      }
    }
    console.warn(`[SyncTeX] Line ${resolvedLine} not in lookup`)
    return null
  }

  return { page: entry.page, x: entry.x, y: entry.y }
}

/**
 * Clear lookup cache (call after document rebuild)
 */
export function clearLookupCache(projectName?: string) {
  if (projectName) {
    lookupCache.delete(projectName)
    htmlTocCache.delete(projectName)
    htmlSearchCache.delete(projectName)
  } else {
    lookupCache.clear()
    htmlTocCache.clear()
    htmlSearchCache.clear()
  }
}

// --- HTML document TOC and search ---

export interface HtmlTocEntry {
  title: string
  level: 'part' | 'chapter' | 'section' | 'subsection' | 'subsubsection'
  page: number
  anchor?: string
  line?: number
  targetFile?: string  // book cross-member navigation: member key
  variant?: 'slides'
  chapterRoot?: string // native qmd book: the declared chapter root this row is
  deckOf?: string      // native qmd book: the chapter root this deck row belongs to
}

export interface HtmlSearchEntry {
  page: number
  text: string
  label?: string
  anchor?: string
}

const htmlTocCache = new Map<string, HtmlTocEntry[] | null>()
const htmlSearchCache = new Map<string, HtmlSearchEntry[] | null>()

/** One row of the served `page-info.json`: the build's own pairing statement. */
export interface PageInfoEntry {
  file?: string
  title?: string
  variant?: string
  map?: string
  tldaRole?: string
  source?: { file?: string; role?: string }
}

const pageInfoCache = new Map<string, PageInfoEntry[] | null>()

/**
 * Fetch the project's `page-info.json` once per session. The native qmd book
 * builder writes the deck pairing there (`map` naming the chapter root,
 * `variant: 'slides'` on deck pages) even when the served `toc.json` predates
 * the `chapterRoot`/`deckOf` fields, so the panel can derive the pairing from
 * the build's own statement rather than parsing titles.
 */
export async function loadPageInfo(projectName: string): Promise<PageInfoEntry[] | null> {
  if (pageInfoCache.has(projectName)) return pageInfoCache.get(projectName)!
  try {
    const resp = await fetch(`${documentBase(projectName)}page-info.json`)
    if (!resp.ok) { pageInfoCache.set(projectName, null); return null }
    const data = await resp.json()
    const pages = Array.isArray(data) ? data as PageInfoEntry[] : null
    pageInfoCache.set(projectName, pages)
    return pages
  } catch {
    pageInfoCache.set(projectName, null)
    return null
  }
}

// Clear all doc-asset caches on LaTeX rebuild so fresh output is loaded
onReloadSignal(() => {
  lookupCache.clear()
  htmlTocCache.clear()
  htmlSearchCache.clear()
  pageInfoCache.clear()
})

export async function loadHtmlToc(projectName: string): Promise<HtmlTocEntry[] | null> {
  if (htmlTocCache.has(projectName)) return htmlTocCache.get(projectName)!
  try {
    const resp = await fetch(`${documentBase(projectName)}toc.json`)
    if (!resp.ok) { htmlTocCache.set(projectName, null); return null }
    const data = await resp.json()
    htmlTocCache.set(projectName, data)
    return data
  } catch {
    htmlTocCache.set(projectName, null)
    return null
  }
}

export async function loadHtmlSearch(projectName: string): Promise<HtmlSearchEntry[] | null> {
  if (htmlSearchCache.has(projectName)) return htmlSearchCache.get(projectName)!
  try {
    const resp = await fetch(`${documentBase(projectName)}search-index.json`)
    if (!resp.ok) { htmlSearchCache.set(projectName, null); return null }
    const data = await resp.json()
    htmlSearchCache.set(projectName, data)
    return data
  } catch {
    htmlSearchCache.set(projectName, null)
    return null
  }
}
