import { ReaderLoadingScreen } from './ReaderLoadingScreen'
import { isReaderLaunch, lastReaderProject, rememberReaderProject } from './readerLaunch'
import { useState, useEffect, useMemo, useRef, useSyncExternalStore, Component, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import type { SvgDocument } from './loaders/types'
import { fetchDocumentManifest, loadDocumentByFormat } from './loaders/documentFormatLoader'
import { clearDocumentStores } from './stores'
import { initToken, fetchAuthLevel, canPublishRecording, isPresentPermissionKnown, subscribeCanPresent } from './authToken'
import { listenToProjectEvents } from './projectEvents'
import { attachAppRecordingEditor, isAppRecordingOn, recordsByDefault, setAppRecording } from './recording/recorder'
import { openPendingRoutedDocument, setPendingRoutedDocument } from './routedProjectDocument'
import { isClassroomSurface } from './classroom/classroomSurface'
import { WorkshopEffectsContext } from './workshopEffects'
import { buildFailureReason, emptyDocumentNotice } from './documentBuildNotice'
import ClearCacheButton from './ClearCacheButton'
import { log } from './logger'
import { watchViewportScale } from './index-viewport-scale'
import { SHAPE_RENDER_ERROR_EVENT, dispatchBuildFailureReport, errorFromShapeRenderEvent, isBuildFailureReport } from './shape-error-surface'
import { BookViewer } from './BookViewer'
import { DocumentWithLayers } from './classroom/DocumentWithLayers'
import { IdentityPicker } from './IdentityPicker'
import { getHeldFleetAgents, searchFleet, sendMessage, useFleetAgents, useFleetIdentity, useFleetProjectChoices } from './fleet-data-adapter'
import { projectPickerRows, duplicateProjectTitles } from '../shared/project-picker.mjs'
import { subscribeChatArrivals } from './fleet/chat-subscription.mjs'
import { convertChatEvent } from './fleet/convert-chat-event.mjs'
import { sendViewingContext, subscribe as subscribeFleet } from './fleet/fleet-data.mjs'
import { currentProjectName, urlWithRenamedProject } from './projectRename'
import { GradebookWorkspace } from './classroom/GradebookWorkspace'
import { ClassroomRegistration } from './classroom/ClassroomRegistration'
import { ClassroomDeviceTransferRedeem } from './classroom/ClassroomDeviceTransfer'
import { ClassroomInstructorHandoff } from './classroom/ClassroomInstructorHandoff'
import { classroomApi, type ClassroomIdentity } from './classroom/api'
import { StudentWork } from './classroom/StudentWork'
import { isSubmissionRef } from './classroom/submissionRoute'
import { PAGES_FROM, STORE_HTTP } from './activeConfig'
import { fetchBookCollections, fetchDocConfig, fetchManifest, joinServedBase, type BookCollection, type BookCollectionMember, type BookCollectionError, type DocConfig } from './pageSource'
import { requireProjectUpdate } from './projectUpdateResponse'
import type { BookMember, DerivedCollectionMember } from './BookContext'
import { resolveBookMembers } from './bookCollection'
import { LOG_AGE_CURVE, SpaceTimeDots, type ChangelogCommit } from './overlays/SpaceTimeDots'
import { useFleetTheme } from './hooks/useFleetTheme'
import { presentationLocationMatchesPage, presentationRoute } from './presentationRoute'
// @ts-ignore — vanilla JS module
// @ts-ignore — vanilla JS module
import {
  getFleetAgentDirectoryRows,
  sortFleetAgentDirectoryRowsByRecency,
  type FleetAgentDirectoryRowModel,
} from './shapes/FleetAgentDirectoryModel'
import { PrettyName } from './shapes/PrettyName'
import { FleetAgentHoverHost, useFleetAgentHoverActions } from './shapes/FleetAgentHoverCard'
// @ts-ignore — vanilla JS module
import { IndexChatPanel } from './fleet/StandaloneChatPanel'
import { PrefsTab } from './panels/PrefsTab'
import { WorkspaceIdentitySettings } from './workspace/WorkspaceIdentitySettings'
import { getPref, subscribePref } from './preferences'
import { getReadabilityProfile } from './readabilityProfile'
import { fleetChatTargetForMode, type FleetChatDefaultMode } from './shapes/fleet-agent-filter-choices'
// @ts-ignore — vanilla JS module
// @ts-ignore — vanilla JS module
// @ts-ignore — vanilla JS module
import { maybeShowRadioSubtitleForIncomingChat, setRadioReplyHandler, setRadioDraftText, commitRadioDraft, setVoiceTarget, completeMessageSend } from './voice.mjs'
import './App.css'
import './themes.css'
import './shapes/fleet-chat.css'

// Initialize auth token from URL query param — patches fetch() to inject Authorization header
initToken()
function standaloneWorkspace() {
  return new URLSearchParams(window.location.search).get('workspace')
}
function isStandaloneWorkspaceRoute() {
  const workspace = standaloneWorkspace()
  // `classroom-problems` IS NOT A ROUTE. Skip rejected that mode outright --
  // "it's just supposed to look like the ordinary solution chapter, it IS the
  // solution chapter, and it's not a mode" -- and then "just fucking make that
  // useless". Links carrying it still work: they fall through to the document
  // surface, where the handoff redeems and marking happens on the homework page
  // itself. The param is inert rather than an error, so nothing minted earlier
  // dead-ends.
  return workspace === 'classroom-gradebook' || workspace === 'classroom-work' || workspace === 'classroom-register' || workspace === 'classroom-transfer'
}
// Fetch auth level (presenter permission) — fire and forget, UI updates reactively.
// The standalone gradebook uses its classroom API request instead of viewer auth state.
if (!isStandaloneWorkspaceRoute()) fetchAuthLevel()

// Error boundary to prevent blank screen on errors
class ErrorBoundary extends Component<
  { children: ReactNode; onError?: () => void },
  { hasError: boolean; error: Error | null }
> {
  constructor(props: { children: ReactNode; onError?: () => void }) {
    super(props)
    this.state = { hasError: false, error: null }
  }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, error }
  }

  componentDidMount() {
    window.addEventListener(SHAPE_RENDER_ERROR_EVENT, this.handleShapeRenderError)
  }

  componentWillUnmount() {
    window.removeEventListener(SHAPE_RENDER_ERROR_EVENT, this.handleShapeRenderError)
  }

  private handleShapeRenderError = (event: Event) => {
    const error = errorFromShapeRenderEvent(event)
    if (!error) return
    // A build-failure report is recorded, not shown: the pages on screen are
    // the last success, and taking them down for the report would destroy the
    // thing the reader is looking at. Only a render crash takes the screen.
    if (isBuildFailureReport((event as CustomEvent).detail)) {
      log.error('build-failure', error.message, { stack: error.stack ?? null })
      return
    }
    this.props.onError?.()
    this.setState({ hasError: true, error })
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo) {
    // Same reason as the shape boundary in SvgDocument: raw console.error is
    // not forwarded, so a whole-app crash left no record either.
    log.error('app-error', 'app error boundary caught a render throw', {
      message: error?.message ?? String(error),
      stack: error?.stack ?? null,
      componentStack: errorInfo?.componentStack ?? null,
    })
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="ErrorScreen">
          <h2>Something went wrong</h2>
          <p>{this.state.error?.message}</p>
          <button onClick={() => window.location.reload()}>Reload</button>
        </div>
      )
    }
    return this.props.children
  }
}

type SvgDoc = SvgDocument

interface FleetConfigResponse {
  telemetryUrl?: unknown
}

type ErrorType = 'not-found' | 'auth' | 'build-failed' | 'generic'

const HISTORY_INDEX_BATCH_SIZE = 500
const HISTORY_CHANGELOG_BATCH_SIZE = 50


type State =
  | { phase: 'loading'; message: string; roomId: string }
  // `detail` is what the failure itself reported — a build log line, verbatim.
  // It sits under the sentence rather than inside it so the sentence a reader
  // acts on stays one sentence.
  | { phase: 'error'; message: string; errorType?: ErrorType; detail?: string; cacheFailure?: boolean; projectName?: string }
  | {
    phase: 'picker'
    manifest: Record<string, DocConfig>
    initialBookCollections?: BookCollection[]
    initialBookCollectionErrors?: BookCollectionError[]
    initialBookCollectionsError?: string | null
    initialArchivedKeys?: string[]
  }
  | { phase: 'svg'; document: SvgDoc; roomId: string }
  | { phase: 'book'; bookName: string; members: BookMember[]; collection?: DerivedCollectionMember[]; manifestRev?: string }

// What the development environment asks its own server about itself. Pages do
// not come through here any more — see src/pageSource.ts.
const ASSET_BASE = STORE_HTTP

// Why the last build failed, in one line, for the screen that says it failed.
//
// Best effort on purpose: the sentence naming the failure is the part that
// matters and it is already on screen before this resolves. A reader who
// cannot reach this route still learns the build failed rather than watching a
// spinner, which is the whole defect.
async function fetchBuildFailureReason(projectName: string): Promise<{ reason: string | null; cacheFailure: boolean }> {
  try {
    const resp = await fetch(`${ASSET_BASE}/api/projects/${projectName}/build/errors`)
    if (!resp.ok) return { reason: null, cacheFailure: false }
    const data = await resp.json()
    return { reason: buildFailureReason(data.errors, data.logMissing), cacheFailure: data.cacheFailure === true }
  } catch {
    return { reason: null, cacheFailure: false }
  }
}


// Generation counter + abort controller for document loading — prevents stale async completions
let loadGeneration = 0
let loadAbort: AbortController | null = null

// Parse initial camera from URL params (?cx=...&cy=...&cz=...&page=...)
function parseInitialCamera(): { x: number; y: number; z: number; page?: string; sourcePath?: string; hasPosition?: boolean } | undefined {
  const params = new URLSearchParams(window.location.search)
  const cx = params.get('cx'), cy = params.get('cy'), cz = params.get('cz')
  const routed = presentationRoute(window.location.pathname, window.location.search)
  if (cx == null && cy == null && cz == null && !params.get('page') && !routed?.location) return undefined
  return {
    x: cx ? parseFloat(cx) : 0,
    y: cy ? parseFloat(cy) : 0,
    z: cz ? parseFloat(cz) : 1,
    page: params.get('page') || undefined,
    sourcePath: routed?.location || undefined,
    hasPosition: cx != null || cy != null || cz != null,
  }
}

