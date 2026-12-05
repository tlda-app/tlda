import type { Editor, TLShapeId } from 'tldraw'
import { coalesceInflight } from '../../shared/inflight-coalesce.mjs'
import { log } from '../logger'
import { createMarkdownDocviewFromContent, createTemporaryMarkdownColumn, MARKDOWN_DOCVIEW_W, MARKDOWN_DOCVIEW_H } from './FleetPillShape'
import { getAgents, fleetEphemeral, getDeviceId, getHumanId, whenDeviceReady } from '../fleet/fleet-data.mjs'
import { clientPointToPage } from '../wm/viewport-coordinates'
import { getHudEditor } from '../wm/editor-host-bridge'
import { FLEET_HUD_VIEWPORT_ID } from '../wm/fleet-hud-layer'
import { openProjectName } from '../openProjectName'
import { appendToken } from '../authToken'
import { INDEX_EDITOR_PAGE_ID } from '../fleet/index-editor'
import { sourceChipFallbackTitle } from '../../shared/markdown-title.mjs'
import { parseDocPlace } from '../../shared/doc-place.mjs'
import { createReadingCard, docPlaceCard } from './InlineDocShape'
import { documentSourceFile } from './document-download.mjs'
import { createMiniChat } from './MiniChatShape'
import { parseCanonicalEventReference } from '../../shared/canonical-references.mjs'
import { fleetSearchResultAgentChatFilter } from '../../shared/filter-semantics.mjs'
import { fleetFilterForPillDrop } from './fleet-pill-drop-filter'
import type { AnnotationViewerSlideFrame } from '../wm/annotation-viewer-surface'
import { dispatchManagedAnnotationViewerRequest } from '../wm/annotation-viewer-surface'
import { documentPreviewTarget, loadDocumentLinkPreview, slidePreviewTarget } from '../fleet/reference-preview.mjs'
import { resolveSlideFrame } from '../slideFramePlace'
import { firstTypesetLine, resolveSourcePlace } from '../sourceMap'
import { navigateToSourcePage } from '../panels/helpers'
import { updateReferenceDocviews } from '../docviewReference'
import { pdfToEditorCanvas, SYNCTEX_VIEWBOX_OFFSET } from '../synctexAnchor'
import { PDF_HEIGHT } from '../layoutConstants'
import { followCommit, writeTransientPart } from './shared-transient-part'
import { MARKDOWN_CHIP_SELECTOR, chipFileTitle, markdownChipSource, markdownChipViewerContent, loadMarkdownChipPreview, sourcePlaceChipSource } from './markdown-chip-hover.mjs'

export type OpenedDocument = { shapeId?: TLShapeId; externalUrl?: string; focusError?: string }

export function chatRecordReference(target: HTMLElement) {
  const element = target.closest<HTMLElement>('.ref-chip[data-token]')
  if (!element) return null
  const task = element.dataset.taskRef
  if (task) return { element, value: task, pillType: 'task' }
  const event = parseCanonicalEventReference(element.dataset.token)
  return event ? { element, value: event.canonical, pillType: 'msg' } : null
}

/** Resolve the named record before opening the existing conversation card. */
export async function openChatRecordReference(editor: Editor, point: { x: number; y: number }, reference: string) {
  const eventRef = parseCanonicalEventReference(reference)
  let event
  let agent
  if (eventRef) {
    const route = eventRef.type ? `${encodeURIComponent(eventRef.type)}/${eventRef.id}` : `by-id/${eventRef.id}`
    const response = await fetch(`/api/events/${route}`)
    if (!response.ok) throw new Error(`${reference}: HTTP ${response.status}`)
    event = (await response.json()).event
    if (!event || Number(event.id) !== eventRef.id || (eventRef.type && event.type !== eventRef.type)) {
      throw new Error(`${reference}: message unavailable`)
    }
  } else {
    const [taskResult, history] = await Promise.all([
      fleetEphemeral('task-by-id', { task_id: reference }),
      fleetEphemeral('task-events', { task_id: reference }),
    ])
    if (!taskResult?.task) throw new Error(`${reference}: task unavailable`)
    agent = taskResult.task.agent
    event = (history?.events || []).filter((row: { type: string }) => row.type === 'delegate')
      .sort((a: { id: number }, b: { id: number }) => a.id - b.id)[0]
    if (!event) throw new Error(`${reference}: original delegation unavailable`)
  }
  const sender = event.from || event.from_id
  const filter = fleetSearchResultAgentChatFilter({ ...event, from: sender, to: event.to || event.to_id, agentId: agent }, { agents: getAgents() }) as [string, string][][]
  const conversation = filter.length ? filter : fleetFilterForPillDrop('agent', sender)
  if (!conversation.length) throw new Error(`${reference}: conversation unavailable`)
  return createMiniChat(editor, point, conversation, String(event.id), { composer: true })
}

/** A document link in chat: what a tap or drag puts on the canvas. */
export const CHAT_DOC_LINK_SELECTOR = 'a.chat-link[data-doc-url]'

/**
 * The link stays a browser link; only a primary tap/drag opens its card. The
 * card shows `data-doc-url`, the rendered page, at the href's place: an app
 * route presents that same page, and a link with no place opens at its top.
 */
