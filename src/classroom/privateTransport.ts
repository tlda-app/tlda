import { ACTIVE_CONFIG } from '../activeConfig'
import { readClassroomToken } from './classroomToken'

export function isPrivateTransportUrl(url: string): boolean {
  let target: URL
  try { target = new URL(url, window.location.href) } catch { return false }
  if (target.username || target.password) return false
  const bases = target.protocol === 'ws:' || target.protocol === 'wss:'
    ? [ACTIVE_CONFIG.database.ws, ACTIVE_CONFIG.store.ws]
    : target.protocol === 'http:' || target.protocol === 'https:'
      ? [ACTIVE_CONFIG.database.http, ACTIVE_CONFIG.store.http] : []
  return bases.some(base => new URL(base, window.location.href).origin === target.origin)
}

/** Cookies go only to the explicitly configured private API/store origins. */
export function privateCredentials(url: string): RequestCredentials {
  return ACTIVE_CONFIG.publicationUrl && isPrivateTransportUrl(url) ? 'include' : 'same-origin'
}

export const CLASSROOM_SESSION_READY = 'tlda-classroom-session-ready'

/** The standalone Classroom entry carries only its existing course identity. */
export function installClassroomTransport(): () => void {
  const original = window.fetch
  const classroomFetch: typeof window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (!isPrivateTransportUrl(url)) return original.call(window, input, init)
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    const credential = readClassroomToken()
    if (credential && !headers.has('x-tlda-student-token')) headers.set('x-tlda-student-token', credential)
    return original.call(window, input, { ...init, headers,
      credentials: (init?.credentials ?? (input instanceof Request ? input.credentials : undefined)) === 'omit' ? 'omit' : 'include',
    })
  }
  window.fetch = classroomFetch
  return () => { if (window.fetch === classroomFetch) window.fetch = original }
}
