import { strFromU8, unzipSync } from 'fflate'
import type { Editor } from 'tldraw'
import { DATABASE_HTTP, STORE_HTTP } from '../activeConfig'
import type { RecordingMeta } from '../recording/recorder'
import type { AvStickyShape } from '../shapes/AvStickyShape'
import { prepareRecordedSnapshotStyles, type HtmlSnapshot } from '../sticky/htmlSnapshot'
import { assertRecordedPdfResources } from '../sticky/pdfAssets'
import { readClassroomToken } from './classroomToken'
import { whenHtmlIframeLoaded } from '../htmlIframeRegistry'
import { capturePrivatePage } from './privatePageCapture'
import { isPrivateTransportUrl, privateCredentials } from './privateTransport'

/** Which layer a sticky was read from: the student's own, or the instructor's. Absent in an older archive. */
type StickySide = 'instructor' | 'student'
interface StickyRoot { shapePath: string; shapeId: string; recordingId: string; documentKey: string; problemId: string; side?: StickySide }
interface OwnExportRow {
  assignmentId: string; studentId: string; contentRef: string; feedbackDirectory: string
  issues: string[]; recordings: string[]; stickyRoots: StickyRoot[]
  pages: { documentKey: string; file: string; resolvedFile: string; pageSha256: string; build: Record<string, unknown> | null; width: number; height: number; title: string }[]
  feedback: { id: string; title: string; text: string; visibility: string }[]
}

async function ownFetch(url: string, signal?: AbortSignal) {
  const token = readClassroomToken()
  if (!isPrivateTransportUrl(url)) throw new Error('The own-work request is outside the configured private service.')
  const response = await fetch(url, { credentials: privateCredentials(url), headers: token ? { 'x-tlda-student-token': token } : {}, signal })
  if (!response.ok) {
    const body = await response.json().catch(() => ({}))
    throw new Error(`${body.error || `Your work could not be loaded (HTTP ${response.status}).`} No PDF was produced.`)
  }
  return response
}

/**
 * Where the archive comes from and what it must say about itself. The student's
 * own download and the instructor's per-student download read the same archive
 * format and build the same PDF; they differ in the route, the scope the
 * server stamps on the manifest, and whether unreturned feedback may be in it.
 */
interface PdfArchiveSource { url: string; scope: string; studentId?: string; allowDraftFeedback: boolean }

export function ownPdfInput(assignmentId: string, contentRef: string, signal?: AbortSignal) {
  return pdfInput({ url: `${DATABASE_HTTP}/api/classroom/assignments/${encodeURIComponent(assignmentId)}/mine/export`,
    scope: 'own work and returned feedback', allowDraftFeedback: false }, assignmentId, contentRef, signal)
}

/** One student's archive as the instructor reads it, through the instructor's own session. */
export function instructorPdfInput(assignmentId: string, studentId: string, contentRef: string, signal?: AbortSignal) {
  return pdfInput({ url: `${DATABASE_HTTP}/api/classroom/assignments/${encodeURIComponent(assignmentId)}/students/${encodeURIComponent(studentId)}/export`,
    scope: 'instructor (includes draft feedback)', studentId, allowDraftFeedback: true }, assignmentId, contentRef, signal)
}