export function chatPlaceLink(target: HTMLElement) {
  const element = target.closest<HTMLAnchorElement>(CHAT_DOC_LINK_SELECTOR)
  if (!element) return null
  const href = element.getAttribute('href') || ''
  const address = new URL(href, window.location.href)
  if (address.origin !== window.location.origin) return null
  const parsed = parseDocPlace(`${element.dataset.docUrl || ''}${address.hash}`)
  if (!parsed) return null
  // Cards focus at the first line of a range, using the same included-file
  // address as a search result. Keep the original build in the page URL.
  const placeHref = !parsed.place
    ? parsed.url
    : parsed.place.kind === 'line'
      ? `${parsed.url}#L${parsed.place.line}${parsed.place.file ? `@${parsed.place.file}` : ''}`
      : `${parsed.url}#${parsed.fragment}`
  const title = element.textContent?.trim() || href
  const card = docPlaceCard(placeHref, title)
  return card ? { element, href, placeHref, card } : null
}

/**
 * A shared file that is not Markdown (a PDF, a page, an image, a source file)
 * opens in a browser tab on its uploaded bytes instead of spawning an
 * InlineDocShape card on the canvas. Markdown keeps its live-document open
 * (openMarkdownChipFromTarget).
 */
export function chatFileCard(target: HTMLElement) {
  const element = target.closest<HTMLElement>('.ref-chip-doc[data-url], .md-file-card[data-url]')
  if (!element || element.classList.contains('src-chip')) return null
  const url = element.dataset.url || ''
  let address: URL
  try { address = new URL(url, window.location.href) } catch { return null }
  if (address.origin !== window.location.origin) return null
  const name = address.pathname === '/api/file' ? address.searchParams.get('path') || '' : address.pathname
  if (/\.(?:md|markdown)$/i.test(name)) return null
  const title = element.querySelector('.md-file-chip')?.textContent?.trim() || element.textContent?.trim() || name.split('/').pop() || 'file'
  return { element, card: { url: `${address.pathname}${address.search}`, title } }
}

export function openChatFileCard(_editor: Editor, target: HTMLElement, _beside?: HTMLElement | null): boolean {
  const file = chatFileCard(target)
  if (!file) return false
  window.open(appendToken(new URL(file.card.url, window.location.href).toString()), '_blank', 'noopener,noreferrer')
  return true
}

type DocumentSourceRead = Awaited<ReturnType<typeof documentSourceFile>> | { error: unknown }
// Only the current hover owns this read. Leaving the link discards it; clicking
// consumes it. This starts the existing source lookup before the click, while
// the existing hover preview fetches the rendered document itself.
const hoveredDocumentSources = new WeakMap<HTMLElement, Promise<DocumentSourceRead>>()

export function prefetchChatDocument(target: HTMLElement) {
  const link = chatPlaceLink(target)
  if (!link || hoveredDocumentSources.has(link.element)) return
  if (resolveSourcePlace(link.placeHref)) return
  hoveredDocumentSources.set(link.element, documentSourceFile({ url: link.placeHref }, window.location.href)
    .catch(error => ({ error })))
}

export function forgetPrefetchedChatDocument(target: HTMLElement) {
  const link = chatPlaceLink(target)
  if (link) hoveredDocumentSources.delete(link.element)
}

// A document someone shares with you is pre-opened when the message arrives:
// the same source lookup a click runs, without the panel. At most
// SHARED_PREOPEN_LIMIT are held (oldest dropped first), and each is evicted
// SHARED_PREOPEN_TTL_MS after arrival, so a late click reads current metadata.
export const SHARED_PREOPEN_LIMIT = 8
export const SHARED_PREOPEN_TTL_MS = 5 * 60_000
const sharedDocumentSources = new Map<string, { read: Promise<DocumentSourceRead>; expires: number }>()
const sharedMessageIds = new Set<string>()

function evictSharedDocuments(now: number) {
  for (const [href, entry] of sharedDocumentSources) if (entry.expires <= now) sharedDocumentSources.delete(href)
  while (sharedDocumentSources.size > SHARED_PREOPEN_LIMIT) sharedDocumentSources.delete(sharedDocumentSources.keys().next().value!)
}

/**
 * The stored upload name of a chip's `/api/file` attachment URL, when it is a
 * document an upload files as a live project document: Markdown or Lean.
 */
export function uploadedMarkdownName(sourceUrl: string | undefined): string | null {
  if (!sourceUrl) return null
  let address: URL
  try { address = new URL(sourceUrl, window.location.href) } catch { return null }
  if (address.origin !== window.location.origin || address.pathname !== '/api/file') return null
  const name = (address.searchParams.get('path') || '').split('/').pop() || ''
  return !name.startsWith('.') && /\.(md|markdown|lean)$/i.test(name) ? name : null
}

/** The page a filed document is served at: the server's markdownColumnFileForSource. */
function servedPageName(path: string) {
  return path.replace(/\.lean$/i, '.lean.html').replace(/\.(md|markdown)$/i, '.html')
}

/** Live messages from someone else: their links pre-open once rendered. */
export function noteSharedChatMessages(events: readonly { id?: unknown; _dbId?: unknown; from?: unknown; from_id?: unknown }[], me: readonly unknown[]) {
  for (const event of events) {
    const id = event._dbId ?? event.id
    if (id == null || me.some(self => self && (self === event.from || self === event.from_id))) continue
    sharedMessageIds.add(String(id))
    if (sharedMessageIds.size > SHARED_PREOPEN_LIMIT) sharedMessageIds.delete(sharedMessageIds.values().next().value!)
  }
}

