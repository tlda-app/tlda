/**
 * Auth token management for the viewer SPA.
 *
 * Token comes from the URL query param `?token=xxx`.
 * Call initToken() early in App.tsx before any fetches.
 *
 * Patches window.fetch to automatically inject Authorization headers
 * on same-origin requests, so no other viewer code needs changes.
 */

import { ACTIVE_CONFIG, DATABASE_HTTP, STORE_HTTP } from './activeConfig.ts'
import { readClassroomToken } from './classroom/classroomToken'
import { isPrivateTransportUrl, privateCredentials } from './classroom/privateTransport'
import { rewriteRelayFetchUrl } from './relayConfig'

let _token: string | null = null

export function initToken() {
  const params = new URLSearchParams(window.location.search)
  _token = params.get('token')

  // Persist token in localStorage so Safari doesn't depend on cookies
  if (_token) {
    try { localStorage.setItem('tlda_token', _token) } catch { /* Storage may be unavailable. */ }
  } else {
    try { _token = localStorage.getItem('tlda_token') } catch { /* Storage may be unavailable. */ }
  }

  // WHO THE READER IS, on every request rather than on the few that remembered.
  //
  // This used to install only when `?token=` was present, and to attach only
  // that token. So the app announced the operator credential everywhere and the
  // reader's own classroom identity almost nowhere -- it sat in localStorage
  // while request after request went out as nobody. A student still worked,
  // because a cookie rides along unasked; an instructor did not, because theirs
  // does not. That is why a chapter opened for a student and 403'd for the
  // instructor of its own course.
  //
  // Installed unconditionally now, and the classroom token is read PER REQUEST
  // rather than captured here: a reader can register, or be handed an identity,
  // after this runs, and a value captured at init would be null for the rest of
  // the session.
  //
  // This is not a new precedence. `src/classroom/api.ts` already sends the
  // stored classroom token as this header, so the app has always preferred it
  // over the cookie on the calls that bothered to send it. What changes is that
  // the rest of the app now says the same thing those calls were already saying.
  const originalFetch = window.fetch
  window.fetch = function (input: RequestInfo | URL, init?: RequestInit) {
    // Inject auth for same-origin AND the active config's database/store servers.
    let targetInput: RequestInfo | URL = input
    let url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
    const rewritten = rewriteRelayFetchUrl(url, {
      allowServerParam: ACTIVE_CONFIG.allowServerParam,
      pageOrigin: window.location.origin,
      databaseHttp: DATABASE_HTTP,
      storeHttp: STORE_HTTP,
    })
    if (rewritten) {
      url = rewritten
      targetInput = input instanceof Request ? new Request(rewritten, input) : rewritten
    }
    if (isPrivateTransportUrl(url)) {
      const headers = new Headers(init?.headers ?? (targetInput instanceof Request ? targetInput.headers : undefined))
      if (_token && !headers.has('Authorization')) {
        headers.set('Authorization', `Bearer ${_token}`)
      }
      if (!headers.has('x-tlda-student-token')) {
        const classroomToken = readClassroomToken()
        if (classroomToken) headers.set('x-tlda-student-token', classroomToken)
      }
      return originalFetch.call(window, targetInput, { ...init,
        credentials: init?.credentials ?? (targetInput instanceof Request ? targetInput.credentials : privateCredentials(url)), headers })
    }

    return originalFetch.call(window, targetInput, init)
  }
}

export function getToken(): string | null {
  return _token
}

// --- Auth level (fetched from server) ---

let _canPresent: boolean | null = null  // null = not yet fetched
let _isDev: boolean = false
let _canPublish = false
const presentListeners = new Set<() => void>()

/** Fetch auth level from server. Call after initToken(). */
export async function fetchAuthLevel(): Promise<void> {
  try {
    const res = await fetch(`${DATABASE_HTTP}/api/auth/me`)
    if (res.ok) {
      const data = await res.json()
      _canPresent = data.presenter ?? true
      _isDev = data.dev ?? false
      _canPublish = data.publisher ?? data.dev ?? false
    } else {
      _canPresent = false  // unauthorized = no presenter
      _isDev = false
      _canPublish = false
    }
  } catch {
    _canPresent = true  // fetch failed (no server / local dev) = unlocked
    _isDev = false
    _canPublish = false
  }
  presentListeners.forEach(fn => fn())
}

/** Whether this token has presenter permission. True if auth disabled or RW token. */
export function canPresent(): boolean {
  return _canPresent ?? true  // default true until fetched (local dev)
}

/** Whether the server has answered which token class this app carries. */
export function isPresentPermissionKnown(): boolean { return _canPresent !== null }

/** Whether the server is running in dev mode (auth disabled). */
export function isDevMode(): boolean { return _isDev }
export function canPublishRecording(): boolean { return _canPublish }

export function subscribeCanPresent(fn: () => void): () => void {
  presentListeners.add(fn)
  return () => { presentListeners.delete(fn) }
}

/**
 * Append ?token=xxx to a URL (for WebSocket or other URL-based auth).
 *
 * The enrolment token rides along when there is one. A browser WebSocket cannot
 * set headers, so the sync path cannot use `x-tlda-student-token` the way the
 * classroom API does — and without it the server sees an anonymous read-token
 * visitor and refuses the student their own layer. Same value, same source:
 * whatever `readClassroomToken` resolves for this page, so a returning student
 * whose token came from storage rather than the URL still reaches their layer.
 */
export function appendToken(url: string): string {
  if (!isPrivateTransportUrl(url)) return url
  const classroomToken = readClassroomToken()
  const parts: string[] = []
  if (_token) parts.push(`token=${encodeURIComponent(_token)}`)
  if (classroomToken) parts.push(`classroomToken=${encodeURIComponent(classroomToken)}`)
  if (parts.length === 0) return url
  const hashAt = url.indexOf('#')
  const base = hashAt < 0 ? url : url.slice(0, hashAt)
  const hash = hashAt < 0 ? '' : url.slice(hashAt)
  const sep = base.includes('?') ? '&' : '?'
  return `${base}${sep}${parts.join('&')}${hash}`
}
