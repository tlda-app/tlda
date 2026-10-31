/**
 * Frontend client for the shadow history API.
 */

import { getPageFilename } from './stores/pageUrlStore'
import { STORE_HTTP } from './activeConfig'

const serverBase = STORE_HTTP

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
 * The project's accepted source revisions, newest first.
 *
 * Separate from `fetchShadowVersions` because the two histories are different
 * records and neither contains the other: builds begin when a project was
 * linked, while the source history goes back as far as the writing. A paper
 * carried into tlda after months of work has revisions no build list mentions,
 * and those are the ones the scrubber could not reach.
 *
 * Throws rather than returning an empty list, so "this project has no earlier
 * revisions" and "the server could not tell me" stay distinguishable.
 */
export async function fetchSourceRevisions(projectName: string, limit = 200): Promise<ShadowVersion[]> {
  const res = await fetch(`${serverBase}/api/projects/${projectName}/history/source-revisions?limit=${limit}`)
  if (!res.ok) {
    let detail = ''
    try {
      const body = await res.json()
      if (body?.error) detail = `: ${body.error}`
    } catch { /* non-JSON error body; the status alone must do */ }
    throw new Error(`Source revisions unavailable (${res.status})${detail}`)
  }
  const data = await res.json()
  if (!Array.isArray(data.versions)) {
    throw new Error('Source revisions unavailable: the reply carried no versions array')
  }
  return data.versions as ShadowVersion[]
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