/** Pre-open the document links of any noted message rendered under root. */
export function preopenSharedChatDocuments(root: ParentNode, now = Date.now()) {
  if (!sharedMessageIds.size) return
  root.querySelectorAll<HTMLElement>('[data-msg-id]').forEach(line => {
    const id = line.dataset.msgId || ''
    if (!sharedMessageIds.delete(id)) return
    line.querySelectorAll<HTMLElement>(CHAT_DOC_LINK_SELECTOR).forEach(element => {
      const link = chatPlaceLink(element)
      if (!link || resolveSourcePlace(link.placeHref)) return
      sharedDocumentSources.delete(link.placeHref)
      // A prefetch only: a passive view of a message reads and writes nothing
      // to any project. A click resolves the document (a source Part for
      // another project's file) and may then use what this read.
      const read = documentSourceFile({ url: link.placeHref }, window.location.href).catch(error => ({ error }))
      sharedDocumentSources.set(link.placeHref, { expires: now + SHARED_PREOPEN_TTL_MS, read })
    })
  })
  evictSharedDocuments(now)
}

function takeSharedDocument(placeHref: string, now = Date.now()) {
  evictSharedDocuments(now)
  const entry = sharedDocumentSources.get(placeHref)
  sharedDocumentSources.delete(placeHref)
  return entry?.read
}

function markdownPanelPoint(editor: Editor, point: { x: number; y: number }, placement: 'click' | 'drop') {
  // A clicked panel must fit beside the chat when possible. Drops keep the
  // pointer's exact position. Fleet panels use the HUD's frame while it is open.
  const clientPoint = placement === 'click' ? {
    x: Math.max(8, Math.min(point.x, window.innerWidth - MARKDOWN_DOCVIEW_W - 8)),
    y: Math.max(8, Math.min(point.y, window.innerHeight - MARKDOWN_DOCVIEW_H - 8)),
  } : point
  return clientPointToPage(editor, clientPoint, getHudEditor() ? FLEET_HUD_VIEWPORT_ID : undefined)
}

/** Rendered links arrive in screen coordinates; their destination owns the frame. */
export async function openChatDocument(editor: Editor, clientPoint: { x: number; y: number }, href: string, title: string, prefetched?: Promise<DocumentSourceRead>, placement: 'click' | 'drop' = 'drop', beforeCreate?: () => void, _showError?: (message: string) => void): Promise<OpenedDocument | null> {
  const card = docPlaceCard(href, title)
  if (!card) throw new Error(`No rendered document place in ${href}.`)
  const source = await (prefetched || documentSourceFile({ url: href }, window.location.href))
  if ('error' in source) throw source.error
  const { owner, file } = source
  const openProject = openProjectName()
  if (/\.(md|markdown|lean)$/i.test(file) && openProject && owner !== openProject && !source.version) {
    // Another project's document opens as a source Part of the open project:
    // a read-only live window onto `owner`'s accepted source, with no copy
    // here. The Part is a manifest record, so it answers at once; a repeat
    // open returns the same Part and the same canvas node.
    const address = new URL(href, window.location.href)
    const parsed = parseDocPlace(`${address.pathname}${address.hash}`)
    if (!parsed) throw new Error(`No rendered document place in ${href}.`)
    const resolved = await resolveLiveMarkdown(openProject, file, title, undefined, owner)
    if (!resolved.ok) throw new Error(resolved.error)
    beforeCreate?.()
    return createMarkdownDocviewFromContent(editor, markdownPanelPoint(editor, clientPoint, placement), resolved.title || title, '', {
      materializedDoc: openProject,
      materializedFile: resolved.outputFile,
      sourceFileName: file.split('/').pop() || file,
      spatialWorldIdentity: JSON.stringify(['source', owner, file]),
    }, `/docs/${openProject}/${resolved.outputFile}?t=${Date.now()}`, parsed.place)
  }
  if (!/\.(md|markdown)$/i.test(file)) {
    // A card loads this same address. When the server answers it with an
    // error, the card can only say "Not built", which is false for a built
    // project whose place names no page (a LaTeX preamble line, a PDF's
    // `.html`). Report what the link's hover reports instead.
    const availability = await loadDocumentLinkPreview(href, window.location.href)
    if (availability.state === 'unavailable' && 'label' in availability) throw new Error(availability.label)
  }
  beforeCreate?.()
  if (/\.(md|markdown)$/i.test(file)) {
    const address = new URL(href, window.location.href)
    const parsed = parseDocPlace(`${address.pathname}${address.hash}`)
    if (!parsed) throw new Error(`No rendered Markdown place in ${href}.`)
    return createMarkdownDocviewFromContent(editor, markdownPanelPoint(editor, clientPoint, placement), title, '', {
      materializedDoc: owner,
      materializedFile: parsed.file,
      sharedDocPath: file,
    }, `${parsed.url}${address.search}`, parsed.place, 'rendered-url')
  }
  const externalUrl = appendToken(new URL(href, window.location.href).toString())
  window.open(externalUrl, '_blank', 'noopener,noreferrer')
  return { externalUrl }
}

