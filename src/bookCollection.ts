/**
 * Whole-book table of contents for manifest-derived books, assembled from
 * MEMBER outputs — never the owner's, never inferred.
 *
 * Producer contract, measured on testing: every quarto project links its own
 * roots into its own output, so each member serves its own toc.json — one
 * chapter row plus its sections, or `[]` when heading-less — and the owner's
 * 404 or emptiness establishes nothing about independently built members. A
 * missing or empty member artifact therefore renders a neutral chapter row,
 * never an unbuilt verdict: viewability is established at open time by the
 * existing member load, exactly as legacy aggregate rows navigate members
 * whose output may or may not open.
 *
 * Three deliberate shapings, all about what the rows are matched against
 * downstream:
 *
 * - The chapter row always carries the collection member title at the
 *   config-stated level (part or chapter), and the member toc's own
 *   title row is dropped structurally — first row, chapter level,
 *   single-page output — so the heading is never duplicated among the
 *   sections. The test is positional, not by title: record titles are
 *   filename stems while served titles are page titles, so the strings
 *   never match even when they name the same head. Multi-page (grouped
 *   slide) outputs keep every row; only a single-slide deck loses its
 *   lone title row, which is indistinguishable from a page title.
 * - `page` keeps the served member-local value. The viewer opens member
 *   documents, and the panel's marks come from the member actually being
 *   shown (TocTab fetches that member's toc-marks), so member pages meet
 *   member marks exactly. Rows for other members stay neutral by gating
 *   marks to the fetched project — an old owner's bySource mark never
 *   colours a row drawn from another member's version.
 * - Every row carries `source`, the manifest item, so `bySource` marks
 *   attach; every linked row is retargeted to its member project so
 *   navigation keeps switching members, with anchors centering within
 *   the member document they were extracted from. Unlinked members, and
 *   member outputs the linker itself marked unbuilt, render listed,
 *   labelled and unclickable — the verdicts there are binding state and
 *   producer statement, never absence read as failure.
 *
 * `HtmlTocEntry` does not declare `source` or `unbuilt`, but the served shape
 * already carries both (`linkBook` writes them; TocTab reads them through
 * casts). The double cast below is that same boundary, not a lie about a new
 * shape.
 */
import { loadHtmlTocStrict, type HtmlTocEntry } from './synctexLookup'

export interface DerivedTocMember {
  name: string
  title: string
  item: string
  level: 'part' | 'chapter'
  linked: boolean
}

type TocLevel = HtmlTocEntry['level']

const DEPTH: TocLevel[] = ['part', 'chapter', 'section', 'subsection', 'subsubsection']
const UNDER_HEAD: TocLevel[] = ['section', 'subsection', 'subsubsection']

type ServedRow = HtmlTocEntry & {
  source?: unknown
  unbuilt?: unknown
}

function completionRow(member: DerivedTocMember): Record<string, unknown> {
  return {
    title: member.title,
    level: member.level,
    page: null,
    targetFile: member.name,
    source: member.item,
    unbuilt: true,
  }
}

export async function assembleDerivedBookToc(members: DerivedTocMember[]): Promise<HtmlTocEntry[]> {
  const served = await Promise.all(
    members.map(member => (member.linked ? loadHtmlTocStrict(member.name) : null)),
  )
  const rows: Record<string, unknown>[] = []
  members.forEach((member, index) => {
    if (!member.linked) {
      rows.push(completionRow(member))
      return
    }
    const toc = served[index] ?? []
    // A member output the linker itself marked unbuilt: the producer's
    // verdict, retitled from its root to the member display name. Its
    // sections, if any ever follow, demote underneath like any other.
    if (toc.length > 0 && (toc[0] as ServedRow).unbuilt === true) {
      rows.push({
        ...(toc[0] as unknown as Record<string, unknown>),
        title: member.title,
        level: member.level,
        targetFile: member.name,
        source: member.item,
      })
      pushSections(rows, member, toc.slice(1))
      return
    }
    // The member toc's own title row duplicates the head position: the head
    // below already names the member, so a first chapter row in a single-page
    // output is dropped and its page and anchor move to the head. Multi-page
    // (grouped slide) outputs keep every row — their chapter rows are slide
    // titles, not the member heading.
    const head = toc.length > 0 && toc[0].level === 'chapter' && toc.every(row => row.page === toc[0].page)
      ? toc[0]
      : null
    rows.push({
      title: member.title,
      level: member.level,
      page: head?.page ?? toc[0]?.page ?? null,
      ...(head?.anchor ? { anchor: head.anchor } : {}),
      targetFile: member.name,
      source: member.item,
    })
    pushSections(rows, member, head ? toc.slice(1) : toc)
  })
  return rows as unknown as HtmlTocEntry[]
}

function pushSections(rows: Record<string, unknown>[], member: DerivedTocMember, rest: HtmlTocEntry[]) {
  // The owner's own convention for children under any head, part or chapter:
  // sections start at `section`, demoted relative to their shallowest.
  const depths = rest
    .map(entry => DEPTH.indexOf(entry.level))
    .filter(depth => depth >= 0)
  const shallowest = depths.length > 0 ? Math.min(...depths) : 0
  for (const entry of rest) {
    const depth = DEPTH.indexOf(entry.level)
    const stepsIn = depth < 0 ? 0 : depth - shallowest
    const level = UNDER_HEAD[Math.min(Math.max(stepsIn, 0), UNDER_HEAD.length - 1)]
    rows.push({
      ...entry,
      title: entry.title,
      level,
      page: entry.page,
      targetFile: member.name,
      source: member.item,
    })
  }
}
