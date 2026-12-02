/* eslint-disable react-hooks/set-state-in-effect -- A changed external submission cancels the old preparation and clears its marking pair before the admitted frame replies. Preserve that boundary until preparation is represented by an external subscription; retaining the old pair during a new request would mark the wrong submission. */
import { useEffect, useMemo, useRef, useState } from 'react'
import { createShapeId, type Editor, type TLShapeId, type TLShapePartial } from 'tldraw'
import { STORE_HTTP } from '../activeConfig'
import { appendToken } from '../authToken'
import { describeHtmlIframeLayout, htmlIframeElements, whenHtmlIframeLoaded } from '../htmlIframeRegistry'
import { createHtmlFrameController } from '../htmlFrameUpdate'
import { classroomApi, type Assignment, type CourseStatus, type ProblemsView, type Submission } from './api'
import { MarkingSticky } from './MarkingSticky'
import type { ActiveMarkingPair } from './useSolutionChapterMarking'
import type { MarkingNavigation } from './solutionMarking'
import { enableMarkingSelection, showMarkingStudent, hasWrappedMarking } from './markingSelection'
import { saveSticky } from '../sticky/stickySession'
import { exercisePageIdentity, prepareExercise, type PreparedExercise } from './prepareExercise'
import type { ClassroomPage } from './ClassroomApp'
import { preparePublishedExercise } from './preparePublishedExercise'
import { FILES_BASE } from '../pageSource'

const FRAME_LOAD_TIMEOUT_MS = 30000
const pageUrl = (page: ClassroomPage) => `${STORE_HTTP}/docs/${encodeURIComponent(page.documentKey)}/${page.file.split('/').map(encodeURIComponent).join('/')}`

/** Use the real submitted page and its existing bridge, never authored HTML. */
async function withSubmissionFrame<T>(page: ClassroomPage, signal: AbortSignal, read: (frame: HTMLIFrameElement) => Promise<T>): Promise<T> {
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;left:-100000px;top:0;width:800px;height:10000px;visibility:hidden'
  document.body.appendChild(host)
  const controller: { current: ReturnType<typeof createHtmlFrameController> | null } = { current: null }
  let timeout: ReturnType<typeof setTimeout> | undefined
  let cancel = () => {}
  try {
    const frame = await new Promise<HTMLIFrameElement>((resolve, reject) => {
      cancel = () => reject(new Error('Submitted answer preparation was cancelled.'))
      signal.addEventListener('abort', cancel, { once: true })
      timeout = setTimeout(() => reject(new Error('The submitted answer page did not finish loading.')), 30000)
      controller.current = createHtmlFrameController(host, { onCommit: resolve, onError: (_url, error) => reject(new Error(error)), isFailed: () => false })
      if (signal.aborted) cancel()
      else void controller.current.setUrl(appendToken(pageUrl(page)))
    })
    return await read(frame)
  } finally { clearTimeout(timeout); signal.removeEventListener('abort', cancel); controller.current?.dispose(); host.remove() }
}

/** The existing frame-to-canvas conversion, using geometry supplied by that frame. */
function place(frame: HTMLIFrameElement, rect: PreparedExercise['rect'], editor: Editor) {
  const box = frame.getBoundingClientRect()
  if (!frame.offsetWidth || !box.width) throw new Error('The marking page has no measurable frame.')
  const scale = box.width / frame.offsetWidth
  const top = editor.screenToPage({ x: box.left + (frame.clientLeft + rect.x) * scale, y: box.top + (frame.clientTop + rect.y) * scale })
  return { x: top.x, y: top.y, pagePerCss: scale / editor.getZoomLevel() }
}

