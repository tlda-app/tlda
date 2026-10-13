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
 *    ONE implementation, called with the measured block list on both sides,
 *    so the text and the captured pixels cannot answer different questions;
 *  - the reader text and the identity legs.
 *
 * Heading selection spans a section. Source-line selection spans its mapped
 * rendered blocks. Both use DOM ranges, retaining figures and layout between
 * the same anchors as the returned text.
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
export const CHAPTER_CANDIDATES = 'h1, h2, h3, h4, h5, h6, li, p, figcaption, table, .math.display'
// Temporary independent-MCP rollout: remove this default once old callers have
// been refreshed and every sender explicitly supplies CHAPTER_CANDIDATES.
export const LEGACY_CHAPTER_CANDIDATES = 'h1, h2, h3, h4, li, p, figcaption, table, .math.display'

export function normalizeChapterCandidates(candidates = LEGACY_CHAPTER_CANDIDATES) {
  if (candidates !== CHAPTER_CANDIDATES && candidates !== LEGACY_CHAPTER_CANDIDATES) {
    throw new Error('chapter candidates must be the supported h1–h4 or h1–h6 set')
  }
  return candidates
}

export function squashWhitespace(text) {
  return String(text || '').replace(/\s+/g, ' ').trim()
}

/** HTML heading level, or null when the block is not a heading. */
export function headingLevel(tag) {
  const m = /^h([1-6])$/.exec(String(tag || '').toLowerCase())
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
 * Resolve one rendered region against the measured block list. A heading
 * selects its section; a source window selects its overlapping source blocks,
 * ending after the last selected block rather than expanding to a heading.
 * Unstamped content between those anchors belongs to the same DOM region.
 */
export function resolveViewAnchors(blocks, selection) {
  const list = Array.isArray(blocks) ? blocks : []
  if (selection.heading !== undefined) {
    const wanted = squashWhitespace(selection.heading)
    if (!wanted) return { error: 'heading selection is empty' }
    const hits = list.map((block, index) => ({ block, index }))
      .filter(({ block }) => headingLevel(block.tag) != null && squashWhitespace(block.text) === wanted)
    if (hits.length === 0) return { error: `no heading matches ${JSON.stringify(String(selection.heading))}` }
    if (hits.length > 1) return {
      error: `heading ${JSON.stringify(String(selection.heading))} matches ${hits.length} headings; select by lines instead`,
      candidates: hits.map(({ block, index }) => ({ index, tag: block.tag, sourceLine: block.sourceLine })),
    }
    const startIndex = hits[0].index
    const rank = headingLevel(hits[0].block.tag)
    let endIndex = list.length
    for (let index = startIndex + 1; index < list.length; index++) {
      const level = headingLevel(list[index].tag)
      if (level != null && level <= rank) { endIndex = index; break }
    }
    return { startIndex, endIndex }
  }

  // Included-file line numbers are a different coordinate system. A root's
  // line window must never snap to an included file's coincident line number.
  const stamped = list.map((block, index) => ({ block, index }))
    .filter(({ block }) => !block.sourceFile && Number.isInteger(block.sourceLine) && block.sourceLine > 0)
  if (!stamped.length) return { error: 'rendered page has no source-line anchors for this source; rebuild it before selecting lines' }
  const matching = stamped.filter(({ block }) => block.sourceLine <= selection.endLine
    && (Number.isInteger(block.sourceEndLine) ? block.sourceEndLine : block.sourceLine) >= selection.startLine)
  if (!matching.length) return { error: `no rendered source block maps to lines ${selection.startLine}-${selection.endLine}; unmapped source cannot be captured precisely` }
  return { startIndex: matching[0].index, endIndex: matching.at(-1).index + 1 }
}

/** Text and capture use the same measured block interval. */
export function selectViewBlocks(blocks, selection) {
  const list = Array.isArray(blocks) ? blocks : []
  const anchors = resolveViewAnchors(list, selection)
  if (anchors.error) return anchors
  return { blocks: list.slice(anchors.startIndex, anchors.endIndex), ...anchors }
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
export function assembleChapterViewText({ project, pageFile, sourceFile, sourceRevision, buildId, artifactId, capturedAt, selection, blocks, controls, observedState }) {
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
  if (controls) {
    if (controls.tabs.length) body.push(`Tabs: ${controls.tabs.map(c => `${JSON.stringify(c.label)}${c.active ? ' (active)' : ''}${c.inScope ? '' : ' (pane outside selection)'}`).join(', ')}`)
    if (controls.buttons.length) body.push(`Figure buttons: ${controls.buttons.map(c => `${JSON.stringify(c.label)}${c.active ? ' (active)' : ''}${c.inScope ? '' : ' (figure outside selection)'}`).join(', ')}`)
    if (controls.callouts.length) body.push(`Callouts: ${controls.callouts.map(c => `${JSON.stringify(c.id)} ${JSON.stringify(c.title)} (${c.open ? 'open' : 'closed'})${c.inScope ? '' : ' (body outside selection)'}`).join(', ')}`)
    if (controls.hovers.length) body.push(`Explanation hovers (visible document order): ${controls.hovers.map(c => `${c.index}: ${JSON.stringify(c.label)}`).join(', ')}`)
  }
  if (observedState) body.push(`Observed reader state: ${JSON.stringify(observedState)}`)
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

/** Reject a mixed MCP/driver rollout before pixels acquire a different pin. */
export function chapterCaptureMismatches(result, requested) {
  const produced = result?.identity || {}
  const actual = { ...produced, pageSha: produced.pageBytes }
  const mismatches = []
  const compare = (field, expected, captured) => {
    if (JSON.stringify(expected) !== JSON.stringify(captured)) {
      mismatches.push({ field, expected: expected === undefined ? '(omitted)' : expected, captured: captured === undefined ? '(omitted)' : captured })
    }
  }
  for (const field of ['project', 'pageFile', 'sourceFile', 'sourceRevision', 'buildId', 'pageSha', 'bridgeSha', 'runnerSha', 'candidates', 'selection', 'capture']) {
    compare(field, requested[field], actual[field])
  }
  const { anchors, ...selection } = result?.selection || {}
  compare('result.selection', requested.selection, selection)
  compare('result.state', requested.selection.state, result?.state)
  return mismatches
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
  const section = selection.heading !== undefined
    ? `heading ${JSON.stringify(squashWhitespace(selection.heading))}`
    : `lines ${selection.startLine}-${selection.endLine}`
  return selection.state ? `${section} · state ${JSON.stringify(selection.state)}` : section
}

/** Explicit reader controls only; omission keeps the original selection identity. */
export function normalizeChapterState(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: 'chapter state must be an object with tab, button, openCallouts, or hover' }
  const unknown = Object.keys(value).filter(key => !['tab', 'button', 'openCallouts', 'hover'].includes(key))
  if (unknown.length) return { error: `unknown chapter state fields: ${unknown.join(', ')}; available: tab, button, openCallouts, hover` }
  const state = {}
  for (const key of ['tab', 'button']) {
    if (value[key] === undefined) continue
    if (typeof value[key] !== 'string' || !squashWhitespace(value[key])) return { error: `state.${key} must be an exact nonempty control label` }
    state[key] = squashWhitespace(value[key])
  }
  if (value.openCallouts !== undefined) {
    if (!Array.isArray(value.openCallouts) || !value.openCallouts.length
      || value.openCallouts.some(id => typeof id !== 'string' || !id.trim())
      || new Set(value.openCallouts.map(id => id.trim())).size !== value.openCallouts.length) {
      return { error: 'state.openCallouts must be a nonempty array of distinct existing callout ids' }
    }
    state.openCallouts = value.openCallouts.map(id => id.trim())
  }
  if (value.hover !== undefined) {
    if (!Number.isInteger(value.hover) || value.hover < 1) return { error: 'state.hover must be a positive 1-based visible explanation-marker index' }
    state.hover = value.hover
  }
  if (!Object.keys(state).length) return { error: 'chapter state must request at least one of tab, button, openCallouts, hover; omit state for the initial view' }
  return { state }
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
  let state
  if (args.state !== undefined) {
    const normalized = normalizeChapterState(args.state)
    if (normalized.error) return normalized
    state = normalized.state
  }
  if (hasLines) {
    let window
    try {
      window = parseLineWindow(args.lines)
    } catch (e) {
      return { error: e.message }
    }
    const selection = { ...window, ...(state ? { state } : {}) }
    return { selection: { ...selection, describe: describeSelection(selection) } }
  }
  const heading = squashWhitespace(args.heading)
  if (!heading) return { error: 'heading selection is empty' }
  const selection = { heading, ...(state ? { state } : {}) }
  return { selection: { ...selection, describe: describeSelection(selection) } }
}
