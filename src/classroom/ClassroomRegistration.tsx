import { useEffect, useState } from 'react'
import { classroomApi, type RegisteredStudent } from './api'
import { classroomCourseId, positronConnectUrl, readClassroomToken, rememberClassroomToken } from './classroomToken'
import { ACTIVE_CONFIG } from '../activeConfig'
import { classroomRegistrationHref } from './classroomRegistrationLink'
import './ClassroomWorkspace.css'

/** The class itself: the registration workspace dropped, the token carried. */
function classUrl(project: string, enrollmentToken: string): string {
  return classroomRegistrationHref(window.location.href, project, enrollmentToken, ACTIVE_CONFIG.classroomCourseUrl)
}

export function ClassroomRegistration() {
  const params = new URLSearchParams(window.location.search)
  const courseId = classroomCourseId()
  const project = params.get('project')
  const [preferredName, setPreferredName] = useState('')
  const [pronouns, setPronouns] = useState('')
  const [universityLogin, setUniversityLogin] = useState('')
  const [registration, setRegistration] = useState<RegisteredStudent | null>(null)
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)

  // Somebody who registered already is not a somebody to register again. The
  // class link is shared, so this is the same URL for everyone: a student
  // opening it a second time went to a form that answered "that university
  // login is already registered" and stopped there. Their token is remembered
  // now, so the link means "go to class" from the second visit onward.
  const remembered = readClassroomToken(courseId)
  const returning = Boolean(remembered && project && !registration)
  useEffect(() => {
    if (!returning || !project || !remembered) return
    window.location.replace(classUrl(project, remembered))
  }, [returning, project, remembered])

  // Arriving from a page's Register link, the way back is that page: the same
  // address without the registration workspace. The browser now holds the
  // credential, so the page opens signed in.
  const pageUrl = (() => {
    if (!params.get('location')) return null
    const url = new URL(window.location.href)
    url.searchParams.delete('workspace')
    return url.href
  })()
  const continueUrl = registration ? (project ? classUrl(project, registration.enrollmentToken) : pageUrl) : null

  const register = async (event: React.FormEvent) => {
    event.preventDefault()
    if (submitting) return
    try {
      setSubmitting(true)
      setError('')
      const registered = await classroomApi.register(courseId, { preferredName: preferredName.trim(), pronouns: pronouns.trim(), universityLogin: universityLogin.trim() })
      // Remembered before it is shown, so a student who closes the tab on the
      // token screen is still enrolled on this browser rather than locked out
      // of a value the server will not print again.
      rememberClassroomToken(courseId, registered.enrollmentToken)
      setRegistration(registered)
    } catch (nextError) {
      setError((nextError as Error).message)
    } finally {
      setSubmitting(false)
    }
  }

  if (returning) return <main className="classroomWorkspace classroomRegistration">
    <header><div><h1>Register for {courseId}</h1></div></header>
    <section className="classroomTokenResult"><p>Taking you to class…</p></section>
  </main>

  return <main className="classroomWorkspace classroomRegistration">
    <header><div><h1>Register for {courseId}</h1><div>Enter the preferred name and university login you use for class.</div></div></header>
    {!registration ? <form onSubmit={register}>
      <label>Preferred name<input required value={preferredName} onChange={event => setPreferredName(event.target.value)} autoComplete="name" /></label>
      <label>Pronouns <span>(optional)</span><input value={pronouns} onChange={event => setPronouns(event.target.value)} /></label>
      <label>University login<input required value={universityLogin} onChange={event => setUniversityLogin(event.target.value)} autoCapitalize="none" autoCorrect="off" /></label>
      <button type="submit" disabled={submitting}>{submitting ? 'Registering…' : 'Register'}</button>
      {error && <p className="classroomError">{error}</p>}
    </form> : <section className="classroomTokenResult">
      <h2>Registration complete</h2>
      <p>This browser will remember you. The class link takes you straight in from now on.</p>
      <a className="classroomContinueLink" href={positronConnectUrl(registration.enrollmentToken)}>Connect Positron</a>
      {continueUrl && <a className="classroomContinueLink" href={continueUrl}>{project ? 'Continue to class' : 'Back to the page'}</a>}
    </section>}
  </main>
}
