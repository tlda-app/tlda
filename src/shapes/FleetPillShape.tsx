/**
 * FleetPillShape — small draggable pill for drag-to-filter.
 *
 * Pills are ephemeral — created on drag start, deleted after drop.
 * The drop logic lives in dropPillOnTarget() (shared with FleetAgentsShape).
 */
import {
  BaseBoxShapeUtil,
  HTMLContainer,
  T,
  createShapeId,
  useEditor,
  useValue,
} from 'tldraw'
import type { Editor, JsonObject, TLShape, TLShapeId, TLViewportId } from 'tldraw'
import { useMemo } from 'react'
// @ts-ignore — vanilla JS module
import { isHumanId, renderMarkdownLine } from '../fleet/utils.mjs'
// @ts-ignore — vanilla JS module
import { myTldaUrl } from '../fleet/tldaUrl.mjs'
// @ts-ignore — vanilla JS module
import { getHumanId, getHumanName, getDeviceId, whenDeviceReady } from '../fleet/fleet-data.mjs'
import { getPref } from '../preferences'
import { fleetChatTargetForMode } from './fleet-agent-filter-choices'
import {
  createTemporaryMarkdownSurfaceRequest,
  temporaryMarkdownShapeMeta,
} from '../wm/markdown-surface'
import { requestManagedSurface } from '../wm/managed-surfaces'
// @ts-ignore — vanilla JS module
import { parseCanonicalEventReference, parseCanonicalReference } from '../../shared/canonical-references.mjs'
import { markdownBasenameFallback, titleFromMarkdown } from '../../shared/markdown-title.mjs'
import { sendCanvasPageShapesToBack } from './document-pages'
import { createFleetShape, FLEET_SHAPE_TYPES, placeFleetShapeAtScreenPoint } from './fleet-utils'
import { isMyFleetShape } from './fleet-ownership'
import { getHudEditor } from '../wm/editor-host-bridge'
import { FLEET_HUD_VIEWPORT_ID } from '../wm/fleet-hud-layer'
import { completeFleetAgentChatDrop } from '../fleet/fleet-onboarding'
import { isPhoneViewport } from '../phoneViewport'
import { pagePointToClient } from '../wm/viewport-coordinates'
import { openProjectName as sharedOpenProjectName } from '../openProjectName'
import {
  fleetShapesUnderPointer,
  frameFromHudPresence,
  type FleetInteractionFrame,
} from '../wm/fleet-interaction-frame'
import { CHIP_OPEN_FAILED, openChatDocument, openChatRecordReference, resolveLiveMarkdown } from './fleet-chat-markdown-open'
import { createDocCard, docPlaceCard } from './InlineDocShape'
import { htmlIframeElements, whenHtmlIframeLoaded } from '../htmlIframeRegistry'
import { placeElement } from '../slideFramePlace'
import type { AnnotationViewerSlideFrame } from '../wm/annotation-viewer-surface'
import { appendToken } from '../authToken'
import { createMiniChat } from './MiniChatShape'
import { type UiIntentTransaction } from '../uiIntentTelemetry'
import {
  applyFilterPreviewWithIntent,
  applySendTargetsPreviewWithIntent,
  type FleetChatShapeRecord,
  type FleetFilterIntentEditor,
} from './fleet-filter-intent-telemetry'
import { dropZoneRectsToPage, resolveDropCommit, resolveReleaseRole, type FleetDropZoneRects, type FleetFilterDropRole } from './fleet-filter-drop-preview'
import { chatWithFilter, fleetFilterForPillDrop } from './fleet-pill-drop-filter'
import { noteSourceAnchorMeta } from '../noteSourceAnchor'
import { editorOwningFleetShape } from './fleet-pill-drop-target'
import { finishFleetPillTranslation } from './fleet-pill-lifecycle'
import { markFleetPillActive, markFleetPillInactive } from './fleet-pill-transient'
import {
  findSpatialSourceShape,
  placeSpatialDocument,
  recordSpatialTraversal,
  spatialDocumentIdentity,
  spatialDocumentShapeId,
} from '../spatialDocumentWorld'

const PILL_W = 70
const PILL_H = 18
const CHAT_W = 400
const CHAT_H = 600
const REPORT_ARTIFACT_W = 520
const REPORT_ARTIFACT_H = 360
export const MARKDOWN_DOCVIEW_W = 650
export const MARKDOWN_DOCVIEW_H = 450
// Opening lines of the file shown in the drag ghost — more than fills 450px.
const GHOST_PREVIEW_LINES = 40
const TEMP_MARKDOWN_W = 800
const TEMP_MARKDOWN_H = 1200

const FLEET_TYPES = FLEET_SHAPE_TYPES

type FleetPillRecord = {
  id: TLShapeId
  type: 'fleet-pill'
  props: Record<string, unknown> & {
    pillType?: unknown
    displayName?: unknown
    value?: unknown
  }
  meta: Record<string, unknown>
}

function isFleetPillRecord(shape: unknown): shape is FleetPillRecord {
  if (!shape || typeof shape !== 'object') return false
  const record = shape as Record<string, unknown>
  return record.type === 'fleet-pill' &&
    typeof record.id === 'string' &&
    !!record.props && typeof record.props === 'object' &&
    !!record.meta && typeof record.meta === 'object'
}

// Module-level snap state — written by drag handler, read by the component.
// The component re-renders on every translate frame, so it picks up changes.
const _snapState = {
  deltaX: 0,
  deltaY: 0,
  lines: [] as Array<{ axis: 'x' | 'y'; pos: number }>,
  active: false, // true during drag
  expanded: false, // true when pill is expanded to chat dimensions (over empty canvas)
}

/** Event bus for content drops (msg references, code) → target chat textarea */
export const chatInsertBus = new EventTarget()

/** Content store for chip hover previews — keyed by «token» string, value is preview text.
 *  Populated when a content pill is dropped; read by the chip renderer for hover previews.
 *  Survives within a session but not across page reloads. */
export const chipContentStore = new Map<string, string>()


/**
 * Module-level state for filter overlay drop preview.
 * When a pill is hovering over the filter overlay, this stores the computed
 * preview so dropPillOnTarget can apply the exact previewed filter on release.
 */
export const filterDropPreview = {
  shapeId: null as string | null,
  toPreview: null as [string, string][][] | null,
  fromPreview: null as [string, string][][] | null,
  replacePreview: null as [string, string][][] | null,
  sendTargetsPreview: null as string[] | null,
  groupPreview: null as [string, string][][] | null,
  activePaneRole: null as FleetFilterDropRole | null,
  zoneRects: null as FleetDropZoneRects | null,
  intent: null as UiIntentTransaction | null,
  intentKey: null as string | null,
}

function isTemporaryMarkdownProofFixture(meta: Record<string, unknown>) {
  if (meta.wmManagedSurfaceProofFixture !== true) return false
  if (typeof window === 'undefined') return false
  return new URLSearchParams(window.location.search).get('wmManagedSurfaceProof') === '1'
}

