import { WorkshopEffectsContext } from '../workshopEffects'
import { useEffect, useRef, useState } from 'react'
import type { Editor } from 'tldraw'
import { ApplicationDocumentEditor } from '../ApplicationDocumentEditor'
import { useContentAnchoredMarks } from './useContentAnchoredMarks'
import { createHtmlDocumentFromPageInfo } from '../svgDocumentLoader'
import type { SvgDocument } from '../loaders/types'
import { classroomApi, type Assignment, type Submission, type ClassroomIdentity } from './api'
import { submissionLabel } from './markingLabels'
import { readClassroomToken } from './classroomToken'
import { STORE_HTTP } from '../activeConfig'
import { ExportArchiveButton } from './ExportArchiveButton'
import { OwnAssignmentPdfButton } from './OwnAssignmentPdfButton'
import './ClassroomWorkspace.css'

// What a student sees of their own work.
//
// Skip, 26 June: "once you've submitted an assignment the solution becomes
// accessible to you and you can see it side-by-side yours." So this is the
// same compare surface he marks on, from the other side.
//
// The care here is about what must NOT appear. Feedback he has not returned is
// his working, not theirs — the server already withholds it, and the solution
// stays locked until they have submitted. This view asks for its data as the
// student and renders what comes back; it does not receive drafts and filter
// them, because a filter is a thing that can be got wrong once.

/**
 * Say who is asking, on a request for a document.
 *
 * A submitted assignment is readable by the student who handed it in and by an
 * instructor, and the server decides that from the enrolment token —
 * `studentToken()` accepts it as `?classroomToken=`. But the app's fetch wrapper
 * (`authToken.ts`) attaches only the bearer read token, and the classroom header
 * is set only by `classroomApi` for `/api/classroom/*`. So a plain `/docs/`
 * request arrived as nobody, and a student asking for **their own** work got 403
 * — measured on a fixture: read token alone 403, the same request plus this
 * token 200.
 *
 * Scoped to this view's own requests on purpose. The global wrapper and every
 * other `/docs/` caller are untouched; who may read a document is decided by the
 * server, and this only stops throwing the answer away.
 */
function withStudentIdentity(url: string): string {
  const classroomToken = readClassroomToken()
  if (!classroomToken) return url
  return `${url}${url.includes('?') ? '&' : '?'}classroomToken=${encodeURIComponent(classroomToken)}`
}

async function firstPage(docKey: string) {
  const basePath = `${STORE_HTTP}/docs/${encodeURIComponent(docKey)}/`
  const response = await fetch(withStudentIdentity(`${basePath}page-info.json`))
  if (!response.ok) throw new Error('Your submission is still being prepared. Give it a moment and reload.')
  const pages = await response.json()
  if (!pages[0]) throw new Error('Your submission has no rendered page yet.')
  return { basePath, page: pages[0] }
}

