import { useWorkshopEffects } from '../workshopEffects'
import { DownloadIcon } from '../DownloadIcon'
import { type ReactNode, useState, useEffect, useRef, useCallback, useMemo, useContext, useSyncExternalStore, type PointerEvent as ReactPointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { useBook } from '../BookContext'
import { useEditor, useValue } from 'tldraw'
import type { TLShapeId, TLViewportId } from 'tldraw'
import { CanvasClipPanel, type ClipBounds } from '../CanvasClipPanel'
import { getHtmlHeadingY } from '../shapes/HtmlPageShape'
import { nearestMarkedLine } from '../htmlSourceAnchors'
import { frameFromHudPresence } from '../wm/fleet-interaction-frame'
import { getHudEditor } from '../wm/editor-host-bridge'
import { FLEET_HUD_VIEWPORT_ID } from '../wm/fleet-hud-layer'
import { loadLookup, clearLookupCache, loadHtmlToc, loadPageInfo, type LookupEntry, type HtmlTocEntry } from '../synctexLookup'
import { orderedBookOutline } from '../classroom/publishedBookOrder'
import { deckNavIndex, enrichTocWithPageInfo } from '../routedAppPageNumber'
import { homeworkKeyForTocRow } from '../homeworkTocKey'
import { pdfToCanvas } from '../synctexAnchor'
import { ProjectContext, PanelContext } from '../PanelContext'
import { presentationPath } from '../presentationRoute'
import { PAGES_FROM, STORE_HTTP } from '../activeConfig'
import { documentBase, fetchDocConfig } from '../pageSource'
import { getHtmlHeadingOutline, subscribeHtmlHeadingOutline } from '../htmlHeadingOutline'
import { onReloadSignal, onBuildQueueSignal } from '../useYjsSync'
import { rowState, markForRow, NO_BUILD, type PageCurrency, type TocBuildState, type TocTimingRow } from './tocRowState'
import { appendToken } from '../authToken'
import { getVimMode, toggleVimMode, subscribeVimMode } from '../vimMode'
import {
  type ThemeFamily, type ColorScheme,
  getStoredFamily, setStoredFamily, getStoredScheme, setStoredScheme,
  applyThemeClass,
} from '../hooks/useFleetTheme'
import { getCameraLinked, toggleCameraLinked, subscribeCameraLinked } from '../cameraLink'
import { getPlaceStackDepth, subscribePlaceStack, goBackPlace, goForwardPlace, recordPlaceDeparture } from '../placeStack'
import {
  getLiveSession, subscribeLiveSession, toggleLiveSession, toggleMute, toggleCamera,
  probeLiveSessionConfig,
} from '../livekit/liveSession'
import { voiceControlStrings } from './tocVoiceState'
import { FLEET_TOOL_DIMS, placeFleetShapeAtScreenPoint } from '../shapes/fleet-utils'
import { getPref, setPref, subscribePref } from '../preferences'
import { deckWritingShapeId, isDeckWritingShape } from '../loaders/deckWriting'
import { navigateToPage, navigateToAnchor, parseHeadings, renderTocTitle, stripTex, type TocLevel, type TocEntry } from './helpers'
import { loadMultiTargetTocHeadings } from './multiTargetToc'
import { computeRealLevelFolded } from './tocFoldPolicy'
import { documentInView, foreignDocumentUnderCentre } from './tocDocumentInView'
import {
  computeSourceDocumentAccounting,
  parseExternalCardTarget,
  recognizeExplicitSourcePages,
  type SourcePageAccountingSummary,
  type SourceSectionAccountingState,
} from './tocSourceGraph'
import { hasSourceMapping } from '../../shared/document-formats.mjs'


/**
 * Whether a row is what the class site is serving. Green agrees, yellow is
 * written and not out there, red is declared and nowhere, and `alarm` is the
 * class site holding a page this build cannot produce — not a further stage of
 * publishing, so not a shade on the light. `unknown` is a row that could not be
 * compared, and it is the one that must never look like an answer.
 */
/**
 * How far along a row is. Skip's three: "red: here only; yellow: preview;
 * green: published". `null` is a row whose stage nobody could determine, and it
 * carries an error instead — it is not a fourth stage.
 */
type TocStage = 'here-only' | 'preview' | 'published' | null
/**
 * The stage, whether something errored, and the server's own sentence.
 *
 * TWO AXES, because an error can happen at any stage: a page the class site
 * serves that this build cannot produce is published AND broken, and a row
 * nobody could compare has no stage at all and is only broken. One value
 * cannot say both, which is why this is not a single mark any more.
 *
 * The sentence is carried rather than re-derived here: the comparison is the
 * only thing that looked, and a label written on this side would be a second
 * opinion that drifts from it.
 */
type TocMarkRow = TocTimingRow & { error: string | null }
/**
 * Keyed by page where there is one, and by source where there is not.
 *
 * A declared document whose render failed produces no page, so a row keyed only
 * to a page number vanishes exactly when something has gone wrong with it —
 * which is the one time it most needs to be there.
 */
type TocMarks = { byPage: ReadonlyMap<number, TocMarkRow>; bySource: ReadonlyMap<string, TocMarkRow> }
const EMPTY_MARKS: TocMarks = { byPage: new Map<number, TocMarkRow>(), bySource: new Map<string, TocMarkRow>() }

const EMPTY_PAGE_FILES: readonly string[] = []

export function TocTab({ query = '', rowAddition, singlePageOutline = false, pageFilesOverride, onOpenPublishedPage }: { query?: string; rowAddition?: (key: string | undefined, row?: { targetFile?: string; level: string }) => ReactNode; singlePageOutline?: boolean; pageFilesOverride?: readonly string[]; onOpenPublishedPage?: (file: string, anchor?: string) => void }) {
  const workshopEffects = useWorkshopEffects()
  const editor = useEditor()
  const doc = useContext(ProjectContext)
  const tocProjectName = doc?.projectName
  const ctx = useContext(PanelContext)
  const [headings, setHeadings] = useState<TocEntry[]>([])
  // `canvasPage` is the row's document among the canvas's pages, where that
  // numbering differs from the build's (a deck project's canvas does not lay
  // out a solutions page).
  const [htmlToc, setHtmlToc] = useState<Array<HtmlTocEntry & { canvasPage?: number }> | null>(null)
  const [outlineVersion, setOutlineVersion] = useState(0)
  const [collapsed, setCollapsed] = useState<Set<number> | null>(null)
  const published = !!onOpenPublishedPage
  const bookFiles = published ? pageFilesOverride : undefined
  const [neighbors, setNeighbors] = useState({ before: 1, after: 1 })
  const [reloadCount, setReloadCount] = useState(0)
  const [tocLoaded, setTocLoaded] = useState(false)
  const compactControls = useSyncExternalStore(subscribePref, () => getPref('toc-controls-compact'))
  const [pdfBusy, setPdfBusy] = useState('')
  const [pdfError, setPdfError] = useState('')

  const book = useBook()

  // Re-fetch TOC when reload signal arrives (partial or full — lookup.json is always regenerated)
  useEffect(() => {
    return onReloadSignal((_signal) => {
      if (doc) {
        clearLookupCache(doc.projectName)
        setReloadCount(c => c + 1)
      }
    })
  }, [doc])

  // The document under the viewport that is not one of the project's own
  // pages (see foreignDocumentUnderCentre), and its outline's version.
  const foreignShapeIdRef = useRef<string | null>(null)
  const [foreignOutlineVersion, setForeignOutlineVersion] = useState(0)
  useEffect(() => subscribeHtmlHeadingOutline(shapeId => {
    if (shapeId === doc?.pages[0]?.shapeId) setOutlineVersion(version => version + 1)
    if (shapeId === foreignShapeIdRef.current) setForeignOutlineVersion(version => version + 1)
  }), [doc?.pages])

  // The documents on offer as a PDF, and there is one only when this is a LaTeX
  // render: `hasSourceMapping` is the same predicate the server gates the
  // compile on, so the control cannot appear for a document the server would
  // refuse. A project's documents are its targets — the same place the offline
  // cache and the page URLs read them from — so a project with none has nothing
  // addressable to download, which is also why the page route refuses it.
  //
  // Not shown while reading a book: a book's chapters are its members, not
  // targets of one LaTeX build, and this control is about the document in front
  // of you.
  const pdfDocuments = useMemo(() => {
    if (book || !doc || !hasSourceMapping(doc)) return []
    const targets = doc.targets ?? []
    if (targets.length === 0) return []
    return targets.map(target => ({
      texBase: target.name,
      // One document needs no disambiguating: it is the thing you are reading.
      label: targets.length > 1 ? `PDF: ${target.title || target.name}` : 'Download PDF',
    }))
  }, [book, doc])

  const downloadPdf = useCallback(async (projectName: string, texBase: string) => {
    setPdfBusy(texBase)
    setPdfError('')
    try {
      // Fetched rather than linked so that a failure is reported in the panel.
      // A plain download link navigates on error and drops the reader on the
      // server's JSON, and the compile can fail for the ordinary reason that
      // the document does not compile.
      const response = await fetch(appendToken(`/docs/${encodeURIComponent(projectName)}/${encodeURIComponent(texBase)}.pdf`))
      if (!response.ok) {
        const detail = await response.json().then(body => body?.detail || body?.error).catch(() => null)
        throw new Error(detail || `${response.status} ${response.statusText}`)
      }
      const blob = await response.blob()
      const url = URL.createObjectURL(blob)
      const link = window.document.createElement('a')
      link.href = url
      link.download = `${texBase}.pdf`
      window.document.body.appendChild(link)
      link.click()
      link.remove()
      // Revoked on the next frame: Safari abandons the download if the object
      // URL disappears in the same task as the click.
      requestAnimationFrame(() => URL.revokeObjectURL(url))
    } catch (error) {
      setPdfError(error instanceof Error ? error.message : String(error))
    } finally {
      setPdfBusy('')
    }
  }, [])

  // Resolve document page rows through the project's ordered pageFiles.
  // Carries the project it was fetched for, so a list is never read against a
  // different project than it came from. That matters more here than it looks:
  // a row resolved against the wrong project's `pageFiles` does not fail, it
  // names some other document.
  const [fetchedPageFiles, setFetchedPageFiles] = useState<{ project: string; files: readonly string[] } | null>(null)
  useEffect(() => {
    if (!tocProjectName || pageFilesOverride) return
    let cancelled = false
    const project = tocProjectName
    fetch(`${STORE_HTTP}/api/projects/${encodeURIComponent(project)}`)
      .then(response => response.ok ? response.json() : null)
      .then((record: { pageFiles?: string[] } | null) => {
        if (!cancelled) setFetchedPageFiles({ project, files: record?.pageFiles ?? EMPTY_PAGE_FILES })
      })
      .catch(() => { if (!cancelled) setFetchedPageFiles({ project, files: EMPTY_PAGE_FILES }) })
    return () => { cancelled = true }
  }, [tocProjectName, pageFilesOverride])
  const pageFiles = pageFilesOverride ?? (fetchedPageFiles && fetchedPageFiles.project === tocProjectName
    ? fetchedPageFiles.files
    : EMPTY_PAGE_FILES)

  // Whether each page is what the class site is serving. The server asks both
  // surfaces and compares their text; nothing here knows how publishing works,
  // which is the point — a mark computed from a release record reports on the
  // process rather than on the pages, and a record claiming success is what put
  // stale solutions in front of a class.
  //
  // Carries the project it was fetched for, like `pageFiles` above and for the
  // same reason: marks read against another project's pages do not fail, they
  // colour the wrong rows.
  const markProjectsKey = tocProjectName ?? ''
  const [marksByProject, setMarksByProject] = useState<{ key: string; byProject: Record<string, { marks: TocMarks; build: TocBuildState }> }>({ key: '', byProject: {} })
  // A build starting, ending, or failing is the moment these answers change, and
  // it is the moment he is watching them. The reload signal alone arrives only
  // after a build, so the rows would go from current to current and never show
  // the run in between.
  const [buildTick, setBuildTick] = useState(0)
  useEffect(() => onBuildQueueSignal(() => setBuildTick(tick => tick + 1)), [])
  useEffect(() => {
    // Drop marks from a previously mounted document while this one loads.
    setMarksByProject(prev => (prev.key === markProjectsKey ? prev : { key: markProjectsKey, byProject: {} }))
    const wanted = workshopEffects && tocProjectName ? [tocProjectName] : []
    let cancelled = false
    const controller = new AbortController()
    for (const project of wanted) {
      fetch(`${STORE_HTTP}/api/projects/${encodeURIComponent(project)}/toc-marks`, { signal: controller.signal })
        .then(response => response.ok ? response.json() : null)
        .then((body: { marks?: Array<{ page: number | null; source: string | null; stage: TocStage; error: string | null; why: string; currency?: PageCurrency | null; sourceEditedAt?: number | null; renderedAt?: number | null; behindMs?: number | null; flipMs?: number | null }>; build?: TocBuildState } | null) => {
          if (cancelled) return
          const rows = body?.marks ?? []
          const mark = (row: typeof rows[number]): TocMarkRow => ({
            stage: row.stage,
            error: row.error,
            why: row.why,
            currency: row.currency ?? null,
            sourceEditedAt: row.sourceEditedAt ?? null,
            renderedAt: row.renderedAt ?? null,
            behindMs: row.behindMs ?? null,
            flipMs: row.flipMs ?? null,
          })
          const entry = {
            marks: {
              byPage: new Map(rows.filter(row => row.page != null).map(row => [row.page as number, mark(row)])),
              bySource: new Map(rows.filter(row => row.source).map(row => [row.source as string, mark(row)])),
            },
            build: body?.build ?? NO_BUILD,
          }
          setMarksByProject(prev => prev.key !== markProjectsKey ? prev : { key: prev.key, byProject: { ...prev.byProject, [project]: entry } })
        })
        // An unreachable comparison leaves every bullet unmarked, which is what
        // "we don't know" looks like. It must never look like an answer.
        .catch(() => { if (!cancelled) setMarksByProject(prev => prev.key !== markProjectsKey ? prev : { key: prev.key, byProject: { ...prev.byProject, [project]: { marks: EMPTY_MARKS, build: NO_BUILD } } }) })
    }
    return () => { cancelled = true; controller.abort() }
  }, [markProjectsKey, reloadCount, buildTick, tocProjectName, workshopEffects])
  const entryForRow = (_h: { targetFile?: string }) => tocProjectName ? marksByProject.byProject[tocProjectName] : undefined

  useEffect(() => {
    if (!doc) return
    let cancelled = false
    setTocLoaded(false)
    setHeadings([])
    setHtmlToc(null)
    setCollapsed(null)
    void (async () => {
      try {
        // A deck's TOC is its ordinary rendered heading outline. Slide-number
        // rows and presenter state are navigation chrome, not document
        // structure, and do not belong in this panel.
        //
        // A deck's build removes `toc.json` on purpose
        // (server/lib/build-quarto-project.mjs), while an older deck still has
        // the one it was built with. The project says which: asking for a file
        // that is not there logs a 404 in the console on every deck load.
        if (doc.format === 'slides') {
          const config = await fetchDocConfig(doc.projectName)
          if (cancelled || config?.tocAvailable === false) return
          const toc = await loadHtmlToc(doc.projectName)
          if (!cancelled && toc) {
            const pages = await loadPageInfo(doc.projectName)
            const enriched = pages ? enrichTocWithPageInfo(toc, pages) : toc
            // A row's `page` numbers the build's pages; the canvas numbers only
            // the documents it lays out. Each row is placed on the canvas by
            // its file, and a document the canvas does not lay out has no rows.
            const onCanvas = pages
              ? enriched.flatMap(row => {
                  const file = pages[(row.page ?? 1) - 1]?.file
                  const index = doc.pages.findIndex(page => page.file === file)
                  return index < 0 ? [] : [{ ...row, canvasPage: index + 1 }]
                })
              : enriched
            if (!cancelled) {
              setHtmlToc(onCanvas)
              setCollapsed(computeRealLevelFolded(onCanvas))
            }
          }
          return
        }

        if (doc.projectPageNumber || (singlePageOutline && doc.format === 'html' && doc.pages.length === 1)) {
          const outline = getHtmlHeadingOutline(doc.pages[0]?.shapeId)
          if (outline) {
            const levels = ['chapter', 'chapter', 'section', 'subsection', 'subsubsection'] as const
            const local = outline.map(entry => ({
              title: entry.title,
              level: levels[Math.max(1, Math.min(entry.level, 4))],
              page: 1,
              anchor: entry.id,
            }))
            setHtmlToc(local)
            setCollapsed(computeRealLevelFolded(local))
            return
          }
          // The current iframe supplies this outline. Until it reports one,
          // wait for outlineVersion rather than probing unrelated project assets.
          //
          // A deck page is the exception: the outline is posted by
          // BRIDGE_SCRIPT, and a reveal page is served SLIDES_BRIDGE_SCRIPT
          // instead, which carries no reporter at all. Waiting for a message
          // that is never sent left the panel reading "No headings found" over
          // a deck whose headings were sitting in the project's own toc.json
          // (measured on the published class site: 18 entries for the routed
          // deck's page). So a deck falls through to that file below, where
          // the projectPageNumber filter scopes it to this one page.
          if (doc.pages[0]?.variant !== 'slides') return
        }

        const targets = doc.targets
        if (targets && targets.length > 1) {
          const merged = await loadMultiTargetTocHeadings(
            targets,
            async (target) => {
              const resp = await fetch(appendToken(`${documentBase(doc.projectName)}${target.name}-lookup.json`)).catch(() => null)
              if (!resp?.ok) return null
              return resp.json()
            },
            (lines, meta) => parseHeadings(lines, meta, { skipAppendixDivider: true }),
          )
          if (cancelled) return
          setHeadings(merged)
          setCollapsed(computeRealLevelFolded(merged))
          return
        }

        const data = hasSourceMapping(doc) ? await loadLookup(doc.projectName) : null
        if (cancelled) return
        if (data) {
          const parsed = parseHeadings(data.lines, data.meta)
          setHeadings(parsed)
          setCollapsed(computeRealLevelFolded(parsed))
          return
        }
        const toc = await loadHtmlToc(doc.projectName)
        if (!cancelled && toc) {
          // The served `toc.json` can predate the `chapterRoot`/`deckOf` fields
          // while the same surface's `page-info.json` already carries the
          // pairing (`map`, `variant: 'slides'`). Derive the pairing from the
          // build's own statement so the deck chips do not depend on a
          // regenerated ToC. Order, titles, and pages are untouched.
          const pages = await loadPageInfo(doc.projectName)
          const projectEnriched = pages ? enrichTocWithPageInfo(toc, pages) : toc
          const enriched = doc.projectPageNumber
            ? projectEnriched
                .filter(entry => entry.page === doc.projectPageNumber)
                .map(entry => ({ ...entry, page: 1 }))
            : projectEnriched
          if (!cancelled) {
            const outline = bookFiles ? orderedBookOutline(enriched, pages ?? [], bookFiles) : enriched
            setHtmlToc(outline)
            setCollapsed(published ? null : computeRealLevelFolded(outline))
          }
        }
      } catch (error) {
        console.warn('[toc] load failed:', error instanceof Error ? error.message : String(error))
      } finally {
        if (!cancelled) setTocLoaded(true)
      }
    })()
    return () => { cancelled = true }
  }, [doc?.projectName, doc?.format, doc?.targets, doc?.projectPageNumber, doc?.pages, outlineVersion, reloadCount, published, bookFiles])

  const handleNav = useCallback((entry: LookupEntry) => {
    if (!doc) return
    const pos = pdfToCanvas(entry.page, entry.x, entry.y, doc.pages)
    if (!pos) return
    // Preserve horizontal position — only move vertically
    const vp = editor.getViewportPageBounds()
    editor.centerOnPoint({ x: vp.x + vp.w / 2, y: pos.y }, { animation: { duration: 300 } })
  }, [editor, doc])

  const handleCenterEntry = useCallback((entry: LookupEntry) => {
    if (!doc) return
    const pos = pdfToCanvas(entry.page, entry.x, entry.y, doc.pages)
    if (!pos) return
    const page = doc.pages[entry.page - 1]
    const pageCenterX = page ? page.bounds.x + page.bounds.width / 2 : pos.x
    editor.centerOnPoint({ x: pageCenterX, y: pos.y }, { animation: { duration: 300 } })
  }, [editor, doc])

  const handleHtmlNav = useCallback((pageNum: number, anchor?: string, targetFile?: string, variant?: 'slides') => {
    if (!doc) return
    if (onOpenPublishedPage) {
      const file = pageFilesOverride?.[pageNum - 1]
      if (file) onOpenPublishedPage(file, anchor)
      return
    }
    if (targetFile) {
      window.postMessage({ type: 'tlda-navigate', targetFile, anchor: anchor || null, variant, shapeId: null }, '*')
      return
    }
    if (variant === 'slides') {
      const location = doc.pages[pageNum - 1]?.presentationLocation
      if (location) {
        window.location.assign(presentationPath('app', doc.projectName, location, PAGES_FROM === 'files' ? 'files' : 'docs', documentBase(doc.projectName)))
        return
      }
    }
    recordPlaceDeparture(editor)
    if (anchor) {
      navigateToAnchor(editor, doc, pageNum, anchor)
    } else {
      navigateToPage(editor, doc, pageNum)
    }
  }, [editor, doc, pageFilesOverride, onOpenPublishedPage])

  const toggleSection = useCallback((idx: number) => {
    setCollapsed(prev => {
      const next = new Set(prev ?? [])
      if (next.has(idx)) next.delete(idx)
      else next.add(idx)
      return next
    })
  }, [])

  const activateDeckSlide = useCallback((slideIndex: number, slideId?: string) => {
    if (!doc) return
    const deckPage = doc.pages[0]
    if (deckPage && doc.pages.length > 1) {
      const vp = editor.getViewportPageBounds()
      if (vp.center.x > deckPage.bounds.x + deckPage.bounds.width + 5000) {
        navigateToPage(editor, doc, 1)
      }
    }
    window.postMessage({ type: 'tlda-slide-activate', projectName: doc.projectName, index: slideIndex, slideId }, '*')
  }, [editor, doc])

  // Use HTML TOC if no TeX headings
  const tocItems = htmlToc || null
  const useHtml = headings.length === 0 && tocItems !== null

  // Unified render for both TeX and HTML TOC entries
  type TocItem = { level: TocLevel; title: string; nav: () => void; center: () => void; targetFile?: string; page?: number; canvasPage?: number; line?: number; source?: string; unbuilt?: boolean; anchor?: string; variant?: 'slides'; chapterRoot?: string; deckOf?: string }
  let items: TocItem[] = useHtml
    ? tocItems!.map((h, index) => {
        const canvasPage = h.canvasPage ?? h.page
        const isPrimaryDeckRow = doc?.format === 'slides' && (canvasPage ?? 1) === 1
        return {
          level: h.level,
          title: h.title,
          nav: () => isPrimaryDeckRow
            ? activateDeckSlide(index, h.anchor)
            : handleHtmlNav(canvasPage, h.anchor, h.targetFile, h.variant),
          center: () => isPrimaryDeckRow
            ? activateDeckSlide(index, h.anchor)
            : handleHtmlNav(canvasPage, h.anchor, h.targetFile, h.variant),
          targetFile: h.targetFile,
          page: h.page,
          canvasPage,
          line: h.line,
          // Carried so a row with no page can still find its mark. A declared
          // document whose render failed has no page to be keyed by, and that is
          // exactly when it most needs a mark.
          source: (h as { source?: string }).source,
          unbuilt: (h as { unbuilt?: boolean }).unbuilt,
          anchor: h.anchor,
          variant: h.variant,
          chapterRoot: h.chapterRoot,
          deckOf: h.deckOf,
        }
      })
    : headings.map(h => ({
        level: h.level,
        title: renderTocTitle(h.title),
        line: h.line,
        nav: () => handleNav(h.entry),
        center: () => handleCenterEntry(h.entry),
      }))

  const normalizedQuery = stripTex(query).trim().toLowerCase()
  if (normalizedQuery) {
    items = items.filter(item => stripTex(item.title).toLowerCase().includes(normalizedQuery))
  }

  // A document opened on the canvas beside the project's own pages (a note
  // or chapter brought in from the Projects list or an app link) is a document
  // of the project too: while it is under the viewport the outline is its own
  // headings, never the deck's. Over a gap the last one holds, as below; the
  // centre over one of the project's pages hands the outline back to them.
  const ownPageShapeIds = useMemo(() => new Set((doc?.pages ?? []).flatMap(page => page.shapeId
    ? [String(page.shapeId), deckWritingShapeId(String(page.shapeId))]
    : [])), [doc?.pages])
  const placeUnderCentre = useValue('toc-foreign-document-in-view', () => {
    const centre = editor.getViewportPageBounds().center
    const shapes = editor.getCurrentPageShapes().flatMap(shape => {
      const type = shape.type as string
      if (type !== 'html-page' && type !== 'svg-page') return []
      const b = editor.getShapePageBounds(shape.id)
      if (!b) return []
      return [{
        id: String(shape.id), type,
        url: String((shape.props as { url?: unknown }).url || ''),
        bounds: { minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY },
        deckWriting: isDeckWritingShape(shape),
      }]
    })
    const foreign = foreignDocumentUnderCentre(centre, shapes, ownPageShapeIds)
    if (foreign) return `foreign:${foreign}`
    const overOwn = shapes.some(shape => (ownPageShapeIds.has(shape.id) || shape.deckWriting || shape.url.includes('_tldaDeck=1'))
      && centre.x >= shape.bounds.minX && centre.x <= shape.bounds.maxX && centre.y >= shape.bounds.minY && centre.y <= shape.bounds.maxY)
    return overOwn ? 'own' : 'gap'
  }, [editor, ownPageShapeIds])
  const [heldForeign, setHeldForeign] = useState<string | null>(null)
  const foreignShapeId = placeUnderCentre.startsWith('foreign:')
    ? placeUnderCentre.slice('foreign:'.length)
    : placeUnderCentre === 'gap' && heldForeign && editor.getShape(heldForeign as TLShapeId) ? heldForeign : null
  foreignShapeIdRef.current = foreignShapeId
  useEffect(() => { if (foreignShapeId !== heldForeign) setHeldForeign(foreignShapeId) }, [foreignShapeId, heldForeign])
  const foreignOutline = useMemo(
    () => (foreignShapeId ? getHtmlHeadingOutline(foreignShapeId) ?? [] : null),
    [foreignShapeId, foreignOutlineVersion],
  )
  if (foreignShapeId && foreignOutline) {
    const shape = editor.getShape(foreignShapeId as TLShapeId)
    const navDoc = { pages: [{ shapeId: foreignShapeId, tldrawPageId: shape?.parentId }] } as unknown as Parameters<typeof navigateToAnchor>[1]
    const levels = ['chapter', 'chapter', 'section', 'subsection', 'subsubsection'] as const
    const go = (anchor: string) => { recordPlaceDeparture(editor); navigateToAnchor(editor, navDoc, 1, anchor) }
    items = foreignOutline.map(entry => ({
      level: levels[Math.max(1, Math.min(entry.level, 4))],
      title: entry.title,
      anchor: entry.id,
      nav: () => go(entry.id),
      center: () => go(entry.id),
    }))
    if (normalizedQuery) items = items.filter(item => stripTex(item.title).toLowerCase().includes(normalizedQuery))
  }

  // In a project holding a deck and other documents, the outline is the one
  // for the document in view: the canvas page whose shape spans the
  // viewport's centre (for the deck, its strip or its Writing arrangement).
  // Between documents the canvas leaves wide gaps; there the last document
  // holds, so the outline does not change while panning across one. Every
  // other document shows as its title row.
  const documentsOnCanvas = useHtml && doc?.format === 'slides' && (doc?.pages.length ?? 0) > 1
  const pageUnderCentre = useValue('toc-page-in-view', () => {
    if (!doc || !documentsOnCanvas) return 0
    const centre = editor.getViewportPageBounds().center
    for (let i = 0; i < doc.pages.length; i++) {
      const shapeId = doc.pages[i].shapeId as TLShapeId | undefined
      if (!shapeId) continue
      const ids = i === 0 ? [shapeId, deckWritingShapeId(String(shapeId))] : [shapeId]
      for (const id of ids) {
        const bounds = editor.getShape(id) ? editor.getShapePageBounds(id) : undefined
        if (bounds && centre.x >= bounds.minX && centre.x <= bounds.maxX) return i + 1
      }
    }
    return 0
  }, [editor, doc, documentsOnCanvas])
  // Held by the document's name, not its page number, so a page set that
  // changes while the view is over a gap cannot point the outline elsewhere.
  const documentNames = useMemo(() => (doc?.pages ?? []).map(page => String(page.file ?? page.shapeId)), [doc?.pages])
  const [heldDocument, setHeldDocument] = useState<string | null>(null)
  const inView = documentInView(documentNames, pageUnderCentre, heldDocument)
  useEffect(() => { if (inView.held !== heldDocument) setHeldDocument(inView.held) }, [inView.held, heldDocument])
  const publishedPages = useMemo(() => published ? [...new Set(htmlToc?.map(row => row.page))] : [], [published, htmlToc])
  const publishedPage = (pageFilesOverride?.indexOf(doc?.pages[0]?.file ?? '') ?? -1) + 1
  const currentIndex = publishedPages.indexOf(publishedPage)
  const windowed = currentIndex >= 0 && !normalizedQuery && !foreignShapeId
  const first = Math.max(0, currentIndex - neighbors.before)
  const last = Math.min(publishedPages.length - 1, currentIndex + neighbors.after)
  const visiblePages = windowed ? new Set(publishedPages.slice(first, last + 1)) : null
  const earlierChapters = useRef<HTMLDivElement>(null)
  const laterChapters = useRef<HTMLDivElement>(null)
  useEffect(() => { if (earlierChapters.current) earlierChapters.current.scrollTop = 0 }, [first])
  useEffect(() => { if (laterChapters.current) laterChapters.current.scrollTop = laterChapters.current.scrollHeight }, [last])
  const pageInView = published ? publishedPage : documentsOnCanvas ? inView.page : 1
  const isOtherDocument = (i: number) => (published || !!documentsOnCanvas) && !foreignShapeId && !normalizedQuery && (items[i]?.canvasPage ?? 1) !== pageInView
  const isDocumentTitleRow = (i: number) => i === 0 || items[i - 1]?.canvasPage !== items[i]?.canvasPage

  // Bipartite correspondence graph across documents in the project:
  // `inline-doc` cards connect a source section to the slide(s)/section(s) where
  // it is used (visible from either side of the bipartite graph), and `math-note`
  // annotations anchored to a section are shown as its notes.
  const canvasAnnotations = useValue('toc-bipartite-annotations', () => {
    const shapes = editor.getCurrentPageShapes()
    const cards: Array<{
      id: string
      x: number
      y: number
      w: number
      h: number
      url: string
      title: string
      locked: boolean
      targetLine?: number
      targetFile?: string
      anchorShapeId?: string
      anchorFile?: string
      anchorLine?: number
    }> = []
    const notes: Array<{
      id: string
      x: number
      y: number
      w: number
      h: number
      text: string
      color?: string
      author?: string
      anchorShapeId?: string
      anchorFile?: string
      anchorLine?: number
    }> = []
    for (const s of shapes) {
      const meta = s.meta as { sourceAnchor?: { shapeId?: string; file?: string; line?: number }; friendly_name?: string; authorId?: string } | undefined
      const anchor = meta?.sourceAnchor
      if ((s.type as string) === 'inline-doc') {
        const props = s.props as { w?: number; h?: number; url?: string; title?: string; line?: number; file?: string; locked?: boolean } | undefined
        cards.push({
          id: s.id,
          x: s.x,
          y: s.y,
          w: props?.w || 520,
          h: props?.h || 420,
          url: String(props?.url || ''),
          title: String(props?.title || ''),
          locked: Boolean(props?.locked),
          targetLine: typeof props?.line === 'number' ? props.line : undefined,
          targetFile: typeof props?.file === 'string' && props.file ? props.file : undefined,
          anchorShapeId: typeof anchor?.shapeId === 'string' ? anchor.shapeId : undefined,
          anchorFile: typeof anchor?.file === 'string' ? anchor.file : undefined,
          anchorLine: typeof anchor?.line === 'number' ? anchor.line : undefined,
        })
      } else if ((s.type as string) === 'math-note') {
        const props = s.props as { w?: number; h?: number; text?: string; color?: string } | undefined
        const text = String(props?.text || '').trim()
        if (!text) continue
        notes.push({
          id: s.id,
          x: s.x,
          y: s.y,
          w: props?.w || 450,
          h: props?.h || 200,
          text,
          color: props?.color,
          author: meta?.friendly_name || meta?.authorId,
          anchorShapeId: typeof anchor?.shapeId === 'string' ? anchor.shapeId : undefined,
          anchorFile: typeof anchor?.file === 'string' ? anchor.file : undefined,
          anchorLine: typeof anchor?.line === 'number' ? anchor.line : undefined,
        })
      }
    }
    return { cards, notes }
  }, [editor])

  type BipartiteNodePreview = {
    key: string
    kind: 'slide' | 'section' | 'external'
    shortLabel: string
    badge: string
    title: string
    subtitle?: string
    cardId?: string
    locked?: boolean
    clipBounds: ClipBounds | null
    requestedShapeIds: string[]
    nav: () => void
  }
  type BipartiteNoteItem = {
    id: string
    text: string
    line?: number
    author?: string
    nav: () => void
  }
  type BipartiteRowData = {
    neighbors: BipartiteNodePreview[]
    notes: BipartiteNoteItem[]
    selfPreview: BipartiteNodePreview | null
  }

  const bipartiteGraph = useMemo(() => {
    const map = new Map<number, BipartiteRowData>()
    const emptySourcePages = new Set<number>()
    const emptySectionState = new Map<number, SourceSectionAccountingState>()
    const emptySummary = new Map<number, SourcePageAccountingSummary>()
    if (!doc || items.length === 0 || foreignShapeId) {
      return {
        byRow: map,
        sourcePages: emptySourcePages,
        sectionStateByRow: emptySectionState,
        summaryByPage: emptySummary,
      }
    }
    const normPath = (p?: string) => String(p || '').replace(/^\.\//, '').trim()
    const slides = doc.slideInfo?.[0]?.slides ?? []
    const deckRects = doc.deckLayout?.rects ?? []

    // Resolve which 1-based page number an anchor or file belongs to
    const resolvePageByAnchor = (shapeId?: string, file?: string): number | null => {
      if (shapeId) {
        if (shapeId.endsWith('-deck-writing')) return 1
        const idx = doc.pages.findIndex(p => String(p.shapeId) === shapeId)
        if (idx >= 0) return idx + 1
      }
      const nf = normPath(file)
      if (nf) {
        const idx = doc.pages.findIndex(p => normPath(p.source?.file) === nf || normPath(p.file) === nf || normPath(p.file).endsWith(nf))
        if (idx >= 0) return idx + 1
      }
      return null
    }

    const resolvePageByTarget = (file?: string, url?: string): number | null => {
      const nf = normPath(file)
      if (nf) {
        const idx = doc.pages.findIndex(p => normPath(p.source?.file) === nf || normPath(p.file) === nf)
        if (idx >= 0) return idx + 1
      }
      if (url) {
        const cleanUrl = url.split('?')[0].split('#')[0]
        const idx = doc.pages.findIndex(p => p.file && cleanUrl.endsWith(p.file))
        if (idx >= 0) return idx + 1
      }
      return null
    }

    const findSlideForLineOrAnchor = (line?: number, anchor?: string) => {
      if (slides.length === 0) return null
      if (anchor) {
        const byId = slides.find(s => s.id === anchor)
        if (byId) return byId
      }
      if (typeof line === 'number' && line > 0) {
        let chosen = slides[0]
        for (const s of slides) {
          if (typeof s.sourceLine === 'number' && s.sourceLine <= line) chosen = s
          else if (typeof s.sourceLine === 'number' && s.sourceLine > line) break
        }
        return chosen
      }
      return null
    }

    // Effective source line for each TOC row
    const effectiveLineForRow = (rowIdx: number): number | undefined => {
      const h = items[rowIdx]
      if (!h) return undefined
      if (typeof h.line === 'number' && h.line > 0) return h.line
      if ((h.canvasPage ?? 1) === 1 && slides.length > 0 && h.anchor) {
        const s = slides.find(sl => sl.id === h.anchor)
        if (typeof s?.sourceLine === 'number') return s.sourceLine
      }
      return undefined
    }

    const findRowForPageAndLine = (pageNum: number, line?: number): number | null => {
      const pageRows: number[] = []
      for (let i = 0; i < items.length; i++) {
        if ((items[i].canvasPage ?? 1) === pageNum && items[i].level !== 'part' && items[i].level !== 'divider') {
          pageRows.push(i)
        }
      }
      if (pageRows.length === 0) return null
      if (typeof line === 'number' && line > 0) {
        let bestRow: number | null = null
        let bestLine = -1
        for (const idx of pageRows) {
          const rLine = effectiveLineForRow(idx)
          if (rLine != null && rLine <= line && rLine >= bestLine) {
            bestLine = rLine
            bestRow = idx
          }
        }
        if (bestRow !== null) return bestRow
      }
      // A recorded line above the first heading belongs to the document itself.
      // Without a recorded line there is no row: an edge is read from its
      // anchor, never guessed from where the shape sits on the canvas.
      if (typeof line === 'number' && line > 0) {
        return pageRows.find(idx => items[idx].level === 'chapter') ?? null
      }
      return null
    }

    const buildNodePreview = (pageNum: number, line?: number, rowIdx?: number | null): BipartiteNodePreview | null => {
      const page = doc.pages[pageNum - 1]
      if (!page) return null
      const isDeckPage = doc.format === 'slides' && pageNum === 1 && slides.length > 0
      if (isDeckPage) {
        const rowAnchor = rowIdx != null ? items[rowIdx]?.anchor : undefined
        const slide = findSlideForLineOrAnchor(line, rowAnchor) ?? slides[0]
        const sIdx = slide?.index ?? 0
        const rect = deckRects[sIdx]
        const clipBounds: ClipBounds | null = rect
          ? { x: page.bounds.x + rect.x, y: page.bounds.y + rect.y, w: rect.width, h: rect.height }
          : { x: page.bounds.x, y: page.bounds.y, w: Math.min(1290, page.bounds.width), h: Math.min(1000, page.bounds.height) }
        const sTitle = slide?.title || items[rowIdx ?? 0]?.title || `Slide ${sIdx + 1}`
        return {
          key: `slide-${sIdx}`,
          kind: 'slide',
          shortLabel: `S${sIdx + 1}`,
          badge: `Slide ${sIdx + 1}${line ? ` · L${line}` : ''}`,
          title: stripTex(sTitle),
          subtitle: page.source?.file || page.file,
          clipBounds,
          requestedShapeIds: [String(page.shapeId)],
          nav: () => activateDeckSlide(sIdx, slide?.id),
        }
      }

      const resolvedRow = rowIdx ?? findRowForPageAndLine(pageNum, line)
      const rowItem = resolvedRow != null ? items[resolvedRow] : undefined
      const pageShapeId = page.shapeId as TLShapeId | undefined
      const shape = pageShapeId ? editor.getShape(pageShapeId) as { id: string; props?: { h?: number; w?: number; source?: string } } | undefined : undefined
      const pageBounds = pageShapeId ? editor.getShapePageBounds(pageShapeId) : undefined
      let targetCanvasY: number | null = null
      if (shape && pageBounds && typeof line === 'number' && line > 0) {
        const at = nearestMarkedLine(shape, pageBounds, line, page.source?.file)
        if (at) targetCanvasY = at.canvasY
      }
      if (targetCanvasY == null && rowItem?.anchor) {
        const hy = getHtmlHeadingY(String(page.shapeId), rowItem.anchor)
        if (hy != null) targetCanvasY = page.bounds.y + hy
      }
      const clipY = targetCanvasY != null
        ? Math.max(page.bounds.y, targetCanvasY - 50)
        : page.bounds.y
      const clipBounds: ClipBounds = {
        x: page.bounds.x,
        y: clipY,
        w: page.bounds.width || 1041,
        h: Math.min(680, page.bounds.height || 1000),
      }
      const cleanTitle = stripTex(rowItem?.title || page.title || page.file || `Page ${pageNum}`)
      const shortSec = cleanTitle.length > 16 ? `${cleanTitle.slice(0, 15)}…` : cleanTitle
      return {
        key: `page-${pageNum}-row-${resolvedRow ?? 0}-line-${line ?? 0}`,
        kind: 'section',
        shortLabel: `§ ${shortSec}`,
        badge: `${page.title || page.source?.file || `Doc ${pageNum}`}${line ? ` · L${line}` : ''}`,
        title: cleanTitle,
        subtitle: page.source?.file || page.file,
        clipBounds,
        requestedShapeIds: [String(page.shapeId)],
        nav: () => {
          if (targetCanvasY != null) {
            handleHtmlNav(pageNum, rowItem?.anchor)
            setTimeout(() => {
              const fresh = pageShapeId ? editor.getShape(pageShapeId) as { x: number; props?: { w?: number } } | undefined : undefined
              if (fresh) {
                editor.centerOnPoint({ x: fresh.x + (fresh.props?.w || 1041) / 2, y: targetCanvasY! }, { animation: { duration: 250 } })
              }
            }, 60)
          } else {
            handleHtmlNav(pageNum, rowItem?.anchor)
          }
        },
      }
    }

    const ensureRow = (rIdx: number): BipartiteRowData => {
      let entry = map.get(rIdx)
      if (!entry) {
        const h = items[rIdx]
        const pNum = h?.canvasPage ?? 1
        entry = {
          neighbors: [],
          notes: [],
          selfPreview: buildNodePreview(pNum, effectiveLineForRow(rIdx), rIdx),
        }
        map.set(rIdx, entry)
      }
      return entry
    }

    const addNeighbor = (rIdx: number, preview: BipartiteNodePreview) => {
      const rowData = ensureRow(rIdx)
      const existing = rowData.neighbors.find(n => n.key === preview.key)
      if (!existing) {
        rowData.neighbors.push(preview)
      } else {
        if (preview.locked) existing.locked = true
        if (!existing.cardId && preview.cardId) existing.cardId = preview.cardId
      }
    }

    const cardEndpoints: Array<{ pageA: number | null; rowA: number | null; pageB: number | null; rowB: number | null }> = []

    for (const card of canvasAnnotations.cards) {
      const pageA = resolvePageByAnchor(card.anchorShapeId, card.anchorFile)
      const rowA = pageA != null ? findRowForPageAndLine(pageA, card.anchorLine) : null
      const pageB = resolvePageByTarget(card.targetFile, card.url)
      const rowB = pageB != null ? findRowForPageAndLine(pageB, card.targetLine) : null
      cardEndpoints.push({ pageA, rowA, pageB, rowB })

      if (pageA != null && rowA != null && pageB != null) {
        const previewB = buildNodePreview(pageB, card.targetLine, rowB)
        if (previewB) addNeighbor(rowA, { ...previewB, cardId: card.id, locked: card.locked })
      } else if (pageA != null && rowA != null) {
        // Card pointing to an external project/version
        const ext = parseExternalCardTarget(card.url, card.targetLine, card.targetFile)
        addNeighbor(rowA, {
          key: `card-${card.id}`,
          kind: 'external',
          shortLabel: ext.shortLabel,
          badge: ext.badge,
          title: card.title || card.url,
          cardId: card.id,
          locked: card.locked,
          clipBounds: { x: card.x, y: card.y, w: card.w, h: card.h },
          requestedShapeIds: [card.id],
          nav: () => editor.centerOnPoint({ x: card.x + card.w / 2, y: card.y + card.h / 2 }, { animation: { duration: 300 } }),
        })
      }

      if (pageB != null && rowB != null && pageA != null && (pageA !== pageB || rowA !== rowB)) {
        const previewA = buildNodePreview(pageA, card.anchorLine, rowA)
        if (previewA) addNeighbor(rowB, { ...previewA, cardId: card.id, locked: card.locked })
      }
    }

    for (const note of canvasAnnotations.notes) {
      const pageA = resolvePageByAnchor(note.anchorShapeId, note.anchorFile)
      if (pageA == null) continue
      const rowA = findRowForPageAndLine(pageA, note.anchorLine)
      if (rowA == null) continue
      const rowData = ensureRow(rowA)
      rowData.notes.push({
        id: note.id,
        text: note.text,
        line: note.anchorLine,
        author: note.author,
        nav: () => {
          const page = doc.pages[pageA - 1]
          if (page) handleHtmlNav(pageA, items[rowA]?.anchor)
          setTimeout(() => {
            editor.centerOnPoint({ x: note.x + note.w / 2, y: note.y + note.h / 2 }, { animation: { duration: 300 } })
          }, 60)
        },
      })
    }

    const sourcePages = recognizeExplicitSourcePages({
      docFormat: doc.format,
      pages: doc.pages,
      pageInfos: doc.slideInfo,
      cardEndpoints,
    })
    const { sectionStateByRow, summaryByPage } = computeSourceDocumentAccounting({
      items,
      sourcePages,
      rowsByIndex: map,
    })

    return {
      byRow: map,
      sourcePages,
      sectionStateByRow,
      summaryByPage,
    }
  }, [doc, items, canvasAnnotations, editor, activateDeckSlide, handleHtmlNav])

  const bipartiteByRow = bipartiteGraph.byRow
  const sourcePages = bipartiteGraph.sourcePages
  const sourceSectionStatus = bipartiteGraph.sectionStateByRow
  const sourcePageSummary = bipartiteGraph.summaryByPage

  const [hoveredBipartite, setHoveredBipartite] = useState<{ rowIdx: number; top: number; left: number; flipLeft: boolean } | null>(null)
  const hoverCloseTimerRef = useRef<number | null>(null)

  const clearHoverCloseTimer = useCallback(() => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current)
      hoverCloseTimerRef.current = null
    }
  }, [])

  const scheduleHoverClose = useCallback(() => {
    clearHoverCloseTimer()
    hoverCloseTimerRef.current = window.setTimeout(() => {
      setHoveredBipartite(null)
    }, 180)
  }, [clearHoverCloseTimer])

  const openBipartiteHover = useCallback((rowIdx: number, el: HTMLElement) => {
    const data = bipartiteByRow.get(rowIdx)
    if (!data || (data.neighbors.length === 0 && data.notes.length === 0)) return
    clearHoverCloseTimer()
    const rowRect = el.getBoundingClientRect()
    const panelRect = el.closest('.doc-panel-content')?.getBoundingClientRect() ?? rowRect
    const fanWidth = 340
    const flipLeft = panelRect.right + fanWidth + 16 > window.innerWidth && panelRect.left - fanWidth - 12 > 0
    const left = flipLeft ? Math.max(8, panelRect.left - fanWidth - 8) : Math.min(window.innerWidth - fanWidth - 8, panelRect.right + 8)
    const top = Math.max(12, Math.min(window.innerHeight - 420, rowRect.top - 12))
    setHoveredBipartite({ rowIdx, top, left, flipLeft })
  }, [bipartiteByRow, clearHoverCloseTimer])

  function renderBipartiteBadges(i: number) {
    const h = items[i]
    const pageNum = h?.canvasPage ?? h?.page ?? 1
    const isFoldedSourceTitle = sourcePages.has(pageNum)
      && isDocumentTitleRow(i)
      && (isOtherDocument(i) || (!normalizedQuery && (collapsed?.has(i) ?? false)))
    const summary = isFoldedSourceTitle ? sourcePageSummary.get(pageNum) : undefined
    const sectionState = sourceSectionStatus.get(i)
    const data = bipartiteByRow.get(i)
    const hasEdgesOrNotes = Boolean(data && (data.neighbors.length > 0 || data.notes.length > 0))

    if (!hasEdgesOrNotes) {
      if (summary && summary.total > 0) {
        return (
          <span className="toc-bipartite-badges">
            <span
              className="toc-bipartite-chip toc-bipartite-chip--summary"
              title={`${summary.accounted} of ${summary.total} source sections accounted for (used or disused)`}
            >
              {`${summary.accounted}/${summary.total}`}
            </span>
          </span>
        )
      }
      if (sectionState === 'unused') {
        return (
          <span className="toc-bipartite-badges">
            <button
              type="button"
              className="toc-bipartite-chip toc-bipartite-chip--unused"
              onClick={(e) => { e.stopPropagation(); h?.nav() }}
              title="Unused source section (no slide card or disused note)"
            >
              unused
            </button>
          </span>
        )
      }
      return null
    }

    const notesOnly = data!.neighbors.length === 0 && data!.notes.length > 0
    const isDisusedSection = sectionState === 'disused' && notesOnly
    return (
      <span
        className="toc-bipartite-badges"
        onMouseEnter={(e) => { openBipartiteHover(i, e.currentTarget.closest('.toc-item') as HTMLElement || e.currentTarget) }}
        onMouseLeave={scheduleHoverClose}
      >
        {summary && summary.total > 0 && (
          <span
            className="toc-bipartite-chip toc-bipartite-chip--summary"
            title={`${summary.accounted} of ${summary.total} source sections accounted for (used or disused)`}
          >
            {`${summary.accounted}/${summary.total}`}
          </span>
        )}
        {data!.neighbors.slice(0, 2).map(neighbor => (
          <button
            key={neighbor.key}
            type="button"
            className={`toc-bipartite-chip toc-bipartite-chip--${neighbor.kind}${neighbor.locked ? ' toc-bipartite-chip--locked' : ''}`}
            onClick={(e) => { e.stopPropagation(); neighbor.nav() }}
            title={`${neighbor.badge}: ${neighbor.title}${neighbor.locked ? ' (locked)' : ''}`}
          >
            {`${neighbor.kind === 'slide' || neighbor.kind === 'external' ? `→ ${neighbor.shortLabel}` : neighbor.shortLabel}${neighbor.locked ? ' 🔒' : ''}`}
          </button>
        ))}
        {data!.neighbors.length > 2 && (
          <span className="toc-bipartite-chip toc-bipartite-chip--more">
            +{data!.neighbors.length - 2}
          </span>
        )}
        {isDisusedSection && (
          <button
            type="button"
            className="toc-bipartite-chip toc-bipartite-chip--disused"
            onClick={(e) => { e.stopPropagation(); data!.notes[0]?.nav() }}
            title={data!.notes[0]?.text ? `Disused: ${data!.notes[0].text}` : 'Disused source section'}
          >
            disused
          </button>
        )}
        {notesOnly && !isDisusedSection && (
          <button
            type="button"
            className="toc-bipartite-chip toc-bipartite-chip--note"
            onClick={(e) => { e.stopPropagation(); data!.notes[0]?.nav() }}
            title={data!.notes[0]?.text}
          >
            {`${data!.notes.length} note${data!.notes.length > 1 ? 's' : ''}`}
          </button>
        )}
        {!notesOnly && data!.notes.length > 0 && (
          <button
            type="button"
            className="toc-bipartite-chip toc-bipartite-chip--note"
            onClick={(e) => { e.stopPropagation(); data!.notes[0]?.nav() }}
            title={data!.notes[0]?.text}
          >
            {data!.notes.length}n
          </button>
        )}
      </span>
    )
  }

  // Build visibility: children hidden if their parent is collapsed
  let currentPartIdx = -1
  let currentChapterIdx = -1
  let currentSectionIdx = -1
  let currentSubsectionIdx = -1

  // The bullet every row already has, in the colour of what that row is. Skip,
  // 2026-09-19: "just like an icon that can have varying color? the like,
  // bullet or whatever on the ToC can be the colored thing." So this gains a
  // class and a tooltip and nothing else — no badge, no column, no added glyph.
  // An unmarked row keeps exactly the bullet it has now, which is what a
  // project with no class site, or a comparison that could not be made, looks
  // like.
  function renderCenterButton(h: { title: string; center: () => void; page?: number; source?: string; unbuilt?: boolean; targetFile?: string }) {
    // Every member numbers its pages from 1, so a row reads only its own
    // member's marks — the open chapter's page marks must never colour
    // another chapter's rows. Standalone rows read the one fetched project.
    const entry = entryForRow(h)
    const row = entry ? markForRow(entry.marks, h) : undefined
    // The build axis resolves over the publication one: a build that did not
    // succeed, a page never rendered, a page older than its source, or a build
    // still running is the thing standing between what he wrote and the page,
    // so the bullet says that instead of where the page is on the way to class.
    const state = rowState(row, entry?.build ?? NO_BUILD)
    const failed = row?.error ?? null
    const text = state?.title ?? row?.why ?? null
    const why = h.unbuilt
      ? (text || 'Unbuilt entry')
      : text ? `${text} — click to centre this heading` : 'Center this heading'
    const ariaLabel = h.unbuilt ? why : text ? `${text}. Center this heading` : 'Center this heading'
    // The pill renders above the bullet — unless there is no room. Near the
    // top of the scrollport the pill escapes `.doc-panel-content` and its
    // `overflow-y: auto` clips all but a sliver, so the pill flips below the
    // bullet instead. Measured per hover because scrolling moves the edge; 56px
    // clears a three-line pill plus the gap, erring toward the flip.
    const flipPillIfCramped = (el: HTMLElement) => {
      const content = el.closest('.doc-panel-content')
      if (!content) return
      const room = el.getBoundingClientRect().top - content.getBoundingClientRect().top
      el.classList.toggle('toc-pill-below', room < 56)
    }
    return (
      <>
        <button
          className={`toc-row-center${state ? ` toc-row-center--${state.light}` : ''}${state?.caution ? ' toc-row-center--caution' : ''}`}
          type="button"
          disabled={h.unbuilt || undefined}
          onClick={() => { h.center() }}
          onMouseEnter={(e) => { flipPillIfCramped(e.currentTarget) }}
          aria-label={ariaLabel}
          // The reason, drawn by the panel rather than by the browser — and the
          // ONLY tooltip here. This button used to carry a native `title` too,
          // on the theory that it never fires inside the canvas; it does, so a
          // marked row showed two tooltips saying the same thing (Skip live,
          // 2026-09-30). The title's sentence moved into `data-why`, including
          // the unmarked fallback, so every row keeps exactly one tooltip.
          data-why={why}
        >
          {/* Skip, 2026-09-19: "perhaps the bullet shape could be replaced with a
              caution shape in the bad cases." The bullet everywhere else. */}
          <span aria-hidden="true">{state?.caution ? '\u26a0' : '\u2299'}</span>
        </button>
        {/* The second axis, and the app's own error glyph rather than a new
            one — Skip: "like we use for errors". It appears beside the target
            instead of replacing it, because a row can be published AND broken,
            and a row nobody could compare is broken with no stage at all. */}
        {failed && (
          <span
            className="toc-row-error"
            onMouseEnter={(e) => { flipPillIfCramped(e.currentTarget) }}
            aria-label={failed}
            data-why={failed}
          >{'\u26A0'}</span>
        )}
      </>
    )
  }

  /** The span worth reading on a row: how long the turnaround took, or how far behind it is. */
  function renderRowTiming(h: { page?: number; source?: string; targetFile?: string }) {
    const entry = entryForRow(h)
    const row = entry ? markForRow(entry.marks, h) : undefined
    const state = rowState(row, entry?.build ?? NO_BUILD)
    if (!state?.timing) return null
    return <span className={`toc-row-timing${state.caution ? ' toc-row-timing--caution' : ''}`}>{state.timing}</span>
  }

  function renderFoldableItem(i: number, h: TocItem, nextLevel: TocLevel | TocLevel[]) {
    const isCollapsed = !normalizedQuery && (collapsed?.has(i) ?? false)
    const next = items[i + 1]
    const childLevels = Array.isArray(nextLevel) ? nextLevel : [nextLevel]
    const hasChildren = next && childLevels.includes(next.level) && !isOtherDocument(i)
    // A book row keys on its member; a course row keys on the page file its
    // 1-based `page` names. `homeworkKeyForTocRow` holds that distinction and
    // the offset, because reading it 0-based resolves a homework row to the
    // SOLUTIONS page beside it rather than to nothing.
    const rowKey = homeworkKeyForTocRow(h, pageFiles)
    const addition = rowAddition?.(rowKey, h)
    // The deck beside this row: the section row the build attached after it,
    // carrying `deckOf` naming this row's root. Production import — the same
    // predicate the focused counterexample proves.
    const deckIdx = deckNavIndex(items, i)
    const deckNav = deckIdx == null ? null : items[deckIdx].nav
    // The chip wears the deck row's own light — the same mark its bullet
    // shows, through the same state. Unknown stays unmarked: monochrome, never
    // green.
    const deckRow = deckIdx == null ? null : items[deckIdx]
    const deckEntry = deckRow ? entryForRow(deckRow) : undefined
    const deckState = deckRow && deckEntry ? rowState(markForRow(deckEntry.marks, deckRow), deckEntry.build) : null
    const current = windowed && h.canvasPage === publishedPage && isDocumentTitleRow(i)
    return (
      <div
        key={i}
        aria-current={current ? 'page' : undefined}
        className={`toc-item ${h.level}${h.unbuilt ? ' toc-item-unbuilt' : ''}`}
      >
        {hasChildren ? (
          <span
            className={`toc-fold ${isCollapsed ? 'collapsed' : ''}`}
            onClick={(e) => { e.stopPropagation(); toggleSection(i) }}
          />
        ) : (
          <span className="toc-fold-spacer" />
        )}
        {renderCenterButton(h)}
        <span className="toc-title" onClick={h.unbuilt ? undefined : h.nav} dangerouslySetInnerHTML={{ __html: h.title }} />
        {renderBipartiteBadges(i)}
        {renderRowTiming(h)}
        {addition}
        {deckNav && (
          <button
            className={`toc-deck-chip${deckState ? ` toc-deck-light--${deckState.light}` : ''}`}
            type="button"
            onClick={(e) => { e.stopPropagation(); deckNav() }}
            title="Open the slide deck for this chapter"
            aria-label="Open the slide deck for this chapter"
          ><DeckIcon /></button>
        )}
      </div>
    )
  }

  const activeBipartite = hoveredBipartite ? bipartiteByRow.get(hoveredBipartite.rowIdx) : null
  const activeBipartiteItem = hoveredBipartite ? items[hoveredBipartite.rowIdx] : null

  const rows = items.map((h, i) => {
    if (visiblePages && !visiblePages.has(h.canvasPage ?? 1)) return null
    if (isOtherDocument(i) && !isDocumentTitleRow(i)) return null
    if (h.level === 'divider') {
      return (
        <div key={i} className="toc-item toc-divider" onClick={h.nav}>
          <span className="toc-divider-label">{h.title}</span>
        </div>
      )
    }
    if (h.level === 'part') {
      currentPartIdx = i
      currentChapterIdx = -1
      currentSectionIdx = -1
      currentSubsectionIdx = -1
      return renderFoldableItem(i, h, ['chapter', 'section', 'subsection', 'subsubsection'])
    }
    if (!normalizedQuery && currentPartIdx >= 0 && collapsed?.has(currentPartIdx)) return null
    if (h.level === 'chapter') {
      currentChapterIdx = i
      currentSectionIdx = -1
      currentSubsectionIdx = -1
      return renderFoldableItem(i, h, ['section', 'subsection', 'subsubsection'])
    }
    if (!normalizedQuery && currentChapterIdx >= 0 && collapsed?.has(currentChapterIdx)) return null
    if (h.level === 'section') {
      currentSectionIdx = i
      currentSubsectionIdx = -1
      return renderFoldableItem(i, h, ['subsection', 'subsubsection'])
    }
    if (!normalizedQuery && currentSectionIdx >= 0 && collapsed?.has(currentSectionIdx)) return null
    if (h.level === 'subsection') {
      currentSubsectionIdx = i
      return renderFoldableItem(i, h, 'subsubsection')
    }
    if (!normalizedQuery && currentSubsectionIdx >= 0 && collapsed?.has(currentSubsectionIdx)) return null
    return (
      <div
        key={i}
        className="toc-item subsubsection"
      >
        <span className="toc-fold-spacer" />
        {renderCenterButton(h)}
        <span className="toc-title" onClick={h.nav} dangerouslySetInnerHTML={{ __html: h.title }} />
        {renderBipartiteBadges(i)}
        {renderRowTiming(h)}
      </div>
    )
  })
  const currentTitleIndex = windowed ? items.findIndex(h => h.canvasPage === publishedPage) : -1
  const followingIndex = windowed ? items.findIndex((h, i) => i > currentTitleIndex && h.canvasPage !== publishedPage) : -1
  const end = followingIndex < 0 ? rows.length : followingIndex
  return (
    <div className={`doc-panel-content${windowed ? ' toc-chapter-window' : ''}`}>
      {normalizedQuery && items.length === 0 && <div className="panel-empty">No results</div>}
      {tocLoaded && !normalizedQuery && items.length === 0 && <div className="panel-empty">No headings found</div>}
      {windowed ? <>
        {first > 0 && <button type="button" className="toc-reveal-chapter" aria-label="Show previous chapter"
          onClick={() => setNeighbors(n => ({ ...n, before: n.before + 1 }))}>↑</button>}
        <div className="toc-window-neighbors" ref={earlierChapters}>{rows.slice(0, currentTitleIndex)}</div>
        {rows[currentTitleIndex]}
        <div className="toc-window-sections">{rows.slice(currentTitleIndex + 1, end)}</div>
        <div className="toc-window-neighbors" ref={laterChapters}>{rows.slice(end)}</div>
        {last < publishedPages.length - 1 && <button type="button" className="toc-reveal-chapter" aria-label="Show next chapter"
          onClick={() => setNeighbors(n => ({ ...n, after: n.after + 1 }))}>↓</button>}
      </> : rows}
      {hoveredBipartite && activeBipartite && activeBipartiteItem && typeof document !== 'undefined' && createPortal(
        <div
          className="toc-bipartite-hover-fan"
          style={{ top: hoveredBipartite.top, left: hoveredBipartite.left }}
          onMouseEnter={clearHoverCloseTimer}
          onMouseLeave={scheduleHoverClose}
        >
          <div className="toc-bipartite-fan-header">
            <span className="toc-bipartite-fan-title">{stripTex(activeBipartiteItem.title)}</span>
            <span className="toc-bipartite-fan-meta">
              {activeBipartite.neighbors.length > 0
                ? `${activeBipartite.neighbors.length} connected node${activeBipartite.neighbors.length > 1 ? 's' : ''}`
                : sourceSectionStatus.get(hoveredBipartite.rowIdx) === 'disused'
                  ? `disused · ${activeBipartite.notes.length} note${activeBipartite.notes.length > 1 ? 's' : ''}`
                  : `${activeBipartite.notes.length} note${activeBipartite.notes.length > 1 ? 's' : ''}`}
            </span>
          </div>
          <div className="toc-bipartite-fan-scroll">
            {activeBipartite.neighbors.map(node => (
              <div key={node.key} className="toc-bipartite-node-card">
                <div className="toc-bipartite-node-header" onClick={node.nav}>
                  <span className={`toc-bipartite-chip toc-bipartite-chip--${node.kind}`}>{node.badge}</span>
                  <span className="toc-bipartite-node-title">{node.title}</span>
                  {node.cardId && (
                    <button
                      type="button"
                      className={`toc-bipartite-node-lock${node.locked ? ' toc-bipartite-node-lock--locked' : ''}`}
                      title={node.locked ? 'Unlock source edge' : 'Lock source edge'}
                      onClick={(e) => {
                        e.stopPropagation()
                        const shape = editor.getShape(node.cardId as TLShapeId) as { id: TLShapeId; type: string; props?: Record<string, unknown> } | undefined
                        if (shape) {
                          editor.updateShape({
                            id: shape.id,
                            type: shape.type,
                            props: { ...shape.props, locked: !node.locked },
                          } as unknown as Parameters<typeof editor.updateShape>[0])
                        }
                      }}
                    >
                      {node.locked ? '🔒' : '🔓'}
                    </button>
                  )}
                  <span className="toc-bipartite-node-jump">Jump ↗</span>
                </div>
                {node.clipBounds && (
                  <div className="toc-bipartite-node-clip" onClick={node.nav}>
                    <CanvasClipPanel
                      mainEditor={editor}
                      bounds={node.clipBounds}
                      panelWidth={308}
                      maxHeightFraction={0.22}
                      readOnly
                      fitBounds
                      disableCulling
                      fullDetail
                      requestedShapeIds={node.requestedShapeIds}
                      shapePredicate={s => node.requestedShapeIds.includes(s.id)}
                    />
                  </div>
                )}
              </div>
            ))}
            {activeBipartite.selfPreview && activeBipartite.selfPreview.clipBounds && (
              <div className="toc-bipartite-node-card toc-bipartite-node-card--self">
                <div className="toc-bipartite-node-header" onClick={activeBipartite.selfPreview.nav}>
                  <span className="toc-bipartite-chip toc-bipartite-chip--self">This section</span>
                  <span className="toc-bipartite-node-title">{activeBipartite.selfPreview.title}</span>
                  <span className="toc-bipartite-node-jump">Jump ↗</span>
                </div>
                <div className="toc-bipartite-node-clip" onClick={activeBipartite.selfPreview.nav}>
                  <CanvasClipPanel
                    mainEditor={editor}
                    bounds={activeBipartite.selfPreview.clipBounds}
                    panelWidth={308}
                    maxHeightFraction={0.2}
                    readOnly
                    fitBounds
                    disableCulling
                    fullDetail
                    requestedShapeIds={activeBipartite.selfPreview.requestedShapeIds}
                    shapePredicate={s => activeBipartite.selfPreview!.requestedShapeIds.includes(s.id)}
                  />
                </div>
              </div>
            )}
            {activeBipartite.notes.map(note => (
              <div key={note.id} className="toc-bipartite-note-card" onClick={note.nav}>
                <div className="toc-bipartite-note-meta">
                  <span>{sourceSectionStatus.get(hoveredBipartite.rowIdx) === 'disused' ? 'Disused · Note' : 'Note'}</span>
                  {note.line ? <span>L{note.line}</span> : null}
                  {note.author ? <span>{note.author}</span> : null}
                </div>
                <div className="toc-bipartite-note-text">{note.text}</div>
              </div>
            ))}
          </div>
        </div>,
        document.body
      )}
      {!onOpenPublishedPage && <div className={`toc-bottom-controls${compactControls ? ' toc-bottom-controls--compact' : ''}`}>
        <PlaceStackNav />
        <CameraLinkToggle />
        {workshopEffects && <JoinVoiceVideoToggle />}
        {/* Which interval is on screen, and whether its far end will move.
            An unpinned bridge grows as builds arrive, which is wanted while
            somebody is working and misleading if it is not said out loud. */}
        {ctx?.onPinBridgeUpper && ctx.bridgeFromHash && (
          <button
            className={`toc-diff-hint history-compare-btn${ctx.bridgeUpperPinned ? ' active' : ''}`}
            type="button"
            onClick={ctx.onPinBridgeUpper}
            title={ctx.bridgeUpperPinned
              ? 'Unpin the far end — follow the newest build again'
              : 'Pin the far end to the version in the compare column'}
          >
            {`${ctx.bridgeFromHash.slice(0, 7)} → ${ctx.bridgeUpperPinned ? (ctx.bridgeToHash || '').slice(0, 7) : 'now'}`}
          </button>
        )}
        {ctx?.onHandOffCleanup && (
          <button
            className="toc-diff-hint history-compare-btn"
            type="button"
            onClick={ctx.onHandOffCleanup}
            title="Open a chat with this interval and your notes, ready to hand to an agent"
          >
            Clean up ↗
          </button>
        )}
        {pdfDocuments.map(document => (
          <button
            key={document.texBase}
            className={`toc-diff-hint toc-state-control${pdfError ? ' toc-state-control--error' : ''}`}
            type="button"
            onClick={() => { void downloadPdf(doc!.projectName, document.texBase) }}
            disabled={pdfBusy !== ''}
            title={pdfError || `Download ${document.texBase}.pdf`}
          >
            <DownloadPdfIcon />
            <span className="toc-state-control-label">
              {pdfBusy === document.texBase ? 'Preparing PDF…' : pdfError ? 'PDF failed' : document.label}
            </span>
          </button>
        ))}
      </div>}
    </div>
  )
}

