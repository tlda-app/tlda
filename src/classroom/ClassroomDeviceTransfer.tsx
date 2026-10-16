import { useEffect, useMemo, useRef, useState } from 'react'
import { classroomApi, type Assignment, type ClassroomIdentity, type DeviceTransfer, type InstructorHandoff, type RegisteredStudent } from './api'
import { positronConnectUrl, readClassroomToken, rememberClassroomToken } from './classroomToken'
import { presentationRoute } from '../presentationRoute'
import { PAGES_FROM } from '../activeConfig'
import { usePublicationPageInfo } from './usePublicationPageInfo'
import { publishedSolutionForAssignment } from './assignmentMatch'
import './ClassroomWorkspace.css'

// The assignment this page is already about, when every carrier present
// names the same one. Marking opens the solution chapter itself, so the
// current assignment can arrive as the assignment parameter, as the
// chapter's document project, in the docs project path the handoff
// destination builds, or as the publication location of the assignment's
// book page. Each present carrier resolves on its own; an unknown,
// ambiguous, or conflicting carrier means no preselection at all and the
// instructor chooses explicitly rather than being handed a guess.
function currentAssignmentId(assignments: Assignment[]): string {
  const resolve = (matches: Assignment[]): string | null =>
    matches.length === 1 ? matches[0].id : null
  const carriers: (string | null)[] = []
  const params = new URLSearchParams(window.location.search)
  const byId = params.get('assignment')
  if (byId !== null) carriers.push(resolve(assignments.filter(assignment => assignment.id === byId)))
  const project = params.get('project')
  if (project !== null) carriers.push(resolve(assignments.filter(assignment => assignment.solutionsDocKey === project)))
  const route = presentationRoute(window.location.pathname, window.location.search)
  if (route?.project) carriers.push(resolve(assignments.filter(assignment => assignment.solutionsDocKey === route.project)))
  if (route?.location) carriers.push(resolve(assignments.filter(assignment => assignment.bookPageFile?.replace(/^_book\//, '') === route.location)))
  if (!carriers.length || carriers.some(carrier => carrier === null)) return ''
  const first = carriers[0]
  return first && carriers.every(carrier => carrier === first) ? first : ''
}

export function ClassroomDeviceTransferSettings() {
  const publication = usePublicationPageInfo(PAGES_FROM === 'files')
  const classroomToken = readClassroomToken()
  const courseParam = new URLSearchParams(window.location.search).get('course') || ''
  const requestGeneration = useRef(0)
  const [identity, setIdentity] = useState<ClassroomIdentity | null>(null)
  const [sentAssignments, setSentAssignments] = useState<Assignment[]>([])
  const [assignmentId, setAssignmentId] = useState('')
  const selectionRef = useRef('')
  const chooseAssignment = (id: string) => {
    selectionRef.current = id
    setAssignmentId(id)
  }
  const [transfer, setTransfer] = useState<DeviceTransfer | null>(null)
  const [handoff, setHandoff] = useState<InstructorHandoff | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  // Identity is asked for even with no URL or remembered token: an
  // instructor's browser carries the HttpOnly session cookie the first
  // handoff set, and the request helper already sends it. The server
  // resolves who that is; this control only shows the side it admits.
  // The remembered-token and course dependencies stay: when the student's
  // credential or the course being asked about changes, who this browser
  // is gets asked again, from a cleared state.
  useEffect(() => {
    let live = true
    // Re-resolution starts by clearing the previous principal and anything
    // minted for them. If the new identity request is refused, nothing of
    // the old caller's control or link survives for an unresolved caller.
    requestGeneration.current += 1
    setIdentity(null)
    setTransfer(null)
    setHandoff(null)
    setError('')
    setSentAssignments([])
    chooseAssignment('')
    classroomApi.me()
      .then(async resolved => {
        if (!live) return
        setIdentity(resolved)
        if (resolved.role !== 'instructor') return
        try {
          const status = await classroomApi.status(resolved.courseId)
          if (!live) return
          const sent = new Set<string>()
          for (const row of status.rows) {
            for (const cell of row.assignments) {
              if (cell.contentRef || cell.submittedAt) sent.add(cell.assignmentId)
            }
          }
          const choices = status.assignments.filter(assignment => sent.has(assignment.id))
          setSentAssignments(choices)
          chooseAssignment(currentAssignmentId(choices))
        } catch (nextError) {
          // A confirmed instructor whose homework list failed to load is
          // told so in the error line; an empty list means the course
          // genuinely has no homework handed in yet. The two are not the
          // same and must not render the same.
          if (live) setError((nextError as Error).message)
        }
      })
      .catch(() => {})
    return () => { live = false }
  }, [classroomToken, courseParam])

  if (!identity) return null

  if (identity.role === 'student') {
    if (!classroomToken) return null
    const create = async () => {
      if (busy) return
      try {
        setBusy(true)
        setError('')
        const returnUrl = new URL(window.location.href)
        returnUrl.searchParams.delete('classroomToken')
        setTransfer(await classroomApi.createDeviceTransfer(identity.courseId, `${returnUrl.pathname}${returnUrl.search}`))
      } catch (nextError) {
        setError((nextError as Error).message)
      } finally {
        setBusy(false)
      }
    }

    return <div className="prefs-subsection">
      <div className="prefs-subsection-title">Classroom</div>
      <div className="classroomDeviceTransferSettings">
        <button type="button" className="prefs-btn" onClick={create} disabled={busy}>
          {busy ? 'Creating…' : 'Add this class on another device'}
        </button>
        {transfer && <div className="classroomDeviceTransferResult">
          <img src={`data:image/svg+xml,${encodeURIComponent(transfer.qrSvg)}`} alt="QR code to add this class on another device" />
          <a href={transfer.transferUrl}>Open transfer link</a>
          <button type="button" className="prefs-btn" onClick={() => navigator.clipboard.writeText(transfer.transferUrl)}>Copy link</button>
          <span>Single use; expires {new Date(transfer.expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.</span>
        </div>}
        {error && <div className="classroomError">{error}</div>}
      </div>
    </div>
  }

  const createHandoff = async () => {
    if (busy || !assignmentId) return
    const mintedFor = assignmentId
    const generation = requestGeneration.current
    try {
      setBusy(true)
      setError('')
      const assignment = sentAssignments.find(candidate => candidate.id === mintedFor)
      const solution = assignment && PAGES_FROM === 'files'
        ? publishedSolutionForAssignment(publication.pages, assignment) : null
      if (PAGES_FROM === 'files' && !solution?.file) throw new Error(publication.error || (publication.loading
        ? 'The published solution metadata is still loading.' : 'No unique published solution is recorded for this homework.'))
      const minted = await classroomApi.createInstructorHandoff(identity.courseId, mintedFor, solution?.file)
      // A link minted for one principal and homework must never surface
      // under another: if identity re-resolved or the selection moved
      // while the mint was in flight, the response is discarded rather
      // than displayed under the wrong caller or label.
      if (requestGeneration.current === generation && selectionRef.current === mintedFor) setHandoff(minted)
    } catch (nextError) {
      setError((nextError as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return <div className="prefs-subsection">
    <div className="prefs-subsection-title">Classroom</div>
    <div className="classroomDeviceTransferSettings">
      <label>
        Homework to mark
        <select className="prefs-select" value={assignmentId} disabled={busy} onChange={event => { chooseAssignment(event.target.value); setHandoff(null) }}>
          <option value="">Choose homework…</option>
          {sentAssignments.map(assignment => <option key={assignment.id} value={assignment.id}>{assignment.title}</option>)}
        </select>
      </label>
      <button type="button" className="prefs-btn" onClick={createHandoff} disabled={busy || !assignmentId}>
        {busy ? 'Creating…' : 'Get a sign-in link for another device'}
      </button>
      {handoff && <div className="classroomDeviceTransferResult">
        <a href={handoff.handoffUrl}>Open sign-in link</a>
        <button type="button" className="prefs-btn" onClick={() => navigator.clipboard.writeText(handoff.handoffUrl)}>Copy link</button>
        <span>This link signs in once; expires {new Date(handoff.expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.</span>
      </div>}
      {error && <div className="classroomError">{error}</div>}
    </div>
  </div>
}

export function ClassroomDeviceTransferRedeem() {
  const params = useMemo(() => new URLSearchParams(window.location.search), [])
  const courseId = params.get('course') || ''
  const transferCode = params.get('transfer') || ''
  const started = useRef(false)
  const [registration, setRegistration] = useState<RegisteredStudent | null>(null)
  const [error, setError] = useState(() => courseId && transferCode ? '' : 'This transfer link is incomplete.')

  useEffect(() => {
    if (started.current) return
    started.current = true
    if (!courseId || !transferCode) return
    classroomApi.redeemDeviceTransfer(courseId, transferCode)
      .then(redeemed => {
        // Same reason registration remembers: this device is now the student's,
        // and a single-use transfer link cannot be replayed to get back in.
        rememberClassroomToken(courseId, redeemed.enrollmentToken)
        setRegistration(redeemed)
      })
      .catch(nextError => setError((nextError as Error).message))
  }, [courseId, transferCode])

  const continueUrl = useMemo(() => {
    if (!registration) return ''
    const landing = params.get('landing')
    const candidate = landing?.startsWith('/') ? new URL(landing, window.location.origin) : null
    const validLanding = candidate?.origin === window.location.origin
      && candidate.pathname === '/'
      && candidate.searchParams.get('workspace') === 'classroom-work'
      && !!candidate.searchParams.get('assignment')
    const next = validLanding && candidate ? candidate : new URL(window.location.href)
    next.searchParams.delete('workspace')
    next.searchParams.delete('transfer')
    next.searchParams.delete('landing')
    if (validLanding) next.searchParams.set('workspace', 'classroom-work')
    next.searchParams.set('course', courseId)
    next.searchParams.set('classroomToken', registration.enrollmentToken)
    return next.toString()
  }, [courseId, params, registration])

  return <main className="classroomWorkspace classroomRegistration classroomDeviceTransferRedeem">
    <header><div><h1>Add {courseId || 'this class'} to this device</h1></div></header>
    {!registration && !error && <section className="classroomTokenResult"><p>Adding this class…</p></section>}
    {registration && <section className="classroomTokenResult">
      <h2>Class added</h2>
      <p>This device now opens the same classroom work as your other device.</p>
      {/*
        The other half of being set up, and the half that used to be reachable
        only from the registration screen. A student who is here because Positron
        asked them for a token has no way to answer that question and no way back
        to the page that would have answered it for them; this is that page.
      */}
      <a className="classroomContinueLink" href={positronConnectUrl(registration.enrollmentToken)}>Connect Positron</a>
      <a className="classroomContinueLink" href={continueUrl}>Continue to class</a>
    </section>}
    {error && <section className="classroomTokenResult">
      <h2>Could not add this class</h2>
      <p className="classroomError">{error}</p>
      <p>Create a new link from Account on a device where the class already works, or ask your instructor for another link.</p>
    </section>}
  </main>
}
