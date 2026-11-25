import { useWorkshopEffects } from '../workshopEffects'
/**
 * useShadowOverlay — manages the shadow history scrubber and canvas overlay.
 *
 * Uses a time-axis model: the scrubber slider maps position to a timestamp,
 * then queries the server for the nearest real build at that time. Step buttons
 * move to the actual adjacent build (one save at a time). This handles repos
 * with hundreds of thousands of builds without sending the full version list.
 *
 * Shape creation is delegated to usePageColumn, which only creates shapes
 * for visible pages (plus prefetch) — avoiding the TLDraw hooks crash
 * that occurred when all pages were created at once.
 */

import { useState, useCallback, useRef, useEffect, useMemo } from 'react'
import type { TLShapeId, Editor } from 'tldraw'
import { useValue } from 'tldraw'
import { fetchShadowTimeBounds, fetchAdjacentShadowVersion, fetchShadowMeta, fetchSourceRevisions, versionAtTime } from '../historyStore'
import type { ShadowVersion, ShadowTimeBounds } from '../historyStore'
import type { ChangelogCommit } from '../overlays/SpaceTimeDots'
import type { SvgDocument } from '../svgDocumentLoader'
// @ts-ignore — vanilla JS module
import { getDeviceId, getHumanId, isDeviceReady } from '../fleet/fleet-data.mjs'
import { readIdentityEpoch } from '../fleet/identity-epoch.mjs'

// @ts-ignore — vanilla JS module
import { hasSourceMapping } from '../../shared/document-formats.mjs'
import { usePageColumn } from './usePageColumn'
import { deckAlignmentX, htmlAlignmentOffset } from '../htmlCompare'
import type { PageColumnOptions } from './usePageColumn'
import { PAGE_GAP, PDF_HEIGHT, PDF_WIDTH, TARGET_WIDTH } from '../layoutConstants'

const OLD_PAGE_GAP = 48
// A shadow DVI that is compiling finishes in seconds; one that cannot compile
// never does. Wait about a minute, then stop asking.
const ALIGN_RETRY_MS = 5000
const ALIGN_ATTEMPTS = 12
const PAGE_HEIGHT = PDF_HEIGHT * (TARGET_WIDTH / PDF_WIDTH)
const PAGE_STRIDE = PAGE_HEIGHT + PAGE_GAP
// SyncTeX y=0 is at the TeX reference point, 72pt from the top of the page (same as viewBox offset)
const SYNCTEX_VIEWBOX_OFFSET = 72
const SCALE_Y = PAGE_HEIGHT / PDF_HEIGHT

// Module-level cache so repeated scrubs don't re-fetch the same data
const _lookupCache = new Map<string, Record<string, { page: number; y: number }>>()

type LookupEntry = { page: number; y: number; content?: string }

async function fetchLookupLines(url: string): Promise<Record<string, LookupEntry> | null> {
  if (_lookupCache.has(url)) return _lookupCache.get(url)!
  try {
    const resp = await fetch(url)
    if (!resp.ok) return null
    const data = await resp.json()
    const lines = data.lines as Record<string, LookupEntry>
    _lookupCache.set(url, lines)
    return lines
  } catch { return null }
}

// Extract the first \label{...} from a LaTeX content string
function extractLabel(content: string | undefined): string | null {
  if (!content) return null
  const m = content.match(/\\label\{([^}]+)\}/)
  return m ? m[1] : null
}

// Build a label-name → entry map from a lookup record
function buildLabelMap(lines: Record<string, LookupEntry>): Map<string, LookupEntry> {
  const map = new Map<string, LookupEntry>()
  for (const entry of Object.values(lines)) {
    const label = extractLabel(entry.content)
    if (label) map.set(label, entry)
  }
  return map
}

/**
 * Where the compare column sits, given the current document's pages.
 *
 * Exported because the edit bridge lays its cards out from the same edge and
 * must not carry a second copy of this arithmetic: the two would drift and the
 * cards would sit through the column.
 */
/** A deck is one page whose source is the slides document. */
export function isDeckDocument(pages: SvgDocument['pages']): boolean {
  return pages.length === 1 && String(pages[0].src).includes('_tldaDeck=1')
}

/** The gap between a live deck and the old deck compared below it. */
export const DECK_COMPARE_GAP = 120

