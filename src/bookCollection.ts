/**
 * Whole-book table of contents for manifest-derived books, read from the
 * OWNER's served outputs — never fetched per member.
 *
 * Producer/consumer contract, measured rather than assumed: no quarto path
 * writes a member-level toc.json — deliberately, because the per-directory
 * file cannot be attributed per root (build-quarto-project) — so a missing
 * member artifact proves nothing, and a heading-less markdown member serves
 * `[]` while built (build-markdown). The linker instead extracts every root's
 * sections from retained artifact HTML into the owner's toc.json (book-link),
 * ordered by declaration, appending declared-but-unretained roots as
 * `{ page: null, source: root, unbuilt: true }` rows. The course build filters
 * that file to the selected surface and renumbers pages, so served page-info
 * index+1 IS the row page. Every existing consumer treats member-toc absence
 * as routine fallback; the only unbuilt verdicts in the system are
 * producer-stated. Fetching member tocs would therefore mark every quarto
 * chapter unbuilt — the artifact's absence misread as the chapter's.
 *
 * So: load the owner's toc.json + page-info.json through the STRICT loaders
 * (a failed read throws naming project/asset/cause; 404 is absence), enrich
 * the pairing exactly like the legacy book read, attribute each row to its
 * member root, and complete members with zero rows as linker-shaped unbuilt
 * rows. Two deliberate departures from the served rows, both about what the
 * rows are matched against downstream:
 *
 * - `page` is always null. The viewer shows member documents one at a time,
 *   and owner-global pages address the owner output — a different document.
 *   Null falls through to `bySource`, keyed by the root both sides name.
 *   Deck chips need a page and stay off; an absent chip is honest, a
 *   miscolored bullet is not.
 * - Every linked member's rows are retargeted to its project (`targetFile`),
 *   so navigation keeps switching members; anchors center within the member
 *   document, rendered from the same source headings. Unlinked members, and
 *   served rows for roots outside the live collection, render listed,
 *   labelled and unclickable — never dropped, never dead-clickable.
 *
 * `HtmlTocEntry` does not declare `page: null`, `source` or `unbuilt`, but the
 * served shape already carries all three (`linkBook` writes them; TocTab reads
 * them through casts). The double cast below is that same boundary, not a lie
 * about a new shape.
 */
import {
  DocAssetReadError,
  loadHtmlTocStrict,
  loadPageInfoStrict,
  type HtmlTocEntry,
  type PageInfoEntry,
} from './synctexLookup'
import { enrichTocWithPageInfo } from './routedAppPageNumber'

export interface DerivedTocMember {
  name: string
  title: string
  item: string
  linked: boolean
}

// The linker's root normalization (book-link `clean`) and the collection's
// (bookRootsFrom) agree byte for byte: attribution is exact, never fuzzy,
// because a wrongly attributed section is worse than a named incomplete row.
function cleanRoot(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.?\/+/, '')
}

type ServedRow = HtmlTocEntry & {
  source?: unknown
  unbuilt?: unknown
  chapterRoot?: unknown
  deckOf?: unknown
}

type Attribution =
  | { kind: 'root'; root: string }
  | { kind: 'member'; name: string }
  | { kind: 'stale'; key: string }

function attributeRow(
  row: ServedRow,
  index: number,
  owner: string,
  pages: PageInfoEntry[] | null,
  memberNames: Set<string>,
): Attribution {
  // Producer-stated unbuilt rows carry their root as a bare string.
  if (row.unbuilt === true) {
    if (typeof row.source !== 'string') {
      throw new DocAssetReadError(owner, 'toc.json', `malformed row ${index}: unbuilt row without a source root`)
    }
    return { kind: 'root', root: cleanRoot(row.source) }
  }
  if (typeof row.chapterRoot === 'string') return { kind: 'root', root: cleanRoot(row.chapterRoot) }
  if (typeof row.deckOf === 'string') return { kind: 'root', root: cleanRoot(row.deckOf) }
  // Legacy-shaped owner outputs key rows by member project instead of root.
  // Checked BEFORE the page join: those rows all read page 1, which would
  // otherwise misattribute every one to the first page's root.
  if (typeof row.targetFile === 'string') {
    if (memberNames.has(row.targetFile)) return { kind: 'member', name: row.targetFile }
    return { kind: 'stale', key: row.targetFile }
  }
  // Served pages renumber with the filter (filterTocToSelected), so index+1
  // is the row page — the same join enrichTocWithPageInfo uses.
  if (typeof row.page === 'number' && pages) {
    const file = pages[row.page - 1]?.source?.file
    if (typeof file === 'string') return { kind: 'root', root: cleanRoot(file) }
  }
  // The linker's own invariant: it throws at link time when a row maps to no
  // declared root, so a served row that maps nowhere is corrupt data, loud.
  throw new DocAssetReadError(owner, 'toc.json', `row ${index} does not map to a declared root`)
}

