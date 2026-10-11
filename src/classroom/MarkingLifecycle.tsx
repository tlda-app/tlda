import { useEffect, useState } from 'react'
import { classroomApi, type Submission } from './api'
import './ClassroomWorkspace.css'

/**
 * The marking bar: back to the submissions, and where the student the link
 * named stands. Return is on each marking sticky now, which names its own
 * student, so the bar does not have to work out whose marks to send.
 */
export function MarkingLifecycle() {
  const params = new URLSearchParams(window.location.search)
  const courseId = params.get('markingCourse')
  const assignmentId = params.get('markingAssignment')
  const studentId = params.get('markingStudent')
  const [submission, setSubmission] = useState<Submission | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!assignmentId || !studentId) return
    setSubmission(null)
    setError('')
    classroomApi.submission(assignmentId, studentId).then(setSubmission).catch(error => setError(error.message))
  }, [assignmentId, studentId])

  if (!courseId || !assignmentId || !studentId) return null
  const backParams = new URLSearchParams(window.location.search)
  for (const key of ['project', 'compareDoc', 'markingCourse', 'markingAssignment', 'markingStudent']) backParams.delete(key)
  backParams.set('workspace', 'classroom-gradebook')
  backParams.set('course', courseId)
  const back = `?${backParams}`

  return <aside className="markingLifecycle" aria-label="Marked exercise lifecycle">
    <a href={back}>← Submissions</a>
    <span>{studentId}</span>
    {submission && <span className="statusChip">{submission.gradingStatus}</span>}
    {error && <span className="classroomError">{error}</span>}
  </aside>
}