/** Go uses the same document/card and live Markdown actions as primary clicks. */
export async function openAnnotationFrame(editor: Editor, point: { x: number; y: number }, frame: AnnotationViewerSlideFrame, title: string, beforeCreate?: () => void): Promise<OpenedDocument> {
  let opened: OpenedDocument | null
  if (frame.reading) {
    beforeCreate?.()
    return { shapeId: createReadingCard(editor, frame.reading.link, frame.reading.paperOffsetY) }
  }
  if (frame.markdownSource) {
    const source = frame.markdownSource
    opened = await openLiveMarkdownDocument({
      mainEditor: editor, clientPoint: point, title,
      sourcePath: source.path, sourceUrl: source.url, sourceShapeId: source.sourceShapeId,
      sourceProject: source.sourceProject, sourceEvent: source.eventId ?? null,
      projectName: source.projectName, logPrefix: 'annotation-viewer',
    }, beforeCreate)
  } else {
    const target = slidePreviewTarget(frame.href, window.location.href) || documentPreviewTarget(frame.href, window.location.href)
    if (!target) throw new Error('The preview has no resolvable document address in this app.')
    const resolved = await resolveSlideFrame(target.path, target.place)
    if (resolved.deck ? !resolved.at : !resolved.section) throw new Error(resolved.problem || `The addressed place is missing from ${target.path}.`)
    const place = target.place
    const fragment = place.kind === 'line'
      ? `#L${place.line}${place.file ? `@${place.file}` : ''}`
      : place.slideId ? `#${place.slideId}${place.frame ? `:frame-${place.frame}` : ''}` : ''
    opened = await openChatDocument(editor, point, `${target.path}${fragment}`, title, undefined, 'click', beforeCreate)
  }
  if (!opened) throw new Error('The document resolved, but no document panel could be created for the current user and device.')
  if (opened.focusError) throw new Error(opened.focusError)
  return opened
}

/**
 * A paper's link to a rendered tlda document opens like the same link shared in
 * chat, in the workspace; any other address keeps opening in a browser tab.
 */
export function openPaperDocumentLink(editor: Editor, clientPoint: { x: number; y: number }, href: string, showError?: (message: string) => void) {
  let address: URL | null = null
  try { address = new URL(href, window.location.href) } catch { /* not an address */ }
  if (!address || address.origin !== window.location.origin || !docPlaceCard(`${address.pathname}${address.hash}`, href)) {
    window.open(href, '_blank', 'noopener,noreferrer')
    return
  }
  editor.markHistoryStoppingPoint()
  void openChatDocument(editor, clientPoint, `${address.pathname}${address.search}${address.hash}`, address.pathname.split('/').pop() || href, undefined, 'click', undefined, showError)
    .catch(error => {
      const message = `Could not open ${href}: ${error instanceof Error ? error.message : String(error)}`
      log.error('paper-link', message)
      showError?.(message)
    })
}

/**
 * A line of this canvas's own TeX source: its place in the paper, through
 * SyncTeX. False when the address is not one.
 */
function focusSourcePlace(mainEditor: Editor, placeHref: string, title: string): boolean {
  const sourcePlace = resolveSourcePlace(placeHref)
  if (!sourcePlace) return false
  const center = sourcePlace.y + SYNCTEX_VIEWBOX_OFFSET
  const reference = { label: '', page: sourcePlace.page,
    yTop: Math.max(0, center - 40), yBottom: Math.min(PDF_HEIGHT, center + 160), title }
  if (updateReferenceDocviews(mainEditor, reference) === 0) {
    const point = pdfToEditorCanvas(mainEditor, sourcePlace.page, 0, sourcePlace.y)
    if (point) mainEditor.centerOnPoint({ x: point.canvasX, y: point.canvasY }, { animation: { duration: 300 } })
  }
  return true
}

export function openChatPlaceLink(editor: Editor, target: HTMLElement, beside?: HTMLElement | null, showError?: (message: string) => void): boolean {
  const place = chatPlaceLink(target)
  if (!place) return false
  const mainEditor = (window as Window & { __tldraw_editor__?: Editor }).__tldraw_editor__ || editor
  if (mainEditor.getCurrentPageId() === INDEX_EDITOR_PAGE_ID) {
    window.open(appendToken(new URL(place.href, window.location.href).toString()), '_blank', 'noopener,noreferrer')
    return true
  }
  if (focusSourcePlace(mainEditor, place.placeHref, place.card.title)) return true
  mainEditor.markHistoryStoppingPoint()
  const rect = (beside || place.element).getBoundingClientRect()
  const point = { x: rect.right + 16, y: place.element.getBoundingClientRect().top }
  const key = chipOpenKey(place.placeHref, '')
  if (!beginChipOpen(place.element, key)) return true
  const prefetched = hoveredDocumentSources.get(place.element) || takeSharedDocument(place.placeHref)
  hoveredDocumentSources.delete(place.element)
  void openChatDocument(mainEditor, point, place.placeHref, place.card.title, prefetched, 'click', undefined, showError)
    .catch(error => {
      const message = `Could not open ${place.card.title}: ${error instanceof Error ? error.message : String(error)}`
      log.error('chat-document', message, { href: place.placeHref })
      showError?.(message)
    })
    .finally(() => endChipOpen(place.element, key))
  return true
}

type SourcePlace = { reached: true; projectPath: string; page: string | null; pageSource?: string | null; reason?: string } | { reached: false; inCheckout?: boolean; reason?: string }

async function readSourcePlace(project: string, path: string, eventId: string | null): Promise<SourcePlace> {
  const params = new URLSearchParams({ path })
  if (eventId) params.set('event', eventId)
  const response = await fetch(`/api/projects/${encodeURIComponent(project)}/source-place?${params}`)
  const body = await response.json().catch(() => null)
  if (!response.ok) throw new Error(body?.error || `HTTP ${response.status}`)
  return body
}