/**
 * Forward and back over documents, at the bottom of the table of contents.
 *
 * Skip, 2026-08-11 04:51 EDT: "I think the plan was to base have these be at
 * the bottom of the table of contents thing---like fwd/back buttons visible
 * when you hover the toc" and "like at the bottom of the toc".
 *
 * Both arrows are always rendered so the row does not change width as you
 * navigate — a control that moves out from under the pointer is worse than a
 * dim one. They disable rather than disappear, which is also what a browser
 * does with its own back and forward.
 */
export function PlaceStackNav() {
  const editor = useEditor()
  const depth = useSyncExternalStore(subscribePlaceStack, getPlaceStackDepth)
  return (
    <>
      <button
        className="toc-diff-hint toc-place-nav"
        type="button"
        disabled={depth.back === 0}
        onClick={() => goBackPlace(editor)}
        title="Back to the previous document"
        aria-label="Back to the previous document"
      >←</button>
      <button
        className="toc-diff-hint toc-place-nav"
        type="button"
        disabled={depth.forward === 0}
        onClick={() => goForwardPlace(editor)}
        title="Forward to the next document"
        aria-label="Forward to the next document"
      >→</button>
    </>
  )
}

export function CameraLinkToggle() {
  const linked = useSyncExternalStore(subscribeCameraLinked, getCameraLinked)
  return (
    <button
      className={`toc-diff-hint toc-state-control${linked ? ' toc-state-control--active' : ''}`}
      type="button"
      onClick={toggleCameraLinked}
      title={linked ? 'Stop sharing your viewport' : 'Share what you are looking at'}
      aria-label={linked ? 'Stop sharing your viewport' : 'Share what you are looking at'}
      aria-pressed={linked}
    >
      <GlassesIcon />
      <span className="toc-state-control-label">{linked ? 'Cameras linked' : 'Link cameras'}</span>
    </button>
  )
}

