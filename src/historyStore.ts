/**
 * Frontend client for the shadow history API.
 */

import { getPageFilename } from './stores/pageUrlStore'

// API base: in dev mode (Vite on 5173), proxy goes to 5176
// In production, API is on same origin
const serverBase = ''  // relative URLs work because Vite proxies /api

/**
 * Shadow version entry — one build commit in the shadow repo.
 */
export interface ShadowVersion {
  hash: string
  timestamp: number
  message?: string
}

/**
 * Time bounds for the shadow repo — oldest and newest build timestamps.
 */
export interface ShadowTimeBounds {
  oldest: ShadowVersion
  newest: ShadowVersion
}

/**
 * Fetch the build active at a given timestamp (nearest build at or before that time).
 */
export async function versionAtTime(projectName: string, timestamp: number): Promise<ShadowVersion | null> {
  try {
    const res = await fetch(
      `${serverBase}/api/projects/${projectName}/history/shadow/at?time=${timestamp}`
    )
    if (!res.ok) return null
    const data = await res.json()
    return data.version ?? null
  } catch {
    return null
  }
}

/**
 * Fetch the time bounds (oldest + newest build) for the shadow repo.
 */
export async function fetchShadowTimeBounds(projectName: string): Promise<ShadowTimeBounds | null> {
  try {
    const res = await fetch(`${serverBase}/api/projects/${projectName}/history/shadow/bounds`)
    if (!res.ok) return null
    const data = await res.json()
    if (!data.oldest || !data.newest) return null
    return data as ShadowTimeBounds
  } catch {
    return null
  }
}

/**
 * Get the build immediately adjacent to a known hash.
 */
export async function fetchAdjacentShadowVersion(
  projectName: string,
  hash: string,
  dir: 'older' | 'newer',
): Promise<ShadowVersion | null> {
  try {
    const res = await fetch(
      `${serverBase}/api/projects/${projectName}/history/shadow/adjacent?hash=${encodeURIComponent(hash)}&dir=${dir}`
    )
    if (!res.ok) return null
    const data = await res.json()
    return data.version ?? null
  } catch {
    return null
  }
}

/**
 * Fetch shadow repo versions for a project. Returns newest-first.
 */
export async function fetchShadowVersions(projectName: string, limit = 9999): Promise<ShadowVersion[]> {
  try {
    const res = await fetch(`${serverBase}/api/projects/${projectName}/history/shadow?limit=${limit}`)
    if (!res.ok) return []
    const data = await res.json()
    return data.versions || []
  } catch {
    return []
  }
}

/**
 * Get the URL for a shadow snapshot's SVG page (page is 1-based).
 */
export function shadowSnapshotPageUrl(projectName: string, hash: string, page: number): string {
  const filename = getPageFilename(page - 1) ?? `page-${page}.svg`
  return `${serverBase}/docs/${projectName}/history/shadow-${hash.slice(0, 7)}/${filename}`
}

/**
 * Fetch page count for a shadow version.
 * Returns null if not yet compiled.
 */
export interface ShadowMeta {
  pages: number | null
  targets?: { texBase: string; pages: number }[]
  hash7?: string
  compiledAt?: number | null
}

export async function fetchShadowMeta(projectName: string, hash: string): Promise<ShadowMeta> {
  const hash7 = hash.slice(0, 7)
  const res = await fetch(`${serverBase}/api/projects/${projectName}/history/shadow/${hash7}/meta`)
  if (!res.ok) {
    // A failed meta is a failed historical layout — never a silent null.
    // Only a 200 with pages:null means "nothing built yet".
    let detail = ''
    try {
      const body = await res.json()
      if (body?.error) detail = `: ${body.error}`
    } catch { /* non-JSON error body; the status alone must do */ }
    throw new Error(`Shadow layout unavailable (${res.status})${detail}`)
  }
  return await res.json()
}

export interface RibbonStaleResult { stale: boolean; reason?: string }

/**
 * Ask the server which approved ribbon segments went stale since they were vetted.
 * Returns results in the same order as `segments`, or null if the call failed.
 */
export async function checkRibbonStale(
  projectName: string,
  segments: Array<{ file: string; startLine: number; endLine: number; approvedAtCommit: string }>,
  currentCommit: string,
): Promise<RibbonStaleResult[] | null> {
  try {
    const res = await fetch(`${serverBase}/api/projects/${projectName}/history/ribbon-stale`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ segments, currentCommit }),
    })
    if (!res.ok) return null
    const data = await res.json()
    return Array.isArray(data.results) ? data.results : null
  } catch {
    return null
  }
}