function DocumentApp() {
  const [state, setState] = useState<State | null>(null)
  const viewingIdentity = useFleetIdentity()
  const readerProject = state?.phase === 'svg' ? state.roomId.slice('doc-'.length) : null
  useEffect(() => {
    if (!readerProject || isClassroomSurface() || PAGES_FROM !== 'store') return
    const remember = () => {
      if (document.visibilityState === 'visible') rememberReaderProject(readerProject)
    }
    remember()
    document.addEventListener('visibilitychange', remember)
    return () => document.removeEventListener('visibilitychange', remember)
  }, [readerProject])
  const loadingProject = state?.phase === 'loading' && state.roomId.startsWith('doc-')
    ? state.roomId.slice(4)
    : null

  useEffect(() => {
    if (!viewingIdentity.id || !loadingProject) return
    const report = () => sendViewingContext({ doc: loadingProject, version: null, page: null, sourceFiles: [] })
    report()
    const heartbeat = window.setInterval(report, 6000)
    return () => window.clearInterval(heartbeat)
  }, [loadingProject, viewingIdentity.id])
  const [classroomRole, setClassroomRole] = useState<ClassroomIdentity['role'] | null>(null)
  const [initialCamera] = useState(parseInitialCamera)
  const isDark = useFleetTheme()
  const recordingPermission = useSyncExternalStore(subscribeCanPresent, canPublishRecording)
  const presenterPermissionKnown = useSyncExternalStore(subscribeCanPresent, isPresentPermissionKnown)
  const captureDoc = state?.phase === 'book'
    ? state.bookName
    : state?.phase === 'svg'
      ? state.document.name
      : new URLSearchParams(window.location.search).get('project')

  useEffect(() => {
    if (!isClassroomSurface()) return
    let active = true
    void classroomApi.me()
      .then(identity => { if (active) setClassroomRole(identity.role) })
      .catch(() => { if (active) setClassroomRole(null) })
    return () => { active = false }
  }, [])

  // The recording toggle's INITIAL value, and the only place context decides
  // anything about recording. A classroom instructor comes up on — Skip relies
  // on the class being captured without his having to remember — and everywhere
  // else comes up off, so nothing reaches for the microphone until someone asks
  // through the audio menu's `toggle recording`.
  //
  // `startedOnce` is what keeps this an INITIAL value rather than a policy: once
  // the toggle exists it is the person's, and navigating between documents must
  // not turn recording back on under someone who turned it off.
  const startedOnce = useRef(false)
  useEffect(() => {
    if (startedOnce.current || !captureDoc) return
    if (!recordsByDefault({
      classroom: isClassroomSurface(),
      classroomRole,
      // Marking has its own recording: picking a student's answer opens a
      // sticky that records alongside whatever else runs. A homework page
      // opened from the gradebook to mark it (`marking` in its URL,
      // `returnedHomeworkLink.ts`) must not also start a lecture recording.
      marking: new URLSearchParams(window.location.search).has('marking'),
      permissionKnown: presenterPermissionKnown,
      canPublish: recordingPermission,
    })) return
    startedOnce.current = true
    setAppRecording(true, captureDoc)
  }, [captureDoc, classroomRole, recordingPermission, presenterPermissionKnown])

  useEffect(() => () => {
    if (isAppRecordingOn()) setAppRecording(false, null)
  }, [])

  // The browser's back button does not drive this app — see AGENTS.md
  // "Project as world". It used to reload the whole viewer on popstate, which
  // meant back had unknowable scope: it could rewind an in-document link you
  // had forgotten making, or throw away the entire session. In-app forward and
  // back are the controls with knowable scope.
  //
  // HtmlPageShape still owns same-document column navigation and restores
  // page/camera in place from its own history states; that is untouched.

  // A tab open on a project that is renamed moves to the new name: its URL
  // and its document, which the server now serves only under that name.
  useEffect(() => subscribeFleet('project-renamed', null, (event: { from?: string; to?: string }) => {
    if (!event?.from || !event?.to) return
    const next = urlWithRenamedProject(window.location.href, event.from, event.to)
    if (next) window.location.replace(next)
  }), [])

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const projectName = params.get('project') || presentationRoute(window.location.pathname, window.location.search)?.project

    if (projectName && params.get('project')) {
      // A ?project= naming a renamed project's former name: the record the
      // server returns for it carries the current name.
      setState({ phase: 'loading', message: 'Loading document...', roomId: `doc-${projectName}` })
      void currentProjectName(projectName, ASSET_BASE).then(current => {
        if (current !== projectName) {
          const next = urlWithRenamedProject(window.location.href, projectName, current)
          if (next) window.history.replaceState(window.history.state, '', next)
        }
        const roomId = `doc-${current}`
        setState({ phase: 'loading', message: 'Loading document...', roomId })
        loadDocument(current, roomId, undefined, true)
      })
    } else if (projectName) {
      const roomId = `doc-${projectName}`
      setState({ phase: 'loading', message: 'Loading document...', roomId })
      loadDocument(projectName, roomId, undefined, true)
    } else {
      const entry = new URL(window.location.href)
      const launcher = isReaderLaunch(entry) && !isClassroomSurface() && PAGES_FROM === 'store'
      const last = launcher ? lastReaderProject() : null
      let cancelled = false
      setState({ phase: 'loading', message: 'Loading...', roomId: '' })
      // Retry manifest fetch a few times — server may still be initializing projects
      const tryManifest = async (attempts = 4) => {
        for (let i = 0; i < attempts && !cancelled; i++) {
          let manifest: Record<string, DocConfig>
          try {
            manifest = await fetchManifest()
          } catch (e) {
            if (cancelled) return
            const msg = (e as Error).message
            setState({ phase: 'error', message: msg, errorType: msg.includes('Authentication') ? 'auth' : 'generic' })
            return
          }
          if (cancelled) return
          const docs = Object.keys(manifest)
          if (docs.length > 0) {
            // Only resume a project the current manifest still lists. Keep
            // credentials, shared links and camera coordinates out of the saved launch target.
            const name = last && Object.hasOwn(manifest, last) ? last : docs.length === 1 ? docs[0] : null
            if (launcher) entry.searchParams.delete('resume')
            if (name) {
              entry.searchParams.set('project', name)
              window.history.replaceState(window.history.state, '', entry)
              const roomId = `doc-${name}`
              setState({ phase: 'loading', message: `Loading ${name}...`, roomId })
              loadDocument(name, roomId, undefined, true)
            } else {
              const [collectionsResult, archivedKeys] = await Promise.all([
                fetchBookCollections().then(
                  data => ({ collections: data.collections, errors: data.errors, error: null as string | null }),
                  e => ({ collections: [] as BookCollection[], errors: [] as BookCollectionError[], error: e instanceof Error ? e.message : String(e) }),
                ),
                fetch(`${ASSET_BASE}/api/projects/archived`)
                  .then(r => r.ok ? r.json() : { projects: [] })
                  .then(data => (data.projects || []).map((p: ArchivedProject) => p.name))
                  .catch(() => [] as string[]),
              ])
              if (cancelled) return
              if (launcher) window.history.replaceState(window.history.state, '', entry)
              if (entry.pathname === '/' && !entry.search && !entry.hash && document.visibilityState === 'visible') {
                rememberReaderProject(null)
              }
              setState({
                phase: 'picker',
                manifest,
                initialBookCollections: collectionsResult.collections,
                initialBookCollectionErrors: collectionsResult.errors,
                initialBookCollectionsError: collectionsResult.error,
                initialArchivedKeys: archivedKeys,
              })
            }
            return
          }
          if (i < attempts - 1) await new Promise(r => setTimeout(r, 1000))
        }
        if (!cancelled) setState({ phase: 'error', message: 'No documents found. Use `tlda create` to add a project.' })
      }
      tryManifest()
      return () => { cancelled = true }
    }
  }, [])

  /**
   * `knownConfig` may ONLY be a config that came back from `fetchDocConfig`.
   *
   * A `manifest.json` entry is not a document config. `generateManifest` emits
   * name/pages/format/dates and nothing else — measured on the deployed box,
   * 0 of 1074 entries carry `targets` — so a manifest entry handed in here
   * loads an SVG project with no targets, and the layout throws because a
   * page's filename is keyed on the tex base and cannot be invented. Every
   * document opened from the picker took that path.
   */
  async function loadDocument(projectName: string, roomId: string, knownConfig?: DocConfig, includePageInfo = false) {
    // Bump generation and abort any in-flight load
    const gen = ++loadGeneration
    loadAbort?.abort()
    const abort = loadAbort = new AbortController()
    const { signal } = abort

    // A student submission is not a document and no longer opens as one. This
    // refuses before the first build-record read, so a submission whose build
    // failed shows this instead of the build-failure screen that burned half
    // an hour of grading night — and it is a refusal, not a redirect: the
    // gradebook cell into the solution chapter pane is the only submission
    // entry, and nothing here navigates to it.
    if (isSubmissionRef(projectName)) {
      setState({ phase: 'error', message: `"${projectName}" is a student submission, and submissions no longer open as documents. Open it from the gradebook.`, errorType: 'not-found' })
      return
    }

    // Fast path: fetch single doc config instead of full manifest
    let config: DocConfig | null
    try {
      config = knownConfig ?? await fetchDocConfig(projectName, includePageInfo)
    } catch (e) {
      const msg = (e as Error).message
      setState({ phase: 'error', message: msg, errorType: msg.includes('Authentication') ? 'auth' : 'generic' })
      return
    }
    if (gen !== loadGeneration) return  // superseded

    // Books open from the index's manifest collections, never from a project
    // address: a book is not a project, so `?project=` names a document only.
    // (A stored `format: 'book'` record that predates the deletion opens as a
    // document and shows whatever output it has, which is none.)

    // If project is missing or has no pages yet, poll until ready.
    //
    // A build in flight is NOT an empty document. `pages === 0` means nothing
    // has been rendered yet and there is genuinely nothing to show; `building`
    // with pages > 0 means the previous render is still on disk and still being
    // served, and blanking it for a spinner is the app lying about its own
    // state. Skip writes continuously, so every save rebuilds an 87-page
    // document and this gate caught most of his navigations:
    // "it is really hard to work because your app doesnt display what is on
    // the filesystem".
    //
    // A build that failed is not a build to wait for. `emptyDocumentNotice`
    // owns which of the two this is; the poll below only ever ends on pages
    // appearing, so entering it on a settled failure is a wait with no end.
    const showEmptyDocument = (label: string, buildStatus?: string) => {
      const showBuildFailure = async () => {
        const { message } = emptyDocumentNotice(label, 'error')
        setState({ phase: 'error', message, errorType: 'build-failed' })
        const { reason, cacheFailure } = await fetchBuildFailureReason(projectName)
        if (gen !== loadGeneration) return
        if (!reason && !cacheFailure) return
        setState({ phase: 'error', message, errorType: 'build-failed', detail: reason || undefined, cacheFailure, projectName })
      }
      const notice = emptyDocumentNotice(label, buildStatus)
      if (notice.kind === 'build-failed') {
        showBuildFailure()
        return
      }
      setState({ phase: 'loading', message: notice.message, roomId })
      const waitForBuild = async () => {
        let readyConfig: DocConfig | undefined
        while (gen === loadGeneration) {
          await new Promise(r => setTimeout(r, 2000))
          if (gen !== loadGeneration) return
          try {
            const c = await fetchDocConfig(projectName, includePageInfo)
            // Pages existing is the whole condition now: the moment there is a
            // render to show, show it, rather than waiting for the build that
            // produced it to also finish reporting.
            if (c && c.pages > 0) {
              readyConfig = c
              break
            }
            // The build we are waiting on has failed since we started. Same
            // reason as the entry gate above: nothing else will end this loop,
            // so a reader who arrived during a build that then died would wait
            // exactly as long as one who arrived after it.
            if (c && emptyDocumentNotice(label, c.buildStatus).kind === 'build-failed') {
              showBuildFailure()
              return
            }
          } catch (e) {
            if (e instanceof Error && e.message.includes('Authentication')) {
              setState({ phase: 'error', message: e.message })
              return
            }
          }
        }
        if (gen === loadGeneration) loadDocument(projectName, roomId, readyConfig)
      }
      waitForBuild()
    }
    if (!config || config.pages === 0) {
      if (!config) {
        setState({ phase: 'error', message: `Document "${projectName}" not found.`, errorType: 'not-found' })
        return
      }
      showEmptyDocument(config.name || projectName, config.buildStatus)
      return
    }

    setState(s => s ? { ...s, message: `Loading ${config.name}...` } : s)

    // Clear stale stores from any previous document before loading new one
    clearDocumentStores()

    try {
      // When basePath is already absolute (cross-origin asset server), use it directly.
      // File copies already resolve against their configured destination base.
      // Store-mode relative paths retain the app build's serving base.
      const isAbsolute = config.basePath.startsWith('http://') || config.basePath.startsWith('https://')
      const fullBasePath = isAbsolute || PAGES_FROM === 'files'
        ? config.basePath
        : joinServedBase(import.meta.env.BASE_URL, config.basePath)

      const manifest = await fetchDocumentManifest(fullBasePath, signal)
      const route = presentationRoute(window.location.pathname, window.location.search)
      if (PAGES_FROM === 'files' && route?.project === projectName && route.prefix === 'files'
        && !manifest.pages.some(page => presentationLocationMatchesPage(route, page.source?.file, `${fullBasePath}${page.file}`))) {
        throw new Error('This private document does not contain the requested page or your classroom sign-in cannot read it.')
      }
      if (PAGES_FROM !== 'files' && route?.mode === 'app' && route.project === projectName && route.location
        && !manifest.pages.some(page => presentationLocationMatchesPage(route, page.source?.file, `${fullBasePath}${page.file}`))) {
        // The workspace opens, and the page lands on its canvas: live when it
        // is a project document, else shown at once and linked (see
        // routedProjectDocument). Not a detached read-only page.
        const listing = await fetch(`${ASSET_BASE}/api/projects/${encodeURIComponent(projectName)}/files`, { signal })
          .then(response => response.ok ? response.json() : null).catch(() => null)
        const listed = Array.isArray(listing?.documents)
          ? listing.documents.find((document: { outputFile?: string }) => document.outputFile === route.location)
          : null
        if (listed) {
          if (gen !== loadGeneration) return
          setPendingRoutedDocument({ project: projectName, location: route.location, file: listed.sourceFile, title: listed.title })
        } else {
          const response = await fetch(`${ASSET_BASE}/api/projects/${encodeURIComponent(projectName)}/markdown-preview?page=${encodeURIComponent(route.location)}`, { signal })
          if (!response.ok) {
            const result = await response.json()
            throw new Error(result.error || `Could not open ${route.location}: HTTP ${response.status}`)
          }
          const preview = await response.json()
          if (gen !== loadGeneration) return
          setPendingRoutedDocument({ project: projectName, location: route.location, file: preview.file, title: preview.title })
        }
      }
      const targets = config.targets?.map(t => ({
        name: t.texBase,
        title: t.texBase.replace(/_/g, ' '),
        pages: t.pages,
        basePath: fullBasePath,
      }))
      // No `compareDoc` pair branch: the side-by-side marking canvas it built
      // was the submission-as-project view, deleted with the route. A document
      // loads as itself; a stray `compareDoc` param means nothing.
      let document = await loadDocumentByFormat({
        name: projectName,
        basePath: fullBasePath,
        manifest,
        targets,
      })

      if (gen !== loadGeneration) return  // superseded during fetch
      // The manifest's display name, which is a written title for some documents
      // and the slug for others. The spatial world labelled its own place with
      // the URL slug before this.
      document = { ...document, title: config.name || projectName }

      // A stale page count can admit a render that loads to zero pages
      // (e.g. wiped output): same empty states as the gate, not a mount
      // on nothing.
      if (document.pages.length === 0) {
        showEmptyDocument(config.name || projectName, config.buildStatus)
        return
      }

      setState({ phase: 'svg', document, roomId })
      // Pages are up but the newest build failed: the render going on screen
      // is the last success, not the current source. Report the failure
      // through the shape-error event so it lands in the error channel
      // instead of failing silently; the boundary records the report and
      // leaves these pages alone.
      if (config.buildStatus === 'error') {
        fetchBuildFailureReason(projectName).then(reason => {
          if (gen !== loadGeneration) return
          const label = config.name || projectName
          dispatchBuildFailureReport(
            reason
              ? `newest build of "${label}" failed: ${reason}`
              : `newest build of "${label}" failed`,
          )
        })
      }
    } catch (e) {
      if (signal.aborted) return  // expected abort, don't show error
      console.error('Failed to load document:', e)

      // Check if a build is in progress — if so, wait and retry
      try {
        const statusResp = await fetch(`/api/projects/${projectName}/build/status`)
        if (statusResp.ok) {
          const status = await statusResp.json()
          if (status.status === 'building') {
            setState({ phase: 'loading', message: status.queued === true ? `Waiting for a build of ${projectName} to start...` : `Building ${projectName}...`, roomId })
            // Poll until build completes, then retry
            const pollBuild = async () => {
              while (gen === loadGeneration) {
                await new Promise(r => setTimeout(r, 2000))
                if (gen !== loadGeneration) return
                try {
                  const r = await fetch(`/api/projects/${projectName}/build/status`)
                  if (!r.ok) break
                  const s = await r.json()
                  if (s.status !== 'building') break
                } catch { break }
              }
              if (gen === loadGeneration) loadDocument(projectName, roomId)
            }
            pollBuild()
            return
          }
        }
      } catch { /* ignore status check failure */ }

      const msg = (e as Error).message
      const isAuth = msg.includes('classroom sign-in') || msg.includes('Authentication')
      setState({
        phase: 'error',
        // The message from fetchDocConfig already names what is missing —
        // a bearer, a classroom sign-in, or a wrong classroom identity — so
        // it rides through verbatim. Rewriting it here to `?token=` is what
        // sent readers after a credential that could not help.
        message: isAuth ? msg : `Failed to load "${projectName}": ${msg}`,
        errorType: isAuth ? 'auth' : 'generic',
      })
    }
  }

  if (!state) {
    return <><IdentityPicker /><div className="App"><ReaderLoadingScreen message="Loading…" /></div></>
  }

  switch (state.phase) {
    case 'loading':
      return (
        <div className="App">
          <ReaderLoadingScreen message={state.message} />
        </div>
      )
    case 'error':
      return (
        <div className="App">
          <div className="ErrorScreen">
            <div className="error-icon">
              {state.errorType === 'not-found' ? '404' : state.errorType === 'auth' ? '🔒' : '⚠'}
            </div>
            <h2 className="error-title">
              {state.errorType === 'not-found' ? 'Document not found'
                : state.errorType === 'auth' ? 'Authentication required'
                : state.errorType === 'build-failed' ? 'This document failed to build'
                : 'Something went wrong'}
            </h2>
            <p className="error-message">{state.message}</p>
            {state.detail && <pre className="error-detail">{state.detail}</pre>}
            {state.errorType === 'build-failed' && state.cacheFailure === true && state.projectName && (
              <ClearCacheButton projectName={state.projectName} apiBase={ASSET_BASE} />
            )}
            <a className="error-home-link" href="/">← All documents</a>
          </div>
        </div>
      )
    case 'picker':
      return (
        <div className="App">
          <IdentityPicker />
          <DocumentPicker
            isDark={isDark}
            manifest={state.manifest}
            initialBookCollections={state.initialBookCollections}
            initialBookCollectionErrors={state.initialBookCollectionErrors}
            initialBookCollectionsError={state.initialBookCollectionsError}
            initialArchivedKeys={state.initialArchivedKeys}
            onSelect={(key, config) => {
            const newUrl = new URL(window.location.href)
            newUrl.searchParams.set('project', key)
            // replaceState, not pushState: the address bar keeps naming the
            // document you are in, so ?project= links, bookmarks and agent probes
            // keep working — but choosing a document does not put an entry on
            // the browser's stack, because back is not an in-app control.
            window.history.replaceState({}, '', newUrl.toString())
            const roomId = `doc-${key}`
            // The picker owns project-wide history requests. Finish unmounting it
            // before the selected document starts competing with those requests.
            flushSync(() => setState({ phase: 'loading', message: `Loading ${config.name}...`, roomId }))
            loadDocument(key, roomId, undefined, true)
          }} onOpenBook={async (collection) => {
            const linked = collection.members.filter(member => member.state === 'linked')
            const bookManifest = { ...state.manifest }
            try {
              await Promise.all(linked.filter(member => member.completed).map(async member => {
                const config = await fetchDocConfig(member.name)
                if (!config) throw new Error(`${member.name}: retained book page configuration is unavailable`)
                bookManifest[member.name] = { ...config, name: member.title }
              }))
            } catch (error) {
              setState({ phase: 'error', message: `Could not open ${collection.title || collection.owner}`, detail: String(error) })
              return
            }
            const members = resolveBookMembers(linked.map(member => member.name), bookManifest)
            const resolvedKeys = members.map(member => member.key)
            const missing = linked.filter(member => !resolvedKeys.includes(member.name))
            // The viewer only ever opens exactly the members it resolves. Any
            // linked member missing from this index load blocks the open by
            // name instead of silently opening a subset that orphans TOC rows.
            if (missing.length > 0) {
              const detail = missing.map(member => `${member.title} — expected at ${member.item}, not in this index load`).join('\n')
              setState({
                phase: 'error',
                message: `${collection.owner}: ${missing.length} of ${linked.length} linked members are missing from this index load. Reload the index and try again.`,
                detail,
              })
              return
            }
            if (members.length === 0) {
              const detail = collection.members.map(member => `${member.title} — ${member.state}`).join('\n')
              setState({
                phase: 'error',
                message: `${collection.owner}: none of its ${collection.members.length} manifest members resolve to a readable project.`,
                detail,
              })
              return
            }
            // In-memory state, like a member switch inside the viewer: the
            // address bar is left alone, so a reload returns to the index
            // rather than to a different view of this same address.
            setState({
              phase: 'book',
              bookName: collection.owner,
              members,
              manifestRev: collection.manifestRev,
              collection: collection.members.map(member => ({
                name: member.name,
                title: member.title,
                item: member.item,
                level: member.level,
                linked: member.state === 'linked',
              })),
            })
          }} />
        </div>
      )
    case 'book':
      return (
        <div className="App">
          <IdentityPicker />
          <ErrorBoundary>
            <WorkshopEffectsContext.Provider value={!isClassroomSurface() || classroomRole === 'instructor'}>
              <BookViewer bookName={state.bookName} members={state.members} collection={state.collection} manifestRev={state.manifestRev} onEditorMount={attachAppRecordingEditor} />
            </WorkshopEffectsContext.Provider>
          </ErrorBoundary>
        </div>
      )
    case 'svg':
      return (
        <div className="App">
          <IdentityPicker />
          <DocumentRadio />
          <ErrorBoundary>
            <WorkshopEffectsContext.Provider value={!isClassroomSurface() || classroomRole === 'instructor'}>
              <DocumentWithLayers document={state.document} roomId={state.roomId} initialCamera={initialCamera} onEditorMount={editor => { attachAppRecordingEditor(editor); openPendingRoutedDocument(editor) }} />
            </WorkshopEffectsContext.Provider>
          </ErrorBoundary>
        </div>
      )
  }
}

