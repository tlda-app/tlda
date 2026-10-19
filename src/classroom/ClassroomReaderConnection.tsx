import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ACTIVE_CONFIG, DATABASE_HTTP } from '../activeConfig'
import { CLASSROOM_SESSION_READY, privateCredentials } from './privateTransport'
import { classroomCourseId, forgetClassroomToken, readClassroomToken } from './classroomToken'

/** The direct backend frame owns the browser gesture and Storage Access. */
export function ClassroomReaderConnection({ children }: { children: ReactNode }) {
  const frame = useRef<HTMLIFrameElement>(null)
  const [connected, setConnected] = useState(false)
  const [, refreshCredential] = useState(0)
  const params = new URLSearchParams(window.location.search)
  const course = classroomCourseId()
  const instructorContext = params.get('classroomLogin') === 'instructor'
    || ['classroom-gradebook', 'classroom-problems'].includes(params.get('workspace') || '')
  const readerContext = ACTIVE_CONFIG.pages === 'files' && !!ACTIVE_CONFIG.publicationUrl
    && instructorContext
    && new URL(DATABASE_HTTP, window.location.href).origin !== window.location.origin
  const classroomToken = readClassroomToken(course)
  const explicitToken = params.get('classroomToken')
  const enabled = readerContext && !classroomToken
  const backendOrigin = new URL(DATABASE_HTTP, window.location.href).origin
  useEffect(() => {
    if (!readerContext || !classroomToken || explicitToken) return
    let cancelled = false
    const url = new URL('/api/classroom/me', DATABASE_HTTP)
    url.searchParams.set('course', course)
    void fetch(url.href, {
      credentials: privateCredentials(url.href),
      headers: { 'x-tlda-student-token': classroomToken },
    }).then(response => {
      // A rejected remembered credential must not suppress the existing cookie
      // connection. A late refusal cannot discard a newer identity or URL token.
      if (cancelled || response.status !== 401 || classroomCourseId() !== course
        || new URLSearchParams(window.location.search).get('classroomToken')
        || readClassroomToken(course) !== classroomToken) return
      forgetClassroomToken(course)
      setConnected(false)
      refreshCredential(value => value + 1)
    }).catch(() => {
      // Connectivity/storage failure does not invalidate an identity. The
      // workspace's ordinary request still reports its failure to the reader.
      console.warn('Classroom identity check failed; the remembered credential was preserved.')
    })
    return () => { cancelled = true }
  }, [classroomToken, course, explicitToken, readerContext])
  useEffect(() => {
    if (!enabled) return
    const ready = (event: MessageEvent) => {
      if (event.origin !== backendOrigin || event.source !== frame.current?.contentWindow
        || event.data?.type !== 'tlda-classroom-storage-ready' || event.data.course !== course) return
      setConnected(true)
      window.dispatchEvent(new Event(CLASSROOM_SESSION_READY))
    }
    window.addEventListener('message', ready)
    return () => window.removeEventListener('message', ready)
  }, [backendOrigin, course, enabled])
  if (!enabled) return <>{children}</>
  const url = new URL('/api/classroom/identity-frame', DATABASE_HTTP)
  url.searchParams.set('parentOrigin', window.location.origin)
  url.searchParams.set('course', course)
  return <>
    <iframe ref={frame} title="Connect grading" src={url.href} allow="storage-access"
      style={{ position: 'fixed', zIndex: 10000, right: 8, top: 8, width: 300, height: connected ? 0 : 110, border: 0 }} />
    {children}
  </>
}
