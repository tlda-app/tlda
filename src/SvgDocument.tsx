import { useMemo, useEffect, useRef, useState, useCallback, useContext, createContext, useSyncExternalStore, Component } from 'react'
import type { ReactNode, ErrorInfo } from 'react'
const _pageLoadStart = typeof performance !== 'undefined' ? performance.now() : 0
import {
  Tldraw,
  react,
  useEditor,
  useValue,
  DefaultColorStyle,
  DefaultSizeStyle,
  defaultShapeUtils,
  defaultBindingUtils,
  defaultTldrawOptions,
  HighlightShapeUtil,
  createTLStore,
} from 'tldraw'
import type { TLComponents, Editor, TLShapeId } from 'tldraw'
import 'tldraw/tldraw.css'
import { probe } from './perf-probe'
import { installLivePerfProbe } from './livePerfProbe'
import { downloadEmergencyDump } from './emergencyDump'
import { MathNoteShapeUtil, setMathNoteEntryMode } from './shapes/MathNoteShape'
import { TocDropTargetShapeUtil } from './shapes/TocDropTargetShape'
// noteThreading removed — no tabs
import { HtmlPageShapeUtil, reconcileFigureReportsAfterHydration } from './shapes/HtmlPageShape'
import { SvgPageShapeUtil } from './shapes/SvgPageShape'
import { SvgFigureShapeUtil } from './shapes/SvgFigureShape'
import { ReadingAssistBarShapeUtil } from './shapes/ReadingAssistBarShape'
import { UnderstandingLineShapeUtil } from './shapes/UnderstandingLineShape'
import { TimelineOverlayShapeUtil } from './shapes/TimelineOverlayShape'
import { ZoomableImageShapeUtil } from './shapes/ZoomableImageShape'
// DotAnnotationShape removed — math-note dots replace it
import { FleetChatShapeUtil, reportDocviewViewing } from './shapes/FleetChatShape'
import { FleetAgentsShapeUtil } from './shapes/FleetAgentsShape'
import { FleetDocViewShapeUtil } from './shapes/FleetDocViewShape'
import { DocClipShapeUtil } from './shapes/DocClipShape'
import { FleetPillShapeUtil } from './shapes/FleetPillShape'
import { installFleetPillReclaimer } from './shapes/fleet-pill-transient'
import { FleetSearchShapeUtil } from './shapes/FleetSearchShape'
import { FleetInboxShapeUtil } from './shapes/FleetInboxShape'
import { FleetNotificationsShapeUtil } from './shapes/FleetNotificationsShape'
import { FleetReportArtifactShapeUtil } from './shapes/FleetReportArtifactShape'
import { FleetSourceEditorShapeUtil } from './shapes/FleetSourceEditorShape'
import { getMyAnchorId, isMyFleetShape, FLEET_SHAPE_TYPES } from './shapes/fleet-utils'
import { dispatchFleetHudReset } from './wm/editor-host-bridge'
import { installTldaShapeLayers } from './wm/tlda-shape-layers'
import { installProjectLayerModel } from './wm/project-layer-model'
import { log } from './logger'
import { dispatchShapeRenderError } from './shape-error-surface'
import { ClusterShapeUtil } from './shapes/ClusterShape'
import { EditCardShapeUtil } from './shapes/EditCardShape'
import { TerminalShapeUtil } from './shapes/TerminalShape'
import { OutlineShapeUtil } from './shapes/OutlineShape'
import { GraphNodeShapeUtil } from './shapes/GraphNodeShape'
import { GraphExplainShapeUtil } from './shapes/GraphExplainShape'
import { InlineDocShapeUtil } from './shapes/InlineDocShape'
import { MiniChatShapeUtil } from './shapes/MiniChatShape'
import { DocVersionShapeUtil } from './shapes/DocVersionShape'
import { DocViewerStateShapeUtil } from './shapes/DocViewerStateShape'
import { PlaybackFrameShapeUtil } from './shapes/PlaybackFrameShape'
import { AvStickyShapeUtil } from './shapes/AvStickyShape'
import { HtmlSnapshotShapeUtil } from './shapes/HtmlSnapshotShape'
import { HighlighterSlider } from './shapes/HighlighterSliderShape'
import { ToolNameHud } from './overlays/ToolNameHud'
import { getSvgViewBox, setNavigateToAnchor, setOnSourceClick, anchorIndex, dismissAllChanges, changedPages } from './stores'
import { fetchSvgPagesAsync } from './editorSetup'
import { BrowseTool } from './tools/BrowseTool/BrowseTool'
import { PenTool } from './tools/PenTool/PenTool'
import { SoftAxisHandTool } from './tools/SoftAxisHandTool'
import { MathNoteTool } from './tools/MathNoteTool'
import { VoiceNoteTool } from './tools/VoiceNoteTool'
import { TextSelectTool } from './tools/TextSelectTool'
import { FleetChatTool } from './tools/FleetChatTool'
import { FleetAgentsTool } from './tools/FleetAgentsTool'
import { hasSourceMapping } from '../shared/document-formats.mjs'
import { timeShort } from '../shared/time-short.mjs'
import { fetchDocumentSvgPages } from './svgPageFetchPolicy'
import { FleetSearchTool } from './tools/FleetSearchTool'
import { FleetInboxTool } from './tools/FleetInboxTool'
import { ClusterTool } from './tools/ClusterTool'
import { TerminalTool } from './tools/TerminalTool'
import { PlaybackTool } from './tools/PlaybackTool'
import { FleetVideoShapeUtil } from './shapes/FleetVideoShape'
import { LiveRoomAudio } from './livekit/LiveRoomAudio'
import { RibbonEraserTool } from './tools/RibbonEraserTool'
import { RibbonHighlightTool } from './tools/RibbonHighlightTool'
import { RibbonLane } from './shapes/RibbonLane'
import { ProvenancePanel } from './shapes/ProvenancePanel'
import { ProvenanceInline } from './shapes/ProvenanceInline'
import { initSignalConnection, teardownSignalConnection, dispatchSignalDirect, broadcastCamera, broadcastPresenter, onBuildStatusSignal, onBuildProgressSignal, onCompareSignal, type BuildError, type BuildWarning } from './useYjsSync'
import { fetchDocConfig } from './pageSource'
import { describeBuildCurrency, shortRevision } from './pills/build-currency.mjs'
import { useRuntimeErrorProbe } from './runtimeErrorProbe'
import { useSync } from '@tldraw/sync'
import { SYNC_BLOCK_WAIT_MS } from './syncBlockState'
import { appendToken } from './authToken'
import { DocumentPanel, PhoneOverlay, HighlighterButton, SemanticHighlightPill, VoiceNoteButton, MicToggleButton, VoiceTargetFollower } from './DocumentPanel'
import { AgentAttentionOverlay } from './overlays/AgentAttentionOverlay'
import { SpatialWorldMap } from './overlays/SpatialWorldMap'
import { FleetToolGhost } from './overlays/FleetToolGhost'
import { FleetNudgeGuides } from './overlays/FleetNudgeGuides'
import { ChromeConditions } from './chrome/ChromeConditions'
import { RecognizeButton } from './overlays/RecognizeButton'
import { isClassroomSurface } from './classroom/classroomSurface'
import { PenHelperButtons, DarkModeSync } from './toolbar/ToolbarComponents'
import { FormatToolbar } from './toolbar/FormatToolbar'
import { ProjectContext, PanelContext, BottomPanelsContext, AgentPillContext } from './PanelContext'
import { NoteDropHandler } from './NoteDropHandler'
import { presentationDocumentForRoutedDeck, setCurrentDocumentInfo, type SvgDocument } from './svgDocumentLoader'
import { deckFileInView, type InViewPage } from './loaders/bookDeckInView'
import { presentationLocationMatchesPage, presentationPath, presentationPathWithCourse, presentationRoute } from './presentationRoute'
import { PAGES_FROM, STORE_HTTP } from './activeConfig'
import { ScrollyOverlay } from './overlays/ScrollyOverlay'
import { ScreenshotCapture } from './overlays/ScreenshotCapture'
import { FleetHUD } from './overlays/FleetHUD'
import { navigateToAnchor, navigateToPage } from './panels/helpers'
import { routedAppPageNumber } from './routedAppPageNumber'
import { ClassroomDocViewPlayback } from './overlays/ClassroomDocViewPlayback'
import { ClassroomPlaybackPill } from './pills/ClassroomPlaybackPill'

import { BuildWarningPill } from './pills/BuildWarningPill'
import { BuildErrorPill } from './pills/BuildErrorPill'
import { SyncErrorPill } from './pills/SyncErrorPill'
import { SyncBlockedOverlay } from './pills/SyncBlockedOverlay'
import { RecorderErrorPill } from './pills/RecorderErrorPill'
import { BuildProgressPill } from './pills/BuildProgressPill'
import { BookLayersSlot } from './classroom/BookLayersSlot'
import { FollowingBadge } from './pills/FollowingBadge'
import { FleetIconPill } from './pills/FleetIconPill'
import { initRole, getRole, toggleRole, subscribeRole } from './viewerRole'
import { AnnotationViewer } from './overlays/AnnotationViewer'
import { initSnapshots } from './snapshotStore'
import { PDF_HEIGHT } from './layoutConstants'
import { openInEditor } from './texsync'
import { updateReferenceDocviews } from './docviewReference'
import { setupSvgEditor, syncDocumentShapes, anchorIdToLabel, type ReloadResult } from './editorSetup'
import * as sourceMap from './sourceMap'
import { getFormatConfig, homeTool as getHomeTool } from './formatConfig'
import { useCameraLink } from './hooks/useCameraLink'
import { getCameraLinked } from './cameraLink'
import { useProofToggle } from './hooks/useProofToggle'
import { useYjsSignals } from './hooks/useYjsSignals'
import { useSyncedPlayback } from './hooks/useSyncedPlayback'
import { getStoredScheme } from './hooks/useFleetTheme'
import { useTimelineOverlay } from './hooks/useTimelineOverlay'
import { useDocAutoOpen } from './hooks/useDocAutoOpen'
import { usePanMode } from './hooks/usePanMode'
import { usePanPerfLog, useLongTaskProfileLog } from './hooks/usePanPerfLog'
import { STORE_WS, LICENSE_KEY as CFG_LICENSE_KEY } from './activeConfig'
import { useShadowOverlay, compareColumnX } from './hooks/useShadowOverlay'
import { useEditBridge } from './hooks/useEditBridge'
import { useDividerDiff } from './hooks/useDividerDiff'
import { useWholeDocumentDiff } from './hooks/useWholeDocumentDiff'
import { ShadowHistoryOverlay } from './overlays/ShadowHistoryOverlay'
import { PlaybackPill } from './pills/PlaybackPill'
import { SlidesNavigator } from './SlidesNavigator'
import { isDeckWritingShape } from './loaders/deckWriting'
import { spatialDeckStripInView } from './shapes/document-pages'
import { isPhoneViewport } from './phoneViewport'
import { useMarkedExerciseHtmlAlignment } from './classroom/useMarkedExerciseHtmlAlignment'
import { useSolutionChapterMarking } from './classroom/useSolutionChapterMarking'
import { MarkingSticky } from './classroom/MarkingSticky'
import { SelectedAnswers } from './classroom/SelectedAnswers'
import { MarkingLifecycle } from './classroom/MarkingLifecycle'
import { ClassroomConnectorOverlay } from './classroom/ClassroomConnectorOverlay'

// Shape sync server = the active config's STORE (ws); tldraw license = the active
// config's licenseKey. Both come from the server-injected config (activeConfig).
const SYNC_SERVER = STORE_WS
const LICENSE_KEY = CFG_LICENSE_KEY