export function JoinVoiceVideoToggle() {
  const editor = useEditor()
  const s = useSyncExternalStore(subscribeLiveSession, getLiveSession)
  const dragStartRef = useRef<{ x: number; y: number; summoned: boolean } | null>(null)
  const suppressVideoClickRef = useRef(false)
  useEffect(() => { void probeLiveSessionConfig() }, [])

  const summonVideoContainer = useCallback(async (clientX: number, clientY: number) => {
    const dims = FLEET_TOOL_DIMS['fleet-video']
    await placeFleetShapeAtScreenPoint(editor, 'fleet-video', clientX, clientY, dims.w, dims.h, {
      tileKeys: '[]',
    }, {
      // A press on the TOC's video button. The panel is chrome, not a projected
      // canvas viewport, so the point is in the main editor's screen space.
      frame: frameFromHudPresence(editor, FLEET_HUD_VIEWPORT_ID as TLViewportId, !!getHudEditor()),
    })
  }, [editor])

  const onVideoPointerDown = useCallback((e: ReactPointerEvent<HTMLButtonElement>) => {
    const start = { x: e.clientX, y: e.clientY, summoned: false }
    dragStartRef.current = start
    const pointerId = e.pointerId
    const onMove = (event: PointerEvent) => {
      if (event.pointerId !== pointerId || start.summoned) return
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < 10) return
      start.summoned = true
      suppressVideoClickRef.current = true
      window.setTimeout(() => { suppressVideoClickRef.current = false }, 500)
      void summonVideoContainer(event.clientX, event.clientY)
    }
    const onEnd = (event: PointerEvent) => {
      if (event.pointerId !== pointerId) return
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('pointerup', onEnd, true)
      window.removeEventListener('pointercancel', onEnd, true)
      dragStartRef.current = null
    }
    window.addEventListener('pointermove', onMove, true)
    window.addEventListener('pointerup', onEnd, true)
    window.addEventListener('pointercancel', onEnd, true)
  }, [summonVideoContainer])

  const onVideoPointerMove = useCallback((e: ReactPointerEvent<HTMLButtonElement>) => {
    const start = dragStartRef.current
    if (!start || start.summoned) return
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) < 10) return
    start.summoned = true
    suppressVideoClickRef.current = true
    window.setTimeout(() => { suppressVideoClickRef.current = false }, 500)
    void summonVideoContainer(e.clientX, e.clientY)
  }, [summonVideoContainer])

  const clearVideoDrag = useCallback((e?: ReactPointerEvent<HTMLButtonElement>) => {
    if (e?.currentTarget.hasPointerCapture?.(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }
    dragStartRef.current = null
  }, [])

  // Server has no LiveKit creds: omit the controls rather than rendering inert
  // "Voice unavailable" / "Video unavailable" buttons in the TOC bar.
  if (s.configured === false) {
    return null
  }

  // Label and title share one derivation, so they cannot disagree, and a failed
  // join renders the error state the controller promises instead of a quiet off.
  const voice = voiceControlStrings(s)

  return (
    <>
      <button
        className={`toc-diff-hint toc-state-control${voice.active ? ' toc-state-control--active' : ''}${voice.failed ? ' toc-state-control--error' : ''}`}
        type="button"
        onClick={s.intent ? toggleMute : toggleLiveSession}
        title={voice.title}
        aria-label={voice.title}
        aria-pressed={voice.active}
      >
        <WhisperIcon />
        <span className="toc-state-control-label">{voice.label}</span>
      </button>
      <button
        className={`toc-diff-hint toc-state-control${s.cameraIntent || s.cameraOn ? ' toc-state-control--active' : ''}`}
        type="button"
        onClick={() => {
          if (suppressVideoClickRef.current) {
            suppressVideoClickRef.current = false
            return
          }
          if (!s.intent) toggleLiveSession()
          toggleCamera()
        }}
        onPointerDown={onVideoPointerDown}
        onPointerMove={onVideoPointerMove}
        onPointerUp={clearVideoDrag}
        onPointerCancel={clearVideoDrag}
        title={s.cameraIntent || s.cameraOn ? 'Turn camera off; drag to place video' : 'Turn camera on; drag to place video'}
        aria-label={s.cameraIntent || s.cameraOn ? 'Turn camera off; drag to place video' : 'Turn camera on; drag to place video'}
        aria-pressed={s.cameraIntent || s.cameraOn}
      >
        <VideoCameraIcon />
        <span className="toc-state-control-label">{s.cameraIntent || s.cameraOn ? 'Video on' : 'Video off'}</span>
      </button>
    </>
  )
}

