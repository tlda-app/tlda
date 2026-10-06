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
import { useCallback, useEffect, useMemo, useState } from 'react'
import { loadHtmlTocStrict, type HtmlTocEntry } from './synctexLookup'
import { cacheProjectsForOffline, type OfflineProgress } from './airplaneMode'
import type { AirplaneState, BookContextValue, BookMember } from './BookContext'
import { fetchBookCollections, fetchManifest, type BookCollection, type DocConfig } from './pageSource'

export interface DerivedTocMember {
  name: string
  title: string
  item: string
  level: 'part' | 'chapter'
  linked: boolean
  // Mirrors the served member flag; absent reads as released.
  released?: boolean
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
  // Unreleased members never reach the rows — and are never fetched. Only
  // an explicit false drops; absent (a server from before the marking)
  // reads as released. Released-but-unlinked members stay as unbuilt rows:
  // the release filter must not hide taught chapters that do not open.
  const kept = members.filter(member => member.released !== false)
  const served = await Promise.all(
    kept.map(member => (member.linked ? loadHtmlTocStrict(member.name) : null)),
  )
  const rows: Record<string, unknown>[] = []
  kept.forEach((member, index) => {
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

/**
 * Ordered member names through the ordinary project map. A name with no
 * manifest entry resolves to nothing and is dropped — the legacy book path's
 * long-standing rule for stored members. Manifest-derived books never reach
 * it with unknown names: the server marks those unlinked and the container
 * shows them instead of resolving them.
 *
 * Moved here from App.tsx so the index open-path and the member-page
 * book-panel resolve members by the same rule.
 */
export function resolveBookMembers(names: string[], manifest: Record<string, DocConfig>): BookMember[] {
  return names
    .map(key => {
      const memberConfig = manifest[key]
      if (!memberConfig) return null
      return {
        key,
        name: memberConfig.name || key,
        format: memberConfig.format,
        renderedFormat: memberConfig.renderedFormat,
        pages: memberConfig.pages,
        basePath: memberConfig.basePath,
        ...((memberConfig as any).sessionAt && { sessionAt: (memberConfig as any).sessionAt }),
      }
    })
    .filter((m): m is BookMember => m !== null)
}

/**
 * The book a standalone member page belongs to, as the TOC panel's context —
 * or null when the project is no member of any served collection.
 *
 * This is the member half of the index's open-book path: same collection
 * fetch, same member resolution, but navigation instead of tab switches,
 * because a member page is one document, not the tabbed viewer. The context
 * is scoped to the TOC surface only (see MemberBookToc): notes, doc-views and
 * the canvas never see it, so their book branches keep meaning "inside the
 * viewer" exactly as before.
 *
 * A member of several collections reads the primary one; without a primary it
 * reads the first by owner name. Deterministic either way.
 */
export function useMemberBook(projectName: string | undefined): BookContextValue | null {
  const [collections, setCollections] = useState<BookCollection[] | null>(null)
  const [manifest, setManifest] = useState<Record<string, DocConfig> | null>(null)
  const [airplaneState, setAirplaneState] = useState<AirplaneState>('off')
  const [airplaneProgress, setAirplaneProgress] = useState<OfflineProgress>({ complete: 0, total: 0 })
  const [airplaneError, setAirplaneError] = useState('')

  useEffect(() => {
    if (!projectName) return
    let cancelled = false
    Promise.all([fetchBookCollections(), fetchManifest()])
      .then(([bookData, manifestData]) => {
        if (cancelled) return
        setCollections(bookData.collections)
        setManifest(manifestData)
      })
      .catch(() => {
        // No book is readable: the panel keeps its standalone TOC. A failure
        // here must never take the working single-document TOC with it.
        if (!cancelled) {
          setCollections([])
          setManifest({})
        }
      })
    return () => { cancelled = true }
  }, [projectName])

  const resolved = useMemo(() => {
    if (!projectName || !collections || !manifest) return null
    const mine = collections
      .filter(collection => collection.members.some(member => member.state === 'linked' && member.name === projectName))
      .sort((a, b) =>
        Number(b.primary ?? false) - Number(a.primary ?? false) || a.owner.localeCompare(b.owner),
      )
    if (mine.length === 0) return null
    const collection = mine[0]
    const members = resolveBookMembers(
      collection.members.filter(member => member.state === 'linked').map(member => member.name),
      manifest,
    )
    const activeIndex = members.findIndex(member => member.key === projectName)
    // Linked by the server but missing from this manifest load: stale load,
    // not a book to show. A reload heals it.
    if (activeIndex === -1) return null
    return { collection, members, activeIndex }
  }, [projectName, collections, manifest])

  const openMember = useCallback((key: string) => {
    if (key === projectName) return
    const url = new URL(window.location.href)
    url.searchParams.set('project', key)
    // Per-document position does not transfer across documents; identity and
    // every other param stay exactly as they are.
    url.searchParams.delete('history')
    url.searchParams.delete('historyTime')
    url.searchParams.delete('page')
    url.hash = ''
    window.location.assign(url.toString())
  }, [projectName])

  const switchTo = useCallback((index: number) => {
    const key = resolved?.members[index]?.key
    if (key) openMember(key)
  }, [resolved, openMember])

  // Chapter granularity: a full navigation cannot carry the row's anchor or
  // deck variant the way an in-place viewer switch does, so the row reaches
  // the chapter and the chapter opens by its own addressing.
  const navigateCrossMember = useCallback((targetFile: string) => {
    openMember(targetFile)
  }, [openMember])

  const toggleAirplaneMode = useCallback(() => {
    if (!resolved || airplaneState === 'loading') return
    if (airplaneState === 'ready') {
      setAirplaneState('off')
      return
    }
    setAirplaneState('loading')
    setAirplaneError('')
    void cacheProjectsForOffline(resolved.members.map(member => ({
      projectName: member.key,
      basePath: member.basePath,
      format: member.renderedFormat || member.format,
      pages: member.pages,
    })), setAirplaneProgress)
      .then(() => setAirplaneState('ready'))
      .catch(error => {
        setAirplaneError(error instanceof Error ? error.message : String(error))
        setAirplaneState('error')
      })
  }, [resolved, airplaneState])

  return useMemo<BookContextValue | null>(() => {
    if (!resolved) return null
    return {
      bookName: resolved.collection.owner,
      members: resolved.members,
      activeIndex: resolved.activeIndex,
      switchTo,
      airplaneState,
      airplaneProgress,
      airplaneError,
      toggleAirplaneMode,
      derived: true,
      collection: resolved.collection.members.map(member => ({
        name: member.name,
        title: member.title,
        item: member.item,
        level: member.level,
        linked: member.state === 'linked',
        released: member.released,
      })),
      manifestRev: resolved.collection.manifestRev,
      navigateCrossMember,
    }
  }, [resolved, switchTo, airplaneState, airplaneProgress, airplaneError, toggleAirplaneMode, navigateCrossMember])
}