function temporaryMarkdownProofFixtureUrl(title: string, markdown: string) {
  const escapedTitle = title.replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch] || ch))
  const escapedMarkdown = markdown.replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch] || ch))
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${escapedTitle}</title></head><body><main><h1>${escapedTitle}</h1><pre>${escapedMarkdown}</pre></main></body></html>`
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
}

function lockPageShapeAndSendPagesToBack(editor: Editor, shapeId: TLShapeId) {
  const shape = editor.getShape(shapeId)
  if (!shape) return
  if (shape.isLocked) editor.updateShape({ id: shapeId, type: shape.type, isLocked: false })
  sendCanvasPageShapesToBack(editor)
  editor.sendToBack([shapeId])
  editor.updateShape({ id: shapeId, type: shape.type, isLocked: true })
}

function getShapeClipBounds(editor: Editor, shapeId: TLShapeId) {
  const bounds = editor.getShapePageBounds(shapeId)
  if (!bounds) return null
  return { x: bounds.x, y: bounds.y, w: bounds.w, h: bounds.h }
}

function reportArtifactNameCandidate(url?: string, path?: string, title?: string) {
  const pieces = [url, path, title].filter((v): v is string => !!v)
  const derived: string[] = []
  for (const piece of pieces) {
    try {
      const parsed = new URL(piece, window.location.href)
      const fromPathParam = parsed.searchParams.get('path')
      if (fromPathParam) derived.push(decodeURIComponent(fromPathParam))
      derived.push(parsed.pathname)
    } catch {
      // Plain file paths and labels are still useful extension candidates.
    }
  }
  return [...pieces, ...derived].join(' ')
}

function reportArtifactSourceKind(url?: string, path?: string, title?: string) {
  const candidate = `${reportArtifactNameCandidate(url, path, title)} `
  if (/\.(?:md|markdown)(?:$|[?#\s])/i.test(candidate)) return 'markdown'
  if (/\.(?:html?|svg)(?:$|[?#\s])/i.test(candidate)) return 'rendered'
  return null
}

function reportArtifactUrl(url?: string, path?: string) {
  if (url) return url
  if (!path) return ''
  return `/api/file?path=${encodeURIComponent(path)}`
}

// Live-only resolve for dropped markdown: the pill's path opens as the
// versioned document of the open project, or nothing opens. Drag-carried
// bytes and upload-URL fetches are never snapshotted anywhere along the way.
async function resolveLiveMarkdownPart(projectName: string, sourcePath: string, _title?: string) {
  const res = await fetch(`/api/projects/${projectName}/parts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sourcePath }),
  })
  const result = await res.json().catch(() => null)
  if (!res.ok || !result?.ok || !result?.outputFile) return null
  return {
    url: `/docs/${projectName}/${result.outputFile}?t=${Date.now()}`,
    outputFile: result.outputFile as string,
    title: typeof result.title === 'string' && result.title ? result.title : undefined,
  }
}

function openProjectName(): string | null {
  // Shared resolution: ?project= alone misses pathname-route tabs.
  return sharedOpenProjectName()
}

async function createReportArtifactShapeFromPill(
  editor: Editor,
  screenPoint: { x: number; y: number },
  frame: FleetInteractionFrame,
  pill: FleetPillRecord,
  content?: string,
  showError?: (message: string) => void,
) {
  const value = typeof pill.props.value === 'string' ? pill.props.value : ''
  const valuePath = value.startsWith('file:') ? value.slice('file:'.length) : undefined
  const filePath = typeof pill.meta.filePath === 'string' ? pill.meta.filePath : valuePath
  const fileUrl = typeof pill.meta.fileUrl === 'string' ? pill.meta.fileUrl : undefined
  const displayName = typeof pill.props.displayName === 'string' ? pill.props.displayName : undefined
  const title = displayName || filePath?.split('/').pop() || 'Report artifact'
  let resolvedReportTitle = title
  const sourceKind = reportArtifactSourceKind(fileUrl, filePath, title)
  if (!sourceKind) return false
  void content // Drag-carried bytes are never embedded; a markdown drop resolves the live document.
  let url = reportArtifactUrl(fileUrl, filePath)
  if (sourceKind === 'markdown') {
    const projectName = openProjectName()
    if (!projectName || !filePath) {
      showError?.('This Markdown file isn’t part of the open document, so it can’t be attached here.')
      return true
    }
    const resolved = await resolveLiveMarkdownPart(projectName, filePath, title)
    if (!resolved) {
      console.error('[fleet-pill] markdown artifact drop could not resolve; opening no document')
      showError?.(CHIP_OPEN_FAILED)
      return true
    }
    url = resolved.url
    resolvedReportTitle = resolved.title || markdownBasenameFallback(filePath) || title
  }
  if (!url) return false
  await placeFleetShapeAtScreenPoint(editor, 'fleet-report-artifact', screenPoint.x, screenPoint.y, REPORT_ARTIFACT_W, REPORT_ARTIFACT_H, {
    url,
    title: resolvedReportTitle,
    ...(pill?.props?.value ? { sourceEventId: String(pill.props.value) } : {}),
    generatedAt: new Date().toISOString(),
  }, { frame })
  return true
}