function DocumentRadio() {
  const identity = useFleetIdentity()
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  // The roster is read when a message arrives, never when the subscription is
  // established. It is not in the dependency list: the fleet emits agents
  // updates continuously (measured on Skip's tab, 103 agents-delta frames and
  // 100 subscribe/unsubscribe pairs in the same 60 seconds), and each one tore
  // down a live subscription for a byte-identical filter. Nor is it subscribed
  // to: this component renders nothing from it, and re-rendered on every update.

  useEffect(() => {
    const target = identity.name || identity.id
    if (!target || !identity.id) return
    return subscribeChatArrivals(
      [[['to', target]]],
      (events, meta) => {
        if (meta.reason !== 'live') return
        for (const raw of events) {
          maybeShowRadioSubtitleForIncomingChat(convertChatEvent(raw), getHeldFleetAgents(), identity.id)
        }
      },
      { humanId: identity.id, humanName: identity.name, correlationKey: 'radio:document' },
    )
  }, [identity.id, identity.name])

  useEffect(() => {
    setRadioReplyHandler((entry: { from: string; label: string }) => {
      const textarea = textareaRef.current
      if (!textarea || !entry.from) return false
      const submitCurrent = (submittedText?: string) => {
        const text = textarea.value.trim()
        if (!text) return false
        void sendMessage(entry.from, text)
        commitRadioDraft(text)
        textarea.value = ''
        setRadioDraftText('')
        completeMessageSend(submittedText ?? text)
        return true
      }
      setVoiceTarget(textarea, {
        getSendTargets: () => [entry.from],
        getAgentNames: () => ({ [entry.from]: entry.label }),
        submitCurrent,
      })
      return true
    })
    return () => setRadioReplyHandler(null)
  }, [])

  return <textarea ref={textareaRef} aria-hidden="true" tabIndex={-1} onInput={event => setRadioDraftText(event.currentTarget.value)} style={{ position: 'fixed', width: 1, height: 1, opacity: 0, pointerEvents: 'none', left: -9999 }} />
}

type ProjectMeta = Record<string, { lastBuild?: string; lastAnnotated?: string }>
type ProjectHistoryIndex = {
  projects: Record<string, { commitCount: number; oldest: { hash: string; timestamp: number } }>
  oldest: number | null
}
type ProjectChangelog = { commits: ChangelogCommit[]; totalPages: number; error?: string }
type CommitCountFilter = { min?: number; max?: number }
type CreatedAgeFilter = { minAgeMs?: number; maxAgeMs?: number }
type ProjectSearchClause = { text: string; commitFilters: CommitCountFilter[]; createdAgeFilters: CreatedAgeFilter[] }
type ProjectSearchQuery = { clauses: ProjectSearchClause[] }