/**
 * Skip's skate deck, traced. One path in `currentColor` throughout, so the
 * status colour falls out of CSS `color` — no variants, no recolouring. The
 * frame is the art's own bounding box rather than the file's full viewBox, so
 * the glyph reads at badge size.
 */
function DeckIcon() {
  return (
    <span className="toc-deck-glyph-icon" aria-hidden="true">
      <svg viewBox="234 303 812 647" fill="currentColor" aria-hidden="true">
        <path fill="currentColor" fillRule="evenodd" d="M 405.00 937.50 L 368.00 935.50 L 344.00 929.50 L 329.00 923.50 L 303.00 908.50 L 277.50 886.00 L 264.50 869.00 L 257.50 856.00 L 246.50 822.00 L 246.50 805.00 L 249.50 795.00 L 254.50 786.00 L 263.00 776.50 L 280.00 764.50 L 319.00 746.50 L 355.00 722.50 L 585.00 547.50 L 770.00 415.50 L 792.00 397.50 L 839.00 350.50 L 868.00 330.50 L 884.00 323.50 L 903.00 318.50 L 933.00 315.50 L 946.00 316.50 L 969.00 321.50 L 985.00 328.50 L 999.00 337.50 L 1012.50 350.00 L 1021.50 362.00 L 1031.50 388.00 L 1033.50 400.00 L 1033.50 429.00 L 1031.50 443.00 L 1022.50 476.00 L 1013.50 496.00 L 998.50 519.00 L 978.00 540.50 L 723.00 727.50 L 586.00 833.50 L 507.00 898.50 L 482.00 914.50 L 459.00 925.50 L 429.00 934.50 L 405.00 937.50 Z M 399.50 898.00 L 432.00 893.50 L 463.00 881.50 L 478.00 872.50 L 692.00 703.50 L 953.00 511.50 L 969.50 495.00 L 984.50 474.00 L 990.50 463.00 L 1001.50 432.00 L 1005.50 409.00 L 1005.50 394.00 L 1002.50 379.00 L 994.50 364.00 L 983.00 352.50 L 974.00 346.50 L 954.00 338.50 L 943.00 336.50 L 920.00 336.50 L 902.00 339.50 L 871.00 352.50 L 846.00 371.50 L 810.00 408.50 L 791.00 424.50 L 617.00 548.50 L 367.00 738.50 L 334.00 760.50 L 285.00 783.50 L 272.50 794.00 L 266.50 805.00 L 266.50 818.00 L 268.50 825.00 L 281.50 844.00 L 302.00 862.50 L 330.00 881.50 L 350.00 890.50 L 372.00 896.50 L 399.50 898.00 Z M 396.50 920.00 L 418.00 918.50 L 441.00 913.50 L 460.00 906.50 L 492.00 888.50 L 596.00 804.50 L 722.00 707.50 L 970.00 525.50 L 984.50 510.00 L 996.50 493.00 L 1010.50 463.00 L 1017.50 431.00 L 1017.50 397.00 L 1013.50 430.00 L 1003.50 463.00 L 987.50 492.00 L 968.00 514.50 L 930.00 544.50 L 725.00 693.50 L 564.00 818.50 L 496.00 874.50 L 478.00 886.50 L 457.00 897.50 L 429.00 906.50 L 409.00 909.50 L 372.00 908.50 L 349.00 902.50 L 324.00 891.50 L 303.00 877.50 L 273.50 853.00 L 287.50 873.00 L 298.00 883.50 L 320.00 899.50 L 338.00 908.50 L 358.00 915.50 L 379.00 919.50 L 396.50 920.00 Z M 846.00 451.50 L 838.00 451.50 L 831.50 446.00 L 831.50 438.00 L 835.00 433.50 L 841.00 430.50 L 849.00 431.50 L 854.50 438.00 L 852.50 447.00 L 846.00 451.50 Z M 894.00 478.50 L 885.00 477.50 L 879.50 470.00 L 880.50 464.00 L 888.00 457.50 L 896.00 457.50 L 900.00 459.50 L 903.50 466.00 L 902.50 472.00 L 894.00 478.50 Z M 804.00 488.50 L 795.00 486.50 L 791.50 481.00 L 793.50 473.00 L 800.00 468.50 L 810.00 470.50 L 813.50 477.00 L 811.50 483.00 L 804.00 488.50 Z M 849.00 516.50 L 841.00 514.50 L 836.50 508.00 L 837.50 502.00 L 846.00 495.50 L 852.00 495.50 L 859.50 502.00 L 858.50 510.00 L 849.00 516.50 Z M 437.00 762.50 L 428.00 760.50 L 423.50 754.00 L 425.50 746.00 L 434.00 740.50 L 442.00 741.50 L 447.50 749.00 L 445.50 757.00 L 437.00 762.50 Z M 487.00 788.50 L 477.00 787.50 L 471.50 780.00 L 473.50 773.00 L 482.00 767.50 L 490.00 768.50 L 495.50 775.00 L 494.50 782.00 L 487.00 788.50 Z M 395.00 799.50 L 387.00 799.50 L 380.50 793.00 L 381.50 785.00 L 391.00 778.50 L 399.00 780.50 L 402.50 785.00 L 401.50 794.00 L 395.00 799.50 Z M 441.00 826.50 L 431.00 825.50 L 426.50 819.00 L 427.50 812.00 L 437.00 805.50 L 446.00 807.50 L 450.50 815.00 L 449.50 820.00 L 441.00 826.50 Z" />
      </svg>
    </span>
  )
}

