/**
 * The view command's shared, pure pieces: what a selection means, how the
 * measured blocks become reader text, and the identity a chapter capture is
 * pinned to.
 *
 * `view` is one MCP command over the document's rendered content. Its deck
 * case is the existing deck reader (served bytes, selection, capture identity,
 * box-local artifacts); its chapter case is a served-page capture that measures
 * the selected region's blocks and screenshots that same region. This module
 * holds the parts both the MCP handler and the capture driver must agree on:
 *
 *  - the candidate set a chapter measurement asks for (captions, tables and
 *    display math alongside the prose skeleton the deck walk measures);
 *  - the anchor rule that turns a selection into a section of the document —
 *    ONE implementation, called with the measured heading list on both sides,
 *    so the text and the captured pixels cannot answer different questions;
 *  - the reader text and the identity legs.
 *
 * Selection is the section(s) spanned, never a raw block window: a figure
 * between the section's heading and its first paragraph, or after its last,
 * is inside the selected region because the region is the section's DOM
 * extent (the driver spans it with a Range), not the union of text blocks.
 * The window chooses sections; it never trims one.
 */

import { join } from 'node:path'
import { canonicalIdentity, artifactIdFor } from './deck-capture.mjs'

/**
 * What a chapter measurement asks the served page's bridge for. The deck
 * default (h1-h4/li/p) is untouched: this selector is passed per request, and
 * a request that omits it gets the deck default. Captions, tables and display
 * math are visible chapter content the prose skeleton drops; `table` blocks
 * carry per-row cell text (the bridge joins cells and rows) because a table's
 * textContent runs cells together with no separator.
 */
export const CHAPTER_CANDIDATES = 'h1, h2, h3, h4, li, p, figcaption, table, .math.display'

export const VIEW_HEADING_SELECTOR = 'h1, h2, h3, h4'

export function squashWhitespace(text) {
  return String(text || '').replace(/\s+/g, ' ').trim()
}

/** Heading level 1-4 from a tag name, or null when the block is not a heading. */
export function headingLevel(tag) {
  const m = /^h([1-4])$/.exec(String(tag || '').toLowerCase())
  return m ? Number(m[1]) : null
}

/**
 * A source-line window: "120" or "120-186", 1-based inclusive, lower <= upper.
 * Deliberately as strict as the selection it serves: a window is contiguous,
 * so the list syntax parseSlideRange accepts ("1-3,5") is not valid here and
 * errors instead of silently meaning something else.
 */
export function parseLineWindow(spec) {
  const m = String(spec || '').trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/)
  if (!m) throw new Error(`bad lines window ${JSON.stringify(String(spec))}: expected "120" or "120-186"`)
  const lo = Number(m[1])
  const hi = m[2] === undefined ? lo : Number(m[2])
  if (lo < 1 || hi < lo) throw new Error(`bad lines window ${JSON.stringify(String(spec))}: ${lo} > ${hi} or below 1`)
  return { startLine: lo, endLine: hi }
}

/**
 * The anchor rule. `headers` is the document's headings in document order,
 * each { tag, sourceLine, text }; callers build it from measured blocks
 * (MCP side) or from live DOM elements (driver side) and get the same answer
 * because this is the only implementation.
 *
 * Heading selection: the named heading starts the section; it ends just
 * before the next heading of the same or higher rank. Line selection: the
 * section containing startLine starts it; the first heading after endLine
 * with rank no lower than the started section's ends it (no started section
 * means any next heading ends it).
 *
 * Returns { startHeadingIndex, endHeadingIndex } (null = document start/end)
 * or { error, candidates? }.
 */