const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** The file's own text as a page: its upload, or the sender's copy read through the message. */
async function sourceTextPage(path: string, url: string | undefined, eventId: string | null, line: number | undefined, note: string) {
  let heading = path
  let text: string
  if (url) {
    const response = await fetch(url)
    if (!response.ok) throw new Error(`${path}: the upload answered HTTP ${response.status}`)
    text = await response.text()
  } else {
    if (!eventId) throw new Error(`${path} has no upload and is not in a recorded message`)
    const params = new URLSearchParams({ event: eventId, path })
    if (line) params.set('line', String(line))
    const response = await fetch(`/api/file-preview?${params}`)
    const body = await response.json().catch(() => null)
    if (!response.ok) throw new Error(body?.error || `${path}: HTTP ${response.status}`)
    text = String(body.content || '')
    heading = `${path} · lines ${body.startLine}–${body.endLineShown} of ${body.totalLines}`
  }
  return `<!doctype html><meta charset="utf-8"><style>body{margin:0;padding:12px 16px;font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;color:#222;background:#fff}`
    + `header{font:12px system-ui,sans-serif;color:#666;margin-bottom:8px}pre{margin:0;white-space:pre-wrap;word-break:break-word}</style>`
    + `<header>${escapeHtml(heading)}<br>${escapeHtml(note)}</header><pre>${escapeHtml(text)}</pre>`
}

/**
 * A `.qmd` or `.tex` named in chat. When the open project already carries it,
 * the click opens the project at that file, the way a place link to it would.
 * Otherwise the annotation viewer shows its text. Nothing is filed: a chapter
 * or an `\input` fragment declared as its own root would build alone and fail.
 */
export function openSourcePlaceChip(editor: Editor, target: HTMLElement, beside?: HTMLElement | null, showError?: (message: string) => void): boolean {
  const element = target.closest<HTMLElement>(MARKDOWN_CHIP_SELECTOR)
  const source = element && sourcePlaceChipSource(element)
  if (!element || !source) return false
  const pdf = /\.pdf$/i.test(source.path)
  // With no project to add it to, a PDF keeps opening its uploaded bytes.
  if (pdf && !openProjectName()) return false
  const mainEditor = (window as Window & { __tldraw_editor__?: Editor }).__tldraw_editor__ || editor
  const key = chipOpenKey(source.url || '', source.path)
  if (!beginChipOpen(element, key)) return true
  const title = chipFileTitle(source.path) || source.path
  const eventId = element.closest('[data-msg-id]')?.getAttribute('data-msg-id') || null
  const project = openProjectName()
  void (async () => {
    const place = project ? await readSourcePlace(project, source.path, eventId) : { reached: false as const, reason: 'no project is open' }
    if (pdf && !place.reached) {
      // A PDF already in this project's checkout is not filed again; one from
      // elsewhere is added to the open project the way a shared .md is.
      if (place.inCheckout) throw new Error(place.reason || `${source.path} is already a file of ${project}`)
      const rect = (beside || element).getBoundingClientRect()
      await openLiveMarkdownViewer({
        mainEditor, clientPoint: { x: rect.right + 16, y: element.getBoundingClientRect().top }, title,
        sourcePath: source.path, sourceUrl: source.url, sourceEvent: eventId, logPrefix: 'chat-source-file', showError, projectName: project,
      })
      return
    }
    let note = project ? `Not in ${project}: ${place.reason || 'its checkout does not carry it'}. Shown as text; nothing was added.` : 'No project is open. Shown as text; nothing was added.'
    if (place.reached && /\.tex$/i.test(place.projectPath)) {
      // A TeX file is a place in the paper: the named line, or the file's first
      // typeset line. A file that typesets nothing (macros) has no place there.
      const line = source.line || firstTypesetLine(place.projectPath)
      if (line && focusSourcePlace(mainEditor, `/docs/${project}/${place.page}#L${line}@${place.projectPath}`, title)) return
      note = `${place.projectPath} is part of ${project}, but ${source.line ? `line ${source.line}` : 'nothing in it'} has a place in the rendered paper. Shown as text; nothing was added.`
    } else if (place.reached && !place.page) {
      note = `${place.projectPath} is part of ${project}: ${place.reason}. Shown as text; nothing was added.`
    } else if (place.reached) {
      // This project's own page: go to it in the workspace, where it is live.
      if (place.pageSource && navigateToSourcePage(mainEditor, place.pageSource)) return
      const rect = (beside || element).getBoundingClientRect()
      mainEditor.markHistoryStoppingPoint()
      await openChatDocument(mainEditor, { x: rect.right + 16, y: element.getBoundingClientRect().top }, `/docs/${project}/${place.page}`, title, undefined, 'click')
      return
    }
    const html = await sourceTextPage(source.path, source.url, eventId, source.line, note)
    await whenDeviceReady()
    const rect = element.getBoundingClientRect()
    dispatchManagedAnnotationViewerRequest({
      surfaceKey: `source-text:${eventId || ''}:${source.url || source.path}`,
      bounds: { x: 0, y: 0, w: 1, h: 1 }, label: title, chipRect: rect, pinned: true, centerOnAnchor: true,
      owner: { userId: getHumanId(), deviceId: getDeviceId() }, viewport: { w: window.innerWidth, h: window.innerHeight },
      frame: { mode: 'section', path: '', href: '', at: null, srcDoc: html,
        place: source.line ? { kind: 'line', line: source.line } : { kind: 'slide', slideId: '' } },
    })
  })()
    .catch(error => {
      const message = `Could not open ${title}: ${error instanceof Error ? error.message : String(error)}`
      log.error('chat-source-file', message, { path: source.path, project })
      showError?.(message)
    })
    .finally(() => endChipOpen(element, key))
  return true
}

