/**
 * Deck capture support: artifact identity, selection, and block assembly for
 * MCP deck reading. Pure functions over explicit inputs (plus a tiny
 * box-local pointer record); the MCP handlers in ../index.mjs stay thin.
 *
 * Identity covers the rendered artifact AND capture-affecting code, because
 * buildId alone is insufficient when served CSS/bridge/capture code changes
 * independently: reuse serves a manifest only when deck revision, walk
 * version, served bridge hash, and capture options ALL match. Anything
 * unknown fails closed to regeneration — never to a stale serve.
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = join(HERE, '..', '..')

export function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * The served slides-bridge block from built deck HTML, or null when the
 * HTML carries no exactly-one recognizable bridge. Markers are the bridge's
 * long-standing slides machinery (fragment-state reports + scroll-page
 * addressing); a rewritten bridge fails extraction, which fails reuse
 * closed to regeneration rather than hashing something else.
 */
export function extractSlidesBridge(deckHtml) {
  const blocks = []
  const parts = String(deckHtml || '').split('<script')
  for (let i = 1; i < parts.length; i++) {
    const end = parts[i].indexOf('</script>')
    if (end < 0) continue
    blocks.push(parts[i].slice(0, end))
  }
  const hits = blocks.filter(b => b.includes('tlda-fragment-state') && b.includes('setCurrentScrollPage'))
  return hits.length === 1 ? hits[0] : null
}

/**
 * Current walk version, read from the walk's single source
 * (src/linearizeDeckExport.ts `WALK_VERSION`). Null when unreadable —
 * callers treat that as unknown identity and regenerate.
 */
export function readWalkVersion(projectRoot = PROJECT_ROOT) {
  try {
    const src = readFileSync(join(projectRoot, 'src', 'linearizeDeckExport.ts'), 'utf8')
    const m = src.match(/export const WALK_VERSION = (\d+)/)
    return m ? Number(m[1]) : null
  } catch {
    return null
  }
}

/** Parse "1-3,5" (1-based slide numbers) into a sorted array. Shared by the
 * headless runner and MCP-side selection so both spell ranges one way. */
export function parseSlideRange(spec) {
  const out = new Set()
  for (const part of String(spec || '').split(',')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const m = trimmed.match(/^(\d+)(?:-(\d+))?$/)
    if (!m) throw new Error(`bad slide range entry: ${trimmed}`)
    const lo = Number(m[1])
    const hi = Number(m[2] || m[1])
    if (lo < 1 || hi < lo) throw new Error(`bad slide range: ${trimmed}`)
    for (let n = lo; n <= hi; n++) out.add(n)
  }
  return [...out].sort((a, b) => a - b)
}

export function canonicalIdentity(identity) {
  const sorted = {}
  for (const key of Object.keys(identity).sort()) sorted[key] = identity[key]
  return JSON.stringify(sorted)
}

export function artifactIdFor(identity) {
  return sha256Hex(canonicalIdentity(identity))
}

/**
 * Whether a stored manifest's identity satisfies a current request.
 * Match fields must ALL match; anything missing or unknown refuses.
 * deckBytes pins the served HTML, but an asset-only change (edited figure)
 * leaves it identical — so the build-closure revisions match too, and an
 * untracked deck ('unknown' on either side) never reuses: raw-html decks
 * capture on every read rather than risk stale images.
 */
export function identitySatisfies(manifestIdentity, currentIdentity) {
  if (!manifestIdentity || !currentIdentity) return false
  const keys = ['project', 'deckFile', 'sourceFile', 'deckBytes', 'bridgeSha', 'walkVersion']
  for (const key of keys) {
    if (manifestIdentity[key] === undefined || currentIdentity[key] === undefined) return false
    if (manifestIdentity[key] !== currentIdentity[key]) return false
  }
  for (const key of ['sourceRevision', 'buildId']) {
    const a = manifestIdentity[key]
    const b = currentIdentity[key]
    if (a === undefined || b === undefined || a === 'unknown' || b === 'unknown') return false
    if (a !== b) return false
  }
  const mc = manifestIdentity.capture
  const cc = currentIdentity.capture
  if (!mc || !cc) return false
  for (const key of ['viewportW', 'viewportH', 'dsf']) {
    if (mc[key] !== cc[key]) return false
  }
  return true
}