export function resolveViewAnchors(headers, selection) {
  const list = Array.isArray(headers) ? headers : []
  const levelOf = (h) => headingLevel(h.tag)
  const lineOf = (h) => (Number.isInteger(h.sourceLine) ? h.sourceLine : null)

  if (selection.heading !== undefined) {
    const wanted = squashWhitespace(selection.heading)
    if (!wanted) return { error: 'heading selection is empty' }
    const hits = list.map((h, i) => ({ h, i })).filter(({ h }) => squashWhitespace(h.text) === wanted)
    if (hits.length === 0) return { error: `no heading matches ${JSON.stringify(String(selection.heading))}` }
    if (hits.length > 1) {
      return {
        error: `heading ${JSON.stringify(String(selection.heading))} matches ${hits.length} headings; select by lines instead`,
        candidates: hits.map(({ h, i }) => ({ index: i, tag: h.tag, sourceLine: lineOf(h) })),
      }
    }
    const startHeadingIndex = hits[0].i
    const startLevel = levelOf(hits[0].h)
    let endHeadingIndex = null
    for (let j = startHeadingIndex + 1; j < list.length; j++) {
      const level = levelOf(list[j])
      if (level != null && level <= startLevel) { endHeadingIndex = j; break }
    }
    return { startHeadingIndex, endHeadingIndex }
  }

  // Line window.
  let { startLine, endLine } = selection
  let startHeadingIndex = null
  let startLevel = null
  for (let i = 0; i < list.length; i++) {
    const line = lineOf(list[i])
    if (line == null || line > startLine) continue
    startHeadingIndex = i
    startLevel = levelOf(list[i])
  }
  let endHeadingIndex = null
  for (let j = 0; j < list.length; j++) {
    const line = lineOf(list[j])
    if (line == null || line <= endLine) continue
    const level = levelOf(list[j])
    if (startLevel == null || (level != null && level <= startLevel)) { endHeadingIndex = j; break }
  }
  return { startHeadingIndex, endHeadingIndex }
}

/**
 * Slice the measured blocks to the anchored section(s). The heading list is
 * built from the blocks themselves — the chapter candidates include h1-h4, so
 * the measured blocks ARE the document's readable order — and both callers
 * get the same answer because `resolveViewAnchors` is the one anchor rule.
 * Blocks between the anchors ride along even when they carry no source line
 * (tight-list items are deliberately unstamped), which is why the slice is
 * positional rather than a line filter.
 */
export function selectViewBlocks(blocks, selection) {
  const list = Array.isArray(blocks) ? blocks : []
  const headers = list.filter(b => headingLevel(b.tag) != null)
  const anchors = resolveViewAnchors(headers, selection)
  if (anchors.error) return anchors
  const startIndex = anchors.startHeadingIndex == null ? 0 : list.indexOf(headers[anchors.startHeadingIndex])
  const endIndex = anchors.endHeadingIndex == null
    ? list.length
    : list.indexOf(headers[anchors.endHeadingIndex])
  if (startIndex < 0 || endIndex < 0 || endIndex < startIndex) {
    return { error: 'selection anchors do not line up with the measured blocks; recapture' }
  }
  return { blocks: list.slice(startIndex, endIndex), startIndex, endIndex }
}

/**
 * The reader text for the selected blocks. One line per block, tag-aware but
 * not more structured than the measurement knows: headings get their rank,
 * list items a dash, and the block types the prose set does not cover get a
 * short bracket marker so a caption is never read as a paragraph. A `div`
 * block can only arrive through the chapter candidate set's `.math.display`,
 * which is why it reads as math and nothing else does. Figure pixels are in
 * the capture, not here, and the header says so.
 */
export function blockLine(block) {
  const level = headingLevel(block.tag)
  const text = block.text == null ? '' : String(block.text)
  if (!text && block.tag !== 'table') return ''
  if (level != null) return `${'#'.repeat(level)} ${text}`
  if (block.tag === 'li') return `- ${text}`
  if (block.tag === 'figcaption') return `[caption] ${text}`
  if (block.tag === 'table') return `[table] ${text}`
  if (block.tag === 'div') return `[math] ${text}`
  return text
}

function sameClosedCallout(a, b) {
  if (a.id || b.id) return a.id === b.id
  return String(a.title || '') === String(b.title || '')
}

/**
 * Assemble the MCP content array for a chapter view: one text block (header
 * + selected blocks) and the capture image. The image URL line that makes the
 * chat card show the capture is appended by the caller, after upload.
 */
