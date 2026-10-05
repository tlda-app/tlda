// Static synctex lookup (for hosted deployments)
// Falls back to server-based lookup for local development

import type { SourceAnchor, PdfPosition } from './synctexAnchor'
import { onReloadSignal } from './useYjsSync'
import { optionalJson } from './optionalJson'
import { documentBase } from './pageSource'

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
 * Load lookup table for a document. Results are cached for the session;
 * concurrent callers share one fetch rather than each issuing their own.
 */
export function loadLookup(projectName: string): Promise<LookupData | null> {
  if (!lookupCache.has(projectName)) {
    lookupCache.set(projectName, fetch(`${documentBase(projectName)}lookup.json`)
      .then(resp => optionalJson<LookupData>(resp))
      .catch(() => {
        console.warn(`[SyncTeX] Could not load lookup.json for ${projectName}`)
        return null
      })
    )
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
    strictTocCache.delete(projectName)
    strictPageInfoCache.delete(projectName)
  } else {
    lookupCache.clear()
    htmlTocCache.clear()
    htmlSearchCache.clear()
    strictTocCache.clear()
    strictPageInfoCache.clear()
  }
}

// --- HTML document TOC and search ---

export interface HtmlTocEntry {
  title: string
  level: 'part' | 'chapter' | 'section' | 'subsection' | 'subsubsection'
  page: number
  anchor?: string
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
  source?: { file?: string }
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

// --- Derived book TOCs: strict reads that distinguish failure from absence ---
//
// The loaders above swallow every failure into cached null — right for the
// legacy paths, which read absence as "unbuilt". A derived whole-book TOC
// aggregates member outputs, so a 500 or a network failure must NOT read as an
// unbuilt row: these strict variants throw `DocAssetReadError`, naming
// project/asset/cause, and return null ONLY for a genuinely absent output
// (404). Only successes and absences are cached — a failure never poisons a
// later load — and the reload signal clears them like the legacy caches. The
// legacy loaders are untouched; only the derived path uses these. Manual
// refresh shares the legacy `clearLookupCache`, which also drops the strict
// entries, so a stale TOC or 404 cannot survive it.
export class DocAssetReadError extends Error {
  project: string
  asset: string
  causeText: string
  constructor(project: string, asset: string, causeText: string) {
    super(`${asset} for ${project}: ${causeText}`)
    this.name = 'DocAssetReadError'
    this.project = project
    this.asset = asset
    this.causeText = causeText
  }
}

const strictTocCache = new Map<string, HtmlTocEntry[] | null>()
const strictPageInfoCache = new Map<string, PageInfoEntry[] | null>()

onReloadSignal(() => {
  strictTocCache.clear()
  strictPageInfoCache.clear()
})

async function fetchDocAssetStrict(projectName: string, asset: string): Promise<unknown | null> {
  let resp: Response
  try {
    resp = await fetch(`${documentBase(projectName)}${asset}`)
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error)
    throw new DocAssetReadError(projectName, asset, `request failed: ${cause}`)
  }
  if (resp.status === 404) return null
  if (!resp.ok) throw new DocAssetReadError(projectName, asset, `HTTP ${resp.status}`)
  let data: unknown
  try {
    data = await resp.json()
  } catch {
    throw new DocAssetReadError(projectName, asset, 'invalid JSON')
  }
  // A 200 JSON null is a malformed body, never absence: null here must keep
  // meaning 404-only so the caller cannot render a corrupt read as unbuilt.
  if (data === null) throw new DocAssetReadError(projectName, asset, 'malformed: body is JSON null')
  return data
}

function validateHtmlToc(projectName: string, data: unknown): HtmlTocEntry[] {
  if (!Array.isArray(data)) throw new DocAssetReadError(projectName, 'toc.json', 'malformed: expected an array')
  data.forEach((entry, i) => {
    const rec = entry as Record<string, unknown>
    if (typeof entry !== 'object' || entry === null || typeof rec.title !== 'string') {
      throw new DocAssetReadError(projectName, 'toc.json', `malformed entry ${i}: expected an object with a string title`)
    }
    if (rec.page !== undefined && rec.page !== null && typeof rec.page !== 'number') {
      throw new DocAssetReadError(projectName, 'toc.json', `malformed entry ${i}: page must be a number or null`)
    }
    if (rec.level !== undefined && typeof rec.level !== 'string') {
      throw new DocAssetReadError(projectName, 'toc.json', `malformed entry ${i}: level must be a string`)
    }
  })
  return data as HtmlTocEntry[]
}

function validatePageInfo(projectName: string, data: unknown): PageInfoEntry[] {
  if (!Array.isArray(data)) throw new DocAssetReadError(projectName, 'page-info.json', 'malformed: expected an array')
  data.forEach((entry, i) => {
    if (typeof entry !== 'object' || entry === null) {
      throw new DocAssetReadError(projectName, 'page-info.json', `malformed entry ${i}: expected an object`)
    }
  })
  return data as PageInfoEntry[]
}

export async function loadHtmlTocStrict(projectName: string): Promise<HtmlTocEntry[] | null> {
  if (strictTocCache.has(projectName)) return strictTocCache.get(projectName)!
  const data = await fetchDocAssetStrict(projectName, 'toc.json')
  const toc = data === null ? null : validateHtmlToc(projectName, data)
  strictTocCache.set(projectName, toc)
  return toc
}

export async function loadPageInfoStrict(projectName: string): Promise<PageInfoEntry[] | null> {
  if (strictPageInfoCache.has(projectName)) return strictPageInfoCache.get(projectName)!
  const data = await fetchDocAssetStrict(projectName, 'page-info.json')
  const pages = data === null ? null : validatePageInfo(projectName, data)
  strictPageInfoCache.set(projectName, pages)
  return pages
}