/**
 * Refusal rules for capture. Captures persist box-locally (this box serves
 * many agents), so access-restricted classes are refused with an explicit
 * error rather than captured into retained files. Nothing is published to
 * network storage: the shared upload store carries no auth and no
 * per-project gating, so captures never go there.
 * Returns an error string, or null when capture may proceed.
 */
export function captureRefusal({ projectName, pageEntry }) {
  if (/^submission-/i.test(String(projectName || ''))) {
    return `refusing deck capture for ${projectName}: student submission projects are access-restricted and captures persist box-locally`
  }
  const variant = pageEntry?.variant
  const sourceFile = pageEntry?.source?.file || ''
  if (variant === 'solutions' || /\.solutions\.qmd$/i.test(sourceFile)) {
    return `refusing deck capture for ${projectName}: solution renderings are access-restricted and captures persist box-locally`
  }
  return null
}

/**
 * Resolve a deck_read selection against overview slides. Exactly one of
 * range (1-based "1-3,5"), title (exact), or slideId. Titles must match
 * exactly and uniquely — duplicates error with the candidates, never a
 * guess. No substring matching: overview supplies exact selectable titles.
 * Returns { slides: [{slideIndex,...}] } or { error, candidates? }.
 */
export function resolveSelection(slides, { range, title, slideId } = {}) {
  const given = [range !== undefined, title !== undefined, slideId !== undefined].filter(Boolean).length
  if (given !== 1) return { error: 'deck_read takes exactly one of range, title, or slideId' }
  const byIndex = new Map(slides.map(s => [s.index + 1, s]))
  if (range !== undefined) {
    let wanted
    try {
      wanted = parseSlideRange(range)
    } catch (e) {
      return { error: e.message }
    }
    const missing = wanted.filter(n => !byIndex.has(n))
    if (missing.length) return { error: `slides not in this deck: ${missing.join(', ')} (deck has ${slides.length})` }
    return { slides: wanted.map(n => byIndex.get(n)) }
  }
  if (title !== undefined) {
    const hits = slides.filter(s => s.title === title)
    if (hits.length === 0) return { error: `no slide titled exactly ${JSON.stringify(title)}` }
    if (hits.length > 1) {
      return {
        error: `title ${JSON.stringify(title)} matches ${hits.length} slides; select by range or slideId`,
        candidates: hits.map(s => ({ slideIndex: s.index + 1, slideId: s.id, indexh: s.indexh, indexv: s.indexv })),
      }
    }
    return { slides: hits }
  }
  const hit = slides.filter(s => s.id === slideId)
  if (hit.length === 0) return { error: `no slide with id ${JSON.stringify(slideId)}` }
  return { slides: hit }
}

/**
 * Per-image byte ceiling for deck_read image blocks: the same 10MB the
 * photo-slot path enforces per image. A complete slide PNG at deck
 * resolution is far smaller; exceeding it signals a capture fault (wrong
 * viewport, unbounded slide), so assembly throws naming the state instead
 * of truncating or shipping it. No aggregate cap: ranges are bounded by
 * selection, and every requested state ships or the call errors.
 */
export const DECK_IMAGE_MAX_BYTES = 10 * 1024 * 1024

/**
 * Assemble ordered MCP content blocks for captured states. Text and refs
 * come from the manifest PINNED to the walked artifact (artifactId,
 * capturedAt, per-state file:line as captured) — never merged with live
 * overview metadata. Source refs are slide-level (the slide's exact heading
 * line); the header says so, and never labels a heading line as the
 * newly revealed fragment's line.
 * `pngBytesFor(state)` returns a Buffer per state; callers read files.
 */
