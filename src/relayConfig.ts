/**
 * Opt-in runtime `?server=` backend selection for static relay frontends.
 *
 * Ordinary server-served tlda pages leave `allowServerParam` unset/false, so
 * this module is a strict no-op there. Only a static relay shell (hosted on a
 * separate origin such as GitHub Pages, carrying a domain-bound tldraw license
 * key) sets `allowServerParam: true` so each user can point it at their own
 * private tlda backend (e.g. a Fly.io + Tailscale server).
 */

export const RELAY_SERVER_STORAGE_KEY = 'tlda_relay_server'

export interface RelayAwareConfig {
  name: string
  database: { http: string; ws: string }
  store: { http: string; ws: string }
  licenseKey: string
  pages: 'store' | 'files'
  frontend?: 'tlda' | 'classroom'
  basePath: string
  publicationUrl?: string
  classroomCourseUrl?: string
  publication?: 'paper'
  allowServerParam?: boolean
}

export interface MinimalStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1'
}

/** Validate and normalize a relay backend origin, or return null if invalid. */
export function normalizeRelayServerOrigin(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  if (url.username || url.password || url.search || url.hash) return null
  if (url.pathname && url.pathname !== '/') return null
  if (url.protocol === 'https:') return url.origin
  if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return url.origin
  return null
}

export function wsOriginForHttp(httpOrigin: string): string {
  return httpOrigin.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:')
}

export function resolveRelayConfig<T extends RelayAwareConfig>(
  injected: T,
  opts: { search?: string; storage?: MinimalStorage | null } = {},
): T {
  if (!injected.allowServerParam) return injected

  const params = new URLSearchParams(opts.search || '')
  const rawParam = params.get('server')
  let origin: string | null = null

  if (rawParam !== null && rawParam.trim() !== '') {
    origin = normalizeRelayServerOrigin(rawParam)
    if (!origin) {
      throw new Error(
        `tlda: invalid ?server= origin "${rawParam}". Expected an HTTPS origin (or loopback HTTP for local testing) without path, credentials, query, or fragment.`,
      )
    }
    try {
      opts.storage?.setItem(RELAY_SERVER_STORAGE_KEY, origin)
    } catch {
      /* Storage may be unavailable in private browsing. */
    }
  } else {
    try {
      origin = normalizeRelayServerOrigin(opts.storage?.getItem(RELAY_SERVER_STORAGE_KEY))
    } catch {
      origin = null
    }
  }

  if (!origin) return injected
  const ws = wsOriginForHttp(origin)
  return {
    ...injected,
    database: { http: origin, ws },
    store: { http: origin, ws },
  }
}

/**
 * Rewrite root-relative `/api/...`, `/uploads/...`, and `/docs/...` fetch URLs
 * to the selected cross-origin backend when running from a static relay shell.
 * Returns null when no rewrite applies.
 */
export function rewriteRelayFetchUrl(
  url: string,
  opts: {
    allowServerParam?: boolean
    pageOrigin: string
    databaseHttp: string
    storeHttp: string
  },
): string | null {
  if (!opts.allowServerParam) return null
  let dbOrigin: string
  let storeOrigin: string
  try {
    dbOrigin = new URL(opts.databaseHttp, opts.pageOrigin).origin
    storeOrigin = new URL(opts.storeHttp, opts.pageOrigin).origin
  } catch {
    return null
  }
  if (dbOrigin === opts.pageOrigin && storeOrigin === opts.pageOrigin) return null

  let parsed: URL
  try {
    parsed = new URL(url, opts.pageOrigin)
  } catch {
    return null
  }
  if (parsed.origin !== opts.pageOrigin) return null

  const path = parsed.pathname
  if (path.startsWith('/api/') || path === '/api' || path.startsWith('/uploads/')) {
    return `${dbOrigin}${parsed.pathname}${parsed.search}${parsed.hash}`
  }
  if (path.startsWith('/docs/')) {
    return `${storeOrigin}${parsed.pathname}${parsed.search}${parsed.hash}`
  }
  return null
}
