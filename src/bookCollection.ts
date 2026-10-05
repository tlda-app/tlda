/**
 * Whole-book table of contents for manifest-derived books, aggregated at read
 * time from member outputs.
 *
 * Each linked member serves its own `toc.json`; the book's TOC is those TOCs
 * in collection order with one chapter row per member. Unlinked members get a
 * visibly unbuilt chapter row — listed, labelled, not navigable — never dropped.
 *
 * The leveling ports `aggregateBookToc` (project-store.mjs): a member's first
 * section promotes to the chapter title, the rest demote relative to their
 * shallowest under the chapter. Two deliberate departures, both about what the
 * rows are matched against downstream:
 *
 * - `page` is always null. Member-output page numbers would match the owner's
 *   `byPage` toc-marks, which key owner-output pages — a wrong mark that looks
 *   like a right one. Null falls through to `bySource`, keyed by the root both
 *   sides name. Deck chips need a page and stay off; an absent chip is honest,
 *   a miscolored bullet is not.
 * - Every row carries `source`, the manifest root, so `bySource` marks attach.
 *
 * `HtmlTocEntry` does not declare `page: null`, `source` or `unbuilt`, but the
 * served shape already carries all three (`linkBook` writes them; TocTab reads
 * them through casts). The double cast below is that same boundary, not a lie
 * about a new shape.
 *
 * Reads are strict: a failed member read (HTTP error, network failure,
 * malformed JSON) throws `DocAssetReadError` naming project/asset/cause and
 * the TocTab catch reports it with owner/revision — it never resolves as an
 * unbuilt row. Null means the output is genuinely absent (404), which is the
 * only thing that renders unbuilt.
 */
import { loadHtmlTocStrict, loadPageInfoStrict, type HtmlTocEntry } from './synctexLookup'
import { enrichTocWithPageInfo } from './routedAppPageNumber'

export interface DerivedTocMember {
  name: string
  title: string
  item: string
  linked: boolean
}

type TocLevel = HtmlTocEntry['level']

const DEPTH: TocLevel[] = ['part', 'chapter', 'section', 'subsection', 'subsubsection']
const UNDER_CHAPTER: TocLevel[] = ['section', 'subsection', 'subsubsection']

export async function aggregateDerivedBookToc(members: DerivedTocMember[]): Promise<HtmlTocEntry[]> {
  const rows: Record<string, unknown>[] = []
  for (const member of members) {
    const toc = member.linked ? await loadHtmlTocStrict(member.name) : null
    if (!toc || toc.length === 0) {
      rows.push({
        title: member.title,
        level: 'chapter',
        page: null,
        targetFile: member.name,
        source: member.item,
        unbuilt: true,
      })
      continue
    }
    const pages = await loadPageInfoStrict(member.name)
    const enriched = pages ? enrichTocWithPageInfo(toc, pages) : toc
    let title = member.title
    let anchor: string | undefined
    let rest = enriched
    if (enriched.length > 0 && enriched[0].level === 'section') {
      title = enriched[0].title
      anchor = enriched[0].anchor
      rest = enriched.slice(1)
    }
    rows.push({
      title,
      level: 'chapter',
      page: null,
      targetFile: member.name,
      ...(anchor ? { anchor } : {}),
      source: member.item,
    })
    const depths = rest
      .map(entry => DEPTH.indexOf(entry.level))
      .filter(depth => depth >= 0)
    const shallowest = depths.length > 0 ? Math.min(...depths) : 0
    for (const entry of rest) {
      const depth = DEPTH.indexOf(entry.level)
      const stepsIn = depth < 0 ? 0 : depth - shallowest
      const level = UNDER_CHAPTER[Math.min(Math.max(stepsIn, 0), UNDER_CHAPTER.length - 1)]
      rows.push({
        title: entry.title,
        level,
        page: null,
        ...(entry.anchor ? { anchor: entry.anchor } : {}),
        targetFile: member.name,
        source: member.item,
        ...(entry.variant ? { variant: entry.variant } : {}),
        ...(entry.chapterRoot ? { chapterRoot: entry.chapterRoot } : {}),
        ...(entry.deckOf ? { deckOf: entry.deckOf } : {}),
      })
    }
  }
  return rows as unknown as HtmlTocEntry[]
}