export function assembleChapterViewText({ project, pageFile, sourceFile, sourceRevision, buildId, artifactId, capturedAt, selection, blocks }) {
  const header = [
    `Chapter view: ${project} · ${pageFile}`,
    `source ${sourceFile || '(none)'} · ${selection.describe} · revision ${sourceRevision} · build ${buildId}`,
    `${blocks.length} blocks · captured ${capturedAt} · artifact ${String(artifactId).slice(0, 12)}`,
    '(Figures and layout are in the capture image; captions, tables and display math also appear below as text.)',
  ].join('\n')
  const body = []
  for (let i = 0; i < blocks.length; i++) {
    const closed = blocks[i].closedCallout
    if (!closed) {
      const line = blockLine(blocks[i])
      if (line !== '') body.push(line)
      continue
    }
    // Consecutive blocks closed in the same callout are one marked group: an agent must see what a
    // reader could open, and must not take it for text that is on the page.
    const group = []
    while (i < blocks.length && blocks[i].closedCallout && sameClosedCallout(blocks[i].closedCallout, closed)) {
      const line = blockLine(blocks[i])
      if (line !== '') group.push(line)
      i++
    }
    i--
    const title = String(closed.title || '').trim()
    body.push([`[closed callout${title ? `: ${title}` : ''}]`, ...group, '[end closed callout]'].join('\n'))
  }
  return `${header}\n\n${body.join('\n\n')}`
}

/**
 * Identity for one chapter capture. Every leg that can change the pixels or
 * the text is pinned: served page bytes, the served measurement bridge, the
 * capture driver's own bytes, the revision labels, the candidate selector,
 * the resolved selection and the capture geometry. Anything unknown refuses
 * reuse; callers treat a miss as "capture again", never as "serve stale".
 */
export function chapterViewIdentity({ project, pageFile, sourceFile, sourceRevision, buildId, pageSha, bridgeSha, runnerSha, candidates, selection, capture }) {
  return { project, pageFile, sourceFile, sourceRevision, buildId, pageSha, bridgeSha, runnerSha, candidates, selection, capture, kind: 'chapter-view' }
}

export function chapterViewArtifactId(identity) {
  return artifactIdFor(identity)
}

export function chapterViewIdMatches(storedIdentity, currentIdentity) {
  if (!storedIdentity || !currentIdentity) return false
  try {
    return canonicalIdentity(storedIdentity) === canonicalIdentity(currentIdentity)
  } catch {
    return false
  }
}

export function chapterViewRecordPath(configDir, env) {
  return join(configDir, `document-view.${env || 'testing'}.json`)
}

export function chapterViewArtifactsRoot(configDir, env) {
  return join(configDir, 'document-view-artifacts', env || 'testing')
}

/** The served page's bridge block, for the bridgeSha leg. Exactly one block
 *  must carry the measurement machinery; a page without it cannot be viewed
 *  and the caller errors naming that, never measures something else. */
export function extractMeasurementBridge(html) {
  const parts = String(html || '').split('<script')
  const hits = parts.slice(1)
    .map(p => { const end = p.indexOf('</script>'); return end < 0 ? null : p.slice(0, end) })
    .filter(b => b && b.includes('tlda-measure-rendered-lines'))
  return hits.length === 1 ? hits[0] : null
}

/**
 * A selection, described for humans and for identity. Exactly one of lines or
 * heading, mirroring the deck reader's exactly-one-of rule; the resolver that
 * built it has already validated it.
 */
export function describeSelection(selection) {
  if (selection.heading !== undefined) return `heading ${JSON.stringify(squashWhitespace(selection.heading))}`
  return `lines ${selection.startLine}-${selection.endLine}`
}

/**
 * Normalize the raw selection arguments of the view tool: exactly one of
 * `lines` ("120" or "120-186") or `heading` (exact heading text). Returns
 * { selection: { lines | heading, describe } } or { error }.
 */
export function normalizeViewSelection(args) {
  const hasLines = args?.lines !== undefined
  const hasHeading = args?.heading !== undefined
  const given = [hasLines, hasHeading].filter(Boolean).length
  if (given !== 1) return { error: 'view on a chapter takes exactly one of lines ("120" or "120-186") or heading (exact heading text)' }
  if (hasLines) {
    let window
    try {
      window = parseLineWindow(args.lines)
    } catch (e) {
      return { error: e.message }
    }
    return { selection: { ...window, describe: describeSelection(window) } }
  }
  const heading = squashWhitespace(args.heading)
  if (!heading) return { error: 'heading selection is empty' }
  return { selection: { heading, describe: describeSelection({ heading }) } }
}
