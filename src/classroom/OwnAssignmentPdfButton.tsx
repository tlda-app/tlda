import { useEffect, useMemo, useRef, useState, type ContextType } from 'react'
import { Tldraw, createShapeId, createTLStore, type Editor, type TLShape, type TLShapePartial } from 'tldraw'
import { LICENSE_KEY } from '../activeConfig'
import { documentShapeUtils } from '../recording/docViewPlayback'
import { ExportPlayback } from '../recording/exportPlayback'
import { STICKY_TRANSPORT_H } from '../sticky/stickyGeometry'
import type { PdfBounds } from '../sticky/markedPdf'
import { PDF_EXPORT_OPTIONS, requireReadyPlayers } from '../sticky/playerEditors'
import { buildHtmlSnapshot, type HtmlSnapshot } from '../sticky/htmlSnapshot'
import { feedbackItemHeading, feedbackPageLabels, instructorPdfInput, ownPdfInput, PdfPageLoading, snapshotSubmittedPage, stickyItemHeading, submittedPdfPages, type SubmittedPdfPage } from './ownAssignmentPdf'

interface Section {
  shape: TLShapePartial; bounds: PdfBounds
  resolve: (result: { editor: Editor; snapshot?: HtmlSnapshot }) => void; reject: (error: Error) => void
  submitted?: SubmittedPdfPage
}

function PdfSection({ section }: { section: Section }) {
  const utils = useMemo(() => documentShapeUtils(), [])
  const store = useMemo(() => utils ? createTLStore({ shapeUtils: utils }) : null, [utils])
  const [editor, setEditor] = useState<Editor | null>(null)
  useEffect(() => {
    if (!store || !utils) { section.reject(new Error('The document renderer has not loaded.')); return }
    if (!editor) return
    let cancelled = false, timer: ReturnType<typeof setTimeout>
    const controller = new AbortController()
    const deadline = performance.now() + 30000
    const ready = async () => {
      if (cancelled) return
      try {
        const snapshot = section.submitted ? await snapshotSubmittedPage(editor, section.submitted, controller.signal) : undefined
        if (!section.submitted) requireReadyPlayers(editor)
        if (!cancelled) section.resolve({ editor, snapshot })
      }
      catch (error) {
        if (section.submitted && !(error instanceof PdfPageLoading)) { section.reject(error as Error); return }
        if (performance.now() >= deadline) { section.reject(error as Error); return }
        timer = setTimeout(() => { void ready() }, 50)
        return
      }
    }
    // Let nested players mount after the parent's final-state seek.
    timer = setTimeout(() => { void ready() }, 0)
    return () => { cancelled = true; controller.abort(); clearTimeout(timer) }
  }, [editor, section, store, utils])
  if (!store || !utils) return null
  return <div className="ownAssignmentPdfSection" aria-hidden="true" style={{ position: 'fixed', left: -100000, top: 0, width: section.bounds.w, height: Math.min(1008, section.bounds.h), pointerEvents: 'none' }}>
    <Tldraw store={store} shapeUtils={utils} licenseKey={LICENSE_KEY} hideUi options={PDF_EXPORT_OPTIONS} components={{ Background: null, Grid: null }}
      onMount={mounted => {
        try {
          if (!mounted.getShape(section.shape.id!)) mounted.createShapes([section.shape])
          mounted.setCamera({ x: 0, y: 0, z: 1 }, { immediate: true })
          mounted.updateInstanceState({ isReadonly: true })
          setEditor(mounted)
        } catch (error) { section.reject(error as Error) }
      }} />
  </div>
}

function snapshotSection(snapshot: HtmlSnapshot, label: string) {
  return {
    shape: { id: createShapeId(), type: 'html-snapshot', x: 0, y: 0,
      props: { w: snapshot.cssW, h: snapshot.cssH, cssW: snapshot.cssW, cssH: snapshot.cssH, html: snapshot.html, label } } as unknown as TLShapePartial,
    bounds: { x: 0, y: 0, w: snapshot.cssW, h: snapshot.cssH },
  }
}

