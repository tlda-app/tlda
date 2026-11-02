/**
 * FleetDocViewShape — fleet HUD shape showing a region of the current document.
 *
 * Instead of fixed modes, the shape subscribes to event *sources*. When any
 * subscribed source fires, the shape shows the relevant document region.
 * Priority: errors > ref > proof (proof is continuous/background).
 *
 * Sources:
 *   - 'ref':    fired when user clicks a reference target
 *   - 'proof':  auto-tracks the theorem statement for the currently visible proof
 *   - 'errors': shows the error region when a build has errors
 *
 * Data flows:
 *   - proof-info.json provides label regions + proof pairs
 *   - Main editor scroll position determines which proof is visible
 *   - onBuildStatusSignal delivers build errors
 *   - SvgDocument dispatches ref clicks by updating shape props directly
 *   - CanvasClipPanel renders the doc region from the main editor's store
 */
import {
  BaseBoxShapeUtil,
  HTMLContainer,
  createShapeId,
  stopEventPropagation,
  useEditor,
  useValue,
} from 'tldraw'
import { fleetDocviewProps } from '../../shared/shapes/fleet-panel-schema.mjs'
import type { Editor, TLPageId } from 'tldraw'
import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import { CanvasClipPanel, type ClipBounds } from '../CanvasClipPanel'
import { ProjectContext } from '../PanelContext'
import { useBook } from '../BookContext'
import { PDF_HEIGHT } from '../layoutConstants'
import { onBuildStatusSignal, type BuildError } from '../useYjsSync'
import { loadLookup } from '../synctexLookup'
import { pdfToCanvas } from '../synctexAnchor'
import { getSvgText, setSvgText } from '../stores/svgTextStore'
import { getPageUrl } from '../stores/pageUrlStore'
import { createOwnedFleetPanelShape, nudgeFleetPanelResize, nudgeFleetPanelTranslate } from './fleet-utils'
import { FleetPanelButtonGroup } from './FleetPanelChrome'
import { createFleetDocviewSurface, type FleetDocviewSurfaceState } from '../wm/fleet-docview-layer'
import { getEditorWMCore } from '../wm/editor-wm'
import { optionalJson } from '../optionalJson'
import { hasSourceMapping } from '../../shared/document-formats.mjs'
import { documentBase } from '../pageSource'
import { FleetHudRenderGate } from './useIsInViewport'
import { resolveDocViewTargetShapeId } from './docViewTarget'
import { isFleetDocviewContentShape } from './fleet-docview-shape-predicate'
import { DocViewSpacetimeBody, DocViewTimeControls } from './DocViewSpacetime'
import { useDocViewPlayback } from '../recording/useDocViewPlayback'
import { timeControlsMode, type TimeControlsMode } from '../recording/docViewPlayback'
import { isDeckWritingShape } from '../loaders/deckWriting'
import { spatialDeckStripInView } from './document-pages'

const DEFAULT_W = 300
const DEFAULT_H = 250
const DEFAULT_REF_SOURCES = '["ref"]'

const ALL_SOURCES = ['ref', 'proof', 'errors', 'document'] as const
type Source = typeof ALL_SOURCES[number]
function parseSources(s: string | undefined): Source[] {
  try {
    const arr = JSON.parse(s ?? 'null')
    if (Array.isArray(arr)) return arr.filter((x): x is Source => ALL_SOURCES.includes(x as Source))
  } catch {}
  return ['ref']
}

interface ResolvedErrorBounds {
  error: BuildError
  bounds: ClipBounds
}

function findNearestLine(
  lines: Array<{ line: number; file: string; page: number; x: number; y: number }>,
  targetLine: number,
  targetFile: string
): { line: number; file: string; page: number; x: number; y: number } | null {
  const fileLines = lines.filter(l =>
    l.file === targetFile ||
    l.file?.endsWith('/' + targetFile) ||
    targetFile?.endsWith('/' + l.file)
  )
  if (fileLines.length === 0) return null
  return fileLines.reduce((best, cur) =>
    Math.abs(cur.line - targetLine) < Math.abs(best.line - targetLine) ? cur : best
  )
}

export class FleetDocViewShapeUtil extends BaseBoxShapeUtil<any> {
  static override type = 'fleet-docview' as const
  static override props = fleetDocviewProps

  getDefaultProps() {
    // `timeControls` is left empty rather than resolved here: an empty string
    // means nobody has chosen, which `timeControlsMode` reads as the surface's
    // default. Baking the default in at creation would freeze a classroom's
    // answer onto a shape that later opens somewhere else.
    return { w: DEFAULT_W, h: DEFAULT_H, sources: DEFAULT_REF_SOURCES, label: '', page: 0, yTop: 0, yBottom: 0, title: '', userId: '', deviceId: '', targetShapeId: '', useFullBounds: false, timeControls: '', recordingId: '' }
  }
  override onTranslate = (initial: any, current: any) => nudgeFleetPanelTranslate(this.editor, initial, current)
  override onResize = (shape: any, info: any) => nudgeFleetPanelResize(this.editor, shape, info)
  override canSnap = () => true