function commitRange(min?: number, max?: number): CommitCountFilter {
  return {
    ...(min !== undefined && { min }),
    ...(max !== undefined && { max }),
  }
}

function createdAgeRange(minAgeMs?: number, maxAgeMs?: number): CreatedAgeFilter {
  return {
    ...(minAgeMs !== undefined && { minAgeMs }),
    ...(maxAgeMs !== undefined && { maxAgeMs }),
  }
}

function parseDurationMs(raw: string | undefined) {
  if (!raw) return undefined
  const match = raw.match(/^(\d+)(ms|s|m|h|d|w)?$/i)
  if (!match) return undefined
  const value = Number(match[1])
  if (!Number.isFinite(value)) return undefined
  const unit = (match[2] || 'ms').toLowerCase()
  const multiplier = unit === 'w' ? 7 * 24 * 60 * 60 * 1000
    : unit === 'd' ? 24 * 60 * 60 * 1000
      : unit === 'h' ? 60 * 60 * 1000
        : unit === 'm' ? 60 * 1000
          : unit === 's' ? 1000
            : 1
  return value * multiplier
}

function parseProjectSearchQuery(raw: string): ProjectSearchQuery {
  const clauses = raw.split(/\s+or\s+/i).map(part => parseProjectSearchClause(part)).filter(clause =>
    clause.text || clause.commitFilters.length > 0 || clause.createdAgeFilters.length > 0
  )
  return { clauses }
}

function parseProjectSearchClause(raw: string): ProjectSearchClause {
  const commitFilters: CommitCountFilter[] = []
  const createdAgeFilters: CreatedAgeFilter[] = []
  let text = raw.replace(/\bcommits:(?:(\d*)\.\.(\d*)|(>=|<=|>|<)?(\d+))(?=\s|$)/gi, (match, rangeMin, rangeMax, op, value) => {
    if (rangeMin !== undefined || rangeMax !== undefined) {
      const min = rangeMin ? Number(rangeMin) : undefined
      const max = rangeMax ? Number(rangeMax) : undefined
      if ((min === undefined && max === undefined) || Number.isNaN(min) || Number.isNaN(max)) return match
      commitFilters.push(commitRange(min, max))
      return ' '
    }

    const lhs = value === undefined ? undefined : Number(value)
    if (lhs === undefined || Number.isNaN(lhs)) return match
    if (op === '>=') {
      commitFilters.push({ min: lhs })
    } else if (op === '>') {
      commitFilters.push({ min: lhs + 1 })
    } else if (op === '<=') {
      commitFilters.push({ max: lhs })
    } else if (op === '<') {
      commitFilters.push({ max: lhs - 1 })
    } else if (lhs !== undefined) {
      commitFilters.push({ min: lhs, max: lhs })
    } else {
      return match
    }
    return ' '
  })
  text = text.replace(/\bcreated:(?:(\d+(?:ms|s|m|h|d|w)?)?\.\.(\d+(?:ms|s|m|h|d|w)?)?|(?:<=|<)?(\d+(?:ms|s|m|h|d|w)?))(?=\s|$)/gi, (match, rangeMin, rangeMax, value) => {
    if (rangeMin !== undefined || rangeMax !== undefined) {
      const minAgeMs = parseDurationMs(rangeMin)
      const maxAgeMs = parseDurationMs(rangeMax)
      if ((minAgeMs === undefined && maxAgeMs === undefined) || Number.isNaN(minAgeMs) || Number.isNaN(maxAgeMs)) return match
      createdAgeFilters.push(createdAgeRange(minAgeMs, maxAgeMs))
      return ' '
    }
    const maxAgeMs = parseDurationMs(value)
    if (maxAgeMs === undefined || Number.isNaN(maxAgeMs)) return match
    createdAgeFilters.push({ maxAgeMs })
    return ' '
  })
  return { text: text.toLowerCase().trim().replace(/\s+/g, ' '), commitFilters, createdAgeFilters }
}

function matchesCommitFilters(info: ProjectHistoryIndex['projects'][string] | undefined, filters: CommitCountFilter[]) {
  if (filters.length === 0) return true
  if (!info) return false
  return filters.every(filter => {
    const count = info.commitCount
    return (filter.min === undefined || count >= filter.min)
      && (filter.max === undefined || count <= filter.max)
  })
}

function matchesCreatedAgeFilters(createdAt: string | undefined, filters: CreatedAgeFilter[]) {
  if (filters.length === 0) return true
  if (!createdAt) return false
  const createdMs = new Date(createdAt).getTime()
  if (!Number.isFinite(createdMs)) return false
  const ageMs = Date.now() - createdMs
  return filters.every(filter =>
    (filter.minAgeMs === undefined || ageMs >= filter.minAgeMs)
    && (filter.maxAgeMs === undefined || ageMs <= filter.maxAgeMs)
  )
}

function matchesProjectSearchText(key: string, name: string | undefined, text: string, extra?: string) {
  if (!text) return true
  const haystack = `${name || ''} ${key} ${extra || ''}`.toLowerCase()
  return text.split(/\s+/).every(term => haystack.includes(term))
}

function matchesProjectSearchQuery(
  key: string,
  config: DocConfig,
  info: ProjectHistoryIndex['projects'][string] | undefined,
  query: ProjectSearchQuery,
  extra?: string,
) {
  if (query.clauses.length === 0) return true
  return query.clauses.some(clause =>
    matchesCommitFilters(info, clause.commitFilters)
    && matchesCreatedAgeFilters(config.createdAt, clause.createdAgeFilters)
    && matchesProjectSearchText(key, config.name, clause.text, extra)
  )
}