function GlassesIcon() {
  return (
    <span className="toc-live-glyph-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="8" cy="14" r="4" />
        <circle cx="16" cy="14" r="4" />
        <path d="M12 14h0" />
        <path d="M4.2 13.1 3 9.5" />
        <path d="m19.8 13.1 1.2-3.6" />
      </svg>
    </span>
  )
}

function DownloadPdfIcon() {
  return (
    <span className="toc-live-glyph-icon" aria-hidden="true">
      <DownloadIcon />
    </span>
  )
}

function WhisperIcon() {
  return (
    <span className="toc-live-glyph-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M8.4 15.5c1.8 0 3.1-1.4 3.1-3.2V8.8a3.1 3.1 0 0 0-6.2 0v3.5" />
        <path d="M5.3 12.3c0 3 2.1 5.2 5 5.2" />
        <path d="M10.3 17.5v2.4" />
        <path d="M7.8 20h5" />
        <path d="M15.2 8.4c1.2.8 1.9 2 1.9 3.6s-.7 2.8-1.9 3.6" />
        <path d="M18 6.2c1.8 1.4 2.8 3.4 2.8 5.8s-1 4.4-2.8 5.8" />
      </svg>
    </span>
  )
}

function VideoCameraIcon() {
  return (
    <span className="toc-live-glyph-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
        <rect x="4" y="7" width="11" height="10" rx="2.2" />
        <path d="m15 10 5-2.7v9.4L15 14" />
        <circle cx="9.5" cy="12" r="1.8" />
      </svg>
    </span>
  )
}