export function StudentWork() {
  // This standalone route does not mount DocumentApp's identity lookup.
  // Keep workshop subscriptions off until the classroom API identifies an instructor.
  const [classroomRole, setClassroomRole] = useState<ClassroomIdentity['role'] | null>(null)
  useEffect(() => {
    let active = true
    void classroomApi.me().then(identity => { if (active) setClassroomRole(identity.role) })
      .catch(() => { if (active) setClassroomRole(null) })
    return () => { active = false }
  }, [])
  const params = new URLSearchParams(window.location.search)
  const assignmentId = params.get('assignment') || ''
  const publicStudentId = params.get('student') || ''
  const [assignment, setAssignment] = useState<Assignment & { solutionsLocked?: boolean } | null>(null)
  const [submission, setSubmission] = useState<Submission | null>(null)
  const [document, setDocument] = useState<SvgDocument | null>(null)
  const [error, setError] = useState('')
  const [loaded, setLoaded] = useState(false)
  // This view never records an anchor — nothing is drawn here — and never
  // writes a position back, so a student's collapse state stays their own.
  const [workEditor, setWorkEditor] = useState<Editor | null>(null)
  // This view's own document container.
  //
  // A page shape mounts once per viewport, and `CanvasClipPanel` has call sites
  // beyond the grading panes — `FleetHUD` and `AnnotationViewer` among them — so
  // a second mount of this same page can exist while a student is reading. The
  // mounts disagree about which solutions are open, and a mark has one opacity,
  // so this view must say which copy is its own instead of taking whichever the
  // registry last wrote.
  // `getContainer()` rather than a wrapper element: this editor fills its parent,
  // and adding a bare <div> around it is a layout change nobody asked for. The
  // container is the instance's own root and needs no new DOM.
  useContentAnchoredMarks(workEditor, workEditor, {
    governingRoot: () => workEditor?.getContainer() ?? null,
  })
  const [uploading, setUploading] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)

  const upload = async (file?: File) => {
    if (!file || uploading) return
    if (!file.name.toLowerCase().endsWith('.zip')) {
      setError('Upload the ZIP containing your QMD file and any images it uses.')
      return
    }
    try {
      setError('')
      setUploading(true)
      setSubmission(await classroomApi.uploadMine(assignmentId, file))
      setAssignment(await classroomApi.assignment(assignmentId))
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setUploading(false)
    }
  }

  useEffect(() => {
    let cancelled = false
    classroomApi.assignment(assignmentId)
      .then(async next => {
        if (cancelled) return
        setAssignment(next)
        try {
          setSubmission(publicStudentId
            ? await classroomApi.submission(assignmentId, publicStudentId)
            : await classroomApi.mySubmission(assignmentId))
        } catch (nextError) {
          // Not submitted yet is an ordinary state, not a failure.
          if (!cancelled) {
            setSubmission(null)
            if (publicStudentId && (nextError as Error).message !== 'Submission not found') setError((nextError as Error).message)
          }
        }
      })
      .catch(e => { if (!cancelled) setError(e.message) })
      .finally(() => { if (!cancelled) setLoaded(true) })
    return () => { cancelled = true }
  }, [assignmentId, publicStudentId])

  useEffect(() => {
    if (!submission?.contentRef) { setDocument(null); return }
    let cancelled = false
    const solutionsDocKey = assignment?.solutionsDocKey
    Promise.all([
      firstPage(submission.contentRef),
      solutionsDocKey ? firstPage(solutionsDocKey).catch(() => null) : Promise.resolve(null),
    ]).then(([mine, solution]) => {
      if (cancelled) return
      const pages = [{ ...mine.page, group: 'marked-exercise', url: mine.basePath + mine.page.file }]
      if (solution) pages.push({ ...solution.page, group: 'marked-exercise', url: solution.basePath + solution.page.file })
      setDocument(createHtmlDocumentFromPageInfo(submission.contentRef, mine.basePath, pages))
      setError('')
    }).catch(e => { if (!cancelled) setError(e.message) })
    return () => { cancelled = true }
  }, [submission, assignment])

  if (!loaded) return <main className="classroomWorkspace">Loading…</main>

  if (!submission) {
    if (publicStudentId && error) return <main className="classroomWorkspace"><p className="classroomError">{error}</p></main>
    if (publicStudentId) return <main className="classroomWorkspace">
      <header><div><h1>{assignment?.title ?? assignmentId}</h1><div>{publicStudentId} has not submitted yet</div></div></header>
      {error && <p className="classroomError">{error}</p>}
    </main>
    return <main className="classroomWorkspace">
      <header><div><h1>{assignment?.title ?? assignmentId}</h1><div>Not submitted yet</div></div></header>
      <button
        className="classroomDropTarget"
        type="button"
        disabled={uploading}
        onClick={() => fileInput.current?.click()}
        onDragOver={event => event.preventDefault()}
        onDrop={event => {
          event.preventDefault()
          void upload(event.dataTransfer.files[0])
        }}
      >
        <strong>{uploading ? 'Uploading…' : 'Drop your homework ZIP here'}</strong>
        <span>or choose a ZIP containing your QMD file and its images</span>
      </button>
      <input
        ref={fileInput}
        className="classroomFileInput"
        type="file"
        accept=".zip,application/zip"
        onChange={event => void upload(event.target.files?.[0])}
      />
      {(assignment?.solutionsLocked || assignment?.solutionsDocKey?.trim()) && <p>The official solution unlocks after your upload is recorded.</p>}
      {error && <p className="classroomError">{error}</p>}
    </main>
  }

  // Only feedback that was actually returned reaches this list — the server
  // does not send drafts to a student, so there is nothing here to filter.
  const returned = submission.feedback

  return <>
    {document && <>
      <WorkshopEffectsContext.Provider value={classroomRole === 'instructor'}>
        <ApplicationDocumentEditor
          key={submission.contentRef}
          document={document}
          studentWorkAssignment={assignment ? { ...assignment, submission } : undefined}
          roomId={`doc-${submission.contentRef}`}
          onEditorMount={setWorkEditor}
          onEditorRelease={released => setWorkEditor(current => (current === released ? null : current))}
        />
      </WorkshopEffectsContext.Provider>
      {/*
        RETURNED MARKS ARE NOT SHOWN HERE. They are shown in the book.

        `docs/classroom.md`: "Handback returns the marked exercise to the student
        in the book." The book is the solution chapter, where the student has the
        same `.tlda-marking-pair` wrapper the instructor marked against, and a
        returned marking sticky lands in their own layer there.

        This surface laid their submission out as a document of its own, so it
        had no wrapper — and these overlays carried neither `camera` nor
        `bounds`, so they had no frame at all. Coordinates that are correct
        relative to the wrapper then placed every mark out in empty canvas above
        and right of the work. Measured on the walk copy: the same shape now
        lands on the answer, at the coordinates it was stored with.

        Submitting, reading back their own submitted document and the status
        panel are this view's jobs and are untouched.
      */}
    </>}
    <aside className="markingLifecycle" aria-label={publicStudentId ? 'Public student submission' : 'Your submission'}>
      {publicStudentId && <span>Public submission: {publicStudentId}</span>}
      <span>Submitted {new Date(submission.submittedAt).toLocaleString()}</span>
      <span className="statusChip">{submissionLabel(submission.gradingStatus)}</span>
      {assignment?.solutionsLocked && <span>solutions unlock when you submit</span>}
      {returned.length > 0 && <span>{returned.length} comment{returned.length === 1 ? '' : 's'}</span>}
      {!publicStudentId && <>
        <ExportArchiveButton assignmentId={assignmentId} />
        <OwnAssignmentPdfButton assignmentId={assignmentId} contentRef={submission.contentRef} editor={workEditor} />
        <button type="button" disabled={uploading} onClick={() => fileInput.current?.click()}>
          {uploading ? 'Uploading…' : 'Replace submission ZIP'}
        </button>
        <input
          ref={fileInput}
          className="classroomFileInput"
          type="file"
          accept=".zip,application/zip"
          onChange={event => void upload(event.target.files?.[0])}
        />
      </>}
      {error && <span className="classroomError">{error}</span>}
    </aside>
  </>
}
