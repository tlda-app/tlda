import { useEffect, useState } from 'react'
import { classroomApi, type Submission } from './api'
import { useLayers } from './layersContext'
import { markingPickerLayerId } from './markingInkFrame'
import type { ActiveMarkingPair } from './MarkingInkOverlay'
import './ClassroomWorkspace.css'

/**
 * Which pair the bar is about: the one he is marking, not the one he arrived on.
 *
 * The bar used to read its student from `markingStudent` — the gradebook cell
 * the link named. The picker never touches the URL, so after picking Maanu the
 * bar still read Edward: ink landed on Maanu, Return hit Edward. Observed on
 * his course with thirteen pairs open.
 *
 * The binding is the write target, resolved to its pair. Registering a pair
 * takes the target to it, so the target tracks every pick; the Layers dropdown
 * moves it when he goes back to a layer he left; closing a pair falls it back
 * to `common`. It is the same thing the glass follows, which is the whole
 * point: Return must name the pair the ink went to.
 *
 * This is deliberately NOT the most recent pair. On arrival the gradebook link
 * opens one student on every solution, so "most recent" is install order while
 * he roams all thirteen through the dropdown — a bar bound to it would be
 * right about one arbitrary callout and silently wrong about the twelve he is
 * actually moving through.
 *
 * With no pair on the target — nothing picked, or the target is a book layer —
 * the bar shows the URL student and offers no Return. There are no marks to
 * return anywhere, and the per-pair buttons set the precedent: Return exists
 * only where a draft holds shapes. The old fallback called `returnFeedback`,
 * which marks a submission returned while copying no marks at all; no surface
 * authors written feedback, so that call served no live flow and only this
 * footgun.
 */
function focusedPair(pairs: ActiveMarkingPair[] | undefined, target: string | null): ActiveMarkingPair | null {
  if (!pairs || !target) return null
  return pairs.find(pair => markingPickerLayerId(pair.contentRef, pair.exerciseId) === target) ?? null
}

export function MarkingLifecycle({ pairs }: { pairs?: ActiveMarkingPair[] }) {
  const params = new URLSearchParams(window.location.search)
  const courseId = params.get('markingCourse')
  const assignmentId = params.get('markingAssignment')
  const studentId = params.get('markingStudent')
  const layersValue = useLayers()
  const focus = focusedPair(pairs, layersValue?.state.target ?? null)
  const shownStudentId = focus?.studentId ?? studentId
  const shownAssignmentId = focus?.assignmentId ?? assignmentId
  const [submission, setSubmission] = useState<Submission | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!shownAssignmentId || !shownStudentId) return
    setSubmission(null)
    // A Return report belongs to the pair it was about. Without this, returning
    // Ada and then moving to Bo leaves "Returned nothing" on Bo's bar — the
    // same misattribution this binding exists to stop.
    setError('')
    classroomApi.submission(shownAssignmentId, shownStudentId).then(setSubmission).catch(error => setError(error.message))
  }, [shownAssignmentId, shownStudentId])

  if (!courseId || !assignmentId || !studentId) return null
  const backParams = new URLSearchParams(window.location.search)
  for (const key of ['project', 'compareDoc', 'markingCourse', 'markingAssignment', 'markingStudent']) backParams.delete(key)
  backParams.set('workspace', 'classroom-gradebook')
  backParams.set('course', courseId)
  const back = `?${backParams}`
  const returnMarkedExercise = async () => {
    if (!focus) return
    try {
      setError('')
      // The pair's marks, not the submission's feedback: `returnFeedback`
      // flips the status while copying nothing, which is the defect this bar
      // had — the right operation names the exercise the ink went to.
      const returned = await classroomApi.returnMarkedProblem(focus.assignmentId, focus.studentId, `ans-${focus.exerciseId}`)
      setSubmission(returned)
      // The server's count of what it copied, not an assumption. Returning
      // with an empty draft still flips the status — that is the route's
      // doing, and the chip below shows it — so the nothing-delivered case
      // has to read as what it is rather than as a green count.
      if (!returned.returnedMarks && !returned.returnedLayerId) {
        setError('Returned nothing — the student received no marks')
      }
    } catch (error) {
      setError((error as Error).message)
    }
  }

  return <aside className="markingLifecycle" aria-label="Marked exercise lifecycle">
    <a href={back}>← Submissions</a>
    <span>{shownStudentId}</span>
    {focus && <span className="statusChip">{focus.exerciseId.replace(/^exr-/, '')}</span>}
    {submission && <span className="statusChip">{submission.gradingStatus}</span>}
    {focus && submission?.gradingStatus !== 'returned' && <button onClick={returnMarkedExercise} disabled={!submission}>Return marked exercise</button>}
    {error && <span className="classroomError">{error}</span>}
  </aside>
}