// HideDefsToggle removed — vestigial

export function VimModeToggle() {
  const enabled = useSyncExternalStore(subscribeVimMode, getVimMode)
  return (
    <div className="toc-diff-hint" onClick={toggleVimMode}>
      <span className="toc-toggle-icon">{'\u276F'}</span> {enabled ? 'Vim' : 'Vim off'}
    </div>
  )
}

const SCHEME_STEPS: { value: ColorScheme; icon: string; label: string }[] = [
  { value: 'dark',   icon: '☾', label: 'Dark' },
  { value: 'light',  icon: '☀', label: 'Light' },
  { value: 'system', icon: '◑', label: 'System' },
]

const FAMILY_STEPS: { value: ThemeFamily; icon: string; label: string }[] = [
  // "One", not "Default" — Skip, 2026-08-12 17:29:07 EDT: "can we just, like,
  // stop calling this fucking thing the default theme? Like, I have said, call
  // it fucking one, like, about a thousand times". The stored family is still
  // `null`; only the label changed.
  { value: null,   icon: '○',      label: 'One' },
  { value: 'fog',  icon: '\u{1F30A}', label: 'Fog' },
  { value: 'lilac', icon: '◌',      label: 'Lilac' },
  { value: 'warm', icon: '☀︎',     label: 'Warm' },
  { value: 'power', icon: '◆',     label: 'Power Company' },
  { value: 'mono', icon: '◐',      label: 'Mono' },
  { value: 'blue', icon: '●',      label: 'Blue' },
]