type MarkdownColumnOptions = {
  editor: Editor
  sourceShapeId: string
  title: string
  sourceEl: HTMLElement
  placementEl?: HTMLElement | null
  sourcePath?: string
  sourceUrl?: string
  logPrefix: string
  showError?: (message: string) => void
  /** The caller's open project (ProjectContext). Wins over the URL, which
   *  does not always name the open document. */
  projectName?: string | null
}

type ChipSource = {
  path?: string
  section?: string
  url?: string
}

type OpenMarkdownChipOptions = {
  target: HTMLElement
  stopPropagation: () => void
  openMarkdownColumn: (title: string, sourceEl: HTMLElement, source?: ChipSource) => void | Promise<void>
  showError?: (message: string) => void
}

// Opening a chip is a live-resolve POST before anything appears on screen.
// Nothing marked the chip as working and nothing kept a second click from
// starting a second chain, so a click that looked ignored and was clicked
// again opened a second column and a second viewer request — one intent, N
// objects. One open per chip at a time, and the chip says so for as long as
// it runs.
const openingChips = new Set<string>()

// Every way a chip open can fail says the same sentence, because they are the
// same event to the person who clicked: the thing did not open. Which of the
// three it was -- the path would not resolve, the column would not place, the
// viewer would not take the surface -- is in the log line beside it, and that
// is where it belongs. A message naming the stage would ask him to care about a
// distinction he cannot act on.
//
// It exists at all because the second annotation viewer of a page load threw
// into a swallowed warning for eleven days. The chip glowed, the file joined
// the projects tab, nothing opened, and the only instrument that reported it
// was Skip. A failure nobody can see is a failure only he can find.
export const CHIP_OPEN_FAILED = 'That file didn’t open. Nothing was lost — try it again.'

function chipOpenKey(url: string, path: string, section?: string) {
  return `${url} | ${path} | ${section || ''}`
}

function beginChipOpen(chip: HTMLElement, key: string): boolean {
  if (openingChips.has(key)) return false
  openingChips.add(key)
  chip.classList.add('chip-opening')
  chip.setAttribute('aria-busy', 'true')
  return true
}

function endChipOpen(chip: HTMLElement, key: string) {
  openingChips.delete(key)
  chip.classList.remove('chip-opening')
  chip.removeAttribute('aria-busy')
}

type LiveMarkdownViewerOptions = {
  mainEditor: Editor
  /** Screen point beside the clicked chip. */
  clientPoint: { x: number; y: number }
  title: string
  sourcePath?: string
  sourceUrl?: string
  sourceProject?: string
  sourceShapeId?: string
  /** The chat message carrying the chip, when the chip is in a message. */
  sourceEvent?: string | number | null
  logPrefix: string
  showError?: (message: string) => void
  projectName?: string | null
}

/**
 * Resolve a chip's file as a live document of the open project: the rendered
 * page it is served as. Click, drop and card all start here.
 */
type FilingResult = { ok: true; outputFile: string; projectPath?: string; title?: string } | { ok: false; error: string }
const pendingFilings = new Map<string, Promise<FilingResult>>()