export function ClassroomMarking({ editor, pageShapeId, page, assignment, submission, status, onStudent, onOpenSolution }: {
  editor: Editor; pageShapeId: TLShapeId; page: ClassroomPage; assignment: Assignment; submission: Submission | null; status: CourseStatus;
  onStudent: (student: string) => void; onOpenSolution: () => Promise<void>;
}) {
  const [problems, setProblems] = useState<ProblemsView | null>(null)
  const [problemId, setProblemId] = useState(new URLSearchParams(window.location.search).get('problem') || '')
  const [pair, setPair] = useState<ActiveMarkingPair | null>(null)
  const [error, setError] = useState('')
  const [attempt, retry] = useState(0)
  const switching = useRef(false)
  const rows = useMemo(() => status.rows.filter(row => row.assignments.some(cell => cell.assignmentId === assignment.id && cell.contentRef)), [status, assignment.id])
  const student = submission?.studentId || rows[0]?.id || ''
  useEffect(() => {
    let cancelled = false
    enableMarkingSelection(true)
    void classroomApi.problems(assignment.id).then(view => {
      if (!cancelled) { setProblems(view); setProblemId(value => value || view.problems[0]?.problemId || '') }
    }).catch(failure => { if (!cancelled) setError(failure.message) })
    return () => { cancelled = true; enableMarkingSelection(false) }
  }, [assignment.id])
  const navigation = useMemo<MarkingNavigation>(() => {
    const select = async (id: string | null, saved = false) => {
      if (!id) { if (await saveSticky()) setPair(null); return }
      if (switching.current) return
      switching.current = true
      try {
        if (!saved && !await saveSticky()) return
        onStudent(id)
      } finally { switching.current = false }
    }
    return {
      position: () => ({ index: Math.max(0, rows.findIndex(row => row.id === student)), total: rows.length }),
      select,
      step: async delta => { const next = rows[rows.findIndex(row => row.id === student) + delta]; if (next) await select(next.id) },
      saveAndNext: async (id, save) => {
        if (id !== submission?.studentId || !await save()) return
        const next = rows[rows.findIndex(row => row.id === id) + 1]
        if (next) await select(next.id, true)
      },
      openList: async host => {
        const list = document.createElement('div'); list.className = 'tlda-marking-pick-list'
        for (const row of status.rows) {
          const button = document.createElement('button'); button.type = 'button'; button.textContent = row.displayName
          button.disabled = !rows.some(submitted => submitted.id === row.id)
          button.setAttribute('aria-selected', String(row.id === student))
          button.onclick = () => { void select(row.id).catch(failure => setError(failure.message)) }
          list.appendChild(button)
        }
        host.replaceChildren(list)
      },
      // The independent frontend has no callout pencil to rehost.
      rehostControl: host => ({ anchor: host, restore: () => {} }),
    }
  }, [rows, student, submission?.studentId, status, onStudent])
  useEffect(() => { if (!submission && student) onStudent(student) }, [student, submission, onStudent])
  useEffect(() => {
    if (!submission || !problemId) return
    const exerciseId = problemId.replace(/^ans-/, '')
    showMarkingStudent(problemId, submission.studentId)
    const url = new URL(window.location.href); url.searchParams.set('problem', problemId); history.replaceState(null, '', url)
    setPair(null); setError('')
    if (hasWrappedMarking(problemId, submission.studentId)) {
      setPair({ exerciseId, studentId: submission.studentId, displayName: rows.find(row => row.id === submission.studentId)?.displayName || 'Student',
        assignmentId: assignment.id, contentRef: submission.contentRef, solutionsDocKey: page.documentKey, answerMarkup: '', navigation })
      return
    }
    if (!submission.pagePath) { setError('This hand-in has no recorded rendered page.'); return }
    const abort = new AbortController()
    const wait = whenHtmlIframeLoaded(pageShapeId, '')
    // A page that never reports loading is a failure to show, not a wait.
    let frameTimer: ReturnType<typeof setTimeout> | undefined
    const frameLoaded = new Promise<boolean | 'timeout'>(resolve => {
      void wait.loaded.then(resolve)
      frameTimer = setTimeout(() => resolve('timeout'), FRAME_LOAD_TIMEOUT_MS)
    })
    const prepare = async () => {
      const loaded = htmlIframeElements.has(pageShapeId) || await frameLoaded
      if (loaded === 'timeout') {
        throw new Error(`The marking page ${page.file} did not report loading within ${FRAME_LOAD_TIMEOUT_MS / 1000} s; observed then: ${describeHtmlIframeLayout(htmlIframeElements.get(pageShapeId))}.`)
      }
      const frame = htmlIframeElements.get(pageShapeId)
      if (!frame) throw new Error('The marking page is not loaded.')
      const solutionPage = page.documentKey === assignment.solutionsDocKey
      const selected = page.sourceUrl && solutionPage
        ? await preparePublishedExercise(frame, page.sourceUrl, new URL(FILES_BASE, window.location.href).href, exerciseId, abort.signal)
        : await prepareExercise(frame, await exercisePageIdentity(pageUrl(page), abort.signal), solutionPage ? exerciseId : problemId, abort.signal)
      const positioned = place(frame, selected.rect, editor)
      // Bring the selected problem's answer into view: a long hand-in opens at
      // its top, and the answer being marked can be thousands of pixels down.
      // The same placement the reader uses for a heading (35% from the top).
      if (!abort.signal.aborted) editor.centerOnPoint({ x: positioned.x + selected.snapshot.cssW * positioned.pagePerCss / 2,
        y: positioned.y + editor.getViewportPageBounds().h * 0.35 }, { animation: { duration: 200 } })
      const answerPage = { documentKey: submission.contentRef, file: submission.pagePath! }
      const answer = solutionPage ? await withSubmissionFrame(answerPage, abort.signal, async answerFrame => {
        const answerIdentity = await exercisePageIdentity(pageUrl(answerPage), abort.signal)
        return prepareExercise(answerFrame, answerIdentity, problemId, abort.signal)
      }) : selected
      const displayName = rows.find(row => row.id === submission.studentId)?.displayName || 'Student'
      const seed = (value: PreparedExercise, x: number, label: string): TLShapePartial => ({ id: createShapeId(), type: 'html-snapshot',
        x, y: positioned.y, props: { w: value.snapshot.cssW * positioned.pagePerCss, h: value.snapshot.cssH * positioned.pagePerCss,
          ...value.snapshot, label } } as unknown as TLShapePartial)
      const preparedSeed = solutionPage
        ? [seed(selected, positioned.x, `Solution ${exerciseId}`), seed(answer, positioned.x + (selected.snapshot.cssW + 24) * positioned.pagePerCss, displayName)]
        : [seed(answer, positioned.x, displayName)]
      // HtmlSnapshot stores the carried markup and bounds, not capture diagnostics.
      for (const shape of preparedSeed) { const props = shape.props as { linked?: unknown; answerIds?: unknown }; delete props.linked; delete props.answerIds }
      if (!abort.signal.aborted) setPair({ exerciseId, studentId: submission.studentId, displayName, contentRef: submission.contentRef,
        assignmentId: assignment.id, solutionsDocKey: page.documentKey, answerMarkup: '', navigation, preparedSeed })
    }
    void prepare().catch(failure => { if (!abort.signal.aborted) setError(failure.message) })
    return () => { abort.abort(); clearTimeout(frameTimer); wait.dispose() }
  }, [submission, problemId, page, assignment.id, assignment.solutionsDocKey, editor, pageShapeId, navigation, rows, attempt])
  return <>
    <div className="classroom-problem-control"><label>Problem <select aria-label="Problem" value={problemId} onChange={event => {
      const next = event.target.value; void saveSticky().then(saved => { if (saved) setProblemId(next) })
    }}>{problems?.problems.map(problem => <option key={problem.problemId} value={problem.problemId}>{problem.problemId.replace(/^ans-/, '')}</option>)}</select></label>
      {submission && assignment.solutionsDocKey && assignment.bookPageFile && page.documentKey !== assignment.solutionsDocKey
        && <button type="button" onClick={() => void onOpenSolution().catch(failure => setError(failure.message))}>Open solution</button>}
      {error && <span role="alert">{error}<button type="button" onClick={() => retry(value => value + 1)}>Retry answer</button></span>}
    </div>
    <MarkingSticky classroom editor={editor} pairs={pair ? [pair] : []} context={problemId ? { exerciseId: problemId.replace(/^ans-/, ''), navigation } : null} />
  </>
}