async function createMarkdownDocviewShapeFromPill(
  editor: Editor,
  pagePoint: { x: number; y: number },
  pill: FleetPillRecord,
  content?: string,
  showError?: (message: string) => void,
) {
  const value = typeof pill.props.value === 'string' ? pill.props.value : ''
  const valuePath = value.startsWith('file:') ? value.slice('file:'.length) : undefined
  const filePath = typeof pill.meta.filePath === 'string' ? pill.meta.filePath : valuePath
  const fileUrl = typeof pill.meta.fileUrl === 'string' ? pill.meta.fileUrl : undefined
  const displayName = typeof pill.props.displayName === 'string' ? pill.props.displayName : undefined
  const title = displayName || filePath?.split('/').pop() || 'Markdown chip'
  const candidate = `${reportArtifactNameCandidate(fileUrl, filePath, title)} `
  const isMarkdownChip = pill.meta.markdownChip === true ||
    /\.(?:md|markdown)(?:$|[?#\s])/i.test(candidate)
  if (!isMarkdownChip) return false
  void content // Drag-carried bytes are never embedded; the drop resolves the live document.

  try {
    const projectName = openProjectName()
    if (!projectName) {
      showError?.('This Markdown file cannot be attached without an open document.')
      return true
    }
    if (!filePath) {
      showError?.(CHIP_OPEN_FAILED)
      return true
    }
    // The source chip and its rendered link open the same Markdown panel.
    const resolved = await resolveLiveMarkdown(projectName, filePath, title, fileUrl)
    if (!resolved.ok) {
      console.error('[fleet-pill] markdown chip drop: live resolve failed; no card', { title, filePath, project: projectName, error: resolved.error })
      showError?.(CHIP_OPEN_FAILED)
      return true
    }
    await createMarkdownDocviewFromContent(editor, pagePoint, resolved.title || markdownBasenameFallback(filePath) || title, '', {
      materializedDoc: projectName,
      materializedFile: resolved.outputFile,
      materializedProjectPath: resolved.projectPath || null,
    }, `/docs/${projectName}/${resolved.outputFile}`)
    return true
  } catch (e) {
    console.error('[fleet-pill] markdown chip drop failed; opening no document:', e instanceof Error ? e.message : e)
    showError?.(CHIP_OPEN_FAILED)
    return true
  }
}

export async function createMarkdownDocviewFromContent(
  editor: Editor,
  pagePoint: { x: number; y: number },
  title: string,
  markdown: string,
  meta: Record<string, unknown> = {},
  overrideUrl?: string,
  place?: AnnotationViewerSlideFrame['place'] | null,
  identityMode: 'source' | 'rendered-url' = 'source',
) {
  const materialized = await createTemporaryMarkdownColumn(editor, pagePoint, title, markdown, meta, overrideUrl, identityMode)
  if (!materialized?.shapeId) return null
  // Placed the way a dropped label places a chat: the panel is created at the
  // drop's page point. Every caller resolves that point through the WM for the
  // viewport its gesture happened in, so it is already the coordinate the panel
  // needs and there is nothing for a projection to add.
  const panelId = await createFleetShape(editor, 'fleet-docview', pagePoint.x, pagePoint.y, {
    w: MARKDOWN_DOCVIEW_W,
    h: MARKDOWN_DOCVIEW_H,
    sources: '[]',
    label: '',
    page: 0,
    yTop: 0,
    yBottom: 0,
    title,
    targetShapeId: String(materialized.shapeId),
    useFullBounds: true,
  })
  if (!panelId) return null
  let focusError: string | undefined
  if (place && (place.kind === 'line' || place.slideId)) {
    // The panel appears immediately. Its existing document-load signal lets a
    // link focus its heading or line once the actual rendered page is ready.
    const shapeId = String(materialized.shapeId)
    // Match the iframe URL, including its shape identity. The registry answers
    // completed loads, including an already-finished load; an iframe element
    // alone can still contain the previous document during navigation.
    const frameUrl = new URL(appendToken(`${materialized.url}${materialized.url.includes('?') ? '&' : '?'}_tldaShape=${shapeId}`), window.location.href).href
    const waiting = whenHtmlIframeLoaded(shapeId, frameUrl)
    const timeout = window.setTimeout(waiting.dispose, 10000)
    try {
      const iframe = await waiting.loaded ? htmlIframeElements.get(shapeId) : null
      const doc = iframe?.contentDocument
      const element = doc && placeElement(doc, place)
      const page = editor.getShape(materialized.shapeId) as { props?: { w?: number } } | undefined
      if (element && iframe && page && editor.getShape(panelId as TLShapeId)) {
        // The load signal can precede the containing page's layout. Flush that
        // layout before reading the child document, whose geometry is otherwise zero.
        iframe.getBoundingClientRect()
        const scale = (page.props?.w || 800) / Math.max(1, iframe.contentWindow?.innerWidth || 800)
        const top = (element.getBoundingClientRect().top + (iframe.contentWindow?.scrollY || 0)) * scale
        editor.updateShape({ id: panelId as TLShapeId, type: 'fleet-docview', props: { useFullBounds: false, yTop: Math.max(0, top - 24), yBottom: 0 } } as unknown as Parameters<Editor['updateShape']>[0])
      } else {
        focusError = `The document panel opened, but ${place.kind === 'line' ? `line ${place.line}` : `section #${place.slideId}`} could not be located in ${materialized.url}${doc ? '.' : ' before the document-load wait ended.'}`
      }
    } finally {
      window.clearTimeout(timeout)
      waiting.dispose()
    }
  }
  return { shapeId: panelId as TLShapeId, focusError }
}

export async function createTemporaryMarkdownColumn(
  editor: Editor,
  pagePoint: { x: number; y: number },
  title: string,
  markdown: string,
  meta: Record<string, unknown> = {},
  overrideUrl?: string,
  identityMode: 'source' | 'rendered-url' = 'source',
) {
  const source = markdown.trim() ? markdown : `# ${title || 'Markdown chip'}`
  const proofFixture = isTemporaryMarkdownProofFixture(meta)
  let url: string
  if (overrideUrl) {
    url = overrideUrl
  } else if (proofFixture) {
    url = temporaryMarkdownProofFixtureUrl(title, source)
  } else {
    // No live URL, no column. The temp-project snapshot this branch used to
    // build was the frozen copy; a caller that cannot resolve a live document
    // fails here instead of embedding bytes.
    throw new Error('markdown column requires a live document URL')
  }
  // Rendered links address a project and a build, not just a source filename.
  // Reuse the URL identity already used by document cards; source chips keep
  // their existing identity. Display labels and fragments are not documents.
  const address = identityMode === 'rendered-url' ? new URL(url, window.location.href) : null
  const identity = address
    ? spatialDocumentIdentity('', `${address.pathname}${address.search}`, {})
    : spatialDocumentIdentity(title, url, meta)
  const shapeId = spatialDocumentShapeId(identity)
  const materializedFile = typeof meta.materializedFile === 'string' ? meta.materializedFile : ''
  const acceptedPath = meta.materializedProjectPath || meta.sharedDocPath
  const sourceFile = typeof acceptedPath === 'string' && acceptedPath
    ? acceptedPath
    : materializedFile.replace(/\.html$/i, '.md')
  const existing = editor.getShape(shapeId)
  const sourceShape = findSpatialSourceShape(editor, shapeId)
  const sourceAnchor = sourceShape ? editor.getViewportPageBounds().center : pagePoint
  const parkedPoint = existing
    ? { x: existing.x, y: existing.y }
    : placeSpatialDocument(editor, identity, sourceShape, { w: TEMP_MARKDOWN_W, h: TEMP_MARKDOWN_H }, sourceAnchor)
  if (existing) {
    if (existing.isLocked) {
      editor.updateShape({ id: shapeId, type: existing.type, isLocked: false })
    }
    editor.updateShape({
      id: shapeId,
      type: 'html-page',
      x: parkedPoint.x,
      y: parkedPoint.y,
      isLocked: true,
      props: { w: TEMP_MARKDOWN_W, h: TEMP_MARKDOWN_H, url, source: sourceFile },
      meta: {
        ...existing.meta,
        temporaryMarkdownColumn: true,
        spatialWorldDocument: true,
        spatialWorldIdentity: identity,
        spatialWorldTitle: title,
        title,
        updatedAt: Date.now(),
        ...meta,
      },
    } as unknown as Parameters<Editor['updateShape']>[0])
  } else {
    editor.createShape({
      id: shapeId,
      type: 'html-page',
      x: parkedPoint.x,
      y: parkedPoint.y,
      isLocked: true,
      props: { w: TEMP_MARKDOWN_W, h: TEMP_MARKDOWN_H, url, source: sourceFile },
      meta: {
        temporaryMarkdownColumn: true,
        spatialWorldDocument: true,
        spatialWorldIdentity: identity,
        spatialWorldTitle: title,
        title,
        createdAt: Date.now(),
        ...meta,
      },
    } as unknown as Parameters<Editor['createShape']>[0])
  }
  lockPageShapeAndSendPagesToBack(editor, shapeId)
  recordSpatialTraversal(editor, sourceShape?.id || null, shapeId)
  const bounds = getShapeClipBounds(editor, shapeId) || {
    x: parkedPoint.x,
    y: parkedPoint.y,
    w: TEMP_MARKDOWN_W,
    h: TEMP_MARKDOWN_H,
  }
  await whenDeviceReady()
  const userId = getHumanId()
  const deviceId = getDeviceId()
  const surface = createTemporaryMarkdownSurfaceRequest({
    shapeId,
    bounds,
    title,
    url,
    owner: { userId, deviceId },
    sourceChatShapeId: typeof meta.sourceChatShapeId === 'string' ? meta.sourceChatShapeId : undefined,
    sharedDocPath: typeof meta.sharedDocPath === 'string' ? meta.sharedDocPath : undefined,
    authorId: typeof meta.authorId === 'string' ? meta.authorId : undefined,
  })
  const activeSurface = requestManagedSurface(window, surface)
  const surfaceShape = editor.getShape(shapeId)
  if (surfaceShape) {
    if (surfaceShape.isLocked) editor.updateShape({ id: shapeId, type: surfaceShape.type, isLocked: false })
    editor.updateShape({
      id: shapeId,
      type: surfaceShape.type,
      meta: {
        ...surfaceShape.meta,
        ...temporaryMarkdownShapeMeta(activeSurface),
      },
    } as unknown as Parameters<Editor['updateShape']>[0])
    editor.updateShape({ id: shapeId, type: surfaceShape.type, isLocked: true })
  }
  return {
    shapeId,
    bounds,
    url,
    surface: activeSurface,
  }
}


/** Commit a filter drop to the chat already resolved by its DOM registration. */
export function commitRegisteredChatFilterDrop(
  editor: Editor, chatId: TLShapeId, pillType: string,
  clientPoint: { x: number; y: number },
) {
  // The registered DOM target owns this editor, including standalone inbox
  // chats. A claimed drop must never be reinterpreted as an empty-canvas drop.
  if (filterDropPreview.shapeId !== chatId) return
  const chat = editor.getShape(chatId) as unknown as FleetChatShapeRecord | undefined
  // Release point wins over hover state: the published zone rects resolve the
  // role in the release frame, so a fast release without hover-settle (or with
  // a stale hovered role) can never commit the wrong zone.
  const role = resolveReleaseRole(filterDropPreview.zoneRects, clientPoint)
  const commit = resolveDropCommit(filterDropPreview, role)
  if (!chat || chat.type !== 'fleet-chat' || !commit) return
  editor.markHistoryStoppingPoint?.()
  const intent = filterDropPreview.intent
  intent?.drop({ target: { shapeId: chatId, type: 'fleet-chat' }, surface: 'fleet-chat-filter-overlay' })
  if (commit.kind === 'sendTargets') {
    applySendTargetsPreviewWithIntent(editor as unknown as FleetFilterIntentEditor, chat, commit.targets, intent)
    chatInsertBus.dispatchEvent(new CustomEvent('send-targets-applied', { detail: { chatId } }))
  } else {
    applyFilterPreviewWithIntent(editor as unknown as FleetFilterIntentEditor, chat, commit.preview, intent,
      undefined, commit.clearSendTargets ? { clearSendTargets: true } : undefined)
    chatInsertBus.dispatchEvent(new CustomEvent('filter-applied', { detail: { chatId } }))
  }
  if (pillType === 'agent') completeFleetAgentChatDrop(getHumanId(), getDeviceId())
}

/**
 * Drop a pill value on whatever is under the given page position.
 * - Agent/label pills over fleet-chat → update filter
 * - Content pills over fleet-chat → insert text into that chat's input
 * - Over empty canvas → create a HUD-owned fleet-chat filtered to this value
 */
export async function dropPillOnTarget(
  editor: Editor,
  pillId: TLShapeId,
  value: string,
  pagePoint: { x: number; y: number },
  /**
   * The frame the drop gesture happened in. **Required**, and positioned before
   * the optionals so it cannot be skipped by omission.
   *
   * It was optional for one revision, defaulting to the main canvas. That is
   * the same defect as a `LayerFrameConversion` defaulting to the identity: the
   * default is right for a drop that did not come from a projected panel and
   * silently wrong for one that did, and nothing at the call site says which
   * kind it is. A caller with no gesture context says so with
   * `frameFromHudPresence`.
   */
  frame: FleetInteractionFrame,
  content?: string,
  showError?: (message: string) => void,
) {
  const draggedPillType = (editor.getShape(pillId)?.props as { pillType?: string } | undefined)?.pillType
  const completeAgentDropGuide = () => {
    if (draggedPillType === 'agent') {
      completeFleetAgentChatDrop(getHumanId(), getDeviceId())
    }
  }
  // Prefer the main editor for shape creation — the calling editor may be a
  // CanvasClipPanel (HUD) whose readOnly mode locks new shapes.
  const mainEditor = (window as any).__tldraw_editor__ as Editor | undefined
  const createEditor = mainEditor || editor
  // No conversion: `pagePoint` is already page coordinates. Every caller builds
  // it with fleetPointerEventPagePoint, which routes through the WM for whatever
  // viewport the gesture happened in, so the HUD's camera is already accounted
  // for. There is also only one page — CanvasClipPanel hands consumers the main
  // editor, so the HUD's editor and the main editor are the same object.
  const createPagePoint = pagePoint
  // Isolate this drop as its own undo step. A pill drop creates a chat (or note,
  // or updates a filter) directly via createEditor.createShape — NOT through
  // createFleetShape — so without a mark here the new chat glues onto whatever
  // the user did just before (e.g. a move/resize), and one undo wrongly reverses
  // that prior operation. Mark before any of the drop's mutations.
  createEditor.markHistoryStoppingPoint?.()
  // Fleet interactions are local to the editor that owns the fleet shapes. A
  // HUD chat lives in the HUD editor, so hit-testing and filter updates must
  // stay in the caller's page frame. Only empty-canvas creation uses the main
  // editor and its translated point.
  const hitEditor = editor
  const targetPagePoint = pagePoint

  // A live filter preview already identifies both the target chat and the
  // exact filter to commit. Apply it before canvas hit-testing: standalone
  // chats use the index editor, which deliberately has no WM document layer.
  if (!content && filterDropPreview.shapeId) {
    const previewEditor = editorOwningFleetShape(editor, createEditor, filterDropPreview.shapeId)
    const targetChat = previewEditor.getShape(filterDropPreview.shapeId as TLShapeId) as unknown as FleetChatShapeRecord | undefined
    // Release point wins (see commitRegisteredChatFilterDrop). The published
    // rects are client-frame; convert with the same editor that owns the
    // release point. Cross-editor releases keep the legacy refusal (null).
    const role = previewEditor === editor
      ? resolveReleaseRole(dropZoneRectsToPage((x, y) => previewEditor.screenToPage({ x, y }), filterDropPreview.zoneRects), pagePoint)
      : null
    const commit = resolveDropCommit(filterDropPreview, role)
    if (targetChat && targetChat.type === 'fleet-chat' && commit) {
      const intent = filterDropPreview.intent
      intent?.drop({
        target: { shapeId: targetChat.id, type: 'fleet-chat' },
        surface: 'fleet-chat-filter-overlay',
      })
      if (commit.kind === 'sendTargets') {
        applySendTargetsPreviewWithIntent(previewEditor as unknown as FleetFilterIntentEditor, targetChat, commit.targets, intent)
        chatInsertBus.dispatchEvent(new CustomEvent('send-targets-applied', { detail: { chatId: targetChat.id } }))
      } else {
        applyFilterPreviewWithIntent(previewEditor as unknown as FleetFilterIntentEditor, targetChat, commit.preview, intent,
          undefined, commit.clearSendTargets ? { clearSendTargets: true } : undefined)
        chatInsertBus.dispatchEvent(new CustomEvent('filter-applied', { detail: { chatId: targetChat.id } }))
      }
      completeAgentDropGuide()
      return
    }
  }

  // Find fleet-chat under the drop point manually — getShapeAtPoint skips locked shapes
  // Cast to any: custom fleet shape types aren't in tldraw's built-in type union
  // Both hit tests below go through the WM rather than comparing the drop point
  // against page bounds directly.
  //
  // Skip, 2026-08-13 03:42:21 EDT: "we can't have coordinate frame bugs if
  // things are in the right fucking coordinate frames... shit in a layer stays
  // in the fucking [layer], that's crucial." A page-bounds comparison asks
  // whether two numbers overlap. When the candidates are in different layers
  // those numbers measure different frames, so the comparison succeeds without
  // meaning anything — and it succeeds silently, which is why the type filter
  // (`fleet-chat`, `FLEET_TYPES`) looked like it was doing the job. It was
  // standing in for membership, the same way ownership was in the nudge
  // collector. `wm.hitTest` converts the probe point into each candidate's own
  // layer first, so a hit is decided in the frame the shape actually lives in.
  const dropFrame = frame
  const allChats = hitEditor.getCurrentPageShapes().filter(s => (s.type as string) === 'fleet-chat')
  const hitShape: any = fleetShapesUnderPointer(hitEditor, dropFrame, targetPagePoint, allChats)[0]?.shape

  // Whether the drop landed on ANY fleet shape (the HUD), not just a fleet-chat.
  // A sticky/new-chat must never be created on top of the HUD — it sits over the
  // fixed overlay and becomes undismissable. So if the drop is over a fleet
  // shape and isn't a handled fleet-chat interaction, the create paths below
  // evaporate it (see the guard before the create branches).
  const overFleet = fleetShapesUnderPointer(
    hitEditor,
    dropFrame,
    targetPagePoint,
    hitEditor.getCurrentPageShapes().filter(s => FLEET_TYPES.has(s.type as string)),
  ).length > 0

  if (hitShape && hitShape.type === 'fleet-chat') {

    // Content pill → insert reference chip token into target chat's input
    // Only triggers when dropped on the text input area (bottom 60px of chat)
    const chatBoundsForContent = hitEditor.getShapePageBounds(hitShape.id)
    const inTextInput = chatBoundsForContent &&
      targetPagePoint.y >= chatBoundsForContent.y + chatBoundsForContent.h - 60
    // Content pills that miss the text field area → do nothing (don't fall through to filter logic)
    if (content && !inTextInput) return
    if (content && inTextInput) {
      const pill = editor.getShape(pillId) as any
      const displayName = pill?.props?.displayName || value
      const pillType = pill?.props?.pillType || 'ref'
      // Embed structured data in the token's # suffix so agents can resolve it.
      // For shape-backed pills, use the shape ID. For all others, use the pill's
      // value field (e.g. "msg:fleet:release:2026-04-18T06:22:33.000Z").
      const pillValue = pill?.props?.value || ''
      const sourceShapeId: string | undefined = typeof pillValue === 'string' && pillValue.startsWith('shape:')
        ? pillValue : undefined
      const uid = sourceShapeId || pillValue || (Date.now().toString(36) + Math.random().toString(36).slice(2, 5))
      const canonicalReference = parseCanonicalReference(uid)
      const token = pillType === 'task' ? pillValue
        : pillType === 'doc' && pillValue.startsWith('tlda:') ? pillValue.slice(5)
        : canonicalReference?.canonical || `«${pillType}:${displayName}#${uid}»`
      if (content) chipContentStore.set(token, content)
      chatInsertBus.dispatchEvent(new CustomEvent('insert', {
        detail: { chatId: hitShape.id, text: token },
      }))
      return
    }

    // Agent/label pill → modify filter
    // If the filter overlay is open and has a preview, use its computed filter.
    // Release point wins (see commitRegisteredChatFilterDrop): convert the
    // published client-frame rects with the hit editor's own camera.
    if (filterDropPreview.shapeId === hitShape.id) {
      const role = resolveReleaseRole(dropZoneRectsToPage((x, y) => hitEditor.screenToPage({ x, y }), filterDropPreview.zoneRects), targetPagePoint)
      const commit = resolveDropCommit(filterDropPreview, role)
      if (commit) {
        const intent = filterDropPreview.intent
        intent?.drop({
          target: { shapeId: hitShape.id, type: 'fleet-chat' },
          surface: 'fleet-chat-filter-overlay',
        })
        if (commit.kind === 'sendTargets') {
          applySendTargetsPreviewWithIntent(hitEditor as unknown as FleetFilterIntentEditor, hitShape as FleetChatShapeRecord, commit.targets, intent)
          chatInsertBus.dispatchEvent(new CustomEvent('send-targets-applied', {
            detail: { chatId: hitShape.id },
          }))
        } else {
          applyFilterPreviewWithIntent(hitEditor as unknown as FleetFilterIntentEditor, hitShape as FleetChatShapeRecord, commit.preview, intent,
            undefined, commit.clearSendTargets ? { clearSendTargets: true } : undefined)
          chatInsertBus.dispatchEvent(new CustomEvent('filter-applied', {
            detail: { chatId: hitShape.id },
          }))
        }
        completeAgentDropGuide()
        return
      }
    }

    // No pane resolved → do NOTHING. A pill dropped over a chat does exactly
    // one thing — apply the zone the release point hit-tests (or nothing when
    // the point is outside every zone). It must never silently AND terms into
    // the last clause — that divergent second path was the unsatisfiable-filter
    // ("mixed state") bug.
  } else {
    const pill: unknown = editor.getShape(pillId)
    const pillType = isFleetPillRecord(pill) ? pill.props.pillType : undefined
    if (isFleetPillRecord(pill) && !overFleet &&
        (pillType === 'task' || (pillType === 'msg' && !pill.meta.sourceMessage && parseCanonicalEventReference(pill.props.value)))) {
      const screen = pagePointToClient(hitEditor, targetPagePoint, frame.viewportId)
      try {
        await openChatRecordReference(createEditor, createEditor.screenToPage(screen), String(pill.props.value))
      } catch (error) {
        showError?.(`Could not open ${pill.props.value}: ${error instanceof Error ? error.message : String(error)}`)
      }
      return
    }
    // A place in a document → a card of it, opened at its line.
    const placeCard = isFleetPillRecord(pill) && pillType === 'doc' && String(pill.props.value).startsWith('tlda:')
      ? docPlaceCard(String(pill.props.value).slice(5), String(pill.props.displayName || 'document'))
      : null
    if (placeCard && isFleetPillRecord(pill)) {
      // Resolve the destination's frame after classifying the source: Markdown
      // opens a fleet panel; other rendered documents open a document card.
      try {
        await openChatDocument(createEditor, pagePointToClient(hitEditor, targetPagePoint, frame.viewportId), String(pill.props.value).slice(5), placeCard.title)
      } catch (error) {
        showError?.(`Could not open ${placeCard.title}: ${error instanceof Error ? error.message : String(error)}`)
      }
      return
    }
    // A message dropped on the document peels its conversation into a mini chat
    // there: the sender's, or the chat's own when the sender is the reader.
    if (isFleetPillRecord(pill) && pillType === 'msg' && !overFleet) {
      const meta = (pill as any).meta || {}
      const sender = String(meta.sourceAgent || '')
      let filter: [string, string][][] = []
      if (sender && !isHumanId(sender)) filter = fleetFilterForPillDrop('agent', sender)
      else {
        try { filter = JSON.parse(String(meta.sourceFilter || '[]')) } catch { filter = [] }
      }
      // The drop point is in the frame the drag was in (the screen layer, for a
      // message still inside the chat's projection); the mini chat lives on the
      // document, so go through the screen point.
      const screen = pagePointToClient(hitEditor, targetPagePoint, frame.viewportId)
      await createMiniChat(createEditor, createEditor.screenToPage(screen), filter, meta.sourceMessage ? String(meta.sourceMessage) : undefined)
      return
    }
    if (isFleetPillRecord(pill) && (pillType === 'file' || pillType === 'doc') &&
        await createMarkdownDocviewShapeFromPill(createEditor, createPagePoint, pill, content, showError)) {
      return
    }
    // Project with the camera that will read it back. This point is handed to
    // createReportArtifactShapeFromPill, which passes it to
    // placeFleetShapeAtScreenPoint, which converts screen back to page through
    // the HUD viewport whenever the HUD is open (`fleet-utils.ts`). Projecting
    // here with the main camera and un-projecting there with the HUD's put the
    // artifact off by the overlay transform — non-zero whenever the layout has
    // ridden the document. Naming the same viewport on both sides makes the
    // round trip the identity it was always assumed to be.
    const reportDropScreenPoint = pagePointToClient(hitEditor, targetPagePoint, frame.viewportId)
    if (isFleetPillRecord(pill) && (pillType === 'file' || pillType === 'doc') &&
        await createReportArtifactShapeFromPill(createEditor, reportDropScreenPoint, frame, pill, content, showError)) {
      return
    }
  }

  if (overFleet) {
    // Drop landed on the HUD (a fleet shape) but isn't a handled fleet-chat
    // interaction — evaporate instead of spawning a sticky/new-chat on top of
    // the fixed overlay, where it sits on top and becomes undismissable. The
    // caller deletes the dragged pill after this returns, so nothing is left.
    return
  } else if ((editor.getShape(pillId) as any)?.type === 'fleet-pill' &&
             (editor.getShape(pillId) as any)?.props?.pillType === 'file') {
    // File/markdown chip dropped on canvas → render it as a page-like html column.
    const pill = editor.getShape(pillId) as any
    const sourceAgent = pill?.meta?.sourceAgent as string | undefined
    const filePath = pill?.meta?.filePath as string | undefined
    const fileUrl = pill?.meta?.fileUrl as string | undefined
    const rawFallback = pill?.props?.displayName || filePath?.split('/').pop() || 'Markdown chip'
    const fallbackTitle = markdownBasenameFallback(rawFallback) || rawFallback
    const fetchUrl = fileUrl || (filePath ? `/api/read-file?path=${encodeURIComponent(filePath)}` : '')
    ;(async () => {
      try {
        let markdown = content || ''
        if (fetchUrl) {
          const res = await fetch(fetchUrl)
          if (res.ok) markdown = await res.text()
        }
        const resolvedTitle = titleFromMarkdown(markdown) || fallbackTitle
        if (!markdown) markdown = resolvedTitle
        await createTemporaryMarkdownColumn(createEditor, createPagePoint, resolvedTitle, markdown, {
          ...(sourceAgent ? { authorId: sourceAgent, fromAgent: sourceAgent } : {}),
          ...(filePath ? { sharedDocPath: filePath, sharedDoc: true } : {}),
        })
      } catch (e: any) {
        console.warn('[fleet-pill] markdown column create failed:', e?.message || e)
      }
    })()
  } else if ((editor.getShape(pillId) as any)?.type === 'fleet-pill' &&
             (editor.getShape(pillId) as any)?.props?.pillType === 'doc') {
    // Doc/file pill dropped on canvas → create collapsed math-note with file content
    const pill = editor.getShape(pillId) as any
    const docValue = pill.props.value as string // "file:/path" or "doc:name"
    const displayName = pill?.props?.displayName || 'file'

    if (docValue.startsWith('tlda:')) {
      // tlda links: no-op on canvas drop (inline-doc iframes are broken)
      console.log('[fleet] tlda link drop ignored:', docValue)
    } else if (docValue.startsWith('file:')) {
      const filePath = docValue.slice(5)
      ;(async () => {
        const noteX = createPagePoint.x - 5
        const noteY = createPagePoint.y - 5
        const anchorMeta = await noteSourceAnchorMeta(createEditor, noteX, noteY)
        try {
          const res = await fetch(`/api/read-file?path=${encodeURIComponent(filePath)}`)
          const text = res.ok ? await res.text() : `# ${displayName}\n\n(Could not read file)`
          createEditor.createShape({
            id: createShapeId(),
            type: 'math-note' as any,
            x: noteX,
            y: noteY,
            isLocked: false,
            props: {
              w: 300,
              h: 50,
              text,
              color: 'light-violet',
              autoSize: true,
              collapsed: false, // open sticky, not a touch-untappable dot
            },
            meta: { ...anchorMeta } as unknown as Partial<JsonObject>,
          })
        } catch (e) {
          console.error('[fleet] Failed to read file for membrane drop:', e)
          createEditor.createShape({
            id: createShapeId(),
            type: 'math-note' as any,
            x: noteX,
            y: noteY,
            isLocked: false,
            props: {
              w: 300,
              h: 50,
              text: `# ${displayName}\n\n(Could not read file)`,
              color: 'light-violet',
              autoSize: true,
              collapsed: false, // open sticky, not a touch-untappable dot
            },
            meta: { ...anchorMeta } as unknown as Partial<JsonObject>,
          })
        }
      })()
    } else {
      // doc: prefix — no-op on canvas drop (inline-doc iframes are broken)
      console.log('[fleet] doc link drop ignored:', docValue)
    }
  } else if ((editor.getShape(pillId) as any)?.type === 'fleet-pill' &&
             (editor.getShape(pillId) as any)?.props?.pillType === 'annotation') {
    const pill = editor.getShape(pillId) as any
    // What the chip's hover viewer shows -- the page around the annotation --
    // set down as a card where it was dropped. A mark on a page with no
    // rendered HTML under it (LaTeX) keeps the note copy below.
    const card = annotationCardTarget(createEditor, String(pill?.props?.value || ''), String(pill?.props?.displayName || ''))
    if (card) {
      createDocCard(createEditor, createPagePoint, card)
      return
    }
    // Annotation pill dropped on canvas → create collapsed math-note
    const noteContent = content || pill?.props?.displayName || ''
    // Map pill color hex to a math-note color name
    const colorHex = (pill?.props?.color || '').toLowerCase()
    const hexToName: Record<string, string> = {
      '#ef4444': 'red', '#f97316': 'orange', '#eab308': 'yellow',
      '#22c55e': 'green', '#3b82f6': 'blue', '#8b5cf6': 'violet',
    }
    const noteColor = hexToName[colorHex] || 'light-blue'
    const noteX = createPagePoint.x - 5
    const noteY = createPagePoint.y - 5
    const anchorMeta = await noteSourceAnchorMeta(createEditor, noteX, noteY)
    createEditor.createShape({
      id: createShapeId(),
      type: 'math-note' as any,
      x: noteX,
      y: noteY,
      isLocked: false,
      props: {
        w: 200,
        h: 50,
        text: noteContent,
        color: noteColor,
        autoSize: true,
        collapsed: true,
      },
      meta: { ...anchorMeta } as unknown as Partial<JsonObject>,
    })
  } else if (!content && (!hitShape || hitShape.type !== 'fleet-agents')) {
    await createFleetShape(createEditor, 'fleet-chat', createPagePoint.x, createPagePoint.y, {
      w: CHAT_W,
      h: CHAT_H,
      filter: fleetFilterForPillDrop(draggedPillType, value),
    })
  }
}

function retargetOwnedFleetChat(editor: Editor, chat: TLShape, filter: [string, string][][]): string {
  const record: FleetChatShapeRecord = {
    id: chat.id,
    type: 'fleet-chat',
    isLocked: chat.isLocked,
  }
  editor.run(() => {
    applyFilterPreviewWithIntent(editor as unknown as FleetFilterIntentEditor, record, filter, null)
  })
  if (!chat.isLocked) editor.select(chat.id)
  chatInsertBus.dispatchEvent(new CustomEvent('focus-input', { detail: { chatId: chat.id } }))
  return chat.id
}

/**
 * Open the chat addressed to an agent, as dropping that agent's pill on the
 * canvas does, or bring forward the one of this reader's chats already
 * addressed to it. `screenPoint` is where a new chat is centred, in `frame`.
 */
export async function openAgentChat(
  editor: Editor,
  agentName: string,
  screenPoint: { x: number; y: number },
  frame: FleetInteractionFrame,
): Promise<string | null> {
  const { filter, trafficMode } = fleetChatTargetForMode(
    getHumanName() || getHumanId(),
    agentName,
    getPref('fleet-chat-default-mode'),
  )
  const agentFilter = fleetFilterForPillDrop('agent', agentName)
  const indexChat = editor.getShape('shape:index-chat' as TLShapeId)
  if (indexChat && (indexChat.type as string) === 'fleet-chat') {
    return retargetOwnedFleetChat(editor, indexChat, filter)
  }
  const ownedChats = editor.getCurrentPageShapes().filter(s => (s.type as string) === 'fleet-chat' && isMyFleetShape(s))
  const existing = chatWithFilter(ownedChats, filter) || chatWithFilter(ownedChats, agentFilter)
  if (existing) {
    if (!existing.isLocked) editor.select(existing.id)
    chatInsertBus.dispatchEvent(new CustomEvent('focus-input', { detail: { chatId: existing.id } }))
    return existing.id
  }
  const phoneMode = typeof window !== 'undefined' && (document.body?.classList?.contains('phone-mode') || isPhoneViewport())
  if (phoneMode && ownedChats.length > 0) {
    const primaryChat = ownedChats.slice().sort((a, b) => a.x - b.x)[0]
    const retargetedId = retargetOwnedFleetChat(editor, primaryChat, filter)
    completeFleetAgentChatDrop(getHumanId(), getDeviceId())
    return retargetedId
  }
  editor.markHistoryStoppingPoint?.()
  const id = await placeFleetShapeAtScreenPoint(editor, 'fleet-chat', screenPoint.x, screenPoint.y, CHAT_W, CHAT_H, { filter, trafficMode }, { frame })
  if (id) completeFleetAgentChatDrop(getHumanId(), getDeviceId())
  return id
}

/**
 * The card an annotation chip stands for: the rendered page the annotation sits
 * on, opened at its source line. Null when the annotation is not on a rendered
 * HTML page of this canvas.
 */
function annotationCardTarget(editor: Editor, token: string, label: string) {
  const shapeId = token.match(/#(shape:[^»]+)»/)?.[1]
  const mark = shapeId ? editor.getShape(shapeId as TLShapeId) as any : null
  const markBounds = mark ? editor.getShapePageBounds(mark.id) : null
  if (!mark || !markBounds) return null
  const page = editor.getCurrentPageShapes().find((s) => {
    if ((s.type as string) !== 'html-page' || !(s.props as any)?.url) return false
    const b = editor.getShapePageBounds(s.id)
    return !!b && markBounds.center.x >= b.minX && markBounds.center.x <= b.maxX && markBounds.center.y >= b.minY && markBounds.center.y <= b.maxY
  }) as any
  if (!page) return null
  const meta = mark.meta || {}
  const line = Number(meta.sourceLines?.[0]?.line ?? meta.sourceAnchor?.line ?? meta.onEmbedded?.line) || undefined
  const file = String(meta.sourceLines?.[0]?.file ?? meta.sourceAnchor?.file ?? page.props.source ?? '') || undefined
  return {
    url: String(page.props.url),
    title: label || String(page.meta?.title || 'annotation'),
    ...(line ? { line } : {}),
    ...(file ? { file } : {}),
  }
}

// The doc-viewer ghost for a dragged markdown chip: the frame the drop will
// create, at the size it will be created, showing the file's own opening lines.
// Line-level markdown only (headings, code, emphasis) — the ghost re-renders on
// every pointer move of a drag, and it is escaped at source, so this stays off
// the full marked/DOMPurify path the real document is rendered with.
function MarkdownDocviewGhost({ title, markdown, color }: { title: string; markdown: string; color: string }) {
  const body = useMemo(() => {
    if (!markdown.trim()) return ''
    return markdown
      .split('\n')
      .slice(0, GHOST_PREVIEW_LINES)
      .map(line => (line.trim() ? renderMarkdownLine(line) : '&nbsp;'))
      .join('<br>')
  }, [markdown])

  return (
    <div
      style={{
        width: MARKDOWN_DOCVIEW_W,
        height: MARKDOWN_DOCVIEW_H,
        display: 'flex',
        flexDirection: 'column',
        borderRadius: 4,
        border: `1px solid ${color}66`,
        background: 'rgba(255, 255, 255, 0.9)',
        boxShadow: `0 12px 32px ${color}30`,
        color: '#202124',
        overflow: 'hidden',
        transform: 'translate(-5px, -5px)',
        opacity: 0.85,
        userSelect: 'none',
      }}
    >
      <div
        style={{
          flex: '0 0 auto',
          padding: '6px 10px',
          borderBottom: `1px solid ${color}44`,
          background: `${color}18`,
          color: '#202124',
          fontSize: 12,
          fontWeight: 600,
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          fontFamily: "'SF Mono', Menlo, Consolas, monospace",
        }}
      >
        {title}
      </div>
      <div
        style={{
          flex: '1 1 auto',
          padding: '10px 14px',
          fontSize: 12,
          lineHeight: '18px',
          overflow: 'hidden',
          // The body is a preview of a longer document — fade it out rather than
          // cutting a line in half at the frame edge.
          maskImage: 'linear-gradient(to bottom, black 78%, transparent 100%)',
          WebkitMaskImage: 'linear-gradient(to bottom, black 78%, transparent 100%)',
        }}
        dangerouslySetInnerHTML={{ __html: body }}
      />
    </div>
  )
}

export class FleetPillShapeUtil extends BaseBoxShapeUtil<any> {
  static override type = 'fleet-pill' as const
  static override props = {
    w: T.number,
    h: T.number,
    pillType: T.string,
    value: T.string,
    displayName: T.string,
    color: T.string,
    userId: T.optional(T.string),
    deviceId: T.optional(T.string),
    createdAt: T.optional(T.number),
    ephemeral: T.optional(T.boolean),
  }

  getDefaultProps() {
    return {
      w: PILL_W,
      h: PILL_H,
      pillType: 'agent',
      value: '',
      displayName: '',
      color: '#7a9ec8',
      userId: '',
      deviceId: '',
      createdAt: 0,
      ephemeral: true,
    }
  }

  override canEdit = () => false
  override canResize = () => false
  override canBind = () => false
  override canSnap = (shape: any) =>
    shape.props?.pillType === 'agent' || shape.props?.pillType === 'label' || shape.props?.pillType === 'team'
  override hideRotateHandle = () => true
  override hideSelectionBoundsBg = () => true
  override hideSelectionBoundsFg = () => true

  override onTranslateStart = (shape: TLShape) => {
    markFleetPillActive(String(shape.id))
    _snapState.active = true
    _snapState.expanded = false

    // Snapping is off globally at editor mount, so pills need nothing here.
    // This used to turn snap off for the duration of a pill drag and restore it
    // afterwards (the restore lived in fleet-pill-lifecycle). With snap off
    // everywhere there is nothing to suspend and nothing to put back.
  }

  // During drag: expand pill to chat dimensions when over empty canvas,
  // collapse back when over a fleet shape.
  override onTranslate = (_initial: TLShape, current: TLShape) => {
    const pill = current as any
    if (pill.props?.pillType !== 'agent' && pill.props?.pillType !== 'label' && pill.props?.pillType !== 'team') return

    const editor = this.editor
    const mainEditor = (window as any).__tldraw_editor__ as Editor | undefined
    const hitEditor = mainEditor || editor

    // Check if pill center is over an existing fleet shape
    const bounds = editor.getShapePageBounds(pill.id)
    const cx = bounds ? bounds.x + bounds.w / 2 : pill.x + (pill.props.w || PILL_W) / 2
    const cy = bounds ? bounds.y + bounds.h / 2 : pill.y + (pill.props.h || PILL_H) / 2

    let overFleet = false
    const allFleet = hitEditor.getCurrentPageShapes()
      .filter(s => FLEET_TYPES.has(s.type as string) && s.id !== pill.id)
    for (const s of allFleet) {
      const sb = hitEditor.getShapePageBounds(s.id)
      if (sb && cx >= sb.x && cx <= sb.x + sb.w && cy >= sb.y && cy <= sb.y + sb.h) {
        overFleet = true
        break
      }
    }

    // Expand to chat dimensions when over empty canvas, collapse when over fleet shape
    const shouldExpand = !overFleet
    if (shouldExpand && !_snapState.expanded) {
      _snapState.expanded = true
      editor.updateShape({
        id: pill.id,
        type: pill.type,
        props: { w: CHAT_W, h: CHAT_H },
      })
    } else if (!shouldExpand && _snapState.expanded) {
      _snapState.expanded = false
      editor.updateShape({
        id: pill.id,
        type: pill.type,
        props: { w: PILL_W, h: PILL_H },
      })
    }
  }

  override onTranslateEnd = (_initial: TLShape, current: TLShape) => {
    markFleetPillInactive(String(current.id))
    const editor = this.editor
    const pill = current as any

    // Convert pill's page position to screen, then to main editor's page space.
    // This handles the case where the pill is dragged in a CanvasClipPanel (HUD)
    // which has a different camera than the main editor.
    const bounds = editor.getShapePageBounds(pill.id)
    const pageCenterX = bounds ? bounds.x + bounds.w / 2 : pill.x + pill.props.w / 2
    const pageCenterY = bounds ? bounds.y + bounds.h / 2 : pill.y + pill.props.h / 2

    let dropPoint = { x: pageCenterX, y: pageCenterY }

    // When expanded (pill was 400×600), the drop point is already the
    // pill's center which = the chat's center. Adjust to top-left.
    if (_snapState.expanded) {
      dropPoint.x -= CHAT_W / 2
      dropPoint.y -= CHAT_H / 2
    }
    // A pill dragged on the canvas by tldraw's own translate. There is no
    // projected panel behind this gesture, so the frame is stated rather than
    // inferred downstream.
    dropPillOnTarget(
      editor, pill.id, pill.props.value, dropPoint,
      frameFromHudPresence(editor, FLEET_HUD_VIEWPORT_ID as TLViewportId, !!getHudEditor()),
    )
    finishFleetPillTranslation(editor, pill.id, _snapState)
  }

  override onTranslateCancel = (_initial: TLShape, current: TLShape) => {
    // TLDraw calls this hook before bailing to the translation history mark.
    // Delete after that rollback so it cannot restore the canceled pill.
    finishFleetPillTranslation(this.editor, current.id, _snapState, { deferDelete: true })
  }

  component(shape: any) {
    const editor = useEditor()
    const { displayName, color, pillType } = shape.props
    const isContent = pillType === 'msg' || pillType === 'task' || pillType === 'code' || pillType === 'activity' || pillType === 'tool'
    const isFileBackedDoc = pillType === 'doc' && typeof shape.props.value === 'string' && shape.props.value.startsWith('file:')
    const isDotForm = (pillType === 'doc' && !isFileBackedDoc) || pillType === 'annotation' || pillType === 'file'
    const isAgentPill = pillType === 'agent' || pillType === 'label' || pillType === 'team'

    // Hide ghost when the pill is over an existing fleet shape (drop = filter update, not new chat)
    const overFleetShape = useValue('pill-over-fleet', () => {
      if (!isAgentPill) return false
      const bounds = editor.getShapePageBounds(shape.id)
      if (!bounds) return false
      const cx = bounds.x + bounds.w / 2
      const cy = bounds.y + bounds.h / 2
      return editor.getCurrentPageShapes().some(s => {
        if (s.id === shape.id || !FLEET_TYPES.has(s.type as string)) return false
        const sb = editor.getShapePageBounds(s.id)
        return sb && cx >= sb.x && cx <= sb.x + sb.w && cy >= sb.y && cy <= sb.y + sb.h
      })
    }, [editor, shape.id, isAgentPill])

    // A markdown chip drops as a doc viewer over a materialized column, so its
    // drag preview is a ghost of that doc viewer at the size it will be created.
    // It used to be the same 300×86 name card every file-backed doc pill gets,
    // which showed the file's name where the document was going to be.
    if (isFileBackedDoc && shape.meta?.markdownChip === true) {
      return (
        <HTMLContainer
          style={{
            pointerEvents: 'none',
            overflow: 'visible',
            width: 0,
            height: 0,
          }}
        >
          <MarkdownDocviewGhost
            title={displayName || 'Markdown'}
            markdown={typeof shape.meta?.markdownPreview === 'string' ? shape.meta.markdownPreview : ''}
            color={color}
          />
        </HTMLContainer>
      )
    }

    if (isFileBackedDoc) {
      return (
        <HTMLContainer
          style={{
            pointerEvents: 'none',
            overflow: 'visible',
            width: 0,
            height: 0,
          }}
        >
          <div
            style={{
              width: 300,
              minHeight: 86,
              padding: '10px 12px',
              borderRadius: 6,
              border: `1px solid ${color}55`,
              background: 'rgba(255, 255, 255, 0.96)',
              boxShadow: `0 10px 24px ${color}25`,
              color: '#202124',
              fontSize: 12,
              lineHeight: '17px',
              fontFamily: "'SF Mono', Menlo, Consolas, monospace",
              transform: 'translate(-5px, -5px)',
              userSelect: 'none',
            }}
          >
            <div style={{ color, fontWeight: 600, marginBottom: 6 }}>sticky note</div>
            <div style={{
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}>
              {displayName}
            </div>
          </div>
        </HTMLContainer>
      )
    }

    // Dot form: small colored circle (like collapsed math-note)
    if (isDotForm) {
      return (
        <HTMLContainer
          style={{
            pointerEvents: 'none',
            overflow: 'visible',
            width: 0,
            height: 0,
          }}
        >
          <div style={{
            width: 10,
            height: 10,
            borderRadius: '50%',
            backgroundColor: color,
            boxShadow: `0 0 0 2px ${color}33, 0 0 8px ${color}40`,
            cursor: 'grab',
          }} />
        </HTMLContainer>
      )
    }

    return (
      <HTMLContainer
        style={{
          pointerEvents: 'none',
          overflow: 'visible',
          width: 0,
          height: 0,
        }}
      >
        <div
          className="fleet-pill-ghost"
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            padding: '1px 6px',
            borderRadius: 3,
            border: `1px solid ${color}60`,
            background: `${color}15`,
            color: color,
            fontSize: 9,
            fontWeight: 500,
            cursor: 'grab',
            whiteSpace: 'nowrap',
            userSelect: 'none',
            lineHeight: '14px',
            fontFamily: "'SF Mono', Menlo, Consolas, monospace",
          }}
        >
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {isContent ? `📎 ${displayName}` : displayName}
          </span>
        </div>
        {/* Ghost: show where a new chat will be created.
            When expanded (pill is 400×600), the ghost fills the pill bounds.
            When collapsed (pill is 70×18), ghost is offset from pill center.
            Hidden when over an existing fleet shape. */}
        {isAgentPill && !overFleetShape && (
          <div
            className="fleet-chat-shape"
            style={{
              position: 'absolute',
              // When expanded, ghost fills the pill's own bounds (0,0).
              // When collapsed, offset to pill center.
              top: _snapState.expanded ? 0 : PILL_H / 2,
              left: _snapState.expanded ? 0 : PILL_W / 2,
              width: CHAT_W,
              height: CHAT_H,
              opacity: 0.5,
              pointerEvents: 'none',
              display: 'flex',
              flexDirection: 'column',
            }}
          >
            <div style={{
              padding: '4px 8px',
              fontSize: 10,
              borderBottom: '1px solid rgba(128, 128, 128, 0.1)',
              color: 'var(--text-dim)',
              fontFamily: "'SF Mono', Menlo, Consolas, monospace",
            }}>
              → {displayName}
            </div>
            <div style={{ flex: 1 }} />
            <div style={{
              height: 28,
              borderTop: '1px solid rgba(128, 128, 128, 0.1)',
              margin: '0 4px 4px',
              borderRadius: 4,
              background: 'rgba(128, 128, 128, 0.05)',
            }} />
          </div>
        )}
      </HTMLContainer>
    )
  }

  getIndicatorPath() {
    return undefined
  }

  indicator() {
    return null
  }
}