export function compareColumnX(pages: SvgDocument['pages']): number {
  if (pages.length === 0) return 0
  const firstPage = pages[0]
  return firstPage.bounds.x + firstPage.bounds.width + OLD_PAGE_GAP
}

export function useShadowOverlay(
  editorRef: React.MutableRefObject<Editor | null>,
  document: SvgDocument,
  projectName: string,
  _shapeIdSetRef: React.MutableRefObject<Set<TLShapeId>>,
  _shapeIdsArrayRef: React.MutableRefObject<TLShapeId[]>,
  _updateCameraBoundsRef: React.MutableRefObject<((bounds: any) => void) | null>,
  /**
   * Extra distance the compare column moves out. The edit bridge widens the
   * gap between the two documents and fills it; at 0 the column is exactly
   * where the ordinary side-by-side compare puts it.
   */
  columnXOffset = 0,
  /**
   * Changes when the editor becomes available. History opened from a URL
   * commits a version before the editor exists, and the alignment effects
   * read the editor, so they re-run on this.
   */
  editorMounted = 0,
  /**
   * The gap the edit bridge needs between a deck and the old deck below it. A
   * deck compares top to bottom, so the bridge opens vertical room, not the
   * horizontal room it opens for a page; 0 while the bridge is closed.
   */
  deckBridgeGapY = 0,
) {
  const workshopEffects = useWorkshopEffects()
  const [timeBounds, setTimeBounds] = useState<ShadowTimeBounds | null>(null)
  // activeVersion: null = showing current (no shadow column)
  const [activeVersion, setActiveVersion] = useState<ShadowVersion | null>(null)
  // committedVersion: debounced — column only updates after drag settles
  const [committedVersion, setCommittedVersion] = useState<ShadowVersion | null>(null)
  const [loading, setLoading] = useState(false)
  const [visible, setVisible] = useState(false)
  // Historical layout keyed by its owning project + version. Render exposes
  // it only when it belongs to the committed version — a new hash therefore
  // renders zero rows and no layout from its first render, not after an
  // effect reset. (An effect reset alone cannot fix the stale first render,
  // which already instantiated the column with the preceding counts.)
  // A failed layout is a visible error, never a substitution.
  const [shadowLayout, setShadowLayout] = useState<{
    projectName: string
    hash: string
    totalPages: number
    targets: { texBase: string; pages: number }[] | null
    error: string | null
  } | null>(null)
  const layoutForRender =
    shadowLayout &&
    committedVersion &&
    shadowLayout.projectName === projectName &&
    shadowLayout.hash === committedVersion.hash
      ? shadowLayout
      : null
  // No committed version: current-length rows (the column is hidden anyway).
  // Committed but unmeasured: zero rows until this version's meta arrives.
  const shadowTotalPages = layoutForRender?.totalPages ?? (committedVersion ? 0 : document.pages.length)
  const shadowTargets = layoutForRender?.targets ?? null
  const shadowLayoutError = layoutForRender?.error ?? null
  // Y offset for the shadow column — aligned to viewport center on scrub
  const [alignedYOffset, setShadowYOffset] = useState(0)
  const [placement, setPlacement] = useState<{ project: string; x: number; y: number | null } | null>(null)
  const manual = visible && placement?.project === projectName ? placement : null
  useEffect(() => { if (!visible) setPlacement(null) }, [visible])
  const rememberPlacement = useCallback((x: number, y: number) => {
    setPlacement({ project: projectName, x: x - columnXOffset, y })
  }, [projectName, columnXOffset])
  const [deckColumnX, setDeckColumnX] = useState<number | null>(null)
  const [alignmentError, setAlignmentError] = useState<string | null>(null)
  const isDeck = isDeckDocument(document.pages)
  // A deck's old column sits below the live deck, whose height changes as its
  // slides lay out. Follow the live shape's height rather than reading it once.
  const liveDeckHeight = useValue('shadow-live-deck-height', () => {
    const editor = editorRef.current
    if (!isDeck || !editor) return null
    const shape = editor.getShape(document.pages[0].shapeId as TLShapeId) as { props?: { h?: number } } | undefined
    return typeof shape?.props?.h === 'number' ? shape.props.h : null
  }, [isDeck, document.pages, editorMounted])
  // The bridge's room for cards, on top of the ordinary gap below a live deck.
  const deckBridgeExtraY = isDeck && deckBridgeGapY > DECK_COMPARE_GAP ? deckBridgeGapY - DECK_COMPARE_GAP : 0
  const deckYOffset = (liveDeckHeight ?? document.pages[0]?.bounds.height ?? 0) + DECK_COMPARE_GAP
  const shadowYOffset = (isDeck ? deckYOffset : manual?.y ?? alignedYOffset) + deckBridgeExtraY
  // Incrementing this re-runs the alignment effect without changing activeVersion
  const [alignCounter, setAlignCounter] = useState(0)
  // Changelog dots are absent until event history is available through the
  // subscription/search boundary instead of direct server-loop JSONL reads.
  const [changelog] = useState<{ commits: ChangelogCommit[]; totalPages: number }>({ commits: [], totalPages: 0 })
  // Ref so the alignment effect always reads the latest pages without re-triggering
  const documentRef = useRef(document)
  documentRef.current = document

  // An HTML document compares page against page: each root's old render
  // beside its current self. A deck uses its own rendered slide IDs.
  const htmlPages = useMemo(() => {
    const pages = document.pages
    if (!pages.length) return null
    const html = pages.every(p => /\.html?(?:[?#]|$)/i.test(String((p as any).src || '')))
    if (!html) return null
    const roots = pages
      .map(p => ({ root: String((p as any).source?.file || ''), shapeId: String(p.shapeId) }))
      .filter(p => p.root)
    return roots.length ? roots : null
  }, [document.pages])
  const htmlPagesRef = useRef(htmlPages)
  htmlPagesRef.current = htmlPages

  // Fetch time bounds on mount and after new builds
  const fetchBounds = useCallback(async () => {
    if (!workshopEffects) return null
    const bounds = await fetchShadowTimeBounds(projectName)
    setTimeBounds(bounds)
    return bounds
  }, [projectName, workshopEffects])

  useEffect(() => { fetchBounds() }, [fetchBounds])

  // The project's accepted source revisions, for comparing against a revision
  // older than the first build. Fetched when history is actually open, because
  // a closed scrubber has nothing to offer them to. A failure is carried as a
  // message rather than an empty list: a project with no earlier revisions and
  // a server that could not say are different answers, and the control says
  // which one it got.
  const [sourceRevisions, setSourceRevisions] = useState<ShadowVersion[] | null>(null)
  const [sourceRevisionsError, setSourceRevisionsError] = useState<string | null>(null)
  useEffect(() => {
    if (!visible || !workshopEffects) return
    let cancelled = false
    setSourceRevisionsError(null)
    fetchSourceRevisions(projectName).then(
      revisions => { if (!cancelled) setSourceRevisions(revisions) },
      error => {
        if (cancelled) return
        setSourceRevisions(null)
        setSourceRevisionsError(error instanceof Error ? error.message : String(error))
      },
    )
    return () => { cancelled = true }
  }, [visible, projectName, workshopEffects])

  // Startup cleanup: sweep orphan shadow shapes left over from previous sessions.
  // Runs 1.5s after mount to ensure Yjs has synced and the editor is available.
  useEffect(() => {
    const timer = setTimeout(() => {
      const editor = editorRef.current
      if (!editor) return
      const shapes = editor.getCurrentPageShapes()
      const present = new Set(shapes.map(s => s.id as string))
      const toDelete = shapes.filter(s => {
        const id = s.id as string
        if (id.startsWith('shape:shadow-col-handle-')) return true
        if (/^shape:col-\d+-shadow-/.test(id)) return true
        // Diff results left by an earlier session: a whole-document diff is
        // never left on (it is redrawn on demand), and a divider diff's results
        // go when their trigger stroke has gone.
        const trigger = String((s.meta as { diffTrigger?: unknown })?.diffTrigger || '')
        if (trigger.startsWith('whole-doc:')) return true
        return !!trigger && !present.has(trigger)
      })
      if (toDelete.length === 0) return
      for (const s of toDelete) {
        if (s.isLocked) editor.updateShape({ id: s.id, type: s.type, isLocked: false })
      }
      editor.deleteShapes(toDelete.map(s => s.id))
    }, 1500)
    return () => clearTimeout(timer)
  }, [])

  const columnX = useMemo(
    // A deck keeps its slide-by-slide x alignment while the bridge is open.
    () => isDeck ? (deckColumnX ?? document.pages[0].bounds.x) : (manual?.x ?? compareColumnX(document.pages)) + columnXOffset,
    [document.pages, columnXOffset, isDeck, deckColumnX, manual?.x],
  )

  // Fetch historical layout when committed version changes. Late responses
  // for a superseded version are ignored; the render gate above already
  // withholds stale measurements, so no reset is needed here.
  useEffect(() => {
    if (!committedVersion) return
    // An HTML document's column is its pages, not measured PDF rows.
    if (htmlPagesRef.current) {
      setShadowLayout({ projectName, hash: committedVersion.hash, totalPages: htmlPagesRef.current.length, targets: null, error: null })
      return
    }
    const projectNameAtFetch = projectName
    const hashAtFetch = committedVersion.hash
    let cancelled = false
    fetchShadowMeta(projectName, hashAtFetch).then(
      meta => {
        if (cancelled) return
        // pages:null (200) means nothing built yet: current-length rows let
        // the SVG cascade build the history on demand, as before. Targets
        // stay null, so rows use legacy filenames until measured.
        setShadowLayout({
          projectName: projectNameAtFetch,
          hash: hashAtFetch,
          totalPages: meta.pages ?? document.pages.length,
          targets: meta.targets ?? null,
          error: null,
        })
      },
      err => {
        if (cancelled) return
        setShadowLayout({
          projectName: projectNameAtFetch,
          hash: hashAtFetch,
          totalPages: 0,
          targets: null,
          error: err instanceof Error ? err.message : String(err),
        })
      },
    )
    return () => { cancelled = true }
  }, [committedVersion?.hash, projectName, document.pages.length])

  const shadowYOffsetRef = useRef(0)
  shadowYOffsetRef.current = shadowYOffset

  // HTML alignment: the matched word nearest the middle of the screen, on the
  // current page and on the old one, set level. Waits for both frames to load,
  // bounded like the SyncTeX retry.
  useEffect(() => {
    const pages = htmlPagesRef.current
    if (!committedVersion || !editorRef.current || !pages) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let attemptsLeft = ALIGN_ATTEMPTS * 5
    const editor = editorRef.current
    const hash7 = committedVersion.hash.slice(0, 7)
    setAlignmentError(null)
    if (isDeck) {
      setDeckColumnX(null)
    }
    const tryAlign = () => {
      if (cancelled) return
      const vp = editor.getViewportPageBounds()
      const centerY = vp.y + vp.h / 2
      // The page under the middle of the screen, or the first.
      let index = 0
      pages.forEach((p, i) => {
        const b = editor.getShapePageBounds(p.shapeId as TLShapeId)
        if (b && centerY >= b.y && centerY <= b.y + b.h) index = i
      })
      const oldShape = editor.getCurrentPageShapes().find(s => new RegExp(`^shape:col-\\d+-shadow-${hash7}-p${index + 1}$`).test(s.id as string))
      if (isDeck && oldShape) {
        try {
          const x = deckAlignmentX(editor, pages[0].shapeId, oldShape.id, vp.x + vp.w / 2)
          if (x !== null) { setDeckColumnX(x); return }
        } catch (error) {
          setAlignmentError(error instanceof Error ? error.message : String(error))
          return
        }
      }
      const offset = oldShape
        && !isDeck ? htmlAlignmentOffset(editor, pages[index].shapeId, oldShape.id as string, centerY, shadowYOffsetRef.current)
        : null
      if (offset !== null) {
        setShadowYOffset(prev => (Math.abs(prev - offset) < 0.5 ? prev : offset))
        return
      }
      if (attemptsLeft-- <= 0) return
      timer = setTimeout(tryAlign, 1000)
    }
    tryAlign()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [committedVersion?.hash, projectName, alignCounter, isDeck, editorMounted])

  // Align shadow column Y to viewport center using SyncTeX label matching.
  // 1. Find the source line nearest to the viewport center in the current doc's lookup.
  // 2. Find that same line in the shadow version's lookup.
  // 3. Set yOffset so the shadow line appears at the viewport center.
  // If the shadow lookup isn't ready yet (DVI compile in progress), retries.
  // alignCounter lets callers force a re-alignment without changing the version.
  //
  // SyncTeX alignment is a LaTeX fact, so a document that is not built by
  // LaTeX is not aligned and does not ask. Asking anyway is not harmless: the
  // lookup route answers by running `latexmk`, so a Markdown document sent
  // `note.md.tex` to the compiler every five seconds for as long as the
  // comparison stayed open -- measured from outside as console errors climbing
  // 117 to 129 in 78 seconds with nobody touching the page. Nothing visible
  // failed, which is why it went unreported. `hasSourceMapping` is the same
  // predicate the server gates the compile on, so the two cannot disagree
  // about which documents have one.
  useEffect(() => {
    if (!committedVersion || !editorRef.current) { setShadowYOffset(0); return }
    if (htmlPagesRef.current) return
    if (!hasSourceMapping({
      format: document.format,
      sourceFormat: document.source?.format,
      renderer: document.source?.renderer,
    })) {
      // Identity-preserving: nothing to reset on the common re-run, so no new
      // state and no cascading render.
      setShadowYOffset(prev => (prev === 0 ? prev : 0))
      return
    }
    let cancelled = false
    const editor = editorRef.current
    const hash7 = committedVersion.hash.slice(0, 7)
    const shadowLookupUrl = `/api/projects/${projectName}/history/shadow/${hash7}/lookup`

    let retryTimer: ReturnType<typeof setTimeout> | null = null
    // The retry is for a DVI still compiling, which finishes. A revision whose
    // source cannot compile never will, and before this it re-asked until the
    // view closed. Give up after a bounded wait and leave the columns
    // unaligned, which is what they already are while it waits.
    let attemptsLeft = ALIGN_ATTEMPTS

    const tryAlign = async () => {
      if (cancelled) return
      const vp = editor.getViewportPageBounds()
      const vpCenterY = vp.y + vp.h / 2

      const [currentLines, shadowLines] = await Promise.all([
        fetchLookupLines(`/docs/${projectName}/lookup.json`),
        fetchLookupLines(shadowLookupUrl),
      ])

      if (cancelled) return

      // A successful fetch with empty lines means ensure.mjs produced a broken
      // lookup — that's a server-side bug, not a "not ready yet" condition.
      if (shadowLines !== null && Object.keys(shadowLines).length === 0) {
        throw new Error(`[useShadowOverlay] shadow lookup for ${shadowLookupUrl} fetched successfully but has 0 entries — server-side ensure bug`)
      }

      const pages = documentRef.current.pages
      if (currentLines && shadowLines && pages.length > 0) {
        const currentLabels = buildLabelMap(currentLines)
        const shadowLabels = buildLabelMap(shadowLines)

        // Find nearest label in either direction that exists in BOTH lookups.
        // Labels are stable semantic identifiers across versions — much more reliable
        // than line-number keys which shift when content is added/removed.
        // We search bidirectionally so that if vpCenterY sits just above a label
        // (e.g., right at a section heading), we still use the nearby label below.
        let bestLabel: string | null = null
        let bestDist = Infinity
        for (const [label, entry] of currentLabels) {
          if (!shadowLabels.has(label)) continue  // must exist in both
          const pg = pages[entry.page - 1]
          if (!pg) continue
          const scaleY = pg.bounds.height / PDF_HEIGHT
          const canvasY = pg.bounds.y + (entry.y + SYNCTEX_VIEWBOX_OFFSET) * scaleY
          const dist = Math.abs(canvasY - vpCenterY)
          if (dist < bestDist) { bestDist = dist; bestLabel = label }
        }

        if (bestLabel && shadowLabels.has(bestLabel)) {
          const curEntry = currentLabels.get(bestLabel)!
          const se = shadowLabels.get(bestLabel)!
          // L_current: where this label actually appears in the current column.
          // Use L_current (not vpCenterY) so the shadow label maps to the SAME
          // canvas position — aligning all pages, not just the visible center.
          const curPg = pages[curEntry.page - 1]
          if (curPg) {
            const curScaleY = curPg.bounds.height / PDF_HEIGHT
            const L_current = curPg.bounds.y + (curEntry.y + SYNCTEX_VIEWBOX_OFFSET) * curScaleY
            const shadowLineY = (se.page - 1) * PAGE_STRIDE + (se.y + SYNCTEX_VIEWBOX_OFFSET) * SCALE_Y
            setShadowYOffset(L_current - shadowLineY)
            return
          }
        }

      }

      // Shadow lookup not ready — retry, bounded. Clear cache so we re-fetch.
      if (attemptsLeft <= 0) return
      attemptsLeft -= 1
      _lookupCache.delete(shadowLookupUrl)
      retryTimer = setTimeout(tryAlign, ALIGN_RETRY_MS)
    }

    tryAlign()
    return () => {
      cancelled = true
      if (retryTimer) clearTimeout(retryTimer)
    }
  }, [committedVersion?.hash, projectName, alignCounter, editorMounted, document.format, document.source?.format, document.source?.renderer])

  // Re-evaluate the gate below when login, register, or device-ready
  // lands: identity lives in module state that resolves after mount, and
  // the memo would otherwise stay pinned at its mount-time null (the
  // defect class identity-epoch documents for signal computeds).
  const identityEpoch = useValue('shadow-identity-epoch', () => readIdentityEpoch(), [])

  const columnOptions: PageColumnOptions | null = useMemo(() => {
    if (!committedVersion || !visible) return null
    if (!isDeviceReady()) return null
    const userId = getHumanId()
    const deviceId = getDeviceId()
    if (!userId || !deviceId) return null
	    return {
	      projectName,
	      source: { type: 'shadow' as const, projectName, ref: committedVersion.hash, shadowTargets: shadowTargets ?? undefined },
	      owner: { userId, deviceId },
	      columnX,
      totalPages: shadowTotalPages,
      onDragPosition: !isDeck && !htmlPages ? rememberPlacement : undefined,
      prefetch: 1,
      opacity: 0.9,
      yOffset: shadowYOffset,
      ...(htmlPages ? { htmlPages } : {}),
    }
  }, [committedVersion?.hash, visible, projectName, columnX, shadowTotalPages, shadowTargets, shadowYOffset, identityEpoch, htmlPages, isDeck, rememberPlacement])

  const column = usePageColumn(editorRef.current, columnOptions)
  const [returnPage, setReturnPage] = useState<{
    hash: string; project: string; target: string; page: number; finish: (id: TLShapeId | null) => void
  } | null>(null)
  const loadTargetPage = column?.loadTargetPage
  useEffect(() => {
    if (!returnPage) return
    if (!visible || committedVersion?.hash !== returnPage.hash || projectName !== returnPage.project) {
      setReturnPage(null)
      return
    }
    if (!layoutForRender) return
    let current = true
    const request = loadTargetPage && !layoutForRender.error
      ? loadTargetPage(returnPage.target, returnPage.page) : Promise.resolve(null)
    void request.then(id => {
      if (current) {
        returnPage.finish(id)
        setReturnPage(null)
      }
    })
    return () => { current = false }
  }, [returnPage, layoutForRender, loadTargetPage, visible, committedVersion?.hash, projectName])

  // Show the overlay — navigate to most recent historical build so slider is visible
  const show = useCallback(async () => {
    let bounds = timeBounds
    if (!bounds) bounds = await fetchBounds()
    if (!bounds) return
    setVisible(true)
    // Start at the newest build (one step back from "current")
    const version = await versionAtTime(projectName, bounds.newest.timestamp)
    if (version) {
      setActiveVersion(version)
      setCommittedVersion(version)
    }
  }, [timeBounds, fetchBounds, projectName])

  // Hide the overlay
  const hide = useCallback(() => {
    setVisible(false)
    setActiveVersion(null)
    setCommittedVersion(null)
  }, [])

  const toggle = useCallback(() => {
    if (visible) hide()
    else show()
  }, [visible, hide, show])

  // Scrub handler — stable ref so the window-exposed function always has live setters.
  // Debounces column creation to avoid destroy/create churn while dragging.
  const settersRef = useRef({ setVisible, setActiveVersion, setCommittedVersion, setLoading })
  settersRef.current = { setVisible, setActiveVersion, setCommittedVersion, setLoading }
  const scrubTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Handle scrub by timestamp: query server for nearest build, then update UI.
  const handleScrubTime = useCallback((timestamp: number) => {
    const s = settersRef.current
    if (scrubTimerRef.current) { clearTimeout(scrubTimerRef.current); scrubTimerRef.current = null }
    s.setVisible(true)
    s.setLoading(true)
    scrubTimerRef.current = setTimeout(async () => {
      scrubTimerRef.current = null
      const version = await versionAtTime(projectName, timestamp)
      if (version) {
        settersRef.current.setActiveVersion(version)
        settersRef.current.setCommittedVersion(version)
      }
      settersRef.current.setLoading(false)
    }, 200)
  }, [projectName])

  // Handle scrub by known version object (from VersionStamp clicks)
  const handleScrubVersion = useCallback((version: ShadowVersion | null, page?: {
    project: string; target: string; page: number; finish: (id: TLShapeId | null) => void
  }) => {
    if (page && page.project !== projectName) { page.finish(null); return }
    setReturnPage(version && page ? { ...page, hash: version.hash } : null)
    const s = settersRef.current
    if (scrubTimerRef.current) { clearTimeout(scrubTimerRef.current); scrubTimerRef.current = null }
    if (!version) {
      s.setVisible(false)
      s.setActiveVersion(null)
      s.setCommittedVersion(null)
    } else {
      s.setVisible(true)
      s.setActiveVersion(version)
      s.setCommittedVersion(version)
    }
  }, [projectName])

  const initialHistoryHandledRef = useRef(false)
  useEffect(() => {
    if (initialHistoryHandledRef.current) return
    const params = new URLSearchParams(window.location.search)
    const hash = params.get('history')
    const historyTime = params.get('historyTime')
    const timestamp = Number(historyTime)
    if (!hash || historyTime === null || !Number.isFinite(timestamp)) return
    initialHistoryHandledRef.current = true
    handleScrubVersion({ hash, timestamp })
  }, [handleScrubVersion])

  // Handle step: fetch adjacent build and jump to it
  const handleStep = useCallback(async (dir: 'older' | 'newer') => {
    const s = settersRef.current
    if (dir === 'newer' && !activeVersion) return  // already at current
    const hash = activeVersion?.hash ?? timeBounds?.newest?.hash
    if (!hash) return
    if (dir === 'newer' && hash === timeBounds?.newest?.hash) {
      // step to current
      s.setVisible(false)
      s.setActiveVersion(null)
      s.setCommittedVersion(null)
      return
    }
    s.setLoading(true)
    const adjacent = await fetchAdjacentShadowVersion(projectName, hash, dir)
    s.setLoading(false)
    if (adjacent) {
      s.setVisible(true)
      s.setActiveVersion(adjacent)
      s.setCommittedVersion(adjacent)
    }
  }, [activeVersion, timeBounds, projectName])

  // Re-run SyncTeX alignment on the current version without changing it.
  const realignShadow = useCallback(() => {
    setPlacement(prev => prev && { ...prev, y: null })
    setAlignCounter(c => c + 1)
  }, [])

  // Expose on window for VersionStamp.
  // __shadowScrubVersion: accepts ShadowVersion | null (null = back to current)
  ;(window as any).__shadowScrubVersion = handleScrubVersion
  // Legacy alias kept for compatibility
  ;(window as any).__shadowScrub = (idx: number) => {
    if (idx < 0) handleScrubVersion(null)
  }

  return {
    shadowTimeBounds: timeBounds,
    shadowActiveVersion: activeVersion,
    shadowLoading: loading,
    shadowVisible: visible,
    shadowColumnX: columnX,
    shadowYOffset,
    shadowLayoutError: shadowLayoutError ?? alignmentError,
    shadowChangelog: changelog,
    shadowSourceRevisions: sourceRevisions,
    shadowSourceRevisionsError: sourceRevisionsError,
    showShadowOverlay: show,
    hideShadowOverlay: hide,
    toggleShadowOverlay: toggle,
    handleShadowScrubTime: handleScrubTime,
    handleShadowStep: handleStep,
    handleShadowScrubVersion: handleScrubVersion,
    refreshShadowTimeBounds: fetchBounds,
    realignShadow,
  }
}
