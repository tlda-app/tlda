import { useEffect, useRef, useState, type ReactNode } from 'react'
import { ACTIVE_CONFIG, DATABASE_HTTP } from '../activeConfig'
import { CLASSROOM_SESSION_READY } from './privateTransport'
import { classroomCourseId, readClassroomToken } from './classroomToken'

/** The direct backend frame owns the browser gesture and Storage Access. */
export function ClassroomReaderConnection({ children }: { children: ReactNode }) {
  const frame = useRef<HTMLIFrameElement>(null)
  const [connected, setConnected] = useState(false)
  const params = new URLSearchParams(window.location.search)
  const course = classroomCourseId()
  const instructorContext = params.get('classroomLogin') === 'instructor'
    || ['classroom-gradebook', 'classroom-problems'].includes(params.get('workspace') || '')
  const enabled = ACTIVE_CONFIG.pages === 'files' && !!ACTIVE_CONFIG.publicationUrl
    && instructorContext && !readClassroomToken()
    && new URL(DATABASE_HTTP, window.location.href).origin !== window.location.origin
  const backendOrigin = new URL(DATABASE_HTTP, window.location.href).origin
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