  component(shape: any) {
    return (
      <FleetHudRenderGate shapeType="fleet-docview">
        <HTMLContainer style={{ pointerEvents: 'all' }}>
          <FleetDocViewComponent shape={shape} />
        </HTMLContainer>
      </FleetHudRenderGate>
    )
  }

  getIndicatorPath(shape: any) {
    const path = new Path2D()
    path.rect(0, 0, shape.props.w, shape.props.h)
    return path
  }

  indicator(shape: any) {
    return <rect width={shape.props.w} height={shape.props.h} />
  }
}

interface NavEntry { label: string; page: number; yTop: number; yBottom: number; title: string }

function FleetDocViewComponent({ shape }: { shape: any }) {
  const editor = useEditor()
  const doc = useContext(ProjectContext)
  const isSelected = useValue('docview-selected', () => editor.getSelectedShapeIds().includes(shape.id), [editor, shape.id])
  const containerRef = useRef<HTMLDivElement>(null)
  // With an ink or eraser tool active input acts on the region the
  // docview shows: the click must reach the panel's own viewport (which maps
  // it onto the document), not the canvas behind the panel. Making the panel
  // transparent instead would put the stroke in the outer viewport's
  // coordinates, where the HUD — which draws only fleet panels — never shows
  // it. So a stroke tool only lifts the handled-marking below; the panel
  // itself stays hit-testable.
  const strokeActive = useValue('docview-pen-active', () => {
    const tool = editor.getCurrentToolId()
    return tool === 'draw' || tool === 'highlight' || tool === 'eraser'
  }, [editor])
  const strokeActiveRef = useRef(false)
  strokeActiveRef.current = strokeActive
  const isSelectedRef = useRef(false)
  isSelectedRef.current = isSelected

  // Capture-phase pointerdown: fires before tldraw's tl-container listener
  // can intercept. Marks clicks as handled so tldraw skips setPointerCapture.
  useEffect(() => {
    const el = containerRef.current
    if (!el) return

    function onPointerDown(e: PointerEvent) {
      const target = e.target as HTMLElement
      if (!el!.contains(target)) return
      if (isSelectedRef.current) return
      // A stroke belongs to the panel's viewport; marking it handled here
      // would keep that viewport from ever starting it.
      if (strokeActiveRef.current) return
      editor.markEventAsHandled(e)
    }

    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [editor])

  const {
    w,
    h,
    sources: sourcesRaw,
    label,
    page,
    yTop,
    yBottom,
    title,
    targetShapeId: targetShapeIdRaw,
    useFullBounds: useFullBoundsRaw,
  } = shape.props
  const documentView = parseSources(sourcesRaw).includes('document')
  const writingLayoutDocument = documentView && shape.meta?.fleetLayout === 'writing'
  const targetShapeId = documentView ? '' : resolveDocViewTargetShapeId({
    format: doc?.format,
    pages: doc?.pages || [],
    page,
    explicitTargetShapeId: typeof targetShapeIdRaw === 'string' ? targetShapeIdRaw : '',
  })
  const useFullBounds = useFullBoundsRaw === true
  const normalizedProps = { ...shape.props, targetShapeId, useFullBounds }
  const sources = parseSources(sourcesRaw)

  const mainEditor = (window as any).__tldraw_editor__ as Editor | undefined
  const targetShapeBounds = useValue('docview-target-shape-bounds', (): ClipBounds | null => {
    if (!mainEditor || !targetShapeId) return null
    const bounds = mainEditor.getShapePageBounds(targetShapeId)
    if (!bounds) return null
    if (useFullBounds) {
      return { x: bounds.x - 20, y: bounds.y - 20, w: bounds.w + 40, h: bounds.h + 40 }
    }
    const top = Math.max(0, Math.min(bounds.h, yTop || 0))
    const bottom = yBottom > top ? Math.min(bounds.h, yBottom) : bounds.h
    return { x: bounds.x, y: bounds.y + top, w: bounds.w, h: Math.max(1, bottom - top) }
  }, [mainEditor, targetShapeId, useFullBounds, yTop, yBottom])
  const targetShapePageBounds = useValue('docview-target-shape-page-bounds', (): ClipBounds | null => {
    if (!mainEditor || !targetShapeId) return null
    const bounds = mainEditor.getShapePageBounds(targetShapeId)
    return bounds ? { x: bounds.x, y: bounds.y, w: bounds.w, h: bounds.h } : null
  }, [mainEditor, targetShapeId])

  // --- Return button: save camera before Go, restore on Return ---
  const [savedCamera, setSavedCamera] = useState<{
    camera: { x: number; y: number; z: number }
    pageId: TLPageId
  } | null>(null)

  // --- Filter overlay ---
  const [showSources, setShowSources] = useState(false)

  // --- Error source ---
  const [buildErrors, setBuildErrors] = useState<BuildError[]>([])
  const [errorIndex, setErrorIndex] = useState(0)
  const [resolvedErrors, setResolvedErrors] = useState<ResolvedErrorBounds[]>([])

  useEffect(() => {
    if (!sources.includes('errors')) return
    return onBuildStatusSignal((signal) => {
      setBuildErrors(signal.errors || [])
      setErrorIndex(0)
    })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourcesRaw])

  useEffect(() => {
    if (!doc?.projectName || buildErrors.length === 0) { setResolvedErrors([]); return }
    let cancelled = false
    async function resolve() {
      const lookup = await loadLookup(doc!.projectName)
      if (cancelled || !lookup) return
      const out: ResolvedErrorBounds[] = []
      for (const err of buildErrors) {
        if (!err.line) continue
        const entry = findNearestLine(lookup.lines as any, err.line, err.file)
        if (!entry) continue
        const canvas = pdfToCanvas(entry.page, entry.x, entry.y, doc!.pages)
        if (!canvas) continue
        const pageBounds = doc!.pages[entry.page - 1]?.bounds
        if (!pageBounds) continue
        out.push({
          error: err,
          bounds: { x: pageBounds.x, y: canvas.y - 40, w: pageBounds.width, h: 80 },
        })
      }
      if (!cancelled) setResolvedErrors(out)
    }
    resolve()
    return () => { cancelled = true }
  }, [buildErrors, doc])

  // --- Ref navigation history ---
  const [history, setHistory] = useState<NavEntry[]>([])
  const [historyIdx, setHistoryIdx] = useState(-1)
  const suppressNextPushRef = useRef(false)

  useEffect(() => {
    if (suppressNextPushRef.current) { suppressNextPushRef.current = false; return }
    if (!page && !label) return
    const entry: NavEntry = { label, page, yTop, yBottom, title }
    setHistory(prev => {
      const trimmed = prev.slice(0, historyIdx + 1)
      const last = trimmed[trimmed.length - 1]
      if (last && last.label === entry.label && last.page === entry.page &&
          last.yTop === entry.yTop && last.yBottom === entry.yBottom) return prev
      return [...trimmed, entry]
    })
    setHistoryIdx(idx => idx + 1)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [label, page, yTop, yBottom])

  // --- Proof info ---
  const [proofInfo, setProofInfo] = useState<any>(null)
  useEffect(() => {
    if (!doc?.projectName || !hasSourceMapping(doc)) return
    fetch(`${documentBase(doc.projectName)}proof-info.json?t=${Date.now()}`)
      .then(optionalJson)
      .then(setProofInfo)
      .catch(e => console.warn('[doc-view] proof-info fetch failed:', e.message))
  }, [doc?.projectName, doc?.format])

  // Track the main viewport across editors. The Writing preset also follows
  // strip geometry and viewport changes without requiring a camera move.
  const [mainViewportY, setMainViewportY] = useState(0)
  const [documentBounds, setDocumentBounds] = useState<ClipBounds | null>(null)
  useEffect(() => {
    if ((!sources.includes('proof') && !documentView) || !mainEditor) return
    const update = () => {
      const vp = mainEditor.getViewportPageBounds()
      setMainViewportY(vp.y + vp.h / 2)
      if (documentView) {
        const strip = writingLayoutDocument ? spatialDeckStripInView(mainEditor) : null
        const writing = strip && isDeckWritingShape(strip.shape) ? strip.bounds : null
        // This preset puts the editor beside the slide. Fitting the whole main
        // viewport also shrinks its side margins into the viewer, leaving a
        // second gap between the rendered slide and the editor.
        const next = { x: writing?.x ?? vp.x, y: vp.y, w: writing?.w ?? vp.w, h: vp.h }
        setDocumentBounds(previous => previous && previous.x === next.x && previous.y === next.y && previous.w === next.w && previous.h === next.h
          ? previous : next)
      }
    }
    update()
    // Geometry can change at a stationary camera. Equal bounds retain their
    // identity, so a WM/store notification cannot create a render feedback loop.
    let lastCamera = mainEditor.getCamera()
    const unsub = mainEditor.store.listen(() => {
      const cam = mainEditor.getCamera()
      if (writingLayoutDocument || cam.x !== lastCamera.x || cam.y !== lastCamera.y || cam.z !== lastCamera.z) {
        lastCamera = cam
        update()
      }
    })
    if (writingLayoutDocument) {
      window.addEventListener('resize', update)
      window.visualViewport?.addEventListener('resize', update)
    }
    return () => {
      unsub()
      if (writingLayoutDocument) {
        window.removeEventListener('resize', update)
        window.visualViewport?.removeEventListener('resize', update)
      }
    }
  }, [mainEditor, sourcesRaw, documentView, writingLayoutDocument])

  // --- Compute display bounds (priority: errors > ref > proof) ---
  const bounds = useValue('docview-bounds', (): ClipBounds | null => {
    if (documentView) return documentBounds
    // Errors: highest priority when active
    if (doc?.pages?.length && sources.includes('errors') && resolvedErrors.length > 0) {
      const item = resolvedErrors[Math.min(errorIndex, resolvedErrors.length - 1)]
      return item?.bounds ?? null
    }

    if (targetShapeBounds) return targetShapeBounds
    if (!doc?.pages?.length) return null

    // Ref: pinned region from last click
    let refBounds: ClipBounds | null = null
    if (sources.includes('ref') && proofInfo?.labelRegions && label) {
      const region = proofInfo.labelRegions[label]
      if (region) {
        const pageIdx = region.page - 1
        if (pageIdx >= 0 && pageIdx < doc.pages.length) {
          const pageBounds = doc.pages[pageIdx].bounds
          const scale = pageBounds.height / PDF_HEIGHT
          const canvasYTop = pageBounds.y + (region.yTop || 0) * scale
          const canvasYBottom = pageBounds.y + (region.yBottom || pageBounds.height / scale) * scale
          const regionH = Math.max(canvasYBottom - canvasYTop, pageBounds.height * 0.15)
          refBounds = { x: pageBounds.x, y: canvasYTop - 20, w: pageBounds.width, h: regionH + 40 }
        }
      }
    }
    if (!refBounds && sources.includes('ref') && page > 0) {
      const pageIdx = page - 1
      if (pageIdx >= 0 && pageIdx < doc.pages.length) {
        const pageBounds = doc.pages[pageIdx].bounds
        const scale = pageBounds.height / PDF_HEIGHT
        refBounds = {
          x: pageBounds.x,
          y: pageBounds.y + (yTop || 0) * scale,
          w: pageBounds.width,
          h: ((yBottom || PDF_HEIGHT) - (yTop || 0)) * scale,
        }
      }
    }

    // Proof: auto-track from viewport — takes priority when actively in a proof,
    // otherwise falls back to the last ref click
    if (sources.includes('proof') && proofInfo?.pairs && mainViewportY > 0) {
      for (const pair of proofInfo.pairs) {
        // Check ALL proof regions — multi-page proofs span several pages
        const proofRegions = pair.proofRegions || (pair.proofRegion ? [pair.proofRegion] : [])
        const stmtRegions = pair.statementRegions || (pair.statementRegion ? [pair.statementRegion] : [])
        const statementRegion = stmtRegions.length > 1
          ? stmtRegions.reduce((best: any, r: any) => (!best || (r.yBottom - r.yTop) > (best.yBottom - best.yTop)) ? r : best, null)
          : stmtRegions[0]
        if (!proofRegions.length || !statementRegion) continue

        let inProof = false
        for (const proofRegion of proofRegions) {
          const proofPageIdx = proofRegion.page - 1
          if (proofPageIdx < 0 || proofPageIdx >= doc.pages.length) continue
          const proofPageBounds = doc.pages[proofPageIdx].bounds
          const scale = proofPageBounds.height / PDF_HEIGHT
          const proofTop = proofPageBounds.y + (proofRegion.yTop || 0) * scale
          const proofBottom = proofPageBounds.y + (proofRegion.yBottom || PDF_HEIGHT) * scale
          if (mainViewportY >= proofTop && mainViewportY <= proofBottom) { inProof = true; break }
        }
        if (inProof) {
          const stmtPageIdx = statementRegion.page - 1
          if (stmtPageIdx < 0 || stmtPageIdx >= doc.pages.length) continue
          const stmtPageBounds = doc.pages[stmtPageIdx].bounds
          const stmtScale = stmtPageBounds.height / PDF_HEIGHT
          const stmtTop = stmtPageBounds.y + (statementRegion.yTop || 0) * stmtScale
          const stmtBottom = stmtPageBounds.y + (statementRegion.yBottom || PDF_HEIGHT) * stmtScale
          return {
            x: stmtPageBounds.x,
            y: stmtTop - 10,
            w: stmtPageBounds.width,
            h: Math.max(stmtBottom - stmtTop + 20, stmtPageBounds.height * 0.1),
          }
        }
      }
      // Not in a proof — fall back to ref if available
      return refBounds
    }

    // Only ref, no proof source
    return refBounds
  }, [doc, sources, label, page, yTop, yBottom, proofInfo, mainEditor, mainViewportY, resolvedErrors, errorIndex, targetShapeBounds, documentView, documentBounds])

  // Prefetch SVG for the page the bounds point to — the clip panel needs it
  // loaded in svgTextStore even if the page is outside the main viewport.
  // Track readiness as state so the clip panel doesn't mount until the SVG is available.
  const [svgReady, setSvgReady] = useState(false)
  const boundsPageIdx = useMemo(() => {
    if (!bounds || !doc?.pages?.length) return -1
    const centerY = bounds.y + bounds.h / 2
    for (let i = 0; i < doc.pages.length; i++) {
      const p = doc.pages[i]
      if (centerY >= p.bounds.y && centerY <= p.bounds.y + p.bounds.height) return i
    }
    return -1
  }, [bounds, doc])

  useEffect(() => {
    if (boundsPageIdx < 0 || !doc?.pages?.length || !doc?.projectName) { setSvgReady(false); return }
    const p = doc.pages[boundsPageIdx]
    const sid = p.shapeId as string
    if (!sid) { setSvgReady(false); return }
    if (getSvgText(sid)) { setSvgReady(true); return }
    // Not loaded — fetch and set ready when done
    setSvgReady(false)
    const url = getPageUrl(boundsPageIdx)
    if (!url) return
    fetch(url)
      .then(r => r.ok ? r.text() : null)
      .then(text => {
        if (text) {
          setSvgText(sid, text)
          setSvgReady(true)
        }
      })
      .catch(e => console.warn('[doc-view] SVG fetch failed:', e.message))
  }, [boundsPageIdx, doc])

  const activeSource: Source | null =
    documentView ? 'document' :
    (sources.includes('errors') && resolvedErrors.length > 0) ? 'errors' :
    (sources.includes('ref') && (label || page > 0)) ? 'ref' :
    sources.includes('proof') ? 'proof' : null

  const currentError = activeSource === 'errors'
    ? resolvedErrors[Math.min(errorIndex, resolvedErrors.length - 1)]?.error ?? null
    : null
  const errorHeaderH = 22
  const panelH = currentError ? h - errorHeaderH : h

  // Spacetime. The doc-view is always capable of this; what varies is whether
  // the transport is on screen and which recording is in the body. Both live on
  // the shape, so two doc-views can be showing two different recordings, and a
  // third can be showing the live document.
  const book = useBook()
  const recordingProject = book?.bookName ?? doc?.projectName ?? ''
  const spacetimeMode = timeControlsMode(shape.props.timeControls)
  const selectedRecording: string | undefined = shape.props.recordingId || undefined
  const playback = useDocViewPlayback(recordingProject, selectedRecording)
  const replaying = !!selectedRecording

  const setShapeProps = (props: Record<string, unknown>) => {
    if (!mainEditor) return
    // Same unlock-then-write the shape's other controls use: a fleet panel can
    // be locked, and a locked shape silently refuses the update.
    if (mainEditor.getShape(shape.id)?.isLocked) mainEditor.updateShape({ id: shape.id, type: shape.type, isLocked: false })
    mainEditor.updateShape({ id: shape.id, type: shape.type, props })
  }
  const cycleTimeControls = () => {
    const next: Record<TimeControlsMode, TimeControlsMode> =
      { off: 'auto-hide', 'auto-hide': 'pinned', pinned: 'off' }
    const mode = next[spacetimeMode]
    // Turning the transport off puts the live document back in the body. A
    // hidden transport over a replayed body would be a doc-view showing an old
    // document with no way to see that it is doing so.
    setShapeProps(mode === 'off' ? { timeControls: mode, recordingId: '' } : { timeControls: mode })
  }

  const docviewSurface = useMemo<FleetDocviewSurfaceState | null>(() => {
    if (!mainEditor || !bounds) return null
    if (documentView) {
      return createFleetDocviewSurface({
        wm: getEditorWMCore(mainEditor), shapeId: shape.id,
        bounds, pageBounds: bounds, panelWidth: w, panelHeight: panelH,
        anchor: writingLayoutDocument && isDeckWritingShape(spatialDeckStripInView(mainEditor)?.shape) ? 'top' : 'center',
        userId: shape.props.userId, deviceId: shape.props.deviceId, source: 'document',
      })
    }
    if (targetShapeId && targetShapePageBounds) {
      return createFleetDocviewSurface({
        wm: getEditorWMCore(mainEditor),
        shapeId: shape.id,
        bounds,
        pageBounds: targetShapePageBounds,
        panelWidth: w,
        panelHeight: panelH,
        // A whole shape is read from its top. The page-region branch below keeps
        // the region centred, which is what a reader who clicked a ref asked for.
        anchor: 'top',
        userId: shape.props.userId,
        deviceId: shape.props.deviceId,
        source: 'target',
      })
    }
    if (boundsPageIdx < 0 || !doc?.pages?.[boundsPageIdx]) return null
    const pageBounds = doc.pages[boundsPageIdx].bounds
    return createFleetDocviewSurface({
      wm: getEditorWMCore(mainEditor),
      shapeId: shape.id,
      bounds,
      pageBounds: { x: pageBounds.x, y: pageBounds.y, w: pageBounds.width, h: pageBounds.height },
      panelWidth: w,
      panelHeight: panelH,
      userId: shape.props.userId,
      deviceId: shape.props.deviceId,
      source: activeSource,
    })
  }, [mainEditor, shape.id, shape.props.userId, shape.props.deviceId, bounds, targetShapeId, targetShapePageBounds, boundsPageIdx, doc, w, panelH, activeSource, documentView, writingLayoutDocument])

  // No unmount cleanup: the layer is keyed by `shape.id` in the editor-scoped
  // core, so it belongs to the shape and not to this renderer. The fleet HUD
  // mounts a second copy of this component for the same shape, and removing
  // the layer here deleted it out from under that copy. It is removed when the
  // shape is deleted, in `installSurfaceLayerDisposal`.

  if (!mainEditor || (!doc && !targetShapeBounds)) {
    return (
      <div style={{ width: w, height: h, display: 'flex', alignItems: 'center', justifyContent: 'center', opacity: 0.3, fontSize: 11 }}>
        No document
      </div>
    )
  }

  return (
    <div
      ref={containerRef}
      className={`fleet-docview fleet-shape${strokeActive ? ' fleet-stroke-active' : ''}`}
      data-document-view={documentView || undefined}
      style={{ width: w, height: h, position: 'relative' }}
      onPointerDown={stopEventPropagation}
    >
      {/* Sources filter overlay — covers the whole shape */}
      {showSources && (
        <div className="docview-sources-overlay" onPointerDown={(e: any) => e.stopPropagation()}>
          <div className="docview-sources-header">
            <span>Sources</span>
          </div>
          {ALL_SOURCES.map(src => (
            <label key={src} className="docview-source-row" onPointerDown={(e: any) => e.stopPropagation()}>
              <input
                type="checkbox"
                checked={sources.includes(src)}
                onChange={(e) => {
                  const newSources = e.target.checked
                    ? [...sources, src]
                    : sources.filter(s => s !== src)
                  if (!mainEditor) return
                  const s = mainEditor.getShape(shape.id) as any
                  if (s?.isLocked) mainEditor.updateShape({ id: shape.id, type: shape.type, isLocked: false })
                  mainEditor.updateShape({
                    id: shape.id, type: shape.type,
                    props: {
                      ...normalizedProps,
                      sources: JSON.stringify(newSources),
                      targetShapeId: '',
                      useFullBounds: false,
                    },
                  })
                }}
              />
              <span>
                {src === 'ref' ? 'References' : src === 'proof' ? 'Proof tracker' : src === 'document' ? 'Current document' : 'Build errors'}
              </span>
            </label>
          ))}
        </div>
      )}

      <FleetPanelButtonGroup editor={editor} shape={shape} basePosition="last">
        <button
          className={`fleet-layout-btn${showSources ? ' active' : ''}`}
          onPointerUp={(e: any) => { e.stopPropagation(); setShowSources(v => !v) }}
          title={showSources ? 'Back to viewer' : 'Configure sources'}
        >{showSources ? '▢' : '⊛'}</button>
        <button
          className="fleet-layout-btn"
          onPointerUp={async (e: any) => {
            e.stopPropagation()
            if (!mainEditor) return
            const newId = createShapeId()
            const createdId = await createOwnedFleetPanelShape(mainEditor, {
              id: newId,
              type: 'fleet-docview',
              x: shape.x + w / 2 + 5, y: shape.y, isLocked: false,
              props: { w: w / 2 - 5, h, sources: sourcesRaw, label, page, yTop, yBottom, title, targetShapeId, useFullBounds },
            })
            if (!createdId) return
            if (mainEditor.getShape(shape.id)?.isLocked) mainEditor.updateShape({ id: shape.id, type: shape.type, isLocked: false })
            mainEditor.updateShape({ id: shape.id, type: shape.type, props: { ...normalizedProps, w: w / 2 - 5 } })
          }}
          title="Split vertical"
        >⬒</button>
        <button
          className="fleet-layout-btn"
          onPointerUp={async (e: any) => {
            e.stopPropagation()
            if (!mainEditor) return
            const newId = createShapeId()
            const createdId = await createOwnedFleetPanelShape(mainEditor, {
              id: newId,
              type: 'fleet-docview',
              x: shape.x, y: shape.y + h / 2 + 5, isLocked: false,
              props: { w, h: h / 2 - 5, sources: sourcesRaw, label, page, yTop, yBottom, title, targetShapeId, useFullBounds },
            })
            if (!createdId) return
            if (mainEditor.getShape(shape.id)?.isLocked) mainEditor.updateShape({ id: shape.id, type: shape.type, isLocked: false })
            mainEditor.updateShape({ id: shape.id, type: shape.type, props: { ...normalizedProps, h: h / 2 - 5 } })
          }}
          title="Split horizontal"
        >⬓</button>
      </FleetPanelButtonGroup>

      {/* Top-right nav group */}
      <div className="fleet-btn-group fleet-btn-group-topright" onPointerDown={(e: any) => e.stopPropagation()}>
        {/* The way to the transport on a surface whose default is `off`. The
            old entry point was a chrome button that existed only in a
            classroom, which is what made playback unreachable everywhere else;
            the gate now sets this shape's default rather than deciding whether
            the feature exists. */}
        <button
          className={`fleet-layout-btn docview-timectl is-${spacetimeMode}`}
          onPointerUp={(e: any) => { e.stopPropagation(); cycleTimeControls() }}
          title={
            spacetimeMode === 'off' ? 'Show time controls'
              : spacetimeMode === 'auto-hide' ? 'Time controls: reveal on hover — click to pin'
                : 'Time controls: pinned — click to hide and return to the live document'
          }
        >⏱</button>
        {activeSource === 'errors' && resolvedErrors.length > 1 ? (
          <>
            <button
              className="fleet-layout-btn"
              disabled={errorIndex === 0}
              onPointerUp={(e: any) => { e.stopPropagation(); setErrorIndex(i => Math.max(0, i - 1)) }}
              title="Previous error"
            >←</button>
            <span className="docview-error-count">
              {errorIndex + 1}/{resolvedErrors.length}
            </span>
            <button
              className="fleet-layout-btn"
              disabled={errorIndex >= resolvedErrors.length - 1}
              onPointerUp={(e: any) => { e.stopPropagation(); setErrorIndex(i => Math.min(resolvedErrors.length - 1, i + 1)) }}
              title="Next error"
            >→</button>
          </>
        ) : (
          <>
            <button
              className="fleet-layout-btn"
              disabled={historyIdx <= 0}
              onPointerUp={(e: any) => {
                e.stopPropagation()
                if (historyIdx <= 0 || !mainEditor) return
                const newIdx = historyIdx - 1
                const entry = history[newIdx]
                setHistoryIdx(newIdx)
                suppressNextPushRef.current = true
                if (mainEditor.getShape(shape.id)?.isLocked) mainEditor.updateShape({ id: shape.id, type: shape.type, isLocked: false })
                mainEditor.updateShape({ id: shape.id, type: shape.type, props: { ...normalizedProps, ...entry } })
              }}
              title="Back"
            >←</button>
            <button
              className="fleet-layout-btn"
              disabled={historyIdx >= history.length - 1}
              onPointerUp={(e: any) => {
                e.stopPropagation()
                if (historyIdx >= history.length - 1 || !mainEditor) return
                const newIdx = historyIdx + 1
                const entry = history[newIdx]
                setHistoryIdx(newIdx)
                suppressNextPushRef.current = true
                if (mainEditor.getShape(shape.id)?.isLocked) mainEditor.updateShape({ id: shape.id, type: shape.type, isLocked: false })
                mainEditor.updateShape({ id: shape.id, type: shape.type, props: { ...normalizedProps, ...entry } })
              }}
              title="Forward"
            >→</button>
            <button
              className="fleet-layout-btn"
              onPointerDown={(e: any) => {
                e.stopPropagation()
                if (!mainEditor || !bounds) return
                const startX = e.clientX
                const startY = e.clientY
                let dragged = false
                let ghost: HTMLDivElement | null = null

                const onMove = (ev: PointerEvent) => {
                  if (!dragged && (Math.abs(ev.clientX - startX) > 5 || Math.abs(ev.clientY - startY) > 5)) {
                    dragged = true
                    // Create ghost preview
                    ghost = document.createElement('div')
                    ghost.style.cssText = 'position:fixed;width:400px;height:300px;border:2px solid rgba(128,128,128,0.4);border-radius:2px;background:rgba(255,255,255,0.05);pointer-events:none;z-index:99999;'
                    document.body.appendChild(ghost)
                  }
                  if (ghost) {
                    ghost.style.left = (ev.clientX - 200) + 'px'
                    ghost.style.top = (ev.clientY - 150) + 'px'
                  }
                }
                const onUp = (ev: PointerEvent) => {
                  window.removeEventListener('pointermove', onMove)
                  window.removeEventListener('pointerup', onUp)
                  if (ghost) { ghost.remove(); ghost = null }

                  if (dragged) {
                    // Drag → peel off doc-clip at drop point
                    let clipPage = 0
                    let clipYTop = 0
                    let clipYBottom = 300
                    if (doc?.pages?.length) {
                      const centerY = bounds.y + bounds.h / 2
                      for (let i = 0; i < doc.pages.length; i++) {
                        const pb = doc.pages[i].bounds
                        if (centerY >= pb.y && centerY <= pb.y + pb.height) {
                          clipPage = i + 1
                          const scale = pb.height / PDF_HEIGHT
                          clipYTop = Math.max(0, (bounds.y - pb.y) / scale)
                          clipYBottom = Math.min(PDF_HEIGHT, (bounds.y + bounds.h - pb.y) / scale)
                          break
                        }
                      }
                    }
                    if (clipPage <= 0) return
                    const dropPage = mainEditor.screenToPage({ x: ev.clientX, y: ev.clientY })
                    mainEditor.createShape({
                      id: createShapeId(),
                      type: 'doc-clip' as any,
                      x: dropPage.x - 200,
                      y: dropPage.y - 150,
                      isLocked: false,
                      props: {
                        w: 400,
                        h: 300,
                        page: clipPage,
                        yTop: Math.round(clipYTop),
                        yBottom: Math.round(clipYBottom),
                        label: title || label || '',
                      },
                    })
                  } else {
                    // Click → navigate to location
                    const cam = mainEditor.getCamera()
                    setSavedCamera({
                      camera: { x: cam.x, y: cam.y, z: cam.z },
                      pageId: mainEditor.getCurrentPageId(),
                    })
                    const targetShape = targetShapeId ? mainEditor.getShape(targetShapeId) : undefined
                    const targetPageId = targetShape?.parentId as TLPageId | undefined
                    const go = () => mainEditor.centerOnPoint(
                      { x: bounds.x + bounds.w / 2, y: bounds.y + bounds.h / 2 },
                      { animation: { duration: 300 } }
                    )
                    if (targetPageId && targetPageId !== mainEditor.getCurrentPageId()) {
                      mainEditor.setCurrentPage(targetPageId)
                      setTimeout(go, 100)
                    } else {
                      go()
                    }
                  }
                }
                window.addEventListener('pointermove', onMove)
                window.addEventListener('pointerup', onUp)
              }}
              title="Click: go to location. Drag: peel off to canvas."
            >↗</button>
            {savedCamera && (
              <button
                className="fleet-layout-btn"
                onPointerUp={(e: any) => {
                  e.stopPropagation()
                  if (!mainEditor || !savedCamera) return
                  const restore = () => mainEditor.setCamera(savedCamera.camera, { animation: { duration: 300 } })
                  if (savedCamera.pageId !== mainEditor.getCurrentPageId()) {
                    mainEditor.setCurrentPage(savedCamera.pageId)
                    setTimeout(restore, 100)
                  } else {
                    restore()
                  }
                  setSavedCamera(null)
                }}
                title="Return to previous position"
              >↩</button>
            )}
          </>
        )}
      </div>

      {/* Error message header */}
      {activeSource === 'errors' && currentError && (
        <div className="docview-error-header" onPointerDown={(e: any) => e.stopPropagation()}>
          <span className="docview-error-msg" title={currentError.message}>
            {currentError.line ? `l.${currentError.line} ` : ''}{currentError.message.slice(0, 90)}
          </span>
        </div>
      )}

      <div
        className="fleet-docview-body"
        style={{ height: panelH }}
      >
        {replaying ? (
          <DocViewSpacetimeBody playback={playback} height={panelH} />
        ) : bounds && docviewSurface && mainEditor && (documentView || targetShapeId || svgReady) ? (
          <CanvasClipPanel
            mainEditor={mainEditor}
            bounds={bounds}
            panelWidth={w}
            maxHeightFraction={1}
            readOnly
            fullDetail={documentView}
            wheelToMain={documentView}
            viewportId={docviewSurface.viewportId}
            wmSurface={{ wm: docviewSurface.wm, surfaceId: docviewSurface.surfaceId, layerId: docviewSurface.layerId }}
            requestedShapeIds={targetShapeId ? [targetShapeId] : undefined}
            shapePredicate={targetShapeId ? shape => shape.id === targetShapeId || shape.type === 'highlight' || shape.type === 'draw' : isFleetDocviewContentShape}
            interactionMode={targetShapeId ? 'pinned' : 'preview'}
            unboundedPanning={!!targetShapeId}
          />
        ) : (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', opacity: 0.15, fontSize: 11 }}>
            {activeSource === 'proof' ? 'scroll to a proof' :
             activeSource === 'ref' ? 'click a ref' :
             sources.length === 0 ? 'no sources' : 'waiting…'}
          </div>
        )}
      </div>

      <DocViewTimeControls
        playback={playback}
        projectName={recordingProject}
        mode={spacetimeMode}
        selected={selectedRecording}
        onSelect={(ref) => setShapeProps({ recordingId: ref })}
      />
    </div>
  )
}