export function SchemeToggle() {
  const editor = useEditor()
  const [scheme, setSchemeState] = useState<ColorScheme>(getStoredScheme)

  const cur = Math.max(0, SCHEME_STEPS.findIndex(s => s.value === scheme))
  const step = SCHEME_STEPS[cur]

  const cycle = useCallback(() => {
    const next = SCHEME_STEPS[(cur + 1) % SCHEME_STEPS.length]
    setStoredScheme(next.value)
    setSchemeState(next.value)
    applyThemeClass(getStoredFamily(), next.value)
    editor.user.updateUserPreferences({ colorScheme: next.value })
  }, [cur, editor])

  return (
    <div className="toc-diff-hint" onClick={cycle}>
      <span className="toc-toggle-icon">{step.icon}</span> {step.label}
    </div>
  )
}

export function ThemeFamilyToggle() {
  const [family, setFamilyState] = useState<ThemeFamily>(getStoredFamily)

  const cur = Math.max(0, FAMILY_STEPS.findIndex(s => s.value === family))
  const step = FAMILY_STEPS[cur]

  const cycle = useCallback(() => {
    const next = FAMILY_STEPS[(cur + 1) % FAMILY_STEPS.length]
    setStoredFamily(next.value)
    setFamilyState(next.value)
    applyThemeClass(next.value, getStoredScheme())
  }, [cur])

  return (
    <div className="toc-diff-hint" onClick={cycle}>
      <span className="toc-toggle-icon">{step.icon}</span> {step.label}
    </div>
  )
}