function completionRow(member: DerivedTocMember): Record<string, unknown> {
  return {
    title: member.title,
    level: 'chapter',
    page: null,
    targetFile: member.name,
    source: member.item,
    unbuilt: true,
  }
}

export async function assembleDerivedBookToc(owner: string, members: DerivedTocMember[]): Promise<HtmlTocEntry[]> {
  const [toc, info] = await Promise.all([loadHtmlTocStrict(owner), loadPageInfoStrict(owner)])
  // No owner output at all: every member lists unbuilt, in manifest order.
  // Narrower than an error — absence is a build fact, not a read failure —
  // and the rows name exactly what has no output.
  if (!toc) return members.map(completionRow) as unknown as HtmlTocEntry[]
  // Producers write the pair together; sections cannot attribute without the
  // pairing. Rows that attribute by root or member name don't need it.
  if (!info && toc.some(row => {
    const served = row as ServedRow
    return served.unbuilt !== true
      && typeof served.chapterRoot !== 'string'
      && typeof served.deckOf !== 'string'
      && typeof served.targetFile !== 'string'
  })) {
    throw new DocAssetReadError(owner, 'page-info.json', 'absent: sections cannot attribute without the build pairing')
  }
  const memberNames = new Set(members.map(member => member.name))
  const byRoot = new Map(members.map(member => [cleanRoot(member.item), member]))
  const byName = new Map(members.map(member => [member.name, member]))
  const enriched = enrichTocWithPageInfo(toc, info)
  const servedByMember = new Map<string, Record<string, unknown>[]>()
  const drift: Record<string, unknown>[] = []
  const pushRow = (member: DerivedTocMember, row: Record<string, unknown>) => {
    const list = servedByMember.get(member.name)
    if (list) list.push(row)
    else servedByMember.set(member.name, [row])
  }
  enriched.forEach((row, index) => {
    const served = row as ServedRow
    const attribution = attributeRow(served, index, owner, info, memberNames)
    if (attribution.kind === 'stale') {
      drift.push({ title: row.title, level: row.level, page: null, unbuilt: true })
      return
    }
    const member = attribution.kind === 'member'
      ? byName.get(attribution.name)
      : byRoot.get(attribution.root)
    if (!member) {
      // Served rows for roots outside the live collection: the served book
      // drifted from the manifest. Dimmed and unclickable — this view cannot
      // open what the manifest does not name — but listed, never dropped.
      drift.push({
        title: row.title,
        level: row.level,
        page: null,
        ...(attribution.kind === 'root' ? { source: attribution.root } : {}),
        unbuilt: true,
      })
      return
    }
    // Unlinked members have no workspace presence; the completion row below
    // represents them, and their served rows would be dead clicks.
    if (!member.linked) return
    pushRow(member, {
      ...row,
      page: null,
      targetFile: member.name,
      source: member.item,
      // Served unbuilt rows title by root; the member title is the display name.
      ...(served.unbuilt === true ? { title: member.title } : {}),
    })
  })
  const rows: Record<string, unknown>[] = []
  for (const member of members) {
    const served = servedByMember.get(member.name)
    if (served && served.length > 0) rows.push(...served)
    else rows.push(completionRow(member))
  }
  rows.push(...drift)
  return rows as unknown as HtmlTocEntry[]
}
