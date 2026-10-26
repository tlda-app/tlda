import { useContext, useEffect, useMemo, useState } from 'react'
import { ProjectContext } from '../PanelContext'
import { TocTab } from '../panels/TocTab'
import { PAGES_FROM, STORE_HTTP } from '../activeConfig'
import { FILES_BASE } from '../pageSource'
import { classroomApi, type Assignment } from './api'
import { isClassroomSurface } from './classroomSurface'
import { returnedHomeworkHref } from './returnedHomeworkLink'
import { publishedSolutionForAssignment } from './assignmentMatch'
import { usePublicationPageInfo } from './usePublicationPageInfo'
import { CLASSROOM_SESSION_READY } from './privateTransport'

type HomeworkEntry = { assignmentId: string; returned: boolean; returnedHref: string | null }
const EMPTY_HOMEWORK: ReadonlyMap<string, HomeworkEntry> = new Map<string, HomeworkEntry>()

export function ClassroomTocTab({ query = '', studentWorkAssignment }: { query?: string; studentWorkAssignment?: Assignment }) {
  const doc = useContext(ProjectContext)
  // Which book pages are homework. Setup records the rendered page path on its
  // assignment, so a flat Quarto book can join a TOC chapter to the student's
  // own submission without inferring either from a project name.
  const [homeworkPages, setHomeworkPages] = useState<ReadonlyMap<string, HomeworkEntry>>(EMPTY_HOMEWORK)
  const [homeworkHandout, setHomeworkHandout] = useState<{ project: string; entry: HomeworkEntry } | null>(null)
  const tocProjectName = doc?.projectName
  const publicationEnabled = !studentWorkAssignment && PAGES_FROM === 'files' && isClassroomSurface()
  const publication = usePublicationPageInfo(publicationEnabled)
  const publicationFiles = useMemo(() => publication.pages?.map(page => page.file ?? '') ?? [], [publication.pages])
  const unavailableReturnedLink = publication.loading ? 'Loading returned homework link…'
    : publication.error || 'No unique published solution is recorded for this returned homework.'
  useEffect(() => {
    // Deliberately NOT gated on `book`. It was, and that made the homework mark
    // reachable only inside the book scaffold — which is the dead one. The
    // course is an ordinary multi-page project, so gating on a book meant the
    // rows a reader actually sees were never even looked up. The real gate is
    // the classroom credential below: no `?course=`, no fetch, unchanged.
    const courseId = new URLSearchParams(window.location.search).get('course')
    if (!courseId || studentWorkAssignment) return
    let cancelled = false
    const refresh = () => { void classroomApi.assignments(courseId)
      .then(({ assignments }) => {
        if (cancelled) return
        // The entry, not just membership: a row whose homework has come back
        // is a link the student can follow, and that needs the assignment it
        // belongs to as well as the fact that it was returned.
        const pages = new Map<string, HomeworkEntry>()
        let handout: { project: string; entry: HomeworkEntry } | null = null
        for (const assignment of assignments) {
          const entry: HomeworkEntry = {
            assignmentId: assignment.id,
            returned: assignment.submission?.gradingStatus === 'returned',
            returnedHref: returnedHomeworkHref(window.location.href, assignment, courseId, publicationEnabled ? FILES_BASE : undefined, publication.pages),
          }
          if (assignment.bookPageFile) pages.set(assignment.bookPageFile, entry)
          const published = publishedSolutionForAssignment(publication.pages, assignment)
          if (published?.file) pages.set(published.file, entry)
          // A registered standalone handout is its own project; bookPageFile
          // names the solutions page, not the handout's rendered filename.
          if (tocProjectName && assignment.handoutDocKey === tocProjectName) {
            handout = { project: tocProjectName, entry }
          }
        }
        setHomeworkPages(pages)
        setHomeworkHandout(handout)
      })
      // 401 for a reader with no classroom credential, which is most readers.
      // The book stays a book; the rows simply carry no homework mark.
      .catch(() => {
        if (!cancelled) {
          setHomeworkPages(EMPTY_HOMEWORK)
          setHomeworkHandout(null)
        }
      })
    }
    refresh()
    window.addEventListener(CLASSROOM_SESSION_READY, refresh)
    return () => { cancelled = true; window.removeEventListener(CLASSROOM_SESSION_READY, refresh) }
  }, [tocProjectName, publicationEnabled, publication.pages, studentWorkAssignment])

  // StudentWork explicitly loads store documents, even in a files-mode shell.
  // Its returned marks belong to the assignment's solution page in that store,
  // not to a publication manifest guessed from the shell's root.
  // A public student selection is somebody else's submission. The solution
  // route resolves the viewer's own layer, so it is not a return destination
  // for that selection (and must not imply access to their private marks).
  const publicStudentId = new URLSearchParams(window.location.search).get('student') || ''
  const ownReturnedWork = !publicStudentId && studentWorkAssignment?.submission?.gradingStatus === 'returned'
  const returnedPath = ownReturnedWork && studentWorkAssignment
    ? returnedHomeworkHref(window.location.href, studentWorkAssignment, studentWorkAssignment.courseId)
    : null
  // The file frontend keeps its shell; only the private document reads use the store.
  const returnedBase = PAGES_FROM === 'files' ? window.location.origin : STORE_HTTP || window.location.origin
  const returnedLink = returnedPath ? new URL(returnedPath, returnedBase).href : null

  return <>
    {ownReturnedWork && (returnedLink
      ? <a href={returnedLink} aria-label="Open your returned homework">Open your returned homework</a>
      : <div role="status">No solution page is recorded for your returned homework.</div>)}
    {publication.loading && <div role="status">Loading returned homework links…</div>}
    {publication.error && <div role="alert">{publication.error} <button type="button" onClick={publication.retry}>Retry loading homework links</button></div>}
    <TocTab query={query} singlePageOutline={!!studentWorkAssignment || isClassroomSurface()} pageFilesOverride={publicationEnabled ? publicationFiles : undefined} rowAddition={(key, row) => {
      // Only this explicitly bound handout's chapter rows use the project join.
      // A delayed result cannot decorate a different mounted document.
      const handoutHomework = row && !row.targetFile && row.level === 'chapter'
        && homeworkHandout && homeworkHandout.project === tocProjectName ? homeworkHandout.entry : undefined
      const homework = (key ? homeworkPages.get(key) : undefined) ?? handoutHomework
      if (!homework) return null
      return homework.returned && !(publicationEnabled && !homework.returnedHref) ? <a
        className="toc-item-type toc-item-type--homework"
        href={homework.returnedHref ?? `?workspace=classroom-work&assignment=${encodeURIComponent(homework.assignmentId)}`}
        title="Open your returned homework"
        aria-label="Open your returned homework"
      >HW</a> : <span
        className="toc-item-type toc-item-type--homework"
        title={homework.returned && publicationEnabled ? unavailableReturnedLink : 'Homework'}
        aria-label="Homework"
      >HW{homework.returned && publicationEnabled ? publication.loading ? ' — loading returned link…' : ' — returned link unavailable' : ''}</span>
    }} />
  </>
}