// Phone = the narrow touch layout (matches isPhone in the component + the
// other phone checks). Module-level so render-time component overrides (e.g.
// hiding the TLDraw toolbar) can read it without prop threading.
const IS_PHONE = isPhoneViewport()

// The classroom carries the chrome that belongs to a course, and not tlda's own
// workshop chrome: no fleet controls and no versioning controls. Same document,
// same canvas — a course is a way of reading it, so everything else is the same.
// Module-level for the same reason IS_PHONE is: the components callback is
// memoized, and the marker is a page fact that does not change without a load.
const IS_CLASSROOM = isClassroomSurface()
const IS_APP_DOCUMENT_ROUTE = presentationRoute(window.location.pathname, window.location.search)?.mode === 'app'
// Classroom-only chrome stays classroom-keyed. A testing/dev `/app` route keeps
// the workshop chrome (Fleet + version stamp); it never mounts the classroom
// playback/docview substitutes. A published or previewed copy is a class
// surface by nature — there is no workshop use of one — so files mode mounts
// the classroom controls whatever the URL carries. Skip, 2026-09-21: the fleet
// layout selector and fleet onboarding toasts on the class surface "will
// confuse my students"; gating on `?course=` alone lets any bookmark, bare URL
// or mode switch defeat it.
const USES_DOCUMENT_ROUTE_CONTROLS = IS_CLASSROOM || PAGES_FROM === 'files'

// Agent attention overlay wrapper (needs useEditor context)
function AgentAttentionCanvas() {
  const editor = useEditor()
  return <AgentAttentionOverlay editor={editor} />
}

// Slots rendered inside InFrontOfTheCanvas — read content from context
// so the memoized components callback doesn't need to close over changing state
function BottomPanelsSlot() {
  const content = useContext(BottomPanelsContext)
  return <>{content}</>
}

function AgentPillSlot() {
  const content = useContext(AgentPillContext)
  return <>{content}</>
}

const VersionStampContext = createContext<React.ReactNode>(null)
function VersionStampSlot() {
  const content = useContext(VersionStampContext)
  return <>{content}</>
}

// Slide navigator slot: solo/routed and embedded-book navigators mount in
// chrome, never through a body portal (Skip: portals do not work in tldraw).
const SlideNavContext = createContext<React.ReactNode>(null)
function SlideNavSlot() {
  const content = useContext(SlideNavContext)
  return <>{content}</>
}


// Error boundary for individual shape renders — catches throws in a shape's component()
// and shows a small error placeholder instead of crashing the entire app.
class ShapeErrorBoundary extends Component<
  { shapeType: string; children: ReactNode },
  { hasError: boolean; errorMsg: string }
> {
  constructor(props: { shapeType: string; children: ReactNode }) {
    super(props)
    this.state = { hasError: false, errorMsg: '' }
  }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, errorMsg: error.message }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // Raw console.error goes nowhere: the logger wraps console for its own
    // calls, it does not patch the global, so every crash caught here has been
    // invisible in client.log while the red box sat on the document. The
    // component stack is the payload — it names the line that threw.
    const detail = {
      shapeType: this.props.shapeType,
      message: error?.message ?? String(error),
      stack: error?.stack ?? null,
      componentStack: info?.componentStack ?? null,
    }
    log.error('shape-error', 'shape render threw; showing the error placeholder', detail)
    dispatchShapeRenderError(detail)
  }

  render() {
    if (this.state.hasError) {
      return (
        <div style={{
          width: '100%', height: '100%', minWidth: 40, minHeight: 24,
          background: 'rgba(220, 38, 38, 0.15)', border: '1px solid rgba(220, 38, 38, 0.4)',
          borderRadius: 4, display: 'flex', alignItems: 'center', justifyContent: 'center',
          fontSize: 11, color: '#dc2626', fontFamily: 'monospace', padding: '2px 6px',
          pointerEvents: 'all',
        }}>
          {this.props.shapeType}: error
        </div>
      )
    }
    return this.props.children
  }
}

// Wrap a ShapeUtil class so its component() renders inside a ShapeErrorBoundary.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function withShapeErrorBoundary<T extends new (...args: any[]) => any>(Util: T): T {
  const originalComponent = Util.prototype.component
  if (!originalComponent) return Util

  // Create a subclass that overrides component() with an error-boundary wrapper
  const Wrapped = class extends (Util as any) {
    component(shape: any) {
      const inner = originalComponent.call(this, shape)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const typeName = (this.constructor as any).type || 'unknown'
      return <ShapeErrorBoundary shapeType={typeName}>{inner}</ShapeErrorBoundary>
    }
  } as unknown as T

  // Preserve static fields (type, props, migrations, etc.)
  Object.defineProperty(Wrapped, 'type', { value: (Util as any).type, configurable: true })
  Object.defineProperty(Wrapped, 'props', { value: (Util as any).props, configurable: true })
  if ((Util as any).migrations) {
    Object.defineProperty(Wrapped, 'migrations', { value: (Util as any).migrations, configurable: true })
  }

  return Wrapped
}

// The shape utilities a canvas in this app registers.
//
// This was inline in SvgDocumentEditor until a second canvas needed it: a
// student's annotation overlay renders over the book, and a room's shapes are
// only readable by a canvas registering the same utils. The two canvases have
// to agree, and they agree by sharing one list rather than by two lists being
// kept in step. The server half is `server/lib/sync-rooms.mjs` and is unchanged.
export function createDocumentShapeUtils() {
  // Suppress the default hover/selection indicator on highlight shapes —
  // it draws a blue path outline that competes with our text glow effect
  class QuietHighlightShapeUtil extends HighlightShapeUtil {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    override indicator() { return null as any }
  }
  const utils = defaultShapeUtils.map(u =>
    u === HighlightShapeUtil ? QuietHighlightShapeUtil : u
  )
  // Wrap every custom shape util with an error boundary so a single broken shape
  // renders an error placeholder instead of crashing the entire app.
  const customUtils = [MathNoteShapeUtil, HtmlPageShapeUtil, SvgPageShapeUtil, SvgFigureShapeUtil, TocDropTargetShapeUtil, ReadingAssistBarShapeUtil, UnderstandingLineShapeUtil, TimelineOverlayShapeUtil, ZoomableImageShapeUtil, FleetChatShapeUtil, FleetAgentsShapeUtil, FleetPillShapeUtil, FleetSearchShapeUtil, FleetInboxShapeUtil, FleetNotificationsShapeUtil, FleetReportArtifactShapeUtil, FleetSourceEditorShapeUtil, FleetDocViewShapeUtil, FleetVideoShapeUtil, DocClipShapeUtil, InlineDocShapeUtil, MiniChatShapeUtil, DocVersionShapeUtil, DocViewerStateShapeUtil, ClusterShapeUtil, EditCardShapeUtil, TerminalShapeUtil, PlaybackFrameShapeUtil, AvStickyShapeUtil, HtmlSnapshotShapeUtil, OutlineShapeUtil, GraphNodeShapeUtil, GraphExplainShapeUtil]
  return [...utils, ...customUtils.map(u => withShapeErrorBoundary(u))]
}

// The tools a canvas in this app registers.
//
// Shared for the same reason as the shape utilities: a student's annotation
// layer follows whatever tool the book is in, because the tool never chooses
// which layer a mark lands on. A canvas that had not registered `math-note`
// would be asked to enter a tool it has never heard of.
export const DOCUMENT_TOOLS = [
  BrowseTool, PenTool, SoftAxisHandTool, MathNoteTool, VoiceNoteTool, TextSelectTool, FleetChatTool, FleetAgentsTool, FleetSearchTool, FleetInboxTool, ClusterTool, PlaybackTool, TerminalTool, RibbonEraserTool, RibbonHighlightTool,
]

// The rendered document — what the pages and figures are made of. Everything
// else in a document's room is somebody's annotation, which is what makes
// "hide this layer" expressible without a second store to put marks in.
const BOOK_DOCUMENT_SHAPE_TYPES = new Set(['html-page', 'svg-page', 'svg-figure', 'zoomable-image'])

// Sync server URL for @tldraw/sync shape CRDT (WebSocket) — same as SYNC_SERVER
const SHAPE_SYNC_SERVER = SYNC_SERVER

// Initialize signal connection when the document mounts (signals go via HTTP POST + @tldraw/sync custom messages)
function useSignalInit(projectName: string) {
  useEffect(() => {
    initSignalConnection(projectName, SYNC_SERVER)
    return () => teardownSignalConnection()
  }, [projectName])
}

// Inline base64 asset store (for image uploads via AssetToolbarItem)
export const INLINE_ASSETS = {
  upload: async (_asset: any, file: File) => {
    const reader = new FileReader()
    const src = await new Promise<string>((resolve) => {
      reader.onload = () => resolve(reader.result as string)
      reader.readAsDataURL(file)
    })
    return { src }
  },
  resolve: (asset: any) => asset.props.src,
}

interface SvgDocumentEditorProps {
  document: SvgDocument
  roomId: string
  initialCamera?: { x: number; y: number; z: number; page?: string; sourcePath?: string; hasPosition?: boolean }
  classroomMarking?: boolean
  /** Hide this room's annotations, leaving the document. The book's layer, switched off. */
  annotationsHidden?: boolean
  onEditorMount?: (editor: Editor | null) => void
  /**
   * This editor is going, named rather than implied.
   *
   * A holder has to be able to tell whether the editor it is holding is the one
   * being released: a remount can run the old teardown after the replacement
   * has registered, and clearing unconditionally on `onEditorMount(null)` drops
   * the live editor. Optional, and `onEditorMount(null)` is unchanged, so
   * existing consumers behave exactly as before.
   */
  onEditorRelease?: (editor: Editor) => void
}


/**
 * VersionStamp — shows a small stack of recent build timestamps with
 * perspective-style opacity. The current (latest) version is most visible;
 * older versions fade out.
 * Updates after each build.
 */
const MAX_VISIBLE_VERSIONS = 5