/**
 * The hidden export editor needs the document's shape utils, which only a
 * mounted document publishes. The gradebook mounts none, so build them here;
 * imported when needed because SvgDocument imports this module's neighbours.
 */
async function ensureDocumentShapeUtils() {
  if (documentShapeUtils()) return
  const { createDocumentShapeUtils } = await import('../SvgDocument')
  ;(window as Window & { __tldraw_shape_utils__?: unknown }).__tldraw_shape_utils__ = createDocumentShapeUtils()
}

interface AssignmentPdfButtonProps {
  assignmentId: string
  contentRef: string
  /** Whether the surface this button sits in is ready to start a download. */
  ready: boolean
  loadArchive: (signal: AbortSignal) => ReturnType<typeof ownPdfInput>
  label: string
  documentTitle: string
}

/** The student's own button and the instructor's per-student button are this one builder. */
function AssignmentPdfButton({ assignmentId, contentRef, ready, loadArchive, label, documentTitle }: AssignmentPdfButtonProps) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [section, setSection] = useState<Section | null>(null)
  const [playback, setPlayback] = useState<ContextType<typeof ExportPlayback>>(null)
  const failure = useRef<string | null>(null)
  const cancelled = useRef(false)
  const archiveRequest = useRef<AbortController | null>(null)
  const rejectSection = useRef<((error: Error) => void) | null>(null)
  useEffect(() => {
    cancelled.current = false
    return () => { cancelled.current = true; archiveRequest.current?.abort(); rejectSection.current?.(new Error('The PDF download was cancelled because the work view closed.')) }
  }, [])
  const download = async () => {
    if (busy || !ready) return
    setBusy(true); setError(''); failure.current = null
    const controller = new AbortController()
    archiveRequest.current = controller
    try {
      const archive = await loadArchive(controller.signal)
      const pages = await submittedPdfPages(contentRef, archive.row.pages)
      const [{ PDFDocument }, { appendMarkedPages, saveMarkedPdf }] = await Promise.all([import('pdf-lib'), import('../sticky/markedPdf'), ensureDocumentShapeUtils()])
      setPlayback({ load: archive.load, fail: message => { failure.current = message; rejectSection.current?.(new Error(message)) } })
      const pdf = await PDFDocument.create()
      pdf.setTitle(documentTitle)
      const stage = async (next: Pick<Section, 'shape' | 'bounds' | 'submitted'>) => {
        if (cancelled.current) throw new Error('The PDF download was cancelled because the work view closed.')
        if (failure.current) throw new Error(failure.current)
        return new Promise<{ editor: Editor; snapshot?: HtmlSnapshot }>((resolve, reject) => {
          rejectSection.current = reject
          setSection({ ...next, resolve, reject })
        })
      }
      const append = async (next: Pick<Section, 'shape' | 'bounds'>) => {
        const { editor: player } = await stage(next)
        const fromPage = pdf.getPageCount() + 1
        const count = await appendMarkedPages(pdf, player, next.bounds, controller.signal)
        if (failure.current) throw new Error(failure.current)
        if (!count) throw new Error('An assignment section produced no pages.')
        rejectSection.current = null
        setSection(null)
        return { fromPage, toPage: pdf.getPageCount() }
      }
      for (const page of pages) {
        const { snapshot } = await stage({ submitted: page,
          shape: { id: createShapeId(), type: 'html-page', x: 0, y: 0, props: { w: page.width, h: page.height, url: page.url } } as unknown as TLShapePartial,
          bounds: { x: 0, y: 0, w: page.width, h: page.height } })
        if (!snapshot) throw new Error(`Submitted page ${page.file} produced no complete snapshot.`)
        await append(snapshotSection(snapshot, `Submitted work: ${page.file}`))
      }
      const answerOrder = pages.flatMap(page => page.answerIds)
      // A sort preserves every root; a Map keyed by problem would lose returns.
      const roots = archive.roots.map((root, ordinal) => ({ root, ordinal })).sort((a, b) => {
        const position = (id: string) => { const index = answerOrder.indexOf(id); return index < 0 ? Infinity : index }
        return position(a.root.problemId) - position(b.root.problemId) || a.ordinal - b.ordinal
      })
      const recordingIndex = []
      for (const { root } of roots) {
        const { w, h } = root.shape.props
        // The returned layer's page id and placement are not in this isolated
        // editor. The recording's own coordinates remain in props unchanged.
        const placed = { ...root.shape } as unknown as Partial<TLShape>
        delete placed.parentId
        delete placed.index
        // Outer placement is irrelevant; the existing player holds the
        // recording's original origin and its nested playback clocks.
        const location = await append({ shape: { ...placed, x: 0, y: 0, rotation: 0 } as TLShapePartial,
          bounds: { x: 0, y: 0, w, h: h - STICKY_TRANSPORT_H } })
        recordingIndex.push({ ...location, root })
      }
      if (archive.row.feedback.length || recordingIndex.length) {
        const labels = feedbackPageLabels(archive.allowDraftFeedback)
        const doc = document.implementation.createHTMLDocument(labels.document)
        const title = doc.createElement('h1'); title.textContent = labels.title; doc.body.append(title)
        for (const { root, fromPage, toPage } of recordingIndex) {
          const item = doc.createElement('p')
          item.textContent = `${stickyItemHeading(root, archive.allowDraftFeedback)} ${root.shapeId}: ${root.problemId}; PDF pages ${fromPage}–${toPage}.${answerOrder.includes(root.problemId) ? '' : ' No matching answer anchor was found in the submitted document; this returned item is included in full.'}`
          doc.body.append(item)
        }
        for (const item of archive.row.feedback) {
          const heading = doc.createElement('h2'); heading.textContent = feedbackItemHeading(item, archive.allowDraftFeedback)
          const text = doc.createElement('pre'); text.style.whiteSpace = 'pre-wrap'; text.style.overflowWrap = 'anywhere'; text.textContent = item.text
          doc.body.append(heading, text)
        }
        const snapshot = await buildHtmlSnapshot({ markup: doc.body.innerHTML, baseUrl: window.location.href, chapter: doc, cssW: 744,
          extraCss: ['body{font:16px/1.5 sans-serif;color:#111;padding:16px;box-sizing:border-box}pre{font:inherit}'] })
        if (snapshot.linked.length) throw new Error(labels.unresolved)
        await append(snapshotSection(snapshot, labels.section))
      }
      if (failure.current) throw new Error(failure.current)
      if (cancelled.current) throw new Error('The PDF download was cancelled because the work view closed.')
      await saveMarkedPdf(pdf, `${assignmentId}-${archive.row.studentId}-work-and-returned-marks.pdf`, controller.signal)
    } catch (problem) { setError((problem as Error).message) }
    finally { controller.abort(); archiveRequest.current = null; rejectSection.current = null; setSection(null); setPlayback(null); setBusy(false) }
  }
  return <>
    <button type="button" disabled={busy || !ready} onClick={() => void download()}>{busy ? 'Preparing complete PDF…' : label}</button>
    {error && <span className="classroomError" role="alert">{error}</span>}
    {section && playback && <ExportPlayback.Provider value={playback}><PdfSection key={section.shape.id} section={section} /></ExportPlayback.Provider>}
  </>
}

export function OwnAssignmentPdfButton({ assignmentId, contentRef, editor }: { assignmentId: string; contentRef: string; editor: Editor | null }) {
  return <AssignmentPdfButton assignmentId={assignmentId} contentRef={contentRef} ready={Boolean(editor)}
    loadArchive={signal => ownPdfInput(assignmentId, contentRef, signal)}
    label="Download your work and returned marks PDF" documentTitle={`${assignmentId} — own work and returned feedback`} />
}

/** The instructor's download of one student's marked work, built from the same archive. */
export function InstructorStudentPdfButton({ assignmentId, studentId, contentRef }: { assignmentId: string; studentId: string; contentRef: string }) {
  return <AssignmentPdfButton assignmentId={assignmentId} contentRef={contentRef} ready
    loadArchive={signal => instructorPdfInput(assignmentId, studentId, contentRef, signal)}
    label="Download marked PDF" documentTitle={`${assignmentId} — ${studentId} work and feedback`} />
}
