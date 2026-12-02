import type { LookupEntry } from '../synctexLookup'
import type { TocEntry } from './helpers'

export interface MultiTargetTocSpec {
  name: string
  title?: string
  pages: number
}

export interface MultiTargetLookupPayload {
  lines: Record<string, LookupEntry>
  meta?: { inputFiles?: string[]; appendixLine?: { line: number; file?: string } }
}

/**
 * Fetch and merge TOC headings across multiple TeX targets in canonical target
 * order. Each target's page offset is fixed from `targets` order BEFORE
 * concurrent fetches resolve so network completion order (and failed fetches)
 * cannot scramble which canvas page a TOC click jumps to.
 */
export async function loadMultiTargetTocHeadings(
  targets: MultiTargetTocSpec[],
  fetchTargetLookup: (target: MultiTargetTocSpec) => Promise<MultiTargetLookupPayload | null>,
  parseTargetHeadings: (lines: Record<string, LookupEntry>, meta?: MultiTargetLookupPayload['meta']) => TocEntry[],
): Promise<TocEntry[]> {
  let offset = 0
  const plan = targets.map(target => {
    const pageOffset = offset
    offset += target.pages
    return { target, pageOffset }
  })

  const results = await Promise.all(plan.map(async ({ target, pageOffset }) => {
    const data = await fetchTargetLookup(target)
    if (!data) return { target, headings: [] as TocEntry[], pageOffset }
    const targetHeadings = parseTargetHeadings(data.lines, data.meta)
    const shifted = targetHeadings.map(item => ({
      ...item,
      entry: { ...item.entry, page: item.entry.page + pageOffset },
    }))
    return { target, headings: shifted, pageOffset }
  }))

  const merged: TocEntry[] = []
  results.forEach((result, idx) => {
    if (idx > 0) {
      const firstEntry = result.headings[0]?.entry || { page: result.pageOffset + 1, x: 0, y: 0, content: '' }
      merged.push({ level: 'divider', title: result.target.title || result.target.name, line: -1, entry: firstEntry })
    }
    merged.push(...result.headings)
  })
  return merged
}