function relativeTime(iso: string | undefined): string {
  if (!iso) return '—'
  const diff = Date.now() - new Date(iso).getTime()
  const mins = Math.floor(diff / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  const days = Math.floor(hrs / 24)
  if (days < 30) return `${days}d ago`
  return `${Math.floor(days / 30)}mo ago`
}

interface ArchivedProject { name: string; title?: string; starred?: boolean }

type ProjectAction = 'star' | 'archive'
type PointerStart = { key: string; x: number; y: number; archived: boolean; dx: number; action: ProjectAction | null }
type FleetChatFilter = [string, string][][]

function projectLabelMatches(row: FleetAgentDirectoryRowModel, project: string) {
  if (!project) return false
  if (row.project === project) return true
  return row.labels.some(label => label === project || label === `project:${project}` || label.endsWith(`/${project}`))
}

function fleetChatFilterForAgent(
  row: FleetAgentDirectoryRowModel | null,
  humanLabel: string,
  mode: FleetChatDefaultMode,
): FleetChatFilter | null {
  if (!row?.exactName) return null
  return fleetChatTargetForMode(humanLabel, row.exactName, mode).filter
}

// The index chat opens on a real conversation rather than on an empty panel, so
// there is no "no agent selected" state for a placeholder to stand for. Skip,
// 2026-09-12: "I think we just fucking populate ... the agent the user most
// recently spoke to. And if there's nobody, like a new user, the agent anybody
// most recently spoke to?" — and on the end of the chain: "certainly, the agent
// who is looking at the page exists as an agent". So the chain terminates and
// there is no degenerate case to design for.
//
// One `fleet-search` per index mount, limit 1. The second call runs only for a
// viewer with no chat history at all, so this is not a fleet-wide read on every
// page load.
const INITIAL_CHAT_QUERY = {
  eventType: 'chat',
  eventOnly: true,
  historyOnly: true,
} as const

function otherParticipant(row: { from?: unknown; recipients?: unknown }, me: string): string | null {
  const from = typeof row?.from === 'string' ? row.from : null
  if (from && from !== me) return from
  const recipients = Array.isArray(row?.recipients) ? row.recipients : []
  return recipients.find((id: unknown): id is string => typeof id === 'string' && id !== me) || from || null
}

// `me` is passed explicitly rather than left to searchFleet's getHumanId()
// default, because the server resolves the `me` in the filter expression from
// that same field — so the identity the query is about and the identity the
// participant comparison below excludes are one value, not two that could drift.
async function resolveInitialChatAgent(me: string): Promise<string> {
  const mine = await searchFleet('', 1, { ...INITIAL_CHAT_QUERY, me, filterExpression: 'from:me | to:me' })
  const fromMine = mine[0] ? otherParticipant(mine[0], me) : null
  if (fromMine) return fromMine
  const anyone = await searchFleet('', 1, { ...INITIAL_CHAT_QUERY, me })
  const fromAnyone = anyone[0] ? otherParticipant(anyone[0], me) : null
  return fromAnyone || me
}

// The document table's agents cell: the project's agents, most recently active
// first. How many are visible is not decided here. The cell is as tall as the
// history cell beside it and clips on a whole line, so the count is a
// consequence of the history height rather than a number chosen against it.
// AGENT_CELL_RENDER_CAP bounds render cost only, well above what fits.
//
// Nice-to-have, specified but not built: hovering a name here should highlight
// that agent's edits in the history cell, when or if history carries edit
// attribution.
const AGENT_CELL_RENDER_CAP = 8

export function ProjectAgentCell({
  rows,
  selectedAgentId,
  onSelectAgent,
}: {
  rows: FleetAgentDirectoryRowModel[]
  selectedAgentId: string | null
  onSelectAgent: (row: FleetAgentDirectoryRowModel) => void
}) {
  const agentHover = useFleetAgentHoverActions()
  return (
    <div className="project-index-agents" onPointerDown={e => e.stopPropagation()}>
      {rows.map(row => (
        <span
          key={row.id || row.exactName}
          className={selectedAgentId === row.id || selectedAgentId === row.exactName ? 'project-index-agent selected' : 'project-index-agent'}
          style={{ color: row.color, opacity: row.nameOpacity }}
          data-agent-id={row.id || undefined}
          data-agent-name={row.exactName}
          onMouseEnter={e => {
            agentHover.schedule(e.currentTarget, {
              agentId: row.id || row.exactName,
              agentName: row.displayName || row.exactName,
              agent: row.agent,
            })
          }}
          onMouseLeave={e => {
            const related = e.relatedTarget instanceof HTMLElement ? e.relatedTarget : null
            if (related?.closest('.fleet-skill-hover-pane, .fleet-agent-task-hover-popover')) return
            agentHover.scheduleHide()
          }}
          onPointerDown={() => { agentHover.dismiss() }}
          onClick={e => { e.stopPropagation(); onSelectAgent(row) }}
        >
          <PrettyName prettyName={row.prettyName} />
        </span>
      ))}
    </div>
  )
}

function DocumentPicker({
  isDark,
  manifest,
  initialBookCollections,
  initialBookCollectionErrors,
  initialBookCollectionsError,
  initialArchivedKeys,
  onSelect,
  onOpenBook,
}: {
  isDark: boolean
  manifest: Record<string, DocConfig>
  initialBookCollections?: BookCollection[]
  initialBookCollectionErrors?: BookCollectionError[]
  initialBookCollectionsError?: string | null
  initialArchivedKeys?: string[]
  onSelect: (key: string, config: DocConfig) => void
  onOpenBook: (collection: BookCollection) => void
}) {
  const identity = useFleetIdentity()
  const agents = useFleetAgents()
  const fontSize = useSyncExternalStore(subscribePref, () => getReadabilityProfile().fontSize)
  const agentRows = useMemo(() => sortFleetAgentDirectoryRowsByRecency(getFleetAgentDirectoryRows(agents)), [agents])
  const [meta, setMeta] = useState<ProjectMeta>({})
  const projectChoices = useFleetProjectChoices()
  const directoryParents = Object.fromEntries(projectChoices
    .filter(project => project.pickerParent !== undefined)
    .map(project => [project.name, project.pickerParent]))
  const directoryParentKeys = new Set(projectChoices.flatMap(project => project.pickerParent ? [project.pickerParent] : []))
  const [telemetryUrl, setTelemetryUrl] = useState<string | null>(null)
  const [hiddenKeys, setHiddenKeys] = useState<Set<string>>(() => new Set(initialArchivedKeys || []))
  const [starredKeys, setStarredKeys] = useState<Set<string>>(new Set(
    Object.entries(manifest).filter(([, config]) => config.starred).map(([key]) => key)
  ))
  const [search, setSearch] = useState('')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsQuery, setSettingsQuery] = useState('')
  const settingsDrawerRef = useRef<HTMLDivElement>(null)
  const settingsButtonRef = useRef<HTMLButtonElement>(null)
  // Whether the page itself is zoomed: see src/index-viewport-scale.ts.
  useEffect(() => watchViewportScale(window.visualViewport, (msg, reading) => log.metric('index-viewport', msg, reading)), [])
  useEffect(() => {
    if (!settingsOpen) return
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (settingsDrawerRef.current?.contains(target)) return
      if (settingsButtonRef.current?.contains(target)) return
      setSettingsOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSettingsOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [settingsOpen])
  const [archived, setArchived] = useState<ArchivedProject[]>([])
  const [restoredKeys, setRestoredKeys] = useState<Set<string>>(new Set())
  const [restoredProjects, setRestoredProjects] = useState<Record<string, DocConfig>>({})
  const [docHealth, setDocHealth] = useState<Record<string, { ok: boolean; error?: string; sync?: string; reason?: string }>>({})
  const [historyIndex, setHistoryIndex] = useState<ProjectHistoryIndex | null>(null)
  const [changelogs, setChangelogs] = useState<Record<string, ProjectChangelog>>({})
  const [historyError, setHistoryError] = useState<string | null>(null)
  const [timeAxisNow] = useState(() => Date.now())
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null)
  const pointerStart = useRef<PointerStart | null>(null)
  const pointerSwiped = useRef(false)
  const requestedHistoriesRef = useRef(new Set<string>())
  const [dragPreview, setDragPreview] = useState<{ key: string; action: ProjectAction; dx: number } | null>(null)
  const parsedSearch = useMemo(() => parseProjectSearchQuery(search), [search])
  // Manifest-derived book collections. Refresh when returning to the index
  // so a repaired server error does not remain in an already-open picker.
  // A collection's container IS its owner's index entry —
  // the owner project row is suppressed wherever the container renders, so
  // the book appears exactly once, folded or unfolded.
  const [bookCollections, setBookCollections] = useState<BookCollection[]>(() => initialBookCollections || [])
  const [bookCollectionErrors, setBookCollectionErrors] = useState<BookCollectionError[]>(() => initialBookCollectionErrors || [])
  const [bookCollectionsError, setBookCollectionsError] = useState<string | null>(() => initialBookCollectionsError ?? null)
  const [bookItemErrors, setBookItemErrors] = useState<Record<string, string>>({})
  // Every book starts folded, the primary one too: the index opens on the
  // book's row and the projects below it, and the reader unfolds the chapters.
  const [expandedBooks, setExpandedBooks] = useState<Set<string>>(() => new Set())
  useEffect(() => {
    let active = true
    let pending = false
    const refresh = () => {
      if (pending) return
      pending = true
      void fetchBookCollections()
      .then(data => {
        if (!active) return
        setBookCollectionsError(null)
        setBookCollections(data.collections)
        setBookCollectionErrors(data.errors)
      })
      .catch(e => { if (active) setBookCollectionsError(e instanceof Error ? e.message : String(e)) })
      .finally(() => { pending = false })
    }
    const onVisibility = () => { if (document.visibilityState === 'visible') refresh() }
    if (initialBookCollections === undefined || initialBookCollectionsError != null) refresh()
    window.addEventListener('focus', refresh)
    window.addEventListener('pageshow', refresh)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      active = false
      window.removeEventListener('focus', refresh)
      window.removeEventListener('pageshow', refresh)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  // Sync health is computed when asked: for every project at load and each
  // time the event stream reopens, since events sent while it was down were
  // missed, and for one project on its `sync-changed` event. The full read is
  // one pass per daemon, shared by every tab that asks while it runs. Fetched
  // once and kept, a red row outlived its cause.
  useEffect(() => {
    const readAll = () => fetch(`${ASSET_BASE}/api/projects/health`)
      .then(r => r.ok ? r.json() : {})
      .then(setDocHealth)
      .catch(e => console.warn('[app] projects/health fetch failed:', e.message))
    const readOne = (name: string) => fetch(`${ASSET_BASE}/api/projects/${encodeURIComponent(name)}/sync/health`)
      .then(r => (r.ok ? r.json() : null))
      .then(health => { if (health) setDocHealth(previous => ({ ...previous, [name]: health })) })
      .catch(e => console.warn(`[app] ${name} sync health fetch failed:`, e.message))
    let opened = false
    void readAll()
    return listenToProjectEvents({
      onOpen: () => { if (opened) void readAll(); opened = true },
      onEvent: event => { if (event.type === 'sync-changed' && typeof event.name === 'string') void readOne(event.name) },
    })
  }, [])

  useEffect(() => {
    fetch(`${ASSET_BASE}/api/projects/meta`)
      .then(r => r.ok ? r.json() : {})
      .then(setMeta)
      .catch(e => console.warn('[app] projects/meta fetch failed:', e.message))
    fetch(`${ASSET_BASE}/api/fleet-config`)
      .then(r => r.ok ? r.json() as Promise<FleetConfigResponse> : Promise.resolve<FleetConfigResponse>({}))
      .then(data => {
        setTelemetryUrl(typeof data.telemetryUrl === 'string' ? data.telemetryUrl : null)
      })
      .catch(e => console.warn('[app] fleet-config fetch failed:', e.message))
  }, [])

  // Archived projects are hidden on the server, so seed the hidden set from it.
  // Without this the flag only survives the session that set it and the index
  // fills back up on reload.
  useEffect(() => {
    if (initialArchivedKeys !== undefined) return
    fetch(`${ASSET_BASE}/api/projects/archived`)
      .then(r => r.ok ? r.json() : { projects: [] })
      .then(data => {
        const keys = (data.projects || []).map((p: ArchivedProject) => p.name)
        if (keys.length) setHiddenKeys(prev => new Set([...prev, ...keys]))
      })
      .catch(e => console.warn('[app] archived seed fetch failed:', e.message))
  }, [])

  // Fetch archived list when search is non-empty
  useEffect(() => {
    const needsArchived = parsedSearch.clauses.some(clause => clause.text)
    if (!needsArchived) { setArchived([]); return }
    fetch(`${ASSET_BASE}/api/projects/archived`)
      .then(r => r.ok ? r.json() : { projects: [] })
      .then(data => setArchived(data.projects || []))
      .catch(e => console.warn('[app] archived fetch failed:', e.message))
  }, [parsedSearch])

  const indexProjectKey = Object.keys(manifest)
    .sort()
    .join('\n')

  useEffect(() => {
    if (!indexProjectKey) return
    const controller = new AbortController()
    const projectNames = indexProjectKey.split('\n')
    async function fetchHistoryIndex() {
      const batches: string[][] = []
      for (let i = 0; i < projectNames.length; i += HISTORY_INDEX_BATCH_SIZE) {
        batches.push(projectNames.slice(i, i + HISTORY_INDEX_BATCH_SIZE))
      }
      const parts = await Promise.all(batches.map(async batch => {
        const response = await fetch(`${ASSET_BASE}/api/projects/history/shadow/index`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ projects: batch }),
          signal: controller.signal,
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        return response.json()
      }))
      return parts.reduce((acc, data) => {
        const oldest = Number.isFinite(data.oldest) ? data.oldest : null
        return {
          projects: { ...acc.projects, ...(data.projects || {}) },
          oldest: oldest == null ? acc.oldest : (acc.oldest == null ? oldest : Math.min(acc.oldest, oldest)),
        }
      }, { projects: {}, oldest: null } as ProjectHistoryIndex)
    }
    fetchHistoryIndex()
      .then(data => {
        setHistoryError(null)
        setHistoryIndex(data)
      })
      .catch(error => {
        // Best effort: keep the index usable if history indexing is unavailable.
        if (error.name !== 'AbortError') {
          setHistoryError('Project history unavailable')
          console.warn('[app] project history index fetch failed:', error.message)
        }
      })
    return () => controller.abort()
  }, [indexProjectKey])

  // Agent reports are artifacts, not projects. 560 of 626 manifest entries are
  // `report-*`, so listing them turns the project index into a task list.
  // Base entries carry every structural filter but no search and no book
  // grouping yet — search and grouping apply when rows render below.
  const documentEntries = Object.entries({ ...manifest, ...restoredProjects })
    .filter(([key]) => !hiddenKeys.has(key) && !key.startsWith('report-'))
  // Bound enclosing directories can group documents without a rendered page.
  const associationOnlyKeys = new Set([...directoryParentKeys].filter(parent =>
    !documentEntries.some(([key]) => key === parent)
    && documentEntries.some(([key]) => directoryParents[key] === parent)))
  const baseEntries: [string, DocConfig][] = [
    ...documentEntries,
    ...[...associationOnlyKeys].map(key => [key, { name: key, pages: 0, basePath: '' }] as [string, DocConfig]),
  ]
    .sort(([keyA, configA], [keyB, configB]) => {
      const starA = starredKeys.has(keyA) || !!configA.starred
      const starB = starredKeys.has(keyB) || !!configB.starred
      if (starA !== starB) return starA ? -1 : 1
      return String(meta[keyB]?.lastBuild || configB.lastBuild || '')
        .localeCompare(String(meta[keyA]?.lastBuild || configA.lastBuild || ''))
    })
  const baseEntriesByKey: Record<string, DocConfig> = Object.fromEntries(baseEntries)
  // Ordinary archived projects stay out of containers. Only the primary
  // collection's explicit completed members keep read/presentation rows;
  // their normal document configs are fetched without widening this picker.
  const addressableByKey: Record<string, DocConfig> = Object.fromEntries(Object.entries({ ...manifest, ...restoredProjects }))

  // The served collection made effective against this index load: a member the
  // server calls linked but this manifest cannot resolve is unlinked here, by
  // name, instead of vanishing from the container and the open path silently.
  // A stale load heals on reload; a deleted project reads as what it is.
  const effectiveCollections = bookCollections.map(collection => ({
    ...collection,
    members: collection.members.map(member => (
      member.state === 'linked' && !member.completed && addressableByKey[member.name] === undefined
        ? { ...member, state: 'no-project' as const }
        : member
    )),
  }))

  // A checkout inside another project is an item, even when its source closure
  // includes the enclosing book's manifest. Only the primary book overrides
  // directory nesting. An archived or hidden owner cannot anchor a container.
  const anchoredByOwner: Record<string, BookCollection> = Object.fromEntries(
    effectiveCollections
      .filter(collection => baseEntriesByKey[collection.owner]
        && (collection.primary || !directoryParents[collection.owner]))
      .map(collection => [collection.owner, collection]),
  )
  // The primary book keeps its linked members in manifest order, including
  // chapters whose checkouts also have a directory parent. Other collections
  // defer to directory grouping. A
  // member of several collections renders under each and still leaves the top
  // level. Unlinked members have no project row anywhere; they render only as
  // container children below, never dropped.
  const groupedNames = Object.values(anchoredByOwner).flatMap(collection =>
    collection.members.filter(member => member.state === 'linked'
      && (collection.primary || !Object.hasOwn(directoryParents, member.name))).map(member => member.name),
  )

  const rowMatches = (key: string, config: DocConfig, extra?: string) =>
    matchesProjectSearchQuery(key, config, historyIndex?.projects[key], parsedSearch, extra)
  const unlinkedMatches = (member: { name: string; title: string }) =>
    parsedSearch.clauses.length === 0 ||
    parsedSearch.clauses.some(clause => matchesProjectSearchText(member.name, member.title, clause.text))
  const containerMatches = (collection: BookCollection): boolean => {
    const ownerConfig = baseEntriesByKey[collection.owner]
    if (ownerConfig && rowMatches(collection.owner, ownerConfig)) return true
    return collection.members.some(member => {
      if (member.state === 'linked' && !member.completed) {
        const config = baseEntriesByKey[member.name]
        // The shown title is the member title, so it joins the haystack: a
        // search for the visible string must match the row showing it.
        return !!config && rowMatches(member.name, config, member.title)
      }
      return unlinkedMatches(member)
    })
  }

  type IndexRow =
    | { kind: 'project'; key: string; config: DocConfig }
    | { kind: 'container'; owner: string; collection: BookCollection }
    | { kind: 'child'; owner: string; key: string; config: DocConfig; memberTitle: string }
    | { kind: 'completed'; owner: string; member: BookCollectionMember }
    | { kind: 'unlinked'; owner: string; member: { name: string; title: string; item: string; state: string } }
  const directoryVisibleKeys = new Set(projectPickerRows(baseEntries.filter(([key]) => !groupedNames.includes(key)).map(([key]) => key), directoryParents,
    key => rowMatches(key, baseEntriesByKey[key])).map(row => row.project))
  const orderedRows: IndexRow[] = baseEntries.flatMap(([key, config]): IndexRow[] => {
    const rows: IndexRow[] = []
    const collection = anchoredByOwner[key]
    // One entry for the book: the container replaces the owner project row
    // rather than sitting beside it. The owner as a project is not openable
    // from the index — a book is not a project and keeps no project row.
    const showContainer = !!collection && (containerMatches(collection) || directoryVisibleKeys.has(key))
    if (showContainer) {
      rows.push({ kind: 'container', owner: key, collection })
      if (expandedBooks.has(key)) {
        for (const member of collection.members) {
          if (member.completed && unlinkedMatches(member)) {
            rows.push({ kind: 'completed', owner: key, member })
          } else if (member.state === 'linked') {
            if (!collection.primary && Object.hasOwn(directoryParents, member.name)) continue
            const childConfig = baseEntriesByKey[member.name]
            if (childConfig && rowMatches(member.name, childConfig, member.title)) {
              rows.push({ kind: 'child', owner: key, key: member.name, config: childConfig, memberTitle: member.title })
            }
          } else if (unlinkedMatches(member)) {
            rows.push({ kind: 'unlinked', owner: key, member })
          }
        }
      }
    }
    if (!showContainer && !groupedNames.includes(key) && directoryVisibleKeys.has(key)) rows.push({ kind: 'project', key, config })
    return rows
  })
  // The primary book pins above everything else: its container, its chapters,
  // and its own owner row move as one contiguous group to the front, in their
  // existing relative order. Nothing else moves. Rows are contiguous per
  // owner by the flatMap above, so a stable partition keeps every group
  // whole; with no primary collection this is the identity.
  const primaryOwners = new Set(
    effectiveCollections.filter(collection => collection.primary).map(collection => collection.owner),
  )
  const rowAnchor = (row: IndexRow): string => row.kind === 'project' ? row.key : row.owner
  const bookOrderedRows: IndexRow[] = primaryOwners.size === 0
    ? orderedRows
    : [...orderedRows.filter(row => primaryOwners.has(rowAnchor(row))), ...orderedRows.filter(row => !primaryOwners.has(rowAnchor(row)))]
  const directoryRows = projectPickerRows([...new Set(bookOrderedRows.map(rowAnchor))], directoryParents)
  const rowsByAnchor = new Map<string, IndexRow[]>()
  for (const row of bookOrderedRows) {
    const anchor = rowAnchor(row)
    const rows = rowsByAnchor.get(anchor) || []
    rows.push(row)
    rowsByAnchor.set(anchor, rows)
  }
  let foldedDepth = Infinity
  const visibleDirectoryRows = directoryRows.filter(({ project, depth }) => {
    if (!search.trim() && depth > foldedDepth) return false
    foldedDepth = Infinity
    if (!search.trim() && (associationOnlyKeys.has(project) || Boolean(anchoredByOwner[project])) && !expandedBooks.has(project)) foldedDepth = depth
    return true
  })
  const directoryOrderRows = visibleDirectoryRows.flatMap(({ project, depth }) =>
    (rowsByAnchor.get(project) || []).map(row => ({ ...row, depth })))
  // Unfolded, a book lists the projects filed under it first, newest first as
  // everywhere on the index: this week's decks and homework are made there and
  // never join the book's chapter list. Its chapters follow, in book order.
  const isChapterRow = (row: IndexRow) => row.kind === 'child' || row.kind === 'completed' || row.kind === 'unlinked'
  const renderedRows: typeof directoryOrderRows = []
  for (let at = 0; at < directoryOrderRows.length;) {
    const row = directoryOrderRows[at]
    if (row.kind !== 'container') { renderedRows.push(row); at++; continue }
    // The container's own chapter rows come first at its depth, then the
    // projects filed under it, one level deeper.
    let end = at + 1
    while (end < directoryOrderRows.length && isChapterRow(directoryOrderRows[end]) && rowAnchor(directoryOrderRows[end]) === row.owner) end++
    const chapters = directoryOrderRows.slice(at + 1, end)
    const filedStart = end
    while (end < directoryOrderRows.length && directoryOrderRows[end].depth > row.depth) end++
    renderedRows.push(row, ...directoryOrderRows.slice(filedStart, end), ...chapters)
    at = end
  }

  const visibleEntries = renderedRows
    .filter(row => row.kind === 'project' || row.kind === 'child')
    .filter(row => !associationOnlyKeys.has(row.key))
    .map(row => [row.key, row.config] as [string, DocConfig])
  const visibleProjectNames = visibleEntries.map(([key]) => key)
  const visibleProjectKey = visibleProjectNames.join('\n')
  // Plain computation, not a memo: its inputs are rebuilt every render, so a
  // memo over them never hits — and the compiler cannot preserve one whose
  // inputs also render. Behavior is identical either way.
  const projectAgents: Record<string, FleetAgentDirectoryRowModel[]> = {}
  for (const [project] of visibleEntries) {
    projectAgents[project] = agentRows
      .filter(row => !row.agent?.parent_agent_id && projectLabelMatches(row, project))
      .slice(0, AGENT_CELL_RENDER_CAP)
  }
  const selectedAgent = useMemo(() => {
    if (!selectedAgentId) return null
    return agentRows.find(row => row.id === selectedAgentId || row.exactName === selectedAgentId) || null
  }, [agentRows, selectedAgentId])
  // The dep array is narrowed to `.exactName` on purpose, and `exhaustive-deps`
  // will tell you it is incomplete. It is not: `fleetChatFilterForAgent` reads
  // `row.exactName` and nothing else, so this is every value the closure
  // consumes. The rule tracks whole identifiers and cannot express
  // "only this property," which is why it ships as a warning.
  //
  // Widening it to `selectedAgent` is a regression, not a cleanup. This filter
  // feeds the `subscribeChat` effect below, and `agentRows` rebuilds its row
  // objects on every refresh — so depending on the object identity recomputes
  // the filter continuously, and tears down and re-establishes the index chat
  // subscription with it.
  const chatDefaultMode = useSyncExternalStore(subscribePref, () => getPref('fleet-chat-default-mode'))
  const humanChatLabel = identity.name || identity.id || ''
  const selectedAgentFilter = useMemo(
    () => fleetChatFilterForAgent(selectedAgent, humanChatLabel, chatDefaultMode),
    [selectedAgent?.exactName, humanChatLabel, chatDefaultMode],
  )
  const [chromeChatOverride, setChromeChatOverride] = useState<{
    agentName: string | null
    filter: FleetChatFilter
  } | null>(null)
  // Resolved once, when identity lands. Until then the chat carries no filter,
  // which is nothing to show rather than a stand-in for it.
  const [initialChatAgentId, setInitialChatAgentId] = useState<string | null>(null)
  useEffect(() => {
    if (!identity.id) return
    let live = true
    void resolveInitialChatAgent(identity.id).then(id => { if (live) setInitialChatAgentId(id) })
    return () => { live = false }
  }, [identity.id])
  // Two memos rather than one, because `agentRows` rebuilds on every roster
  // refresh: this one returns a string, so its value stops changing once the
  // roster knows the agent, and the filter below is keyed on that string instead
  // of on the churning array. A bare fleet id is addressable too — the filter
  // grammar takes one — so an agent the roster has not paged in yet still works,
  // it just reads as an id until it does.
  const initialChatAgentName = useMemo(
    () => {
      if (!initialChatAgentId) return null
      const row = agentRows.find(candidate => candidate.id === initialChatAgentId)
      return row?.exactName || initialChatAgentId
    },
    [initialChatAgentId, agentRows],
  )
  const initialChatFilter = useMemo(
    () => (initialChatAgentName ? fleetChatTargetForMode(humanChatLabel, initialChatAgentName, chatDefaultMode).filter : [] as FleetChatFilter),
    [initialChatAgentName, humanChatLabel, chatDefaultMode],
  )
  const defaultIndexTrafficMode = useMemo(
    () => fleetChatTargetForMode(humanChatLabel, 'probe', chatDefaultMode).trafficMode,
    [humanChatLabel, chatDefaultMode],
  )
  const selectedAgentName = selectedAgent?.exactName ?? null
  const chromeChatFilter = chromeChatOverride?.agentName === selectedAgentName
    ? chromeChatOverride.filter
    : selectedAgentFilter || initialChatFilter
  useEffect(() => {
    const controller = new AbortController()
    const requested = requestedHistoriesRef.current
    const projectNames = (visibleProjectKey ? visibleProjectKey.split('\n') : [])
      .filter(name => !requested.has(name))
    if (projectNames.length === 0) return
    // Track names still awaiting a batch response so a superseding run only
    // re-requests unfinished batches while keeping completed batches loaded.
    const pending = new Set(projectNames)
    for (const name of projectNames) requested.add(name)
    async function fetchChangelogs() {
      for (let i = 0; i < projectNames.length; i += HISTORY_CHANGELOG_BATCH_SIZE) {
        const batch = projectNames.slice(i, i + HISTORY_CHANGELOG_BATCH_SIZE)
        const response = await fetch(`${ASSET_BASE}/api/projects/history/shadow/changelog/batch`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ projects: batch }),
          signal: controller.signal,
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const data = await response.json()
        if (controller.signal.aborted) return
        for (const name of batch) pending.delete(name)
        setHistoryError(null)
        setChangelogs(current => ({ ...current, ...(data.projects || {}) }))
      }
    }
    fetchChangelogs()
      .catch(error => {
        if (controller.signal.aborted || error.name === 'AbortError') return
        for (const name of pending) requested.delete(name)
        pending.clear()
        setHistoryError('History unavailable')
        console.warn('[app] project history batch fetch failed:', error.message)
      })
    return () => {
      controller.abort()
      for (const name of pending) requested.delete(name)
      pending.clear()
    }
  }, [visibleProjectKey])

  const timeRange = historyIndex?.oldest
    ? { oldest: historyIndex.oldest, newest: timeAxisNow }
    : null

  const dateTicks = timeRange
    ? Array.from({ length: 5 }, (_, index) => {
        const xProgress = index / 4
        const ageFraction = Math.expm1((1 - xProgress) * Math.log1p(LOG_AGE_CURVE)) / LOG_AGE_CURVE
        const timestamp = timeRange.newest - ageFraction * (timeRange.newest - timeRange.oldest)
        return {
          timestamp,
          left: `${(index / 4) * 100}%`,
          label: new Date(timestamp).toLocaleDateString(undefined, {
            month: 'short',
            day: 'numeric',
            year: 'numeric',
          }),
        }
      })
    : []

  const archivedFiltered = archived
    .filter(p => !restoredKeys.has(p.name))
    .filter(p => parsedSearch.clauses.some(clause => matchesProjectSearchText(p.name, p.title || p.name, clause.text)))

  const archiveProject = (key: string, e?: React.MouseEvent | React.PointerEvent) => {
    e?.stopPropagation()
    pointerSwiped.current = true
    setDragPreview(null)
    const wasRestored = restoredKeys.has(key)
    const wasListed = archived.some(p => p.name === key)
    const restoredConfig = restoredProjects[key]
    setBookItemErrors(prev => ({ ...prev, [key]: '' }))
    setHiddenKeys(prev => new Set(prev).add(key))
    setRestoredKeys(prev => {
      if (!prev.has(key)) return prev
      const next = new Set(prev)
      next.delete(key)
      return next
    })
    setArchived(prev => (
      prev.some(p => p.name === key)
        ? prev
        : [...prev, {
          name: key,
          title: manifest[key]?.name || restoredProjects[key]?.name || key,
          starred: starredKeys.has(key) || !!manifest[key]?.starred || !!restoredProjects[key]?.starred,
        }]
    ))
    setRestoredProjects(prev => {
      if (!prev[key]) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
    fetch(`${ASSET_BASE}/api/projects/${key}/archive`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ archived: true }),
    }).then(requireProjectUpdate).catch(error => {
      setHiddenKeys(prev => { const next = new Set(prev); next.delete(key); return next })
      if (wasRestored) setRestoredKeys(prev => new Set(prev).add(key))
      if (!wasListed) setArchived(prev => prev.filter(p => p.name !== key))
      if (restoredConfig) setRestoredProjects(prev => ({ ...prev, [key]: restoredConfig }))
      setBookItemErrors(prev => ({ ...prev, [key]: String(error) }))
    })
  }

  const restoreProject = (key: string, e?: React.MouseEvent | React.PointerEvent) => {
    e?.stopPropagation()
    pointerSwiped.current = true
    setDragPreview(null)
    setBookItemErrors(prev => ({ ...prev, [key]: '' }))
    setHiddenKeys(prev => { const next = new Set(prev); next.delete(key); return next })
    setRestoredKeys(prev => new Set(prev).add(key))
    const archivedProject = archived.find(p => p.name === key)
    if (archivedProject) {
      setRestoredProjects(prev => ({
        ...prev,
        [key]: {
          name: archivedProject.title || archivedProject.name,
          pages: 1,
          basePath: `${ASSET_BASE}/docs/${key}/`,
          mainFile: 'notes.md',
          format: 'markdown',
          starred: archivedProject.starred,
        },
      }))
    }
    fetch(`${ASSET_BASE}/api/projects/${key}/archive`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ archived: false }),
    }).then(requireProjectUpdate).catch(error => {
      setBookItemErrors(prev => ({ ...prev, [key]: String(error) }))
      setRestoredKeys(prev => { const next = new Set(prev); next.delete(key); return next })
      setRestoredProjects(prev => {
        if (!prev[key]) return prev
        const next = { ...prev }
        delete next[key]
        return next
      })
    })
  }

  const starProject = (key: string, archivedRow: boolean, e?: React.MouseEvent | React.PointerEvent) => {
    e?.stopPropagation()
    pointerSwiped.current = true
    setDragPreview(null)
    const wasStarred = starredKeys.has(key) || !!manifest[key]?.starred
    const nextStarred = archivedRow ? true : !wasStarred
    setBookItemErrors(prev => ({ ...prev, [key]: '' }))
    setStarredKeys(prev => {
      const next = new Set(prev)
      if (nextStarred) next.add(key)
      else next.delete(key)
      return next
    })
    if (archivedRow) {
      setRestoredKeys(prev => new Set(prev).add(key))
      const archivedProject = archived.find(p => p.name === key)
      if (archivedProject) {
        setRestoredProjects(prev => ({
          ...prev,
          [key]: {
            name: archivedProject.title || archivedProject.name,
            pages: 1,
            basePath: `${ASSET_BASE}/docs/${key}/`,
            mainFile: 'notes.md',
            format: 'markdown',
            starred: true,
          },
        }))
      }
    }
    fetch(`${ASSET_BASE}/api/projects/${key}/star`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ starred: nextStarred }),
    }).then(requireProjectUpdate).catch(error => {
      setBookItemErrors(prev => ({ ...prev, [key]: String(error) }))
      setStarredKeys(prev => {
        const next = new Set(prev)
        if (wasStarred) next.add(key)
        else next.delete(key)
        return next
      })
      if (archivedRow) {
        setRestoredKeys(prev => { const next = new Set(prev); next.delete(key); return next })
        setRestoredProjects(prev => {
          if (!prev[key]) return prev
          const next = { ...prev }
          delete next[key]
          return next
        })
      }
    })
  }

  const onRowPointerDown = (key: string, archivedRow: boolean, e: React.PointerEvent) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return
    pointerSwiped.current = false
    pointerStart.current = { key, x: e.clientX, y: e.clientY, archived: archivedRow, dx: 0, action: null }
  }

  const onRowPointerMove = (key: string, e: React.PointerEvent) => {
    const start = pointerStart.current
    if (!start || start.key !== key) return
    const dx = e.clientX - start.x
    const dy = e.clientY - start.y
    if (Math.abs(dx) < 18 || Math.abs(dx) < Math.abs(dy) * 1.4) {
      pointerStart.current = { ...start, dx, action: null }
      if (dragPreview?.key === key) setDragPreview(null)
      return
    }
    const action = dx > 0 ? 'star' : 'archive'
    pointerStart.current = { ...start, dx, action }
    setDragPreview({ key, action, dx: Math.max(-96, Math.min(96, dx)) })
  }

  const onRowPointerEnd = (key: string, e: React.PointerEvent) => {
    const start = pointerStart.current
    pointerStart.current = null
    setDragPreview(null)
    if (!start || start.key !== key || !start.action || Math.abs(start.dx) < 72) return
    pointerSwiped.current = true
    if (start.action === 'star') {
      starProject(key, start.archived, e)
    } else if (start.archived) {
      restoreProject(key, e)
    } else {
      archiveProject(key, e)
    }
  }

  const onRowClick = (key: string, config: DocConfig) => {
    if (pointerSwiped.current) {
      pointerSwiped.current = false
      return
    }
    onSelect(key, config)
  }

  const openHistoryPoint = (project: string, commit: ChangelogCommit, page: number) => {
    const url = new URL(window.location.href)
    url.searchParams.set('project', project)
    url.searchParams.set('history', commit.hash)
    url.searchParams.set('historyTime', String(commit.timestamp))
    url.searchParams.set('page', String(page))
    window.location.assign(url.toString())
  }

  // Collection-derivation failures render through the existing row-health
  // treatment on the preserved owner row, naming owner/revision/cause. Server
  // sync health wins when both speak; a derivation failure never overrides it.
  const bookErrorByOwner: Record<string, string> = Object.fromEntries(bookCollectionErrors.map(e => [e.owner, e.cause]))
  const toggleBook = (owner: string) => {
    setExpandedBooks(prev => {
      const next = new Set(prev)
      if (next.has(owner)) next.delete(owner)
      else next.add(owner)
      return next
    })
  }

  const duplicateTitles = duplicateProjectTitles([
    ...projectChoices,
    ...archived,
    ...baseEntries.map(([name, config]) => ({ name, title: config.name })),
    ...Object.values(anchoredByOwner).flatMap(collection => [
      { name: collection.owner, title: collection.title }, ...collection.members,
    ]),
  ])
  const pickerTitle = (name: string, title: string) => duplicateTitles.has(title) ? `${title} (${name})` : title

  const openCompletedBookItem = async (key: string) => {
    try {
      const config = await fetchDocConfig(key)
      if (!config) throw new Error(`${key}: retained page is unavailable`)
      onSelect(key, config)
    } catch (error) { setBookItemErrors(previous => ({ ...previous, [key]: String(error) })) }
  }

  const renderProjectRow = (key: string, config: DocConfig, reactKey: string, extraClass = '', displayName?: string, depth = 0) => {
    // A collection-derivation failure surfaces on its owner row unless the
    // server already reports the project broken — it is never hidden behind
    // a healthy sync state, and server breakage keeps its own message.
    const serverHealth = docHealth[key]
    const health = (serverHealth && !serverHealth.ok)
      ? serverHealth
      : (bookErrorByOwner[key] !== undefined
        ? { ok: false, error: bookErrorByOwner[key] }
        : serverHealth)
    const isBroken = health && !health.ok
    const isStarred = starredKeys.has(key) || !!config.starred
    const preview = dragPreview?.key === key ? dragPreview : null
    const changelog = changelogs[key]
    const hasPageEdits = changelog?.commits.some(commit => commit.changedPages.length > 0)
    return (
      <div
        key={reactKey}
        className={`project-index-row${extraClass}${isBroken ? ' picker-row-broken' : ''}${isStarred ? ' project-index-row-starred' : ''}${preview ? ` is-swiping is-swiping-${preview.action}` : ''}`}
        style={preview ? { transform: `translateX(${preview.dx}px)` } : undefined}
        onPointerDown={(e) => onRowPointerDown(key, false, e)}
        onPointerMove={(e) => onRowPointerMove(key, e)}
        onPointerUp={(e) => onRowPointerEnd(key, e)}
        onPointerCancel={() => { pointerStart.current = null; setDragPreview(null) }}
        onClick={() => onRowClick(key, config)}
      >
        <div
          className="project-index-name"
          style={depth ? { paddingLeft: 10 + depth * 18 } : undefined}
          // Whether saves reached the project could not be asked just now:
          // said quietly, never as a red row.
          title={health?.sync === 'unknown' ? `Sync state unknown: ${health.reason}` : undefined}
        >
          {isBroken && <span className="picker-health-dot" title={health.error || 'Sync error'} />}
          <a href={`?project=${key}`} onClick={e => e.preventDefault()}>{pickerTitle(key, displayName || config.name || key)}</a>
          <span className="picker-date">{relativeTime(meta[key]?.lastBuild || config.lastBuild)}{displayName && displayName !== key ? ` · ${key}` : ''}</span>
          {isBroken && <span className="picker-error-hint">{health.error?.substring(0, 60)}</span>}
        </div>
        <ProjectAgentCell
          rows={projectAgents[key] || []}
          selectedAgentId={selectedAgentId}
          onSelectAgent={(row) => setSelectedAgentId(row.id || row.exactName)}
        />
        <div className="project-index-history">
          {!changelog && !historyError && (
            <span className="project-index-history-loading">Loading history...</span>
          )}
          {changelog && !hasPageEdits && !changelog.error && !historyError && (
            <span className="project-index-history-loading">No page edits</span>
          )}
          {changelog && hasPageEdits && timeRange && (
            <SpaceTimeDots
              changelog={changelog}
              timeRange={timeRange}
              timeScale="log-age"
              showPageLabels={false}
              className="project-index-spacetime"
              onSelect={(commit, page) => openHistoryPoint(key, commit, page)}
            />
          )}
          {(historyError || changelog?.error) && (
            <span className="project-index-history-status">
              {changelog?.error || historyError}
            </span>
          )}
        </div>
        <div className="project-row-actions" onPointerDown={e => e.stopPropagation()}>
          <button
            className={`project-row-action project-row-star${isStarred ? ' is-active' : ''}`}
            title={isStarred ? 'Unstar' : 'Star'}
            aria-label={isStarred ? 'Unstar project' : 'Star project'}
            onClick={(e) => starProject(key, false, e)}
          >★</button>
          <button
            className="project-row-action project-row-archive"
            title="Archive"
            aria-label="Archive project"
            onClick={(e) => archiveProject(key, e)}
          >×</button>
        </div>
      </div>
    )
  }

  const renderAssociationRow = (key: string, depth: number) => {
    const expanded = expandedBooks.has(key) || !!search.trim()
    const count = documentEntries.filter(([name]) => directoryParents[name] === key && !groupedNames.includes(name)).length
    return (
      <div key={`association:${key}`} className="project-index-row book-container-row"
        role="button" tabIndex={0} aria-expanded={expanded}
        aria-label={`${expanded ? 'Fold' : 'Unfold'} ${key} projects`}
        onClick={() => toggleBook(key)}
        onKeyDown={event => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggleBook(key) }
        }}>
        <div className="project-index-name" style={depth ? { paddingLeft: 10 + depth * 18 } : undefined}>
          <span className="book-container-fold">{expanded ? '▾' : '▸'}</span>
          <span>{key}</span>
          <span className="picker-date">{count} projects</span>
        </div>
        <ProjectAgentCell rows={projectAgents[key] || []} selectedAgentId={selectedAgentId}
          onSelectAgent={row => setSelectedAgentId(row.id || row.exactName)} />
      </div>
    )
  }

  const renderContainerRow = (owner: string, collection: BookCollection, depth = 0) => {
    const expanded = expandedBooks.has(owner)
    const displayTitle = collection.title || 'Untitled'
    // The container carries the errors the suppressed owner row used to: a
    // collection that could not be derived, or an owner the server reports
    // broken. Server breakage keeps its own message, as on project rows.
    const serverHealth = docHealth[owner]
    const health = (serverHealth && !serverHealth.ok)
      ? serverHealth
      : (bookErrorByOwner[owner] !== undefined
        ? { ok: false, error: bookErrorByOwner[owner] }
        : serverHealth)
    const isBroken = health && !health.ok
    return (
      <div
        key={`book:${owner}`}
        className={`project-index-row book-container-row${isBroken ? ' picker-row-broken' : ''}`}
        onClick={() => onOpenBook(collection)}
        title={`Open ${displayTitle} as a continuous book (from ${owner}@${collection.manifestRev.slice(0, 8)})`}
      >
        <div className="project-index-name" style={depth ? { paddingLeft: 10 + depth * 18 } : undefined}>
          <button
            type="button"
            className="book-container-fold book-container-fold-button"
            onClick={(e) => { e.stopPropagation(); toggleBook(owner) }}
            aria-expanded={expanded}
            aria-label={expanded ? 'Fold chapters' : 'Unfold chapters'}
            title={expanded ? 'Fold chapters' : 'Unfold chapters'}
          >{expanded ? '▾' : '▸'}</button>
          {isBroken && <span className="picker-health-dot" title={health.error || 'Sync error'} />}
          <a href={`?project=${owner}`} onClick={e => e.preventDefault()}>{pickerTitle(owner, displayTitle)}</a>
          <span className="picker-date">{collection.members.length} chapters · {owner}</span>
          {!collection.title && (
            <span className="picker-date">No book title declared</span>
          )}
          {isBroken && <span className="picker-error-hint">{health.error?.substring(0, 60)}</span>}
        </div>
        <div className="project-index-agents" />
        <div className="project-index-history" />
        <div className="project-row-actions" />
      </div>
    )
  }

  const renderUnlinkedRow = (owner: string, member: { name: string; title: string; state: string }) => (
    <div
      key={`book:${owner}:${member.name}`}
      className="project-index-row book-child-row book-unlinked-row"
      title={member.state === 'no-project'
        ? `${member.name}: the manifest names it, but no such project exists`
        : member.state === 'unbound'
          ? `${member.name}: a project by that name binds this manifest item, but no live checkout is bound to it`
          : `${member.name}: a project by that name exists, but it is not bound to this manifest item`}
    >
      <div className="project-index-name">
        <span className="picker-health-dot" title="Unlinked chapter" />
        <span className="picker-archived-name">{pickerTitle(member.name, member.title)}</span>
        <span className="picker-date">{member.state === 'no-project' ? 'No project' : member.state === 'unbound' ? 'Not bound' : 'Root mismatch'}</span>
      </div>
      <div className="project-index-agents" />
      <div className="project-index-history" />
      <div className="project-row-actions" />
    </div>
  )

  const renderCompletedRow = (owner: string, member: BookCollectionMember) => (
    <div key={`book:${owner}:${member.name}`} className="project-index-row book-child-row book-completed-row">
      <div className="project-index-name">
        <a href={`?project=${encodeURIComponent(member.name)}`} onClick={event => { event.preventDefault(); void openCompletedBookItem(member.name) }}>{pickerTitle(member.name, member.title)}</a>
        <span className="picker-date">Completed · Read</span>
        {bookItemErrors[member.name] && <span className="picker-error-hint" role="alert">{bookItemErrors[member.name]}</span>}
      </div>
      <div className="project-index-agents" />
      <div className="project-index-history" />
      <div className="project-row-actions" />
    </div>
  )

  return (
    <div className={`PickerScreen${isDark ? ' tl-theme__dark' : ''}`} style={{ fontSize }}>
      <button
        ref={settingsButtonRef}
        type="button"
        className={`index-settings-btn${settingsOpen ? ' is-open' : ''}`}
        aria-label="Settings"
        aria-expanded={settingsOpen}
        title="Settings"
        onClick={() => setSettingsOpen(open => !open)}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" aria-hidden="true">
          <path d="M2.5 4.25H13.5M2.5 8H13.5M2.5 11.75H13.5" />
          <circle cx="5.5" cy="4.25" r="1.4" fill="currentColor" stroke="none" />
          <circle cx="10.5" cy="8" r="1.4" fill="currentColor" stroke="none" />
          <circle cx="6.5" cy="11.75" r="1.4" fill="currentColor" stroke="none" />
        </svg>
      </button>
      {settingsOpen && (
        // The workspace's own settings panel, open: its surface, type and
        // contrast come from the same `.doc-panel-open` rules, and PrefsTab's
        // content (a `.doc-panel-content`) is at full strength only inside it.
        <aside ref={settingsDrawerRef} className="doc-panel doc-panel-open index-settings-drawer" aria-label="Settings">
          <div className="search-input-wrap">
            <input
              type="search"
              className="search-input"
              placeholder="Search settings..."
              value={settingsQuery}
              onChange={e => setSettingsQuery(e.target.value)}
            />
          </div>
          <PrefsTab
            query={settingsQuery}
            identityContent={() => <WorkspaceIdentitySettings />}
            showEmergencyDump={false}
          />
        </aside>
      )}
      {/* The real chat, in an index editor. It brings its own header, filter
          pane, composer and voice control — the hand-rolled versions that used
          to be here are gone with it. See src/fleet/StandaloneChatPanel.tsx. */}
      <IndexChatPanel
        filter={chromeChatFilter}
        trafficMode={defaultIndexTrafficMode}
        // A filter the panel hands back that is the one we just handed IT is our
        // own write coming home, not something the user edited — the panel writes
        // `filter` into its shape on every change, and the shape's update calls
        // this. Recording it as an override is how the initial filter got
        // shadowed: at mount the filter is [] because the agent has not resolved
        // yet, the echo recorded an override of [], and `agentName` matched, so
        // the override branch won from then on and the resolved filter was never
        // read. Measured on the deployed index: "No filter set", forever.
        onFilterCommit={filter => setChromeChatOverride(current => (
          JSON.stringify(filter) === JSON.stringify(chromeChatFilter)
            ? current
            : { agentName: selectedAgentName, filter }
        ))}
      />

      <div className="project-index-search-row">
        {/* No autoFocus. Focus follows a deliberate action everywhere else in
            the app — the search shape focuses on applying an autocomplete, the
            agents panel on opening spawn — and never on mount. Focusing this on
            arrival raised the on-screen keyboard over the index before Skip had
            touched anything. */}
        <input
          className="picker-search"
          type="text"
          placeholder="Search projects..."
          value={search}
          onChange={e => setSearch(e.target.value)}
        />
      </div>

      <main>
        <div className="project-index">
          {bookCollectionsError && (
            <div className="project-index-books-error" role="alert">
              <span className="picker-error-hint">Book containers unavailable: {bookCollectionsError}</span>
            </div>
          )}
          <div className="project-index-axis" aria-hidden="true">
            <span className="project-index-axis-label">Project</span>
            <span className="project-index-axis-label">Agents</span>
            <div className="project-index-axis-ticks">
              {dateTicks.map(tick => (
                <span key={tick.timestamp} style={{ left: tick.left }}>{tick.label}</span>
              ))}
            </div>
            <span className="project-index-axis-spacer" />
          </div>
          <div className="project-index-rows">
            {renderedRows.map(row => {
              if (row.kind === 'project' && associationOnlyKeys.has(row.key)) return renderAssociationRow(row.key, row.depth)
              if (row.kind === 'container') return renderContainerRow(row.owner, row.collection, row.depth)
              if (row.kind === 'unlinked') return renderUnlinkedRow(row.owner, row.member)
              if (row.kind === 'completed') return renderCompletedRow(row.owner, row.member)
              if (row.kind === 'child') return renderProjectRow(row.key, row.config, `book:${row.owner}:${row.key}`, ' book-child-row', row.memberTitle)
              return renderProjectRow(row.key, row.config, row.key, '', undefined, row.depth)
            })}
          </div>
        </div>
      </main>
      {(identity.name || telemetryUrl) && (
        <div className="project-index-tools">
          {identity.name && <span>Signed in as {identity.name}</span>}
          {telemetryUrl && <a href={telemetryUrl} target="_blank" rel="noreferrer">Open telemetry dashboard ↗</a>}
        </div>
      )}
      {archivedFiltered.length > 0 && (
        <>
          <div className="picker-archived-header">Archived</div>
          <div className="project-index project-index-archived">
            <div className="project-index-rows">
              {archivedFiltered.map(p => {
                const preview = dragPreview?.key === p.name ? dragPreview : null
                const isStarred = starredKeys.has(p.name) || !!p.starred
                const completed = effectiveCollections.some(collection => collection.primary && collection.members.some(member => member.name === p.name && member.completed))
                return (
                  <div
                    key={p.name}
                    className={`project-index-row project-index-row-archived${isStarred ? ' project-index-row-starred' : ''}${preview ? ` is-swiping is-swiping-${preview.action}` : ''}`}
                    style={preview ? { transform: `translateX(${preview.dx}px)` } : undefined}
                    onPointerDown={(e) => { if (!completed) onRowPointerDown(p.name, true, e) }}
                    onPointerMove={(e) => { if (!completed) onRowPointerMove(p.name, e) }}
                    onPointerUp={(e) => { if (!completed) onRowPointerEnd(p.name, e) }}
                    onPointerCancel={() => { pointerStart.current = null; setDragPreview(null) }}
                  >
                    <div className="project-index-name">
                      <span className="picker-archived-name">{pickerTitle(p.name, p.title || p.name)}</span>
                      <span className="picker-date">{completed ? 'Completed book item' : 'Archived'}</span>
                      {bookItemErrors[p.name] && <span className="picker-error-hint" role="alert">{bookItemErrors[p.name]}</span>}
                    </div>
                    <div className="project-index-agents" />
                    <div className="project-index-history" />
                    <div className="project-row-actions" onPointerDown={e => e.stopPropagation()}>
                      {!completed && <>
                      <button
                        className={`project-row-action project-row-star${isStarred ? ' is-active' : ''}`}
                        title="Star and unarchive"
                        aria-label="Star and unarchive project"
                        onClick={(e) => starProject(p.name, true, e)}
                      >★</button>
                      <button
                        className="project-row-action project-row-archive"
                        title="Unarchive"
                        aria-label="Unarchive project"
                        onClick={(e) => restoreProject(p.name, e)}
                      >↩</button>
                      </>}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        </>
      )}
      <FleetAgentHoverHost />
    </div>
  )
}

function App() {
  if (isStandaloneWorkspaceRoute()) {
    return (
      <ErrorBoundary>
        {/* A HANDOFF REDEEMS WHEREVER IT ARRIVES. The redeem used to live only
            inside the problem-marking mode, so the gradebook -- which is where an
            instructor actually starts -- asked the classroom API with no identity
            and rendered "Unauthorized". It looked like it worked only if some
            earlier page in the same browser had already redeemed one. Registration
            and device-transfer do their own token exchange and are left alone. */}
        {standaloneWorkspace() === 'classroom-register' ? <ClassroomRegistration />
          : standaloneWorkspace() === 'classroom-transfer' ? <ClassroomDeviceTransferRedeem />
          : <ClassroomInstructorHandoff>
              {standaloneWorkspace() === 'classroom-work' ? <StudentWork /> : <GradebookWorkspace />}
            </ClassroomInstructorHandoff>}
      </ErrorBoundary>
    )
  }

  // AN INSTRUCTOR OPENS THE SOLUTION CHAPTER, NOT A MODE. Skip: "I go to the
  // fucking homework/solution page AND I FUCKING MARK." The handoff redeem was
  // mounted only under `workspace=classroom-problems`, so the sole way to
  // become an instructor was the surface he rejected: with the mode he got
  // that surface, and without it `/api/classroom/me` answered 401 and the
  // marking layer never mounted. Redeeming here makes a handoff link open the
  // document as instructor. With no `handoff` param this wrapper is inert --
  // `ready` starts true and children render immediately.
  return <ClassroomInstructorHandoff><DocumentApp /></ClassroomInstructorHandoff>
}

export default App
