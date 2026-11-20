/**
 * Deck capture support: artifact identity, selection, and block assembly for
 * MCP deck reading. Pure functions over explicit inputs (plus a tiny
 * box-local pointer record); the MCP handlers in ../index.mjs stay thin.
 *
 * Identity covers the rendered artifact AND capture-affecting code, because
 * buildId alone is insufficient when served CSS/bridge/capture code changes
 * independently: reuse serves a manifest only when deck revision, walk
 * version, served bridge hash, runner code hash, and capture options ALL
 * match. Anything unknown fails closed — never to a stale serve; untracked
 * decks error upfront rather than preparing endlessly or reusing blindly.
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = join(HERE, '..', '..')

/**
 * Project root for capture identity reads and runner spawns. The module
 * directory is symlink-resolved at load, so a process started from a
 * deployed `current` symlink stays pinned to the release it started
 * under. Deriving the root from the invoked entry path (unresolved)
 * keeps the symlink component: each later read and spawn follows the
 * live target, matching the release the server now serves. Falls back
 * to the module root when the entry path is not this layout.
 */
export function invokedProjectRoot(entryPath = process.argv?.[1]) {
  if (entryPath) {
    const root = join(dirname(resolve(entryPath)), '..')
    if (existsSync(join(root, 'src', 'linearizeDeckExport.ts'))) return root
  }
  return PROJECT_ROOT
}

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
export function readWalkVersion(projectRoot = invokedProjectRoot()) {
  try {
    const src = readFileSync(join(projectRoot, 'src', 'linearizeDeckExport.ts'), 'utf8')
    const m = src.match(/export const WALK_VERSION = (\d+)/)
    return m ? Number(m[1]) : null
  } catch {
    return null
  }
}

/**
 * Content hash of the capture runner (cli/lib/deck-capture.mjs), the
 * capture-code leg of artifact identity. Any runner change — framing,
 * grounding, clip math — invalidates prior captures automatically, with no
 * manual version discipline; over-invalidation on comment-only edits costs
 * one honest recapture, never a stale serve. Null when unreadable —
 * callers refuse capture rather than pinning to unknown code. The runner
 * hashes its own file at run time, so the recorded leg always describes
 * the code that produced the pixels.
 */
export function readRunnerSha(projectRoot = invokedProjectRoot()) {
  try {
    return sha256Hex(readFileSync(join(projectRoot, 'cli', 'lib', 'deck-capture.mjs'), 'utf8'))
  } catch {
    return null
  }
}

/** Parse "1-3,5" (1-based numbers) into a sorted array. Shared by the
 * headless runner and MCP-side selection so slides and fragment frames spell
 * ranges one way; `label` names the thing in errors ('slide' or 'fragment'). */
export function parseSlideRange(spec, label = 'slide') {
  const out = new Set()
  for (const part of String(spec || '').split(',')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    const m = trimmed.match(/^(\d+)(?:-(\d+))?$/)
    if (!m) throw new Error(`bad ${label} range entry: ${trimmed}`)
    const lo = Number(m[1])
    const hi = Number(m[2] || m[1])
    if (lo < 1 || hi < lo) throw new Error(`bad ${label} range: ${trimmed}`)
    for (let n = lo; n <= hi; n++) out.add(n)
  }
  return [...out].sort((a, b) => a - b)
}

/**
 * Stable fragment reference for one rendered state: the slide's section id
 * when it has one, else its slide number — plus the 1-based frame. Overview
 * advertises these; view headers echo them, so a state can be named
 * across calls without re-describing it.
 */
export function fragmentRef({ slideIndex, slideId, frame }) {
  const key = slideId ? String(slideId) : `slide-${slideIndex}`
  return `${key}:frame-${frame}`
}

/**
 * The served-bytes address of a deck page, spelled exactly one way so
 * MCP-side resolve and the headless runner fetch identical bytes. Page
 * entries are output-relative paths that may hold subdirectories
 * (`decks/x.html`), and the /docs/ route splits the still-encoded request
 * path on slashes — so the file keeps its slashes with each segment
 * encoded (encoding the whole file as one segment turns `/` into `%2F`
 * and 404s on any deck in a subdirectory). The project goes raw: it is a
 * single path segment, and the route serves a bare `:` where `%3A` 404s
 * (see docsProjectName). deckDocPath is the path form for serverFetch;
 * deckDocUrl prefixes the server base for direct fetch.
 */
export function deckDocPath(project, deckFile) {
  const file = String(deckFile || '').split('/').map(encodeURIComponent).join('/')
  return `/docs/${project}/${file}`
}