const ZONE_WIDTH_EVENT = 'zone-width-change'
export const ZONE_WIDTH_MIN = 20
export const ZONE_WIDTH_MAX = 250  // full panel width — at max, no expand animation
// Skip, 2026-08-26: "pref default should be like 50 btw", because "i'm like,
// seeing jose constantly open the thing. things are calibrated too much for
// massive monitors" -- "since that's my usual". Watching someone else use it on
// a normal screen is the evidence; a region wide enough to be unmissable on his
// display is wide enough to be opened by accident on anyone else's.
//
// This reverses his own earlier call, and that one is kept here rather than
// deleted so nobody reads the change as a lost setting: 2026-08-18, "make th
// eTOC hover region as wide as possile" / "shit as visible as possible", for a
// first-time reader on someone else's machine. The width was the whole panel
// then. Same goal, better information about whose screen it lands on.
//
// The value that actually reaches a reader is the pref default in
// preferences.ts, because getPref falls back to it rather than reporting the
// pref unset. This constant is the clamp target and the non-finite fallback;
// the two must agree. MIN and MAX are unchanged -- the slider still reaches the
// full panel for anyone who wants it.
export const ZONE_WIDTH_DEFAULT = 50

export function normalizeZoneWidth(value: unknown): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return ZONE_WIDTH_DEFAULT
  return Math.round(Math.max(ZONE_WIDTH_MIN, Math.min(ZONE_WIDTH_MAX, parsed)))
}

export function getZoneWidth(): number {
  // The pref is the value. This used to ask `normalizeZoneWidth(pref) !==
  // ZONE_WIDTH_DEFAULT` and fall back to a `zone-width` localStorage key, which
  // could not tell "no pref set" from "pref set to exactly the default" — getPref
  // never reports unset, it returns the default. So a reader carrying the old
  // 60 in localStorage would have kept it no matter what the default became.
  // The legacy key is gone rather than reconciled; the slider writes the pref.
  return normalizeZoneWidth(getPref('toc-hover-zone-width'))
}

export function applyZoneWidth(w: number) {
  document.documentElement.style.setProperty('--zone-width', w + 'px')
}

export function setZoneWidthPref(next: number) {
  const v = normalizeZoneWidth(next)
  setPref('toc-hover-zone-width', v)
  applyZoneWidth(v)
  window.dispatchEvent(new CustomEvent(ZONE_WIDTH_EVENT, { detail: v }))
}

export function ZoneWidthThumbControl({ className }: { className: string }) {
  const [width, setWidth] = useState(getZoneWidth)
  const [dragging, setDragging] = useState(false)
  const railRef = useRef<HTMLDivElement>(null)
  const widthRef = useRef(width)

  widthRef.current = width

  useEffect(() => {
    applyZoneWidth(width)
  }, [])

  useEffect(() => subscribePref(() => {
    const next = getZoneWidth()
    widthRef.current = next
    setWidth(next)
    applyZoneWidth(next)
  }), [])

  const setZoneWidth = useCallback((next: number) => {
    const v = Math.round(Math.max(ZONE_WIDTH_MIN, Math.min(ZONE_WIDTH_MAX, next)))
    if (v === widthRef.current) return
    widthRef.current = v
    setWidth(v)
    setZoneWidthPref(v)
  }, [])

  const updateFromClientX = useCallback((clientX: number) => {
    const rect = railRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= 0) return
    const pct = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    setZoneWidth(ZONE_WIDTH_MAX - pct * (ZONE_WIDTH_MAX - ZONE_WIDTH_MIN))
  }, [setZoneWidth])

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation()
    e.preventDefault()
    setDragging(true)
    ;(e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId)
  }, [])

  const onPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging) return
    e.stopPropagation()
    e.preventDefault()
    updateFromClientX(e.clientX)
  }, [dragging, updateFromClientX])

  const onPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation()
    e.preventDefault()
    setDragging(false)
    ;(e.currentTarget as HTMLDivElement).releasePointerCapture(e.pointerId)
  }, [])

  const thumbLeft = `${((ZONE_WIDTH_MAX - width) / (ZONE_WIDTH_MAX - ZONE_WIDTH_MIN)) * 100}%`

  return (
    <div className={className} ref={railRef} aria-hidden="true">
      <div
        className={`toc-zone-width-thumb${dragging ? ' dragging' : ''}`}
        style={{ left: thumbLeft }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      />
    </div>
  )
}