async function pdfInput(source: PdfArchiveSource, assignmentId: string, contentRef: string, signal?: AbortSignal) {
  const response = await ownFetch(source.url, signal)
  if (!response.headers.get('content-type')?.includes('application/zip')) throw new Error('The server did not return the work archive.')
  const files = unzipSync(new Uint8Array(await response.arrayBuffer()))
  const json = <T,>(path: string): T => {
    if (!files[path]) throw new Error(`Your export is missing ${path}. No complete PDF was produced.`)
    return JSON.parse(strFromU8(files[path])) as T
  }
  const manifest = json<{ scope: string; submissions: OwnExportRow[] }>('export.json')
  if (manifest.scope !== source.scope || !Array.isArray(manifest.submissions) || manifest.submissions.length !== 1) throw new Error('The archive is not the single-assignment export that was asked for.')
  const row = manifest.submissions[0]
  if (row.assignmentId !== assignmentId || row.contentRef !== contentRef || (source.studentId && row.studentId !== source.studentId)) throw new Error('The submission changed while preparing the download. No PDF was produced.')
  if (![row.issues, row.stickyRoots, row.recordings, row.feedback].every(Array.isArray)) throw new Error('Your archive has no complete page/returned-feedback inventory.')
  if (row.issues.length) throw new Error(`A complete PDF cannot be produced: ${row.issues.join(' ')}`)
  if (!Array.isArray(row.stickyRoots) || (!source.allowDraftFeedback && row.feedback.some(item => item.visibility !== 'returned'))) throw new Error('The archive does not identify only returned feedback.')
  const archived = row.stickyRoots.map(root => {
    const shape = json<AvStickyShape>(root.shapePath)
    if (shape.type !== 'av-sticky' || shape.id !== root.shapeId || shape.props.doc !== root.documentKey || shape.props.recordingId !== root.recordingId) throw new Error(`Returned item ${root.shapeId} does not match its archive record.`)
    return { ...root, shape }
  })
  // The archive keeps both the marker's working sticky and the copy Return made; the instructor's
  // PDF draws each problem once.
  const roots = source.allowDraftFeedback ? onePerProblem(archived) : archived
  const recordings = new Map(row.recordings.map(id => [id, json<RecordingMeta>(`${row.feedbackDirectory}/recordings/${id}.json`)]))
  const backgrounds = new Set<{ html: string }>()
  // The normal player tolerates a missing prelude for ordinary playback. A
  // complete export must refuse it before asking that same player to render.
  function check(id: string, visiting: Set<string>, preludeDepth = 0) {
    if (visiting.has(id)) throw new Error(`Returned recording ${id} contains a cycle.`)
    const meta = recordings.get(id)
    if (!meta || meta.id !== id || !Array.isArray(meta.events) || !Number.isFinite(meta.duration_ms) || meta.duration_ms < 0) throw new Error(`Returned recording ${id} is missing or invalid.`)
    if (preludeDepth > 20) throw new Error(`Returned recording ${id} exceeds the player's supported prelude depth.`)
    visiting.add(id)
    if (meta.prelude) check(meta.prelude.recordingId, visiting, preludeDepth + 1)
    const records = [
      ...Object.values(meta.baseSnapshot?.document?.store ?? {}),
      ...meta.events.flatMap(event => event.kind === 'base' ? Object.values(event.snapshot?.document?.store ?? {}) : event.kind === 'stroke' ? event.put : []),
    ]
    for (const record of records) {
      const shape = record as unknown as AvStickyShape
      if ((record as { type?: string }).type === 'html-snapshot') {
        const html = (record as { props?: { html?: string } }).props?.html
        if (typeof html !== 'string') throw new Error(`Returned recording ${id} has an invalid background.`)
        backgrounds.add((record as unknown as { props: { html: string } }).props)
      }
      if (shape.type === 'av-sticky') {
        if (!roots.some(root => root.documentKey === shape.props.doc)) throw new Error(`Nested recording ${shape.props.recordingId} names a different document.`)
        check(shape.props.recordingId, visiting)
      }
    }
    visiting.delete(id)
  }
  for (const root of roots) check(root.recordingId, new Set())
  for (const id of recordings.keys()) check(id, new Set())
  // Validate the complete archive graph before any resource access. These are
  // deserialized export copies, never writes to the saved recordings. Every
  // renderer below receives this same prepared map and retains strict checks.
  for (const background of backgrounds) background.html = await prepareRecordedSnapshotStyles(background.html)
  for (const background of backgrounds) assertRecordedPdfResources(background.html)
  return {
    row, roots, allowDraftFeedback: source.allowDraftFeedback,
    async load(documentKey: string, id: string) {
      if (!roots.some(root => root.documentKey === documentKey) || !recordings.has(id)) throw new Error(`Returned recording ${id} is absent from your archive.`)
      return recordings.get(id)!
    },
  }
}

/**
 * Each problem once, for an instructor's PDF. Return writes a copy of the marker's sticky into the
 * student's layer and the marker keeps the original, so after Return the archive holds two stickies
 * for one problem: the working sticky (`meta.marks`) and the returned copy (`meta.thread`). The copy
 * carries no reference to its source, so the rule is per problem: a problem with a returned copy is
 * drawn from the copy, and its working sticky is drawn only when nothing was returned for it.
 */
export function onePerProblem<T extends { problemId: string; side?: StickySide; shape: { meta?: { marks?: unknown; thread?: unknown } } }>(roots: T[]): T[] {
  // A thread copy in the instructor's layer is a student's reply, not what Return sent, so it
  // does not stand in for the working sticky. With no side recorded the older rule applies.
  const isReturnedCopy = (root: T) => Boolean(root.shape.meta?.thread) && root.side !== 'instructor'
  const returned = new Set(roots.filter(isReturnedCopy).map(root => root.problemId))
  return roots.filter(root => isReturnedCopy(root) || !root.shape.meta?.marks || !returned.has(root.problemId))
}