export function deckDocUrl(server, project, deckFile) {
  return `${String(server).replace(/\/$/, '')}${deckDocPath(project, deckFile)}`
}

/**
 * First opaque ground color wins. The capture browser renders the full app,
 * and the deck document is transparent by bridge design (html/body/.reveal
 * all `background: transparent`, so the canvas shows through) — so without
 * an explicit ground the live session UI beneath shows through the capture.
 * The runner grounds the clone iframe element in the same opaque color the
 * live deck sits on. Takes computed backgroundColor strings in
 * front-to-back order (.tl-background, .tl-container, body, root) and
 * returns the first one that actually paints, or null when nothing does
 * (callers refuse a transparent capture rather than guessing white).
 */
export function pickOpaqueGround(colors) {
  for (const color of colors || []) {
    if (typeof color !== 'string' || !color) continue
    if (color === 'transparent') continue
    // Any fractional alpha — clear or merely translucent — is not a ground:
    // session UI would show through it, faintly or fully. rgb() and
    // alpha-1 rgba() paint opaque.
    const alpha = color.match(/^rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*([\d.]+)\s*\)$/)
    if (alpha && Number(alpha[1]) < 1) continue
    const hsla = color.match(/^hsla\(\s*\d+\s*,\s*[\d.]+%?\s*,\s*[\d.]+%?\s*,\s*([\d.]+)\s*\)$/)
    if (hsla && Number(hsla[1]) < 1) continue
    return color
  }
  return null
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
 * Named capture resolutions for deck reading. `full` is today's capture
 * (1400px wide @1x) and the default — requests that omit `resolution` resolve
 * here, so their artifact identity is byte-identical to captures from before
 * the parameter existed. `half` halves the viewport width (same height: the
 * page viewport must still contain the translated clip) for cheap reads.
 * The set stays small and named on purpose: every distinct value multiplies
 * the stored artifacts per deck (identity `capture` already keys
 * viewportW/H/dsf, and identitySatisfies refuses across values).
 */
export const RESOLUTION_PRESETS = {
  full: { viewportW: 1400, viewportH: 6200, dsf: 1 },
  half: { viewportW: 700, viewportH: 6200, dsf: 1 },
}

export function resolveCaptureOpts(resolution) {
  if (resolution === undefined || resolution === null || resolution === 'full') return { ...RESOLUTION_PRESETS.full }
  const preset = RESOLUTION_PRESETS[resolution]
  if (!preset) {
    throw new Error(`unknown deck capture resolution ${JSON.stringify(resolution)} (known: ${Object.keys(RESOLUTION_PRESETS).join(', ')})`)
  }
  return { ...preset }
}

/**
 * Whether a stored manifest's identity satisfies a current request.
 * Match fields must ALL match; anything missing refuses, and an 'unknown'
 * revision leg on either side refuses too — reusing an untracked deck by
 * HTML hash alone would serve possibly-stale images as current whenever an
 * asset changed without touching the deck bytes. Untracked decks error
 * upfront via unsupportedIdentity (no endless preparation); this refuses
 * them here as the backstop, including manifests saved by earlier builds.
 * The observed asset digest is reported, never matched. runnerSha pins the
 * capture code itself: manifests saved before it existed (or by any other
 * runner bytes) refuse, so a capture-code fix can never keep serving the
 * pixels it repaired.
 */
export function identitySatisfies(manifestIdentity, currentIdentity) {
  if (!manifestIdentity || !currentIdentity) return false
  const keys = ['project', 'deckFile', 'sourceFile', 'deckBytes', 'bridgeSha', 'walkVersion', 'runnerSha']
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
  // Marks laid over the slides are in the pixels; none and some differ.
  if ((manifestIdentity.overlaySha ?? null) !== (currentIdentity.overlaySha ?? null)) return false
  const mc = manifestIdentity.capture
  const cc = currentIdentity.capture
  if (!mc || !cc) return false
  for (const key of ['viewportW', 'viewportH', 'dsf']) {
    if (mc[key] !== cc[key]) return false
  }
  return true
}

/**
 * Prototype freshness boundary: capture requires a tracked revision
 * identity (sourceRevision and buildId both known). Served HTML bytes alone
 * cannot detect an asset-only change — an edited figure leaves deck bytes
 * identical — so an untracked deck can neither reuse a prior capture as
 * current nor prepare one it could later claim fresh: the first is a
 * stale-current lie, the second an endless preparation that never serves.
 * Returns an error string when capture cannot honestly proceed, or null
 * when the identity supports capture. Overview never calls this: the index
 * is navigation over current bytes, not a freshness claim about captures.
 */
