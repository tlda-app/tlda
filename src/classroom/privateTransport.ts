import { ACTIVE_CONFIG } from '../activeConfig'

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