export function resolveLiveMarkdown(
  projectName: string | null,
  sourcePath: string | undefined,
  _title?: string,
  sourceUrl?: string | undefined,
  sourceProject?: string,
  sourceEvent?: string | number | null,
): Promise<FilingResult> {
  if (!projectName || (!sourcePath && !uploadedMarkdownName(sourceUrl))) {
    return Promise.resolve({ ok: false, error: projectName ? 'no source path' : 'no open document' })
  }
  const body = JSON.stringify({ sourcePath, sourceUrl, ...(sourceProject ? { sourceProject } : {}), ...(sourceEvent ? { event: sourceEvent } : {}) })
  return coalesceInflight(pendingFilings, JSON.stringify([projectName, body]), () => fetch(`/api/projects/${projectName}/parts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  }).then(async (res) => {
    const result = await res.json().catch(() => null)
    if (!res.ok || !result?.ok || !result?.outputFile) {
      return { ok: false as const, error: result?.error || `HTTP ${res.status}` }
    }
    const resolvedTitle = typeof result.title === 'string' && result.title ? result.title : undefined
    return {
      ok: true as const,
      outputFile: result.outputFile as string,
      ...(typeof result.projectPath === 'string' ? { projectPath: result.projectPath } : {}),
      ...(resolvedTitle ? { title: resolvedTitle } : {}),
    }
  }).catch((err) => ({
    ok: false as const,
    error: err instanceof Error ? err.message : String(err),
  })))
}

/**
 * Resolve a chip's file as a live document of the open project and open it in
 * the annotation viewer. Its Go action navigates to the document itself.
 */
export async function openLiveMarkdownViewer(options: LiveMarkdownViewerOptions): Promise<void> {
  const { title, sourcePath, sourceUrl, sourceEvent, sourceShapeId, logPrefix, showError } = options
  const { x, y } = options.clientPoint
  const placement = {
    chipRect: { left: x, right: x, top: y, bottom: y, width: 0, height: 0 },
    pinned: true, viewport: { w: window.innerWidth, h: window.innerHeight }, centerOnAnchor: true,
  }
  try {
    const projectName = openProjectName(options.projectName)
    if (!projectName) {
      const path = sourcePath || uploadedMarkdownName(sourceUrl)
      if (!path || (!uploadedMarkdownName(sourceUrl) && !sourceEvent)) throw new Error('No open project or recorded preview.')
      // The index has no filing destination. Show the existing authorized
      // file preview there without creating a project or a canvas document.
      const html = await loadMarkdownChipPreview({ path, url: sourceUrl, eventId: sourceEvent,
        base: window.location.href, signal: new AbortController().signal }, fetch)
      await whenDeviceReady()
      dispatchManagedAnnotationViewerRequest({
        ...placement, surfaceKey: `markdown-preview:${sourceEvent || ''}:${sourceUrl || path}`,
        bounds: { x: 0, y: 0, w: 1, h: 1 }, label: title,
        owner: { userId: getHumanId(), deviceId: getDeviceId() }, source: sourceShapeId,
        frame: { mode: 'section', path: '', href: sourceUrl || '', at: null, srcDoc: html,
          place: { kind: 'slide', slideId: '' }, markdownSource: { path, url: sourceUrl, sourceShapeId, eventId: sourceEvent } },
      })
      return
    }
    const materialized = await openLiveMarkdownDocument({ ...options, projectName })
    dispatchManagedAnnotationViewerRequest({
      ...placement, surfaceKey: materialized.surface.surfaceId,
      bounds: materialized.bounds, shapeIds: [materialized.shapeId], label: materialized.surface.payload.title,
      useFullBounds: true, owner: materialized.surface.owner, source: materialized.surface.surfaceId,
    })
  } catch (err) {
    log.error(logPrefix, 'markdown document panel could not open', {
      title, sourcePath, error: err instanceof Error ? err.message : String(err),
    })
    showError?.(CHIP_OPEN_FAILED)
  }
}

/** Resolve one canvas document; opening a preview must not create another kind of panel. */
async function openLiveMarkdownDocument(options: LiveMarkdownViewerOptions, beforeCreate?: () => void) {
  const { mainEditor, clientPoint, title, sourcePath, sourceUrl, sourceShapeId, sourceEvent } = options
  // The open document, not the address bar: pathname routes and in-app
  // navigation open projects ?project= never names.
  const projectName = openProjectName(options.projectName)
  const upload = uploadedMarkdownName(sourceUrl)
  if (!projectName) throw new Error('No open project for this Markdown file.')
  const committing = resolveLiveMarkdown(projectName, sourcePath, title, sourceUrl, options.sourceProject, sourceEvent)
  const eventId = Number(sourceEvent)
  const recordedMarkdown = !sourceUrl && Number.isSafeInteger(eventId) && eventId > 0
    && sourcePath && /\.(md|markdown)$/i.test(sourcePath)
  const absoluteMessage = recordedMarkdown && sourcePath.startsWith('/')
  const relative = recordedMarkdown && !absoluteMessage ? sourcePath.replace(/^(?:\.\/)+/, '') : ''
  const isRelativeFile = relative.split('/').every(part => part && !part.startsWith('.') && !part.includes('\\'))
  const previewName = upload || (isRelativeFile ? relative : null)
  const meta = {
    ...(sourceShapeId ? { sourceChatShapeId: sourceShapeId } : {}),
    ...(options.sourceProject && options.sourceProject !== projectName
      ? { spatialWorldIdentity: JSON.stringify(['source', options.sourceProject, sourcePath]) }
      : sourcePath ? { materializedSourcePath: sourcePath } : {}),
    // Only the checkout owner can name an absolute path's destination. Until
    // it does, the same recorded share should reopen the same reader.
    ...(absoluteMessage ? {
      spatialWorldIdentity: JSON.stringify(['message', projectName, eventId, sourcePath]),
      materializedProjectPath: null,
    } : {}),
    materializedDoc: projectName,
  }
  if (previewName || absoluteMessage) {
    const source = upload ? { sourceUrl } : { sourcePath }
    // A failed preview preparation must not discard a successful filing or
    // send a second submission. The original request still owns the result.
    const transient = await writeTransientPart(projectName, {
      ...source, title, clicked: true, ...(sourceEvent ? { event: sourceEvent } : {}),
    }).catch(error => {
      log.warn(options.logPrefix, 'could not prepare Markdown preview', { title, error: String(error) })
      return null
    })
    if (transient) {
      beforeCreate?.()
      const column = await createTemporaryMarkdownColumn(mainEditor, clientPointToPage(mainEditor, clientPoint), title, '', {
        ...meta, markdownPartState: 'filing',
        materializedFile: previewName ? servedPageName(previewName) : null,
        sourceFileName: sourcePath?.split('/').pop() || previewName,
      }, `/docs/${projectName}/${transient.outputFile}?t=${Date.now()}`)
      followCommit(mainEditor, String(column.shapeId), projectName, transient.partId, committing, error => {
        log.error(options.logPrefix, 'Markdown filing was not confirmed', { title, sourcePath, error })
        const message = `Filing ${title} in ${projectName} was not confirmed. ${error}`
        options.showError?.(message)
      })
      return column
    }
  }
  const resolved = await committing
  if (!resolved.ok) throw new Error(resolved.error)
  beforeCreate?.()
  return createTemporaryMarkdownColumn(mainEditor, clientPointToPage(mainEditor, clientPoint), resolved.title || title, '', {
    ...meta, markdownPartState: null,
    materializedFile: resolved.outputFile,
    materializedProjectPath: resolved.projectPath || null,
  }, `/docs/${projectName}/${resolved.outputFile}?t=${Date.now()}`)
}


/** Open a clicked chip as a live document of the currently open project. */
export async function openChatMarkdownColumn(options: MarkdownColumnOptions): Promise<void> {
  const { editor, sourceShapeId, title, sourceEl, placementEl, sourcePath, sourceUrl, logPrefix, showError } = options
  const sourceRect = sourceEl.getBoundingClientRect()
  const placement = (placementEl ?? sourceEl).getBoundingClientRect()
  const left = Math.max(12, placement.right + 16)
  const top = Math.max(12, sourceRect.top)
  const mainEditor = (window as Window & { __tldraw_editor__?: Editor }).__tldraw_editor__ || editor
  const markdown = markdownChipSource(sourceEl)
  if (markdown?.sourceProject) {
    const content = await markdownChipViewerContent(mainEditor, sourceEl, markdown, {
      projectName: openProjectName(options.projectName) || '', sourceShapeId, eventId: null,
      base: window.location.href, signal: new AbortController().signal,
    })
    if (content) {
      await whenDeviceReady()
      dispatchManagedAnnotationViewerRequest({
        ...content, label: title, chipRect: sourceRect, source: sourceShapeId, pinned: true, centerOnAnchor: true,
        owner: { userId: getHumanId(), deviceId: getDeviceId() }, viewport: { w: window.innerWidth, h: window.innerHeight },
      })
    }
    return
  }
  // The chip's message, when it is in one: chips in search results or Go have
  // no enclosing message and keep resolving without it.
  const sourceEvent = sourceEl.closest('[data-msg-id]')?.getAttribute('data-msg-id') || null
  return openLiveMarkdownViewer({
    mainEditor,
    clientPoint: { x: left, y: top },
    title,
    sourcePath,
    sourceUrl,
    sourceShapeId,
    sourceEvent,
    logPrefix,
    showError,
    projectName: options.projectName,
  })
}

export function openMarkdownChipFromTarget(options: OpenMarkdownChipOptions): boolean {
  const { target, stopPropagation, openMarkdownColumn, showError } = options
  const mdChip = target.closest(`.ref-chip-doc, .md-file-card, ${MARKDOWN_CHIP_SELECTOR}`) as HTMLElement | null
  if (!mdChip) return false

  const chipUrl = (mdChip as HTMLElement).dataset.url || ''
  const chipSection = (mdChip as HTMLElement).dataset.section || undefined

  if (mdChip.classList.contains('src-chip')) {
    const chipPath = mdChip.dataset.path || ''
    stopPropagation()
    const openKey = chipOpenKey(chipUrl, chipPath, chipSection)
    // The click is consumed either way — a second click while the first is
    // still running is the same intent, not a second document.
    if (!beginChipOpen(mdChip, openKey)) return true
    const title = sourceChipFallbackTitle(chipPath, mdChip.textContent)
    // Provenance chips are a shared-file chip plus a section focus. The path
    // opens as the live versioned document; a chip with no path opens nothing
    // and the failure goes to the error surface.
    void Promise.resolve()
      .then(() => {
        if (!chipPath) throw new Error('source chip has no path')
        return openMarkdownColumn(title, mdChip, { path: chipPath, section: chipSection, url: chipUrl })
      })
      .catch(err => {
        log.error('chat-chip', 'source chip failed to open; opening no document', {
          title, path: chipPath, url: chipUrl, section: chipSection,
          error: err instanceof Error ? err.message : String(err),
        })
        showError?.(CHIP_OPEN_FAILED)
      })
      .finally(() => endChipOpen(mdChip, openKey))
    return true
  }

  const chipPath = mdChip.dataset.path || markdownChipSource(mdChip)?.path || ''
  const upload = uploadedMarkdownName(chipUrl)
  if (!upload && (!chipPath || !/\.(?:md|markdown)(?:$|[?#])/i.test(chipUrl || chipPath))) return false
  // With no open project there is nowhere to file a Lean upload; it opens as
  // its read-only Lean page card (chatFileCard) instead.
  if (upload && /\.lean$/i.test(upload) && !openProjectName()) return false

  stopPropagation()
  const openKey = chipOpenKey(chipUrl, chipPath)
  if (!beginChipOpen(mdChip, openKey)) return true
  const title = chipFileTitle(chipPath || upload) || 'file'
  // Same rule as above: a failed resolve produces no document at all. A chip
  // whose path is not a live document of the open project cannot resolve from
  // the server, and fabricating a "Failed to load" document out of that made a
  // delivery failure look like a broken file.
  void Promise.resolve()
    .then(() => openMarkdownColumn(title, mdChip, { path: chipPath, url: chipUrl }))
    .catch(err => {
      log.error('chat-chip', 'file chip failed to open; opening no document', {
        title, path: chipPath, url: chipUrl,
        error: err instanceof Error ? err.message : String(err),
      })
      showError?.(CHIP_OPEN_FAILED)
    })
    .finally(() => endChipOpen(mdChip, openKey))
  return true
}