/** What the text-feedback page and its items are called: an instructor's PDF may carry unreturned feedback. */
export function feedbackPageLabels(allowDraftFeedback: boolean) {
  return allowDraftFeedback
    ? { document: 'Feedback', title: 'Feedback', section: 'Text feedback', unresolved: 'Text feedback has unresolved resources.' }
    : { document: 'Returned text feedback', title: 'Returned feedback', section: 'Returned text feedback', unresolved: 'Returned text feedback has unresolved resources.' }
}

/**
 * What a sticky's line in the feedback list is called. The student's own PDF holds only returned
 * work. An instructor's PDF also holds sticky from both layers, and the direction decides the
 * name: an instructor's unreturned marks are a draft, a student's unsent reply is the student's
 * draft, and a thread copy is returned feedback in the student's layer but a student's reply in
 * the instructor's. A sticky whose layer is not known is not given a name that claims a direction.
 */
export function stickyItemHeading(root: { side?: StickySide; shape: { meta?: { thread?: unknown; marks?: unknown; sendTo?: unknown } } }, allowDraftFeedback: boolean) {
  if (!allowDraftFeedback) return 'Returned item'
  const meta = root.shape.meta
  if (root.side === 'student') return meta?.thread ? 'Returned item' : meta?.sendTo ? "Student's draft reply, not yet sent" : 'Feedback item'
  if (root.side === 'instructor') return meta?.thread ? 'Student reply' : meta?.marks ? 'Draft item, not yet returned,' : 'Feedback item'
  return 'Feedback item'
}

export function feedbackItemHeading(item: { title: string; visibility: string }, allowDraftFeedback: boolean) {
  return allowDraftFeedback && item.visibility !== 'returned' ? `${item.title} (draft, not yet returned)` : item.title
}

export interface SubmittedPdfPage {
  file: string; url: string; width: number; height: number; title: string; answerIds: string[]
  identity: OwnExportRow['pages'][number]
}

export class PdfPageLoading extends Error {}

/** All page entries, not just the work view's first entry. */
export async function submittedPdfPages(contentRef: string, info: OwnExportRow['pages']): Promise<SubmittedPdfPage[]> {
  const base = `${STORE_HTTP}/docs/${encodeURIComponent(contentRef)}/`
  const baseUrl = new URL(base, window.location.href)
  if (!Array.isArray(info) || !info.length) throw new Error('Your submission has no rendered pages. No complete PDF was produced.')
  const pages = []
  for (const page of info) {
    if (page.documentKey !== contentRef || !/^[0-9a-f]{64}$/.test(page.pageSha256) || !page.resolvedFile || !('build' in page)) throw new Error(`Submitted page ${page.file} has no pinned output byte identity.`)
    const url = new URL(page.file, baseUrl)
    if (url.origin !== baseUrl.origin || !url.pathname.startsWith(baseUrl.pathname)) throw new Error(`Submitted page ${page.file} is outside your submission's reader path.`)
    // HtmlPageShape adds its existing document identity carrier when mounted.
    // The descriptor stays internal; it is never a shared download link.
    pages.push({ file: page.file, url: url.href, width: page.width || 1041, height: page.height || 1000,
      identity: page, title: page.title, answerIds: [] })
  }
  return pages
}

/** Capture only a ready instance of the existing private HtmlPageShape reader. */
export async function snapshotSubmittedPage(editor: Editor, page: SubmittedPdfPage, signal: AbortSignal): Promise<HtmlSnapshot> {
  const expected = new URL(page.url)
  const frame = [...editor.getContainer().querySelectorAll<HTMLIFrameElement>('iframe')].find(candidate => {
    const url = new URL(candidate.src, window.location.href)
    return url.origin === expected.origin && url.pathname === expected.pathname
  })
  if (!frame) throw new PdfPageLoading(`Submitted page ${page.file} is still loading in the private reader.`)
  const shape = editor.getCurrentPageShapes().find(shape => (shape.type as string) === 'html-page')
  if (!shape) throw new Error(`Submitted page ${page.file} has no isolated reader shape.`)
  const waiter = whenHtmlIframeLoaded(shape.id, frame.src)
  let timer: ReturnType<typeof setTimeout> | undefined
  const cancelled = () => waiter.dispose()
  signal.addEventListener('abort', cancelled, { once: true })
  try {
    if (signal.aborted) throw new Error('The PDF download was cancelled.')
    const loaded = await Promise.race([waiter.loaded, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Submitted page ${page.file} did not finish loading.`)), 30000) })])
    if (!loaded || signal.aborted) throw new Error('The PDF download was cancelled because the reader closed.')
  } finally { clearTimeout(timer); waiter.dispose(); signal.removeEventListener('abort', cancelled) }
  const snapshot = await capturePrivatePage(frame, page.identity, signal)
  page.answerIds = snapshot.answerIds
  return snapshot
}
