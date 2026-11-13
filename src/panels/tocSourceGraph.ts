import type { TocLevel } from './helpers'

export interface SourceGraphPageDescriptor {
  file?: string
  tldaRole?: string
  source?: {
    file?: string
    role?: string
  }
  meta?: Record<string, unknown>
}

export interface SourceGraphCardEndpoint {
  pageA: number | null
  rowA: number | null
  pageB: number | null
  rowB: number | null
}

export interface SourceGraphRowItem {
  level: TocLevel
  page?: number
  canvasPage?: number
}

export type SourceSectionAccountingState = 'used' | 'disused' | 'unused'

export interface SourcePageAccountingSummary {
  accounted: number
  total: number
}

function hasExplicitSourceRole(entry?: SourceGraphPageDescriptor | null): boolean {
  if (!entry) return false
  if (entry.tldaRole === 'source' || entry.source?.role === 'source') return true
  if (entry.meta && entry.meta.tldaRole === 'source') return true
  return false
}

/**
 * Identify which 1-based companion canvas pages (`canvasPage > 1`) in a slides
 * project are explicit source documents.
 *
 * Rule: there is nothing special about homework or directory
 * names; a project can contain arbitrary companion documents, and source documents
 * are explicit. No path or directory heuristics are used. A companion page (`pageNum > 1`)
 * is recognized as a source document if and only if:
 *   1. its page or `page-info.json` entry explicitly carries `tldaRole: 'source'`
 *      (or `source.role: 'source'`), OR
 *   2. at least one `inline-doc` card connects that companion document (`pageNum > 1`)
 *      and the target slide deck (`pageNum === 1`).
 */
export function recognizeExplicitSourcePages({
  docFormat,
  pages,
  pageInfos,
  cardEndpoints,
}: {
  docFormat?: string
  pages: SourceGraphPageDescriptor[]
  pageInfos?: SourceGraphPageDescriptor[] | null
  cardEndpoints: SourceGraphCardEndpoint[]
}): Set<number> {
  const sourcePages = new Set<number>()
  if (docFormat !== 'slides') return sourcePages

  const infoByFile = new Map<string, SourceGraphPageDescriptor>()
  for (const info of pageInfos ?? []) {
    if (info?.file) infoByFile.set(info.file, info)
  }

  for (let idx = 1; idx < pages.length; idx++) {
    const pageNum = idx + 1
    const page = pages[idx]
    if (!page) continue
    const matchingInfo = (page.file ? infoByFile.get(page.file) : undefined) ?? pageInfos?.[idx]
    if (hasExplicitSourceRole(page) || hasExplicitSourceRole(matchingInfo)) {
      sourcePages.add(pageNum)
    }
  }

  for (const edge of cardEndpoints) {
    if (edge.pageA != null && edge.pageA > 1 && edge.rowA != null && edge.pageB === 1 && pages[edge.pageA - 1]) {
      sourcePages.add(edge.pageA)
    }
    if (edge.pageB != null && edge.pageB > 1 && edge.rowB != null && edge.pageA === 1 && pages[edge.pageB - 1]) {
      sourcePages.add(edge.pageB)
    }
  }

  return sourcePages
}

/**
 * Format an external (`cross-project`) `inline-doc` card's target label from `/docs/<project>/...`.
 */
export function parseExternalCardTarget(
  url: string,
  targetLine?: number,
  targetFile?: string,
): { project: string | null; shortLabel: string; badge: string } {
  const match = /\/docs\/([^/?#]+)/.exec(String(url || ''))
  const project = match ? decodeURIComponent(match[1]) : null
  const hasLine = typeof targetLine === 'number' && targetLine > 0
  if (project) {
    const shortLabel = hasLine ? `${project} · L${targetLine}` : project
    return { project, shortLabel, badge: shortLabel }
  }
  return {
    project: null,
    shortLabel: hasLine ? `L${targetLine}` : 'card',
    badge: targetFile || 'Linked card',
  }
}

/**
 * Compute per-section accounting (`used` / `disused` / `unused`) and per-document
 * `K/M` summary counts for recognized source documents (`sourcePages`).
 *
 * Non-source documents are never included in `sectionStateByRow` or `summaryByPage`.
 */
export function computeSourceDocumentAccounting<
  TNeighbor,
  TNote,
>({
  items,
  sourcePages,
  rowsByIndex,
}: {
  items: SourceGraphRowItem[]
  sourcePages: ReadonlySet<number>
  rowsByIndex: ReadonlyMap<number, { neighbors: TNeighbor[]; notes: TNote[] }>
}): {
  sectionStateByRow: Map<number, SourceSectionAccountingState>
  summaryByPage: Map<number, SourcePageAccountingSummary>
} {
  const sectionStateByRow = new Map<number, SourceSectionAccountingState>()
  const summaryByPage = new Map<number, SourcePageAccountingSummary>()
  if (sourcePages.size === 0 || items.length === 0) {
    return { sectionStateByRow, summaryByPage }
  }

  for (const sourcePage of sourcePages) {
    const sectionRows: number[] = []
    const chapterRows: number[] = []
    for (let i = 0; i < items.length; i++) {
      const h = items[i]
      const pageNum = h.canvasPage ?? h.page ?? 1
      if (pageNum !== sourcePage) continue
      if (h.level === 'part' || h.level === 'divider') continue
      if (h.level === 'chapter') {
        chapterRows.push(i)
      } else {
        sectionRows.push(i)
      }
    }

    const accountableRows = sectionRows.length > 0 ? sectionRows : chapterRows
    let accounted = 0
    for (const rIdx of accountableRows) {
      const rowData = rowsByIndex.get(rIdx)
      const neighborCount = rowData?.neighbors.length ?? 0
      const noteCount = rowData?.notes.length ?? 0
      if (neighborCount > 0) {
        sectionStateByRow.set(rIdx, 'used')
        accounted += 1
      } else if (noteCount > 0) {
        sectionStateByRow.set(rIdx, 'disused')
        accounted += 1
      } else {
        sectionStateByRow.set(rIdx, 'unused')
      }
    }

    if (accountableRows.length > 0) {
      summaryByPage.set(sourcePage, {
        accounted,
        total: accountableRows.length,
      })
    }
  }

  return { sectionStateByRow, summaryByPage }
}