export function unsupportedIdentity(identity) {
  if (!identity) return 'missing capture identity'
  if (identity.sourceRevision === 'unknown' || identity.buildId === 'unknown') {
    return `untracked deck identity (sourceRevision ${JSON.stringify(identity.sourceRevision)}, buildId ${JSON.stringify(identity.buildId)}): this prototype captures only tracked decks, where revision identity lets reuse verify freshness against asset-only changes. Track the deck so its pages carry build provenance, then retry`
  }
  return null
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
 * Resolve a view selection against overview slides. Exactly one of
 * range (1-based "1-3,5"), title (exact), or slideId selects slides; the
 * optional fragments modifier ("1-3,5", same syntax) selects 1-based frames
 * within each selected slide, defaulting to all states. Titles and ids must
 * match exactly and uniquely — duplicates error with the candidates, never
 * a guess — and an empty id or an empty range errors before any preparation
 * starts. No substring matching: overview supplies exact selectables.
 * Returns { slides, frames } (frames null = all) or { error, candidates? }.
 */
export function resolveSelection(slides, { range, title, slideId, fragments } = {}) {
  const given = [range !== undefined, title !== undefined, slideId !== undefined].filter(Boolean).length
  if (given !== 1) return { error: 'view takes exactly one of range, title, or slideId' }
  const byIndex = new Map(slides.map(s => [s.index + 1, s]))
  let selected
  if (range !== undefined) {
    let wanted
    try {
      wanted = parseSlideRange(range)
    } catch (e) {
      return { error: e.message }
    }
    if (wanted.length === 0) return { error: 'view range selects no slides; pass a 1-based range like "2-4"' }
    const missing = wanted.filter(n => !byIndex.has(n))
    if (missing.length) return { error: `slides not in this deck: ${missing.join(', ')} (deck has ${slides.length})` }
    selected = wanted.map(n => byIndex.get(n))
  } else if (title !== undefined) {
    const hits = slides.filter(s => s.title === title)
    if (hits.length === 0) return { error: `no slide titled exactly ${JSON.stringify(title)}` }
    if (hits.length > 1) {
      return {
        error: `title ${JSON.stringify(title)} matches ${hits.length} slides; select by range or slideId`,
        candidates: hits.map(s => ({ slideIndex: s.index + 1, slideId: s.id, indexh: s.indexh, indexv: s.indexv })),
      }
    }
    selected = hits
  } else {
    if (typeof slideId !== 'string' || slideId === '') {
      return { error: 'view slideId must be a nonempty exact slide id; id-less slides select by range (or by title when unique)' }
    }
    const hits = slides.filter(s => s.id === slideId)
    if (hits.length === 0) return { error: `no slide with id ${JSON.stringify(slideId)}` }
    if (hits.length > 1) {
      return {
        error: `slide id ${JSON.stringify(slideId)} matches ${hits.length} slides; select by range`,
        candidates: hits.map(s => ({ slideIndex: s.index + 1, title: s.title, indexh: s.indexh, indexv: s.indexv })),
      }
    }
    selected = hits
  }
  if (fragments === undefined) return { slides: selected, frames: null }
  let frames
  try {
    frames = parseSlideRange(fragments, 'fragment')
  } catch (e) {
    return { error: e.message }
  }
  if (frames.length === 0) return { error: 'view fragments selects no states; pass 1-based frame numbers like "1-2" or omit for all states' }
  const over = selected
    .filter(s => frames.some(f => f > s.frames))
    .map(s => `slide ${s.index + 1} ${JSON.stringify(s.title)} has ${s.frames} frame(s)`)
  if (over.length) {
    return { error: `view fragments ${JSON.stringify(fragments)} exceed what is advertised: ${over.join('; ')}` }
  }
  return { slides: selected, frames }
}

/**
 * Per-image byte ceiling for view image blocks: the same 10MB the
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
 * overview metadata. Source refs are slide-level; the header says exactly
 * where the rendered stamp sits, without certifying its numeric source line.
 * Older retained builds can carry misplaced stamps. Never label a slide line
 * as the newly revealed fragment's source.
 * `pngBytesFor(state)` returns a Buffer per state; callers read files.
 */
/**
 * A state's text as the agent reads it: blocks separated by a blank line,
 * authored line breaks preserved as `\n`, and browser soft-wraps (`reflowLines`)
 * marked inline as ` [wrap]\n` so rendered wrapping is visible in the text flow.
 */
export function renderedFrameText(blocks) {
  return blocks.map(block => {
    if (!Array.isArray(block.lines) || !block.lines.length) return String(block.text || '')
    const reflow = new Set(block.reflowLines || [])
    const joined = block.lines.map((line, index) => index === 0 ? line : `${reflow.has(index) ? ' [wrap]\n' : '\n'}${line}`).join('')
    const fullText = String(block.text || '').trim()
    const normalizedJoined = joined.replace(/\s*\[wrap\]\s*/g, ' ').replace(/\s+/g, ' ').trim()
    if (fullText && normalizedJoined !== fullText) {
      const hasAuthoredBreak = block.lines.length > 1 && Array.isArray(block.reflowLines) && block.reflowLines.length < block.lines.length - 1
      if (!hasAuthoredBreak && reflow.size === 0) return fullText
    }
    return joined
  }).join('\n\n')
}

/** The marks drawn over a captured state, one line each: what, where, on which words. */
export function marksText(marks) {
  if (!Array.isArray(marks) || !marks.length) return ''
  const lines = marks.map(m => {
    const what = `${m.color} ${m.kind}`
    if (m.empty) return `- ${what}: a tap with no stroke length`
    const did = m.written ? `writes ${JSON.stringify(m.written)}` : m.gesture
    const on = [
      ...(m.words ? [JSON.stringify(m.words)] : []),
      ...(Array.isArray(m.figures) && m.figures.length ? [`on ${m.figures.join(', ')}`] : []),
    ].join(' ')
    const under = on ? ` ${on}` : m.written ? '' : ' (no text or figure under it)'
    const at = m.box ? ` at ${m.box.x},${m.box.y} (${m.box.w}×${m.box.h} px)` : ''
    return `- ${what} ${did}${under}${at}`
  })
  return `\n\nMarks drawn on this slide (canvas annotations, in slide px):\n${lines.join('\n')}`
}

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
      : st.sourceLine == null
        ? `${st.sourceFile} (line unstamped)`
        : st.sourceLineIsHeading === true
          ? `${st.sourceFile}:${st.sourceLine} (slide-level: rendered heading source association; exact line unverified)`
          : `${st.sourceFile}:${st.sourceLine} (slide-level: first rendered block source association; exact line unverified)`
    const header = [
      `Slide ${st.slideIndex} · frame ${st.frame}/${st.totalFrames}${st.tabPane ? ` · tab ${st.tabLabel || st.tabPane} (${st.tabPane})` : ''} · ${st.title} · ref ${fragmentRef(st)}`,
      `slide id ${st.slideId} (h${st.indexh}v${st.indexv}) · source ${lineRef}`,
      `artifact ${manifest.artifactId.slice(0, 12)} · captured ${st.capturedAt || manifest.capturedAt} · ${bytes.length} bytes png`,
      ...(Number.isFinite(st.fragmentResetElapsedMs) && st.fragmentResetElapsedMs >= 0
        ? [`slide fragment reset: matching reply after ${st.fragmentResetElapsedMs} ms`]
        : []),
      ...(manifest.identity ? [`revision ${manifest.identity.sourceRevision} · build ${manifest.identity.buildId}${Number.isInteger(st.walkVersion ?? manifest.identity.walkVersion) ? ` · walk ${st.walkVersion ?? manifest.identity.walkVersion}` : ''} · figures served live, not pinned`] : []),
      ...(content.length === 0 ? ['Reveal slides have a 1000px base height and stretch downward as needed without vertical clipping.'] : []),
    ].join('\n')
    const body = st.text ? `\n\n${st.text}` : '\n\n(no measured text on this state)'
    const figures = st.figureCount ? `\n\n(${st.figureCount} figure PNG(s) embedded in the linear export for this state)` : ''
    content.push({ type: 'text', text: `${header}${body}${figures}${marksText(st.marks)}` })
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

/**
 * Union prior captured states with newly captured ones, keyed by
 * slide+frame with the new capture winning ties. The pointer record holds
 * one entry per artifact identity (identity excludes selection, so every
 * selection of one deck hashes to one id); without the union, disjoint
 * ranges would evict each other's reusable captures on every save and
 * ping-pong forever. Callers only merge entries whose identities satisfy —
 * same key, same bytes — so the union never mixes decks or revisions. PNG
 * files share the artifact dir under deterministic names, so merged states
 * keep their bytes on disk; returns the merged states in slide/frame order.
 */
export function mergeCaptureStates(priorStates, newStates) {
  const byKey = new Map()
  for (const st of priorStates || []) byKey.set(`${st.slideIndex}:${st.frame}:${st.tabPane || ''}`, st)
  for (const st of newStates || []) byKey.set(`${st.slideIndex}:${st.frame}:${st.tabPane || ''}`, st)
  return [...byKey.values()].sort((a, b) => a.slideIndex - b.slideIndex || a.frame - b.frame)
}