export function assembleDeckReadBlocks({ states, manifest, pngBytesFor }) {
  const content = []
  const ordered = [...states].sort((a, b) => a.slideIndex - b.slideIndex || a.frame - b.frame)
  for (const st of ordered) {
    const bytes = pngBytesFor(st)
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
      throw new Error(`slide ${st.slideIndex} frame ${st.frame}: captured PNG bytes missing; recapture rather than serving text-only`)
    }
    if (bytes.length > DECK_IMAGE_MAX_BYTES) {
      throw new Error(`slide ${st.slideIndex} frame ${st.frame}: captured PNG is ${bytes.length} bytes, over the ${DECK_IMAGE_MAX_BYTES} per-image ceiling; refusing a truncated read`)
    }
    const lineRef = st.sourceFile == null
      ? '(raw html deck: no qmd source)'
      : (st.sourceLine != null ? `${st.sourceFile}:${st.sourceLine}` : `${st.sourceFile} (line unstamped)`)
    const header = [
      `Slide ${st.slideIndex} · frame ${st.frame}/${st.totalFrames} · ${st.title}`,
      `slide id ${st.slideId} (h${st.indexh}v${st.indexv}) · source ${lineRef} (slide-level: the slide's exact heading line)`,
      `artifact ${manifest.artifactId.slice(0, 12)} · captured ${manifest.capturedAt} · ${bytes.length} bytes png`,
    ].join('\n')
    const body = st.text ? `\n\n${st.text}` : '\n\n(no measured text on this state)'
    const figures = st.figureCount ? `\n\n(${st.figureCount} figure PNG(s) embedded in the linear export for this state)` : ''
    content.push({ type: 'text', text: `${header}${body}${figures}` })
    content.push({ type: 'image', data: bytes.toString('base64'), mimeType: 'image/png' })
  }
  return { content }
}

// ---- Box-local capture store: identity -> manifest + PNG files. ----
// Bytes stay on this box under artifactsRoot/<artifactId>/; the pointer
// record maps identity to them. Bounded by construction: eviction deletes
// the evicted artifact's PNG directory with its record entry. Same-box
// reuse only — another box regenerates honestly. Nothing is published to
// network storage. Removing these files loses reuse and nothing else.

export const POINTER_RECORD_CAP = 20

export function pointerRecordPath(configDir, env) {
  return join(configDir, `deck-capture.${env || 'testing'}.json`)
}

export function captureArtifactsRoot(configDir, env) {
  return join(configDir, 'deck-capture-artifacts', env || 'testing')
}

export function loadPointerRecord(recordPath) {
  try {
    if (!existsSync(recordPath)) return { captures: {} }
    const data = JSON.parse(readFileSync(recordPath, 'utf8'))
    if (!data || typeof data !== 'object' || !data.captures) return { captures: {} }
    return data
  } catch {
    return { captures: {} }
  }
}

export function savePointerRecord(recordPath, record) {
  mkdirSync(dirname(recordPath), { recursive: true })
  const entries = Object.entries(record.captures || {})
  entries.sort((a, b) => (a[1].savedAt || '').localeCompare(b[1].savedAt || ''))
  while (entries.length > POINTER_RECORD_CAP) {
    const [, evicted] = entries.shift()
    // Eviction reclaims bytes, not just the record entry.
    if (evicted && typeof evicted.pngDir === 'string' && evicted.pngDir) {
      try {
        rmSync(evicted.pngDir, { recursive: true, force: true })
      } catch {
        // Best-effort reclaim; the record entry is gone either way.
      }
    }
  }
  writeFileSync(recordPath, JSON.stringify({ captures: Object.fromEntries(entries) }, null, 2))
}

export function findReusableCapture(record, currentIdentity) {
  for (const capture of Object.values(record.captures || {})) {
    if (identitySatisfies(capture.identity, currentIdentity)) return capture
  }
  return null
}