function PresentationModeSwitch({ document }: { document: SvgDocument }) {
  const route = presentationRoute(window.location.pathname, window.location.search)
  const isAppRoute = route?.mode === 'app'
  const [copyAvailable, setCopyAvailable] = useState(false)
  const [copying, setCopying] = useState(false)
  const [copyStatus, setCopyStatus] = useState('')

  useEffect(() => {
    if (!isAppRoute) return
    let cancelled = false
    fetch(`${STORE_HTTP}/api/projects/${encodeURIComponent(document.name)}/copy-live`)
      .then(response => response.ok ? response.json() : null)
      .then(result => { if (!cancelled) setCopyAvailable(result?.available === true) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [document.name, isAppRoute])

  if (!route || route.mode !== 'app') return null
  // The route names the presented document. A book chapter and its deck share
  // one TLDraw page, so deriving this from the first shape on that page sends a
  // deck's Static link to its chapter instead.
  const location = route.location
  const copyLive = async () => {
    setCopying(true)
    setCopyStatus('Copying live data…')
    try {
      const response = await fetch(`${STORE_HTTP}/api/projects/${encodeURIComponent(document.name)}/copy-live`, { method: 'POST' })
      const result = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(result.error || `Copy live data failed (${response.status})`)
      setCopyStatus(`Copied ${result.shapes} live shape${result.shapes === 1 ? '' : 's'}.`)
    } catch (error) {
      setCopyStatus(error instanceof Error ? error.message : String(error))
    } finally {
      setCopying(false)
    }
  }
  const copySubmission = async () => {
    setCopying(true)
    setCopyStatus('Copying live submission…')
    try {
      const response = await fetch(`${STORE_HTTP}/api/projects/${encodeURIComponent(document.name)}/copy-submission`, { method: 'POST' })
      const result = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(result.error || `Copy live submission failed (${response.status})`)
      setCopyStatus(`Copied ${result.files} live file${result.files === 1 ? '' : 's'}.`)
    } catch (error) {
      setCopyStatus(error instanceof Error ? error.message : String(error))
    } finally {
      setCopying(false)
    }
  }

  return (
    <div style={{ position: 'fixed', top: 12, left: 12, zIndex: 10000, display: 'flex', alignItems: 'center', gap: 8 }}>
      <a
        href={presentationPathWithCourse(presentationPath('static', route.project, location, route.prefix, route.basePath), window.location.search)}
        className="presentation-mode-switch"
      >
        Static
      </a>
      {copyAvailable && (
        <button type="button" onClick={copyLive} disabled={copying} className="presentation-copy-live">
          Copy live data
        </button>
      )}
      {copyAvailable && document.name.startsWith('submission-') && (
        <button type="button" onClick={copySubmission} disabled={copying} className="presentation-copy-live">
          Copy live submission
        </button>
      )}
      {copyStatus && <span role="status">{copyStatus}</span>}
    </div>
  )
}

function VersionStamp({ document }: { document: SvgDocument }) {
  const projectName = document.name
  const editor = useEditor()
  const [sentinel, setSentinel] = useState<{ commitHash: string; buildReadyAt: number; sourceRevision: string | null; acceptSeq: number | null } | null>(null)
  const [history, setHistory] = useState<Array<{ hash: string; timestamp: number }>>([])
  const [activeIdx, setActiveIdx] = useState(0)
  const [hovering, setHovering] = useState(false)
  const [saved, setSaved] = useState<{
    sourceRevision: string | null
    acceptSeq: number | null
    buildStatus: string | null
    lastBuild: string | null
  } | null>(null)
  const prevHashRef = useRef<string | null>(null)

  // Watch the Yjs sentinel — updates exactly when the shadow git commit completes.
  // Yjs is convergent: reconnecting always delivers the latest state.
  useEffect(() => {
    if (!editor) return
    const read = () => {
      const s = editor.store.get('shape:doc-version--sentinel' as TLShapeId)
      const p = (s as any)?.props
      if (!p?.commitHash || p.commitHash === 'unknown') return null
      return {
        commitHash: p.commitHash as string,
        buildReadyAt: (p.buildReadyAt || p.timestamp || 0) as number,
        sourceRevision: typeof p.sourceRevision === 'string' ? p.sourceRevision : null,
        acceptSeq: typeof p.acceptSeq === 'number' ? p.acceptSeq : null,
      }
    }
    const v = read()
    if (v) {
      setSentinel(v)
    }
    return editor.store.listen(() => {
      const v = read()
      if (v) setSentinel(v)
    }, { source: 'remote', scope: 'all' })
  }, [editor])

  // When the commit hash changes, fetch version history for display.
  useEffect(() => {
    if (!sentinel?.commitHash || sentinel.commitHash === prevHashRef.current) return
    prevHashRef.current = sentinel.commitHash

    fetch(`/api/projects/${projectName}/history/shadow`)
      .then(r => r.ok ? r.json() : null)
      .then(raw => {
        const data: Array<{ hash: string; timestamp: number }> = raw?.versions || raw
        if (data?.length > 0) { setHistory(data.slice(0, MAX_VISIBLE_VERSIONS)); setActiveIdx(0) }
      }).catch(e => console.warn('[viewer] shadow history fetch failed:', e.message))
  }, [sentinel?.commitHash, projectName])

  // Saved side: the project record, re-read so a save with no following
  // build shows up here within seconds rather than at the next reload.
  useEffect(() => {
    let cancelled = false
    const read = async () => {
      try {
        const config = await fetchDocConfig(projectName)
        if (cancelled || !config) return
        setSaved({
          sourceRevision: config.sourceRevision ?? null,
          acceptSeq: typeof config.acceptSeq === 'number' ? config.acceptSeq : null,
          buildStatus: config.buildStatus ?? null,
          lastBuild: config.lastBuild ?? null,
        })
      } catch {
        // A failed refresh leaves the last reading rather than blanking:
        // no reading is not "current".
      }
    }
    void read()
    const offProgress = onBuildProgressSignal(() => void read())
    const timer = setInterval(() => void read(), 5000)
    return () => { cancelled = true; offProgress(); clearInterval(timer) }
  }, [projectName])

  const handleClick = useCallback((idx: number) => {
    if (idx === 0) return
    const v = history[idx]
    if (!v) return
    ;(window as any).__shadowScrubVersion?.(v)
    setActiveIdx(idx)
  }, [history])

  const verdict = describeBuildCurrency({
    renderedRevision: sentinel?.sourceRevision ?? null,
    renderedSeq: sentinel?.acceptSeq ?? null,
    savedRevision: saved?.sourceRevision ?? null,
    savedSeq: saved?.acceptSeq ?? null,
    status: saved?.buildStatus ?? null,
    lastBuild: saved?.lastBuild ?? null,
  })
  // The wheel gains one entry, red-little in the same styling, when the
  // latest save is not what the wheel shows: the save has no build (or its
  // build failed). Normal building transients stay grey — no red flash on
  // every edit.
  const savedHash = shortRevision(saved?.sourceRevision) ?? (Number.isInteger(saved?.acceptSeq) ? `·${saved?.acceptSeq}` : null)
  const unbuiltEntry = (verdict.loud || verdict.state === 'stale-building') && savedHash
    ? {
        text: `${savedHash} · ${verdict.state === 'failed' ? 'build failed' : 'not built'}`,
        title: verdict.label,
        red: verdict.loud,
      }
    : null

  if (!sentinel) {
    // No build yet: if a save exists the wheel is just the red entry.
    if (unbuiltEntry) {
      return (
        <div className="version-stamp" onPointerDown={e => e.stopPropagation()}>
          <div
            className={`version-stamp-entry${unbuiltEntry.red ? ' unbuilt' : ''}`}
            style={{ opacity: 0.85 }}
            title={unbuiltEntry.title}
          >
            {unbuiltEntry.text}
          </div>
        </div>
      )
    }
    return null
  }

  // Use history if loaded; fall back to a single synthetic entry from the sentinel.
  const display: Array<{ hash: string; timestamp: number }> = history.length > 0
    ? history
    : [{ hash: sentinel.commitHash, timestamp: sentinel.buildReadyAt }]

  return (
    <div
      className="version-stamp"
      onPointerDown={e => e.stopPropagation()}
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
    >
      {unbuiltEntry && (
        <div
          className={`version-stamp-entry${unbuiltEntry.red ? ' unbuilt' : ''}`}
          style={{ opacity: 0.85 }}
          title={unbuiltEntry.title}
        >
          {unbuiltEntry.text}
        </div>
      )}
      {display.map((v, i) => {
        // Most recent entry: use buildReadyAt (when SVGs were published) not git commit time
        const ts = i === 0 ? sentinel.buildReadyAt || v.timestamp : v.timestamp
        const hash7 = v.hash.slice(0, 7)
        const time = timeShort(ts)
        const isActive = i === activeIdx
        const baseOpacity = isActive ? 0.7 : Math.max(0.08, 0.35 - i * 0.07)
        return (
          <div
            key={v.hash}
            className={`version-stamp-entry${isActive ? ' active' : ''}`}
            style={{ opacity: baseOpacity }}
            onClick={() => handleClick(i)}
            title={`${hash7} — ${new Date(ts).toLocaleString()}`}
          >
            {time}{hovering && i === 0 && <span className="version-stamp-hash"> · {hash7}</span>}
          </div>
        )
      })}
    </div>
  )
}

/** Slide navigation wrapper — uses SlidesNavigator for spatial canvas navigation */
function SlideNavWrapper({ document }: { document: SvgDocument }) {
  const editor = useEditor()
  return <SlidesNavigator editor={editor} document={document} />
}

/**
 * Navigator for the deck in view inside a larger document.
 *
 * A deck inside a book is a book page: when the viewport is on one, it gets
 * the same navigator a solo deck has. The whole-document format check was a
 * proxy for this that stopped being true when decks got embedded in books.
 */
function BookDeckNavWrapper({ document }: { document: SvgDocument }) {
  const editor = useEditor()
  const deckFile = useValue(
    `book-deck-in-view-${document.name}`,
    () => {
      // Decks sit at the same canvas coordinates on every map page, so the hit
      // is scoped to the current TLDraw page — otherwise every map's deck
      // matches at once. The shape record knows where a doc page actually
      // landed; the loader's tldrawPageId is a pre-map id that does not
      // survive page mapping and must not be compared against the editor.
      const pageId = editor.getCurrentPageId()
      const vp = editor.getViewportPageBounds()
      const onThisPage: InViewPage[] = []
      for (const p of document.pages) {
        const rec = editor.store.get(p.shapeId)
        if (rec && rec.parentId !== pageId) continue
        // The loader sizes the authored slide, but the shape resizes itself to
        // the whole strip at runtime. Testing the loader box would drop the
        // navigator as soon as the reader moves past slide one — the hit covers
        // what is actually on screen.
        const props = (rec?.props ?? {}) as { w?: unknown; h?: unknown }
        if (rec && typeof rec.x === 'number' && typeof rec.y === 'number'
          && typeof props.w === 'number' && typeof props.h === 'number') {
          onThisPage.push({
            ...p,
            bounds: { minX: rec.x, minY: rec.y, maxX: rec.x + props.w, maxY: rec.y + props.h },
          })
        } else {
          onThisPage.push(p)
        }
      }
      return deckFileInView(onThisPage, document.slideInfo, vp)
    },
    [editor, document],
  )
  const deckDocument = useMemo(
    () => (deckFile ? presentationDocumentForRoutedDeck(document, deckFile) : null),
    [document, deckFile],
  )
  if (!deckDocument?.deckLayout) return null
  return <SlidesNavigator editor={editor} document={deckDocument} embedded />
}

/**
 * The emergency exit on the sync-failure screen.
 *
 * Takes the editor directly rather than through `useEditor`, because this renders
 * outside the tldraw tree. It is only mounted when the editor already mounted — if
 * sync died before that there is no store and nothing to save.
 *
 * It goes above the other two actions and behind a rule, so it is the first thing
 * reached and nowhere near "Clear broken shapes".
 */
function EmergencyDumpRescue({ editor, documentName }: { editor: Editor; documentName: string }) {
  const [saved, setSaved] = useState<string | null>(null)
  return (
    <div className="error-rescue">
      <p className="error-rescue-note">
        Anything you wrote that never synced is still in this tab. Save it before anything else.
      </p>
      <button className="error-rescue-btn" onClick={() => setSaved(downloadEmergencyDump(editor, documentName))}>
        {saved ? `Saved ${saved}` : 'Download everything to a file'}
      </button>
    </div>
  )
}

export function SvgDocumentEditor({ document, roomId, initialCamera, classroomMarking = false, annotationsHidden = false, onEditorMount, onEditorRelease }: SvgDocumentEditorProps) {
  // Initialize signal connection (signals via HTTP POST + @tldraw/sync custom messages)
  useSignalInit(document.name)
  useRuntimeErrorProbe(document)

  const editorRef = useRef<Editor | null>(null)
  const restoredEditorRef = useRef<Editor | null>(null)
  const initialHistoryPageHandledRef = useRef(false)

  // --- Cross-cutting refs shared by hooks ---
  const shapeIdSetRef = useRef<Set<TLShapeId>>(new Set())
  const shapeIdsArrayRef = useRef<TLShapeId[]>([])
  const updateCameraBoundsRef = useRef<((bounds: any) => void) | null>(null)
  const ensurePagesAtBottomRef = useRef<(() => void) | null>(null)
  const pageShapeRefreshRef = useRef<(() => void) | null>(null)
  // Bumped when a rebuild is reconciled into a fresh page set. It is a
  // dependency of the panel context value below: that value maps `pages` into a
  // snapshot, and without this the snapshot would keep describing the old set.
  const [layoutVersion, setLayoutVersion] = useState(0)

  // --- Screenshot capture state ---
  const [screenshotCapture, setScreenshotCapture] = useState<import('./hooks/useYjsSignals').ScreenshotCaptureState | null>(null)

  // --- Panels local toggle (hide bottom panels locally) ---
  const [panelsLocal, setPanelsLocal] = useState(true)
  const panelsLocalRef = useRef(true)
  const [editorMounted, setEditorMounted] = useState(0)
  useEffect(() => { panelsLocalRef.current = panelsLocal }, [panelsLocal])
  const togglePanelsLocal = useCallback(() => { setPanelsLocal(prev => !prev) }, [])

  // --- Hooks ---
  const projectName = document.name

  const appDocumentRoute = IS_APP_DOCUMENT_ROUTE ? presentationRoute(window.location.pathname, window.location.search) : null
  const routedAppPage = appDocumentRoute
    ? document.pages.find(page => presentationLocationMatchesPage(appDocumentRoute, page.source?.file, page.src))
    : null
  const routedDeckFile = routedAppPage?.meta?.spatialWorldDocument &&
    typeof routedAppPage.meta.materializedFile === 'string'
    ? routedAppPage.meta.materializedFile
    : null
  const routedProjectPageNumber = routedAppPage ? document.pages.indexOf(routedAppPage) + 1 : undefined
  const presentationDocument = useMemo(() => {
    // A routed book deck presents through the one-doc deck path: one page,
    // the whole-deck iframe, and the slide layout the navigator pans across —
    // the same document a solo deck loads, built from the same pieces.
    if (routedDeckFile) return presentationDocumentForRoutedDeck(document, routedDeckFile)
    if (appDocumentRoute && routedAppPage) return { ...document, pages: [routedAppPage] }
    return document
  }, [appDocumentRoute, document, routedAppPage, routedDeckFile])
  const isPresentation = document.format === 'slides' || Boolean(routedDeckFile)
  const { suppressBroadcastRef, broadcastTimerRef } = useCameraLink(editorRef, isPresentation)

  // Role only meaningful in presentation (slides) format
  useMemo(() => {
    initRole(projectName)
  }, [projectName, isPresentation])
  const role = useSyncExternalStore(subscribeRole, getRole)

  // Presentation: broadcast presenter identity.
  //
  // This used to put viewers into draft mode as well. Skip rejected draft mode
  // itself — "not the fking mode itself" — and its controls have left this
  // surface, so entering viewers into a mode they cannot see or leave would
  // strand their marks: created as drafts, never publishable. `draftMode` is
  // module state defaulting to false and is not persisted, so removing this
  // leaves it off rather than leaving anyone in it.
  //
  // The mechanism is untouched. `annotationVisibility.ts` still tracks,
  // publishes and toggles drafts for whatever mounts a control for it.
  useEffect(() => {
    if (!isPresentation) return
    if (role === 'presenter') broadcastPresenter(true)
  }, [role, isPresentation])

  const {
    proofMode, proofLoading, toggleProof,
    proofDataRef, proofModeRef, toggleProofRef,
    proofDataReady, setProofDataReady, setProofFetchSeq,
  } = useProofToggle({
    editorRef, document,
    shapeIdSetRef, shapeIdsArrayRef,
  })


  // Remap/reload warnings from reload paths (merged into buildWarnings below)
  const [remapWarnings, setRemapWarnings] = useState<BuildWarning[]>([])
  const [reloadWarnings, setReloadWarnings] = useState<BuildWarning[]>([])

  // Fleet playback — listen for BroadcastChannel and swap annotation shapes
  const playbackState = useSyncedPlayback(editorRef, projectName)

  // Spatial timeline overlay — activity scatter plot
  const { timelineActive, toggleTimeline } = useTimelineOverlay(editorRef, document, projectName)

  // Shadow history scrubber.
  //
  // The edit bridge widens the gap between the two columns, so the compare
  // column's position depends on how many builds the bridge is showing, and
  // the bridge's endpoints are the versions this hook resolves. The offset
  // therefore lands one render later, through state: the column slides out as
  // the interval loads, which is the expansion the bridge is supposed to be.
  const [bridgeColumnOffsetApplied, setBridgeColumnOffsetApplied] = useState(0)
  const {
    shadowTimeBounds, shadowActiveVersion, shadowLoading, shadowVisible,
    shadowColumnX, shadowYOffset, shadowLayoutError, shadowChangelog,
    hideShadowOverlay, handleShadowScrubTime, handleShadowStep, handleShadowScrubVersion, realignShadow,
  } = useShadowOverlay(editorRef, document, projectName, shapeIdSetRef, shapeIdsArrayRef, updateCameraBoundsRef, bridgeColumnOffsetApplied)

  const {
    bridgeVisible, bridgeLoading, bridgeError, bridgeBuilds, bridgeColumnOffset, toggleEditBridge, handOffCleanup,
    bridgeFromHash, bridgeToHash, bridgeUpperPinned, pinUpperToCompare,
  } = useEditBridge(
    editorRef,
    projectName,
    shadowActiveVersion?.hash ?? null,
    shadowTimeBounds?.newest?.hash ?? null,
    compareColumnX(document.pages),
  )
  useEffect(() => {
    setBridgeColumnOffsetApplied(bridgeColumnOffset)
  }, [bridgeColumnOffset])

  useEffect(() => {
    if (initialHistoryPageHandledRef.current || editorMounted === 0) return
    const pageNumber = Number(new URLSearchParams(window.location.search).get('page'))
    if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > document.pages.length) return
    const page = document.pages[pageNumber - 1]
    const editor = editorRef.current
    if (!editor) return
    initialHistoryPageHandledRef.current = true
    editor.centerOnPoint({
      x: page.bounds.x + page.bounds.w / 2,
      y: page.bounds.y + page.bounds.h / 2,
    })
  }, [document, editorMounted])

  // Viewer presence for build scheduling: report which source files are open
  // whenever the camera settles or the document changes, so the build queue
  // can prioritize the viewed document. Without this, viewing without
  // chatting leaves no presence (chat was the only reporter) and the
  // scheduler orders blind. Reports throttle to one per 5s inside.
  useEffect(() => {
    if (editorMounted === 0) return
    const editor = editorRef.current
    if (!editor) return
    reportDocviewViewing(editor, document)
    const stopListening = editor.store.listen(() => {
      reportDocviewViewing(editorRef.current, document)
    }, { scope: 'session', source: 'all' })
    const heartbeat = window.setInterval(() => {
      reportDocviewViewing(editorRef.current, document)
    }, 6000)
    return () => {
      stopListening()
      window.clearInterval(heartbeat)
    }
  }, [document, editorMounted])

  useMarkedExerciseHtmlAlignment(editorRef, document, editorMounted)
  // The solution chapter's own marking affordance: arrows for an instructor,
  // nothing at all for anybody else.
  const activeMarkingPairs = useSolutionChapterMarking(document, editorMounted)

  // Divider diff: draw on the gap between columns to trigger word-level diff
  useDividerDiff(editorRef, projectName, shadowActiveVersion?.hash ?? null, shadowColumnX, shadowYOffset)
  const {
    wholeDocumentDiffVisible,
    wholeDocumentDiffLoading,
    wholeDocumentDiffError,
    toggleWholeDocumentDiff,
  } = useWholeDocumentDiff(
    editorRef,
    projectName,
    shadowActiveVersion?.hash ?? null,
    document.pages.length,
    shadowColumnX,
    shadowYOffset,
  )

  // Side-by-side version comparison — relay Yjs signal to window event
  useEffect(() => {
    const unsub = onCompareSignal((data) => {
      window.dispatchEvent(new CustomEvent('tlda-compare', { detail: data }))
    })
    return unsub
  }, [])
  // Auto-open shared docs pushed via fleet
  useDocAutoOpen(editorRef, document, projectName)

  // Auxiliary mouse button (3 or 4) toggles pan mode: move mouse to pan canvas / scroll chat
  usePanMode(editorRef)

  // Sample pan-gesture frame-health into the client log (no UI; sink-only metric)
  usePanPerfLog(editorRef, editorMounted)

  // Capture a JS self-profile whenever the main thread stalls, so a real stack
  // names what is eating it instead of it being inferred (no UI; capped + rate-limited)
  useLongTaskProfileLog()

  useYjsSignals({
    editorRef, editorMounted, document,
    proofDataRef, setProofDataReady, setProofFetchSeq,
    panelsLocalRef,
    setScreenshotCapture,
    onReloadResult: useCallback((result: ReloadResult | null) => {
      if (!result) {
        setRemapWarnings([])
        setReloadWarnings([])
        return
      }
      setReloadWarnings([])
      if (result.layoutChanged) {
        // The page set was rebuilt from the manifest: bump the version so the
        // panel context re-maps the fresh pages, and refresh the captured page
        // shape ids and camera bounds that still describe the old set.
        setLayoutVersion(v => v + 1)
        pageShapeRefreshRef.current?.()
      }
      if (result.remapResult && result.remapResult.failed > 0) {
        const { failed, total } = result.remapResult
        setRemapWarnings([{
          message: `${failed}/${total} annotations couldn't remap after rebuild`,
          category: 'remap' as const,
        }])
      } else {
        setRemapWarnings([])
      }
    }, []),
    onReloadError: useCallback((message: string) => {
      setReloadWarnings([{ message, category: 'reload' as const }])
    }, []),
  })

  // --- Build error state ---
  const [buildErrors, setBuildErrors] = useState<BuildError[]>([])
  const [texWarnings, setTexWarnings] = useState<BuildWarning[]>([])

  useEffect(() => {
    return onBuildStatusSignal((signal) => {
      const errors = signal.errors || []
      setBuildErrors(errors)
      setTexWarnings((signal.warnings || []).map(w => ({ ...w, category: 'tex' as const })))
    })
  }, [])

  const pillWarnings = useMemo(() => [...remapWarnings, ...reloadWarnings], [remapWarnings, reloadWarnings])
  const buildWarnings = useMemo(() => [...texWarnings, ...pillWarnings], [texWarnings, pillWarnings])

  // Guard: skip keyboard shortcuts when a DOM input/textarea has focus
  function isInputFocused() {
    const tag = window.document.activeElement?.tagName
    return tag === 'INPUT' || tag === 'TEXTAREA' || (window.document.activeElement as HTMLElement)?.isContentEditable
  }

  // Keyboard shortcut: 'i' or ':' to enter math note in vim mode
  // Track last-edited note so 'i' with nothing selected re-enters it
  const lastEditedNoteRef = useRef<string | null>(null)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'i' && e.key !== ':') return
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (isInputFocused()) return
      const editor = editorRef.current
      if (!editor) return
      if (editor.getEditingShapeId()) return
      const selected = editor.getSelectedShapeIds()
      let targetId: string | null = null
      if (selected.length === 1) {
        const shape = editor.getShape(selected[0])
        if (shape && (shape.type as string) === 'math-note') {
          targetId = shape.id
        }
      } else if (selected.length === 0 && lastEditedNoteRef.current) {
        // Nothing selected — try re-entering last edited note
        const shape = editor.getShape(lastEditedNoteRef.current as any)
        if (shape && (shape.type as string) === 'math-note') {
          targetId = shape.id
          editor.select(shape.id)
        } else {
          lastEditedNoteRef.current = null
        }
      }
      if (!targetId) return
      e.preventDefault()

      setMathNoteEntryMode(e.key as 'i' | ':')
      editor.setEditingShape(targetId as any)
      lastEditedNoteRef.current = targetId
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [])

  // Mark html.is-scrolling during active wheel scroll so CSS can suppress opacity transitions.
  // wheel fires for all scroll input: mouse wheel, Magic Mouse, trackpad.
  // Logitech Lift pan mode is handled in CSS via body.tlda-pan-mode (set by usePanMode).
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const onWheel = () => {
      globalThis.document.documentElement.classList.add('is-scrolling')
      clearTimeout(timer)
      timer = setTimeout(() => globalThis.document.documentElement.classList.remove('is-scrolling'), 400)
    }
    window.addEventListener('wheel', onWheel, { passive: true })
    return () => {
      window.removeEventListener('wheel', onWheel)
      clearTimeout(timer)
      globalThis.document.documentElement.classList.remove('is-scrolling')
    }
  }, [])

  // Track last-edited note across all entry methods (double-click, etc.)
  useEffect(() => {
    const editor = editorRef.current
    if (!editor) return
    return editor.store.listen(() => {
      const editingId = editor.getEditingShapeId()
      if (editingId) {
        const shape = editor.getShape(editingId)
        if (shape && (shape.type as string) === 'math-note') {
          lastEditedNoteRef.current = editingId
        }
      }
    }, { scope: 'session' })
  }, [])

  // n/p keyboard shortcuts for multipage HTML: switch TLDraw pages
  useEffect(() => {
    if (document.format !== 'html') return

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (isInputFocused()) return
      if (e.key !== 'n' && e.key !== 'p') return
      const editor = editorRef.current
      if (!editor) return
      if (editor.getEditingShapeId()) return

      e.preventDefault()
      const pages = editor.getPages()
      if (pages.length <= 1) return
      const currentIdx = pages.findIndex(p => p.id === editor.getCurrentPageId())
      if (currentIdx < 0) return

      if (e.key === 'n' && currentIdx < pages.length - 1) {
        editor.setCurrentPage(pages[currentIdx + 1].id)
      } else if (e.key === 'p' && currentIdx > 0) {
        editor.setCurrentPage(pages[currentIdx - 1].id)
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [document])


  const components = useMemo<TLComponents>(
    () => {
      // One chrome, every format. Presenting a document is a way of looking at
      // it, not a different application, so it carries the controls the document
      // carries. This used to be a ternary on `isPresentation` that dropped
      // RibbonLane, ProvenancePanel and ProvenanceInline — three of twenty-one —
      // which is what made the presentation surface's controls "not the usual
      // ones."
      //
      // The classroom drops the fleet controls and the version stamp, and adds
      // the recordings entry point. Everything else is the same list.
      const chrome = <>
        <SpatialWorldMap projectName={projectName} projectTitle={document.title || projectName} />
        <RibbonLane /><ProvenancePanel /><ProvenanceInline /><DocumentPanel /><PhoneOverlay />
        <HighlighterButton /><VoiceNoteButton /><MicToggleButton /><VoiceTargetFollower />
        <SemanticHighlightPill />
        {!USES_DOCUMENT_ROUTE_CONTROLS && <AgentAttentionCanvas />}
        <RecognizeButton />
        <BottomPanelsSlot /><AgentPillSlot /><HighlighterSlider /><ToolNameHud />
        <SlideNavSlot />
        {!USES_DOCUMENT_ROUTE_CONTROLS && <VersionStampSlot />}
        {!USES_DOCUMENT_ROUTE_CONTROLS && <FleetToolGhost />}
        {!USES_DOCUMENT_ROUTE_CONTROLS && <FleetNudgeGuides />}
        <ChromeConditions />
      </>
      return {
        PageMenu: null,
        SharePanel: null,
        MainMenu: null,
        // Phone: drop the TLDraw/Format toolbar entirely — most tools aren't usable
        // on a phone (Skip's call). The phone control scheme is the bottom-right
        // button cluster instead. iPad/tablet presentation keeps normal chrome.
        Toolbar: () => IS_PHONE ? null : <FormatToolbar format={document.format} />,
        // Same buttons while presenting. Exiting pen mode is not something a
        // presenter needs less than a reader does, and the comment above already
        // said presentation keeps normal chrome while the code removed it.
        HelperButtons: () => <PenHelperButtons format={document.format} />,
        InFrontOfTheCanvas: () => chrome,
      }
    },
    [document, projectName]
  )

  // Stable doc info — only changes when a different document loads
  const projectContextValue = useMemo(() => ({
    projectName,
    title: presentationDocument.title || presentationDocument.name,
    format: presentationDocument.format,
    pages: presentationDocument.pages.map(p => ({
      bounds: { x: p.bounds.x, y: p.bounds.y, width: p.bounds.width, height: p.bounds.height },
      width: p.width,
      height: p.height,
      textData: p.textData,
      shapeId: p.shapeId,
      tldrawPageId: p.tldrawPageId,
      title: typeof p.meta?.spatialWorldTitle === 'string' ? p.meta.spatialWorldTitle : undefined,
      presentationLocation: typeof p.meta?.materializedFile === 'string'
        ? p.meta.materializedFile.replace(/^app\//, '')
        : undefined,
    })),
    targets: presentationDocument.targets,
    projectPageNumber: routedDeckFile ? undefined : routedProjectPageNumber,
  }), [projectName, presentationDocument, routedDeckFile, routedProjectPageNumber, layoutVersion])

  // Volatile panel state — toggles, loading flags, history, etc.
  const panelContextValue = useMemo(() => ({
    proofPairs: proofDataReady ? proofDataRef.current?.pairs : undefined,
    proofMode,
    onToggleProof: toggleProof,
    proofLoading,
    role,
    onToggleRole: toggleRole,
    panelsLocal,
    onTogglePanelsLocal: togglePanelsLocal,
    buildErrors,
    buildWarnings,
    timelineActive,
    onToggleTimeline: toggleTimeline,
    shadowActiveVersion,
    wholeDocumentDiffVisible,
    wholeDocumentDiffLoading,
    wholeDocumentDiffError,
    onToggleWholeDocumentDiff: shadowActiveVersion ? toggleWholeDocumentDiff : undefined,
    bridgeVisible,
    bridgeLoading,
    bridgeError,
    bridgeBuildCount: bridgeBuilds.length,
    // The bridge expands a comparison, so it is offered only once there is one.
    onToggleEditBridge: shadowActiveVersion ? toggleEditBridge : undefined,
    // Offered only with an interval on screen: an empty brief helps nobody.
    onHandOffCleanup: bridgeVisible && bridgeBuilds.length > 0 ? handOffCleanup : undefined,
    bridgeFromHash,
    bridgeToHash,
    bridgeUpperPinned,
    onPinBridgeUpper: bridgeVisible ? pinUpperToCompare : undefined,
  }), [proofMode, proofLoading, proofDataReady, toggleProof, role, panelsLocal, togglePanelsLocal, buildErrors, buildWarnings, timelineActive, toggleTimeline, shadowVisible, shadowActiveVersion, wholeDocumentDiffVisible, wholeDocumentDiffLoading, wholeDocumentDiffError, toggleWholeDocumentDiff, bridgeVisible, bridgeLoading, bridgeError, bridgeBuilds.length, toggleEditBridge, handOffCleanup, bridgeFromHash, bridgeToHash, bridgeUpperPinned, pinUpperToCompare])

  // Hide non-owned fleet shapes (belong to another user or orphans). Owned fleet
  // shapes must remain visible to custom WM viewports; the HUD renders from the
  // same editor/store, not a copy store. Video is the exception: local self-view
  // stays owner-scoped inside FleetVideoShape, but remote camera tiles must be
  // renderable by receivers.
  const getShapeVisibility = useCallback((shape: any) => {
    if (FLEET_SHAPE_TYPES.has(shape.type)) {
      if (shape.type === 'fleet-video') return undefined
      if (!isMyFleetShape(shape)) return 'hidden' as const
    }
    // Hiding this room's annotation layer. The document itself is not part of
    // that layer and stays: hiding the class's marks must not hide the book
    // they are written on.
    if (annotationsHidden && !BOOK_DOCUMENT_SHAPE_TYPES.has(shape.type)) return 'hidden' as const
    return undefined
  }, [annotationsHidden])

  const shapeUtils = useMemo(() => {
    const all = createDocumentShapeUtils();
    (window as any).__tldraw_shape_utils__ = all
    return all
  }, [])
  const bindingUtils = useMemo(() => [...defaultBindingUtils], [])
  const isPhone = isPhoneViewport()
  const tools = useMemo(() => DOCUMENT_TOOLS, [])

  // --- @tldraw/sync: shape CRDT sync ---
  const syncUri = useMemo(
    () => () => appendToken(`${SHAPE_SYNC_SERVER}/sync/${roomId}`),
    [roomId]
  )
  const onCustomMessage = useCallback((data: any) => {
    // Signals from server's broadcastSignal (e.g., POST /signal endpoint)
    if (data?.key) dispatchSignalDirect(data.key, data)
  }, [])
  const storeWithStatus = useSync({
    uri: syncUri,
    shapeUtils,
    bindingUtils,
    assets: INLINE_ASSETS,
    onCustomMessageReceived: onCustomMessage,
  })
  // useSync returns a NEW object on every status change, and the live-perf probe is
  // installed once from onMount — so a closure over `storeWithStatus` freezes at the
  // mount-time value and the sampler reports "online" forever. Read through a ref
  // that every render refreshes instead.
  const syncStatusRef = useRef(storeWithStatus)
  syncStatusRef.current = storeWithStatus

  // A copy whose pages are files can show its book without the sync server: the
  // pages come from the file host, and the room carries only what people drew on
  // them. If the room has not delivered within the grace window, or has refused,
  // mount the canvas on a local store so the reader still gets the book. Once
  // given up it stays local; reloading is what retries the room.
  const [syncGaveUp, setSyncGaveUp] = useState(false)
  useEffect(() => {
    if (PAGES_FROM !== 'files' || syncGaveUp || storeWithStatus.status === 'synced-remote') return
    const timer = window.setTimeout(() => setSyncGaveUp(true), SYNC_BLOCK_WAIT_MS)
    return () => window.clearTimeout(timer)
  }, [storeWithStatus.status, syncGaveUp])
  const localStore = useMemo(
    () => (PAGES_FROM === 'files' ? createTLStore({ shapeUtils, bindingUtils, assets: INLINE_ASSETS }) : null),
    [shapeUtils, bindingUtils],
  )
  const readLocally = localStore !== null && (syncGaveUp || storeWithStatus.status === 'error')

  // Reconcile page shapes once the room snapshot has landed. The mount-time
  // sweep in setupSvgEditor runs against a pre-hydration store, so shapes the
  // document no longer owns (deleted loader paths, renamed pages) hydrate
  // afterwards and are never swept -- they sit beside the fresh pages until
  // something looks at the store again. This is that look: the create path is
  // idempotent, so re-running it only updates URLs and deletes the stale.
  // Once per document; a room that never syncs has no remote shapes to sweep.
  const reconciledAfterSyncRef = useRef<string | null>(null)
  useEffect(() => {
    if (storeWithStatus.status !== 'synced-remote') return
    const editor = editorRef.current
    if (!editor || !document) return
    const key = `${roomId}:${document.name}`
    if (reconciledAfterSyncRef.current === key) return
    reconciledAfterSyncRef.current = key
    syncDocumentShapes(editor, document)
    reconcileFigureReportsAfterHydration(document.pages.map((page) => page.shapeId))
  }, [storeWithStatus.status, roomId, document])

  // Override toolbar to replace note with math-note
  const overrides = useMemo(() => ({
    tools: (_editor: Editor, tools: any) => {
      // Add math-note tool definition
      tools['math-note'] = {
        id: 'math-note',
        icon: 'tool-note',
        label: 'Math Note',
        kbd: 'm',
        onSelect: () => _editor.setCurrentTool('math-note'),
      }
      // Override the 'note' tool to activate math-note instead
      if (tools['note']) {
        tools['note'] = {
          ...tools['note'],
          onSelect: () => _editor.setCurrentTool('math-note'),
        }
      }
      // Register text-select tool (kbd 't') with I-beam icon
      tools['text-select'] = {
        id: 'text-select',
        icon: (<svg className="tlui-icon" style={{ backgroundColor: 'transparent' }} width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
          <path d="M7 3h4M7 15h4M9 3v12" />
        </svg>) as any,
        label: 'Select Text',
        kbd: 't',
        onSelect: () => _editor.setCurrentTool('text-select'),
      }
      // Register fleet shape placement tools (toolbar overflow only, no kbd shortcut)
      tools['fleet-chat'] = {
        id: 'fleet-chat',
        icon: (<svg className="tlui-icon" style={{ backgroundColor: 'transparent' }} width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        </svg>) as any,
        label: 'Fleet Chat',
        onSelect: () => _editor.setCurrentTool('fleet-chat'),
      }
      tools['fleet-agents'] = {
        id: 'fleet-agents',
        icon: (<svg className="tlui-icon" style={{ backgroundColor: 'transparent' }} width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="9" cy="7" r="4" />
          <path d="M3 21v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2" />
          <path d="M16 3.13a4 4 0 0 1 0 7.75" />
          <path d="M21 21v-2a4 4 0 0 0-3-3.85" />
        </svg>) as any,
        label: 'Fleet Agents',
        onSelect: () => _editor.setCurrentTool('fleet-agents'),
      }
      tools['fleet-search'] = {
        id: 'fleet-search',
        icon: (<svg className="tlui-icon" style={{ backgroundColor: 'transparent' }} width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="11" cy="11" r="8" />
          <line x1="21" y1="21" x2="16.65" y2="16.65" />
        </svg>) as any,
        label: 'Fleet Search',
        onSelect: () => _editor.setCurrentTool('fleet-search'),
      }
      tools['fleet-inbox'] = {
        id: 'fleet-inbox',
        icon: (<svg className="tlui-icon" style={{ backgroundColor: 'transparent' }} width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <polyline points="22 12 16 12 14 15 10 15 8 12 2 12" />
          <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
        </svg>) as any,
        label: 'Fleet Inbox',
        onSelect: () => _editor.setCurrentTool('fleet-inbox'),
      }
      // Register browse tool — pointer with starburst sparkle (interactive pages)
      tools['select'] = {
        id: 'select',
        icon: (<svg className="tlui-icon" style={{ backgroundColor: 'transparent' }} width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          {/* Smaller pointer arrow, shifted down-left */}
          <path d="M2 4.5l1 11 2.8-3.5 4.2 1.8L2 4.5z" fill="currentColor" stroke="none" />
          <path d="M2 4.5l1 11 2.8-3.5 4.2 1.8L2 4.5z" fill="none" />
          {/* Starburst sparkle — 8 spikes, prominent */}
          {(() => {
            const cx = 12.5, cy = 5.5, rOuter = 5, rInner = 1.8, spikes = 8
            const pts = []
            for (let i = 0; i < spikes * 2; i++) {
              const angle = (i * Math.PI) / spikes - Math.PI / 2
              const r = i % 2 === 0 ? rOuter : rInner
              pts.push(`${+(cx + Math.cos(angle) * r).toFixed(1)},${+(cy + Math.sin(angle) * r).toFixed(1)}`)
            }
            return <polygon points={pts.join(' ')} fill="currentColor" stroke="none" />
          })()}
        </svg>) as any,
        label: 'Browse',
        onSelect: () => _editor.setCurrentTool('select'),
      }
      // Register cluster tool — server/grid icon
      tools['cluster'] = {
        id: 'cluster',
        icon: (<svg className="tlui-icon" style={{ backgroundColor: 'transparent' }} width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          {/* Server rack outline */}
          <rect x="2" y="2" width="14" height="5" rx="1" />
          <rect x="2" y="8" width="14" height="5" rx="1" />
          {/* Status dots */}
          <circle cx="13.5" cy="4.5" r="0.8" fill="currentColor" stroke="none" />
          <circle cx="13.5" cy="10.5" r="0.8" fill="currentColor" stroke="none" />
          {/* Progress bar hint */}
          <line x1="4" y1="15" x2="9" y2="15" strokeWidth="2" />
          <line x1="9" y1="15" x2="14" y2="15" strokeWidth="1" strokeOpacity="0.3" />
        </svg>) as any,
        label: 'Cluster Monitor',
        onSelect: () => _editor.setCurrentTool('cluster'),
      }
      // Register playback-frame tool (kbd 'p')
      tools['playback-frame'] = {
        id: 'playback-frame',
        icon: (<svg className="tlui-icon" style={{ backgroundColor: 'transparent' }} width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <rect x="2" y="3" width="14" height="12" rx="2" />
          <polygon points="7,7 7,11 12,9" fill="currentColor" stroke="none" />
        </svg>) as any,
        label: 'Playback',
        kbd: 'p',
        onSelect: () => _editor.setCurrentTool('playback-frame'),
      }
      return tools
    },
  }), [])

  // The navigator element rendered by SlideNavSlot in chrome. Memoized on
  // its true inputs so ambient parent renders do not even reconcile the
  // navigator; the element renders inside the Tldraw tree, so the wrappers'
  // useEditor/useValue resolve there. Same mount conditions as before this
  // move (solo/routed vs embedded book). It sits above the sync-error return
  // below because it is a hook and that return is not allowed to skip any.
  const slideNavContent = useMemo(
    () => (isPresentation
      ? <SlideNavWrapper document={presentationDocument} />
      : <BookDeckNavWrapper document={document} />),
    [isPresentation, presentationDocument, document],
  )

  // --- Sync error handling ---
  // When the sync store hits an error (e.g. ValidationError from unknown shape types),
  // show an error screen instead of an infinite spinner. Keep this after EVERY hook in
  // SvgDocumentEditor: a hook below this return changes the hook count when the error
  // state is entered, and React error #300 then replaces this screen instead.
  //
  // The ToC panel's copy of the emergency exit is unreachable from here: DocumentPanel
  // is a <Tldraw> components override, and this branch returns before <Tldraw> renders.
  // So the one screen that means sync has failed permanently is the one screen the
  // hatch was missing from, while the unsynced shapes are still in the store in memory
  // and "Clear broken shapes" is on offer. Second call site, same function.
  if (storeWithStatus.status === 'error' && !readLocally) {
    const err = storeWithStatus.error
    const errMsg = err?.message || String(err) || 'Unknown sync error'
    const isValidation = errMsg.includes('Validation') || errMsg.includes('validation') || errMsg.includes('INVALID_RECORD')

    // A version mismatch is not a broken document, and it must not be offered a
    // destructive remedy. `TLSyncRoom` closes with CLIENT_TOO_OLD when this tab
    // predates a shape-schema change, or SERVER_TOO_OLD when the server was
    // rolled back behind it. In both cases the work is intact on both sides of
    // the wire and there is nothing to clear — "Clear broken shapes" would
    // delete this document's shapes to fix a problem that is entirely about
    // which code is loaded where.
    //
    // We deploy several times a night and tabs stay open for days, so this is
    // the ordinary way a long-lived tab stops syncing rather than a rarity.
    // See docs/current-main-architecture.md, "A schema change on deploy stops a
    // long-lived tab forever".
    //
    // And the fix is not to reload underneath someone. The tab says what
    // happened and leaves the timing to the person.
    const reason = (err as { reason?: string } | undefined)?.reason || ''
    const staleTab = reason === 'CLIENT_TOO_OLD' || errMsg.includes('CLIENT_TOO_OLD')
    const staleServer = reason === 'SERVER_TOO_OLD' || errMsg.includes('SERVER_TOO_OLD')
    if (staleTab || staleServer) {
      return (
        <div className="App">
          <div className="ErrorScreen">
            <div className="error-icon">⚠</div>
            <h2 className="error-title">
              {staleTab ? 'This tab is running older code than the server' : 'The server is running older code than this tab'}
            </h2>
            <p className="error-message">
              Nothing is lost. Your work is on the server and this tab still holds what you were looking at —
              they have just stopped talking, because a shape changed shape between the two of them.
            </p>
            <p className="error-message">
              {staleTab
                ? 'Open this document in a new tab whenever it suits you, and it will pick up where this one left off.'
                : 'This clears itself when the server catches up. Nothing to do.'}
            </p>
            {editorRef.current && (
              <EmergencyDumpRescue editor={editorRef.current} documentName={document.name} />
            )}
            <div style={{ display: 'flex', gap: 12, marginTop: 16 }}>
              <a className="error-home-link" href="/">← All documents</a>
            </div>
          </div>
        </div>
      )
    }

    return (
      <div className="App">
        <div className="ErrorScreen">
          <div className="error-icon">⚠</div>
          <h2 className="error-title">Document sync failed</h2>
          <p className="error-message" style={{ whiteSpace: 'pre-wrap', fontFamily: 'monospace', fontSize: '0.8rem' }}>{errMsg}</p>
          {isValidation && (
            <p className="error-message" style={{ marginTop: 8 }}>
              Schema validation error — a shape prop type mismatch between client and server.
              Check server logs for the specific field that failed validation.
            </p>
          )}
          {editorRef.current && (
            <EmergencyDumpRescue editor={editorRef.current} documentName={document.name} />
          )}
          <div style={{ display: 'flex', gap: 12, marginTop: 16 }}>
            <button
              className="error-clear-btn"
              onClick={async () => {
                try {
                  const resp = await fetch(`/api/projects/${document.name}/sync/clear`, { method: 'POST' })
                  if (resp.ok) window.location.reload()
                  else alert(`Failed to clear: ${resp.statusText}`)
                } catch (e) {
                  alert(`Failed to clear: ${(e as Error).message}`)
                }
              }}
            >
              Clear broken shapes
            </button>
            <a className="error-home-link" href="/">← All documents</a>
          </div>
        </div>
      </div>
    )
  }

  const defaultAppDocViewPlacement = document.format === 'slides' || routedAppPage?.meta?.spatialWorldDocument
    ? 'above'
    : 'here'

  // Bottom panels content — passed via context into InFrontOfTheCanvas
  const bottomPanelsContent = (
    <>
      <div className="bottom-panels">
        {/* Picking a student opens a marking sticky with the solution and the
            answer on it (classroom/MarkingSticky.tsx); the sticky is returned
            to the student from its own transport. */}
        {activeMarkingPairs.length > 0 && editorRef.current && (
          <>
            <SelectedAnswers pairs={activeMarkingPairs} editor={editorRef.current} projectName={projectName} />
            <MarkingSticky pairs={activeMarkingPairs} editor={editorRef.current} projectName={projectName} />
          </>
        )}
        {/* `position: fixed`. It self-nulls without marking params, so
            non-marking surfaces mounting this document see nothing. */}
        <MarkingLifecycle />
        {classroomMarking && editorRef.current && document.pages[0]?.shapeId && document.pages[1]?.shapeId && (
        <ClassroomConnectorOverlay
          editor={editorRef.current}
          submissionShapeId={document.pages[0].shapeId}
          solutionShapeId={document.pages[1].shapeId}
        />
      )}
      {screenshotCapture && editorRef.current && (
        <ScreenshotCapture
          mainEditor={editorRef.current}
          capture={screenshotCapture}
          onClose={() => setScreenshotCapture(null)}
        />
      )}
      {panelsLocal && getFormatConfig(document.format).showScrollyOverlay && editorMounted && editorRef.current && (
        <ScrollyOverlay mainEditor={editorRef.current} />
      )}
      {shadowVisible && shadowTimeBounds && (
        <ShadowHistoryOverlay
          timeBounds={shadowTimeBounds}
          activeVersion={shadowActiveVersion ?? null}
          loading={shadowLoading}
          layoutError={shadowLayoutError}
          onScrubTime={handleShadowScrubTime}
          onStep={handleShadowStep}
          onJumpOldest={shadowTimeBounds ? () => handleShadowScrubVersion(shadowTimeBounds.oldest) : undefined}
          onClose={hideShadowOverlay}
          onRealign={realignShadow}
          onToggleWholeDocumentDiff={shadowActiveVersion ? toggleWholeDocumentDiff : undefined}
          wholeDocumentDiffVisible={wholeDocumentDiffVisible}
          wholeDocumentDiffLoading={wholeDocumentDiffLoading}
          wholeDocumentDiffError={wholeDocumentDiffError}
          onToggleEditBridge={shadowActiveVersion ? toggleEditBridge : undefined}
          bridgeVisible={bridgeVisible}
          bridgeLoading={bridgeLoading}
          bridgeError={bridgeError}
          bridgeBuildCount={bridgeBuilds.length}
          changelog={shadowChangelog.commits.length > 0 ? shadowChangelog : undefined}
        />
      )}
      <div className="build-pills-row">
        <PresentationModeSwitch document={document} />
        {storeWithStatus.status === 'synced-remote' && storeWithStatus.connectionStatus === 'offline' && (
          <span className="sync-offline-badge" title="Connection lost — signals and sync paused">⚡ offline</span>
        )}
        <BookLayersSlot />
        {/* The draft-mode pills are gone from this row.
         *
         * Skip, 2026-09-02 03:45:47 EDT: "yeah, the draft mode layer icons were
         * suppsoed to be borrowed; not the fking mode itself." Both of these sat
         * where the layers control now sits, and `AnnotationVisibilityPill` is a
         * pill with a stacked-layers glyph whose "layers" are own-versus-others'
         * annotations at three opacities — a different thing wearing the same
         * word, and the thing he was looking at when he called the layers UI
         * draft mode. Leaving them beside the real control would offer him two
         * layer menus, one of which he has rejected.
         *
         * The draft mechanism itself is untouched: `annotationVisibility.ts`
         * still tracks drafts, publishes them, and toggles the mode for whatever
         * mounts a control for it. Nothing on this surface enters anyone into
         * that mode — see the presenter-broadcast effect above, which used to
         * and no longer does. */}
        <FollowingBadge />
        <PlaybackPill state={playbackState} />
        {editorRef.current && (
          <LiveRoomAudio
            projectName={document.name}
            editor={editorRef.current}
          />
        )}
        <SyncErrorPill />
        <RecorderErrorPill />
        <BuildErrorPill />
        <BuildWarningPill warnings={pillWarnings}>
          <BuildProgressPill document={document} />
        </BuildWarningPill>
        {!USES_DOCUMENT_ROUTE_CONTROLS && editorRef.current && <FleetIconPill mainEditor={editorRef.current} />}
        {USES_DOCUMENT_ROUTE_CONTROLS && editorRef.current && (
          <ClassroomPlaybackPill
            mainEditor={editorRef.current}
            defaultPlacement={IS_APP_DOCUMENT_ROUTE ? defaultAppDocViewPlacement : undefined}
            routeScoped={IS_APP_DOCUMENT_ROUTE}
          />
        )}
        {/* Build errors: red BuildErrorPill (reads errorsJson from the doc-version sentinel) */}
      </div>
      {!USES_DOCUMENT_ROUTE_CONTROLS && editorRef.current && (
        <FleetHUD mainEditor={editorRef.current} />
      )}
      {USES_DOCUMENT_ROUTE_CONTROLS && editorRef.current && (
        <ClassroomDocViewPlayback mainEditor={editorRef.current} />
      )}
      {/* Classroom playback lives in a real fleet-docview shape, toggled from
          the classroom pill in the build-pills row above. The fixed panel that
          used to sit here is gone: it was its own chrome rather than a shape,
          which is why it never looked like the dock it embedded. */}
      </div>
      {editorRef.current && (
        <div className="managed-surface-overlay-owner">
          <AnnotationViewer mainEditor={editorRef.current} />
        </div>
      )}
    </>
  )

  // AgentPill replaced by FleetIconPill in build-pills-row
  const agentPillContent = null

  const versionStampContent = <VersionStamp document={document} />

  // HTML books use one TLDraw page per chapter or tab group. TLDraw's default
  // cap is lower than some books, which otherwise leaves later chapter shapes
  // without pages and makes their TOC targets inert.
  const documentPageLimit = document.format === 'html'
    ? Infinity
    : Math.max(
        defaultTldrawOptions.maxPages,
        new Set(document.pages.map(page => page.tldrawPageId).filter(Boolean)).size,
      )

  return (
    <>
    <ProjectContext.Provider value={projectContextValue}>
    <PanelContext.Provider value={panelContextValue}>
    <BottomPanelsContext.Provider value={bottomPanelsContent}>
    <AgentPillContext.Provider value={agentPillContent}>
    <VersionStampContext.Provider value={versionStampContent}>
    <SlideNavContext.Provider value={slideNavContent}>
    <SyncBlockedOverlay
      key={storeWithStatus.status === 'synced-remote' ? 'synced' : 'unsynced'}
      status={readLocally ? 'synced-remote' : storeWithStatus.status}
    />
    <Tldraw
        key={readLocally ? 'local' : 'room'}
        store={readLocally ? localStore : storeWithStatus}
        licenseKey={LICENSE_KEY}
        shapeUtils={shapeUtils}
        tools={tools}
        options={{ maxPages: documentPageLimit }}
        overrides={overrides}
        getShapeVisibility={getShapeVisibility}
        onMount={(editor) => {
          const cleanupFleetPillReclaimer = installFleetPillReclaimer(editor)
          const cleanupProjectLayerModel = installProjectLayerModel(editor)
          // Give the window manager its layers and the resolver that says which
          // one a shape is in, before anything asks. Every other WM consumer
          // reaches this core through getEditorWMCore, so installing at mount is
          // what makes membership a property of the editor rather than of
          // whichever surface happened to mount first.
          installTldaShapeLayers(editor)
          // Expose editor for debugging/puppeteer access
          ;(window as unknown as { __tldraw_editor__: Editor }).__tldraw_editor__ = editor
          editorRef.current = editor
          onEditorMount?.(editor)
          // A hidden shape must not stay selected. TLDraw refuses to SELECT a
          // hidden shape (hit-testing checks isShapeHidden) but never DESELECTS
          // one that becomes hidden later, and the selection foreground draws
          // from getSelectedShapeIds() with no visibility filter — so the drag
          // handles render over a shape that isn't there. isShapeHidden is a
          // reactive computed, so this re-runs whenever a verdict changes.
          react('prune-hidden-from-selection', () => {
            const ids = editor.getSelectedShapeIds()
            if (ids.length === 0) return
            const visible = ids.filter(id => !editor.isShapeHidden(id))
            if (visible.length === ids.length) return
            editor.run(() => editor.setSelectedShapes(visible), { history: 'ignore' })
          })
          installLivePerfProbe(editor, document, roomId, {
            getSyncStatus: () => {
              const current = syncStatusRef.current
              return {
                status: current.status,
                connectionStatus: 'connectionStatus' in current ? current.connectionStatus : null,
              }
            },
          })
          setEditorMounted(v => v + 1)
          probe.record('startup', 'startup-tldraw-mount', performance.now() - _pageLoadStart, {
            shapeCount: editor.getCurrentPageShapes().length,
          })

          // Snapping is off, everywhere, always. Skip noticed a sticky jumping
          // as he dragged it: "we should just disable snap to grid entirely."
          // It is a tldraw user preference, so it persists per browser profile
          // and would otherwise come back on a machine where it was ever on.
          editor.user.updateUserPreferences({ colorScheme: getStoredScheme(), isSnapMode: false })

          // Patch isInAny NARROWLY for SelectionFg only.
          // tldraw's SelectionFg checks isInAny("select.idle","select.pointing_selection",
          // "select.pointing_shape","select.crop.idle") to decide whether to show handles.
          // BrowseTool uses browse.* states, so handles are hidden. We detect the exact
          // 4-arg SelectionFg call and remap it — leaving all other isInAny callers untouched.
          const FG_PATHS = new Set(['select.idle','select.pointing_selection','select.pointing_shape','select.crop.idle'])
          const origIsInAny = editor.isInAny.bind(editor)
          ;(editor as any).isInAny = (...paths: string[]) => {
            const result = origIsInAny(...paths)
            if (result) return result
            // Only remap the exact SelectionFg call (4 paths, all in FG_PATHS)
            if (paths.length === 4 && paths.every((p: string) => FG_PATHS.has(p))) {
              return origIsInAny('browse.idle') ||
                     origIsInAny('browse.pointing_selection') ||
                     origIsInAny('browse.pointing_shape')
            }
            return false
          }

          // Set up hyperref link navigation: update fleet-docview shapes
          // Load source map (labels index) for ref resolution.
          // For multi-target docs, pass targets so per-target source-maps are merged
          // with global page offsets — the bare alias only covers the primary target.
          // The same question as the annotation anchor asks, and for the same
          // reason: a source map is a LaTeX build artifact, so ask whether this
          // document has source mapping rather than listing the formats that do
          // not. The old test was a negative against HTML_PAGE_FORMATS plus an
          // inline ['png','slides'] literal repeated at four sites — the drift
          // that shared/document-formats.mjs was written to end, still spelled
          // out by hand here.
          //
          // A PDF reaches this line with pages and a targets array, so under the
          // old test it would fetch a labels index that no build ever wrote.
          if (hasSourceMapping(document)) {
            sourceMap.load(document.name, document.targets?.map(t => ({ name: t.name, pages: t.pages })))
          }

          setNavigateToAnchor((anchorId: string, title: string) => {
            let page = -1
            let yTop = 0, yBottom = PDF_HEIGHT
            let labelForRegion = anchorId

            // 1. Resolve page from source map (works for all labels, even unloaded pages)
            const titleParts = (title || anchorId).split('.')
            const thmNum = titleParts.slice(1).join('.')
            const smMatch = sourceMap.resolveLabel(anchorId) || sourceMap.resolveLabel(thmNum)
            if (smMatch && smMatch.page >= 1 && smMatch.page <= document.pages.length) {
              page = smMatch.page
              labelForRegion = smMatch.label
              yBottom = PDF_HEIGHT * 0.3
            }

            // 2. Refine position from SVG anchor index if available (has precise viewBox)
            const entry = anchorIndex.get(anchorId)
            if (entry) {
              const svgPageIdx = document.pages.findIndex(p => p.shapeId === entry.pageShapeId)
              if (svgPageIdx >= 0) page = svgPageIdx + 1
              const svgVB = getSvgViewBox(entry.pageShapeId)
              if (svgVB && entry.viewBox) {
                const parts = entry.viewBox.split(/\s+/).map(Number)
                if (parts.length === 4) {
                  const [, svgY, , svgH] = parts
                  yTop = (svgY - svgVB.minY) / svgVB.height * PDF_HEIGHT
                  yBottom = yTop + svgH / svgVB.height * PDF_HEIGHT
                }
              }
            }

            if (page < 1) return

            const labelTitle = smMatch ? `${smMatch.type}.${smMatch.number}` : (title || anchorId)
            const { displayLabel } = anchorIdToLabel(labelTitle)

            const dvTitle = (displayLabel || anchorId).replace(/^equation\./, 'eq ').replace(/^theorem\./, 'thm ')
            updateReferenceDocviews(editor, {
              label: labelForRegion,
              page,
              yTop,
              yBottom,
              title: dvTitle,
            })
          })

          const editorSetup = setupSvgEditor(editor, document)
          shapeIdSetRef.current = editorSetup.shapeIdSet
          shapeIdsArrayRef.current = editorSetup.shapeIds
          updateCameraBoundsRef.current = editorSetup.updateBounds
          ensurePagesAtBottomRef.current = editorSetup.ensurePagesAtBottom
          pageShapeRefreshRef.current = editorSetup.refreshPageShapes

          // onMount fires BEFORE @tldraw/sync delivers the room snapshot -- the
          // store here is pre-hydration, and the post-sync reconcile effect
          // above re-runs the create/sweep pass once 'synced-remote' lands.
          // Ensure page backgrounds are at the bottom of the z-order.
          editorSetup.ensurePagesAtBottom()

          // Signal that pages are ready (still used by some listeners)
          window.dispatchEvent(new CustomEvent('tldraw-pages-ready'))

          fetchDocumentSvgPages(editor, document, fetchSvgPagesAsync)

          // Default drawing style: purple, 70% opacity, small size
          editor.setStyleForNextShapes(DefaultColorStyle, 'violet')
          editor.setStyleForNextShapes(DefaultSizeStyle, 's')
          editor.setOpacityForNextShapes(0.7)

          // Set global document info for synctex anchoring
          setCurrentDocumentInfo({
            name: document.name,
            format: document.format,
            pages: document.pages.map(p => ({
              bounds: { x: p.bounds.x, y: p.bounds.y, width: p.bounds.width, height: p.bounds.height },
              width: p.width,
              height: p.height
            })),
            deckLayout: document.deckLayout,
            slideInfo: document.slideInfo,
          })

          // Cmd-click → open source in editor via texsync:// URL scheme
          {
            // Build page index: shapeId → pageIndex (1-based)
            const shapeToPage = new Map<string, number>()
            for (let i = 0; i < document.pages.length; i++) {
              shapeToPage.set(document.pages[i].shapeId, i + 1)
            }

            setOnSourceClick((shapeId: string, clickYFraction: number) => {
              const page = shapeToPage.get(shapeId)
              if (!page) return

              const pdfY = clickYFraction * PDF_HEIGHT
              const match = sourceMap.pageToSource(page, pdfY)
              if (!match) return

              openInEditor(document.name, match.file, match.line)
            })
          }

          // Remapping is triggered by YjsSyncProvider after initial sync

          // Initialize snapshot store for change tracking across refreshes
          initSnapshots(document.name)

          // --- Session persistence ---
          const sessionKey = `tldraw-session:${roomId}`

          function saveSession() {
            try {
              const cam = editor.getCamera()
              const tool = editor.getCurrentToolId()
              localStorage.setItem(sessionKey, JSON.stringify({
                camera: { x: cam.x, y: cam.y, z: cam.z },
                deckWritingView: isDeckWritingShape(spatialDeckStripInView(editor)?.shape),
                pageId: editor.getCurrentPageId(),
                tool,
                proofMode: proofModeRef.current,
                panelsLocal: panelsLocalRef.current,
              }))
            } catch { /* quota exceeded etc */ }
          }

          function loadSession() {
            try {
              const raw = localStorage.getItem(sessionKey)
              if (!raw) return null
              return JSON.parse(raw) as { camera?: { x: number; y: number; z: number }; deckWritingView?: boolean; pageId?: string; tool?: string; proofMode?: boolean; panelsLocal?: boolean }
            } catch { return null }
          }

          // Restore session after constraints and Yjs sync settle,
          // then start watching for changes.
          // Guard: track which editor was restored. Skips React Strict Mode
          // double-invokes (same editor), but re-runs when a new editor is
          // created (e.g. after Vite HMR causes useSync to return a new store).
          if (restoredEditorRef.current !== editor) {
            restoredEditorRef.current = editor
            const session = loadSession()
            setTimeout(() => {
              if (session?.pageId) {
                // Restore TLDraw page (multipage HTML) before restoring camera
                const pages = editor.getPages()
                if (pages.some(p => p.id === session.pageId)) {
                  editor.setCurrentPage(session.pageId as any)
                }
              }
              if (initialCamera) {
                // URL camera params override session restore
                if (initialCamera.sourcePath) {
                  const route = presentationRoute(window.location.pathname, window.location.search)
                  const pageNum = routedAppPageNumber(
                    route || initialCamera.sourcePath!,
                    document.pages,
                  )
                  if (pageNum != null) {
                    // The page switch alone lands on the shared map's saved
                    // camera — the chapter the last visit left centered — so a
                    // deck route shows the chapter's iframe. Center the routed
                    // shape the same way a ToC click does.
                    const anchor = window.location.hash.slice(1)
                    if (anchor && !isPresentation) navigateToAnchor(editor, document, pageNum, decodeURIComponent(anchor))
                    else navigateToPage(editor, document, pageNum)
                  }
                } else if (initialCamera.page) {
                  const pages = editor.getPages()
                  const target = pages.find(p => p.name === initialCamera.page || p.id === initialCamera.page)
                  if (target) editor.setCurrentPage(target.id as any)
                }
                if (initialCamera.hasPosition) {
                  editor.setCamera({ x: initialCamera.x, y: initialCamera.y, z: initialCamera.z })
                }
              } else if (session?.camera && (!isPresentation || (
                session.deckWritingView &&
                !new URLSearchParams(window.location.search).has('slide') &&
                editor.getCurrentPageShapes().some(isDeckWritingShape)
              ))) {
                editor.setCamera(session.camera)
              }
              const readinessWindow = window as Window & {
                __tldaCameraRestoredAt?: number
                __tldaPhoneCameraSettlingUntil?: number
                __tldaPhoneCameraReadyAt?: number
              }
              readinessWindow.__tldaCameraRestoredAt = Date.now()
              window.dispatchEvent(new Event('camera-restored'))
              // Recompute HUD panOffset ONLY if no saved position exists.
              // With a saved panOffset (anchor shape from a previous session),
              // don't nuke it. Without one (first visit), recompute after camera
              // restoration so pageToScreen() uses the correct camera.
              if (!editor.getShape(getMyAnchorId() as any)) {
                requestAnimationFrame(() => {
                  requestAnimationFrame(() => {
                    // preserveAnchor: this is a plain reload, where a missing anchor
                    // may just be unsynced/identity-unresolved (large rooms deliver it
                    // late). The HUD should recompute a provisional default but MUST NOT
                    // delete the saved anchor — see onReset. Destructive resets
                    // (layout switch, emergency recovery) dispatch without this flag.
                    dispatchFleetHudReset({ preserveAnchor: true })
                  })
                })
              }
              if (isPhone) {
                // Phone: fit text column width on load (unless URL camera was specified)
                // Defer slightly so SVG content is injected and we can measure text bounds
                if (!initialCamera && !session?.camera) {
                  const fitToContent = () => {
                    const pageShapes = editor.getCurrentPageShapes().filter(s => (s.type as string) === 'svg-page')
                    if (pageShapes.length === 0) return
                    const first = pageShapes.sort((a, b) => (a as any).y - (b as any).y)[0]
                    const b = editor.getShapePageBounds(first.id)
                    if (!b) return
                    // Try to find text column bounds from DOM
                    const el = window.document.querySelector(`[data-shape-id="${first.id}"]:not(.tl-shape-background)`)
                    const svg = el?.querySelector('svg')
                    const vp = editor.getViewportScreenBounds()
                    if (svg?.viewBox?.baseVal?.width) {
                      const vb = svg.viewBox.baseVal
                      const texts = svg.querySelectorAll('text')
                      let minX = Infinity, maxX = -Infinity
                      for (const t of texts) {
                        if (t.closest('defs')) continue
                        const x = parseFloat(t.getAttribute('x') || '0')
                        const len = (t as SVGTextContentElement).getComputedTextLength?.() || 0
                        if (x < minX) minX = x
                        if (x + len > maxX) maxX = x + len
                      }
                      if (minX < maxX) {
                        const sx = b.width / vb.width
                        const colMinX = b.minX + minX * sx
                        const colW = (maxX - minX) * sx
                        const z = vp.width / colW
                        editor.setCamera({ x: -colMinX, y: -b.minY, z })
                        return
                      }
                    }
                    // Fallback: full page width
                    const z = vp.width / b.width
                    editor.setCamera({ x: -b.minX, y: -b.minY, z })
                  }
                  const markPhoneCameraReady = () => {
                    readinessWindow.__tldaPhoneCameraReadyAt = Date.now()
                    window.dispatchEvent(new Event('phone-camera-ready'))
                  }
                  // Try immediately, retry after SVG injection
                  fitToContent()
                  setTimeout(() => {
                    fitToContent()
                    markPhoneCameraReady()
                  }, 500)
                }
              }
              if (session?.tool) {
                try { editor.setCurrentTool(session.tool) } catch { /* tool may not exist */ }
              } else {
                const home = getHomeTool(getFormatConfig(document.format))
                if (home !== 'select') {
                  editor.setCurrentTool(home)
                }
              }
              if (session?.proofMode) {
                toggleProofRef.current()
              }
              // Role is restored from localStorage by initRole() — no session override needed
              if (session?.panelsLocal === false) {
                setPanelsLocal(false)
              }

              // Start save watchers only after restore
              let cameraTimer: ReturnType<typeof setTimeout> | null = null
              react('save-camera', () => {
                editor.getCamera() // subscribe
                if (cameraTimer) clearTimeout(cameraTimer)
                cameraTimer = setTimeout(() => {
                  saveSession()
                }, 500)
              })

              // Save session on page switch (multipage HTML)
              react('save-page', () => {
                editor.getCurrentPageId() // subscribe
                saveSession()
              })

              // Camera broadcast: gated on camera-link toggle; slides also gate on presenter role
              react('broadcast-camera', () => {
                const cam = editor.getCamera() // subscribe
                if (!getCameraLinked()) return
                if (isPresentation && getRole() !== 'presenter') return
                if (suppressBroadcastRef.current) return
                if (broadcastTimerRef.current) clearTimeout(broadcastTimerRef.current)
                broadcastTimerRef.current = setTimeout(() => {
                  if (suppressBroadcastRef.current) return
                  if (isPresentation && getRole() !== 'presenter') return
                  broadcastCamera(cam.x, cam.y, cam.z)
                }, 30)
              })

              react('save-tool', () => {
                editor.getCurrentToolId() // subscribe
                saveSession()
              })

              // Browse bounce-back removed — BrowseTool now subclasses SelectTool
              // and handles fleet/HTML routing in its own Idle state. No tool switching needed.
            }, 500)
          }

          // Keyboard shortcuts
          const handleKeyDown = (e: KeyboardEvent) => {
            if (e.metaKey || e.ctrlKey || e.altKey) return
            if (isInputFocused()) return
            if (editor.getEditingShapeId()) return

            if (e.key === 'm') {
              editor.setCurrentTool('math-note')
            }
            // Slides keyboard/swipe nav handled by SlidesNavigator component
          }
          window.addEventListener('keydown', handleKeyDown)

          // Dismiss reload-sourced change highlights on canvas click
          {
            const c = editor.getContainer()
            c.addEventListener('pointerdown', () => {
              if (changedPages.size > 0) dismissAllChanges()
            })
          }
          return () => {
            onEditorMount?.(null)
            // Which editor is going, for a holder that needs to tell whether the
            // one it is holding is this one. A remount can run this teardown
            // AFTER the replacement has already registered, so a holder that
            // clears on the `null` above would erase the live editor — measured
            // on the annotation overlay, which is why that component already
            // reports its release this way.
            //
            // Additive: `onEditorMount?.(null)` still fires exactly as before,
            // so every existing consumer is unaffected.
            onEditorRelease?.(editor)
            cleanupProjectLayerModel()
            cleanupFleetPillReclaimer()
          }
        }}
        components={components}
        forceMobile
    >
      <DarkModeSync />
      <NoteDropHandler />
    </Tldraw>
    </SlideNavContext.Provider>
    </VersionStampContext.Provider>
    </AgentPillContext.Provider>
    </BottomPanelsContext.Provider>
    </PanelContext.Provider>
    </ProjectContext.Provider>
    </>
  )
}
