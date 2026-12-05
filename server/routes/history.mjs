/**
 * History API routes.
 *
 * Mounted at /api/projects/:name/history by projects.mjs.
 * Provides shadow-repo version history, shadow rendering endpoints, source
 * diffs, checkout/revert, and staleness checks.
 */

import { defaultTexTarget } from '../../shared/document-roots.mjs'
import { Router } from 'express'
import { join, basename, dirname } from 'path'
import { access, cp, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { openSync, closeSync, fstatSync, readFileSync, statSync } from 'fs'
import { exec as execCb, execFile as execFileCb } from 'child_process'
import { promisify } from 'util'
import { createHash } from 'crypto'
const execAsync = promisify(execCb)
const execFileAsync = promisify(execFileCb)
import { requireRead, requireOperatorWrite } from '../lib/auth.mjs'
import { readProject, outputDir, projectDir, sourceDir as getSourceDir, sourceLifecycleStore, validateSourceFilePath } from '../lib/project-store.mjs'
import { listVersions, listVersionRange, versionAt, versionTimestamp, checkoutSource, getShadowRepoDir, historicalRenderInput, getTimeBounds, adjacentVersion, ensureShadowDvi } from '../lib/shadow-repo.mjs'
import { ensure, historicalCtx } from '../lib/ensure.mjs'
import { announcePageJson } from '../../shared/pagination-announce.mjs'
import { broadcastSignal, getRecord, putShape, upsertShape } from '../lib/sync-rooms.mjs'
import { EDIT_CARD_H, EDIT_CARD_W } from '../../shared/edit-card-metrics.mjs'
import { attributeEditsToBuilds, editsFromActivity } from '../lib/edit-bridge-attribution.mjs'
import { summarizeChange } from '../lib/edit-bridge-change.mjs'
import { loadProofInfo, dryRunInvalidation } from '../lib/invalidation-graph.mjs'
import { loadSynctex, sourceTextSpanToPdfSpans } from '../lib/synctex-query.mjs'
import { readPublishedAcceptSeq } from '../lib/build-runner.mjs'
import { retainedBuildFile } from '../lib/retained-build-file.mjs'

async function pathExists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function snapshotFromDirectory(root, relative = '') {
  const files = []
  for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
    const path = relative ? `${relative}/${entry.name}` : entry.name
    if (path === '.gitignore') continue
    if (entry.isDirectory()) files.push(...await snapshotFromDirectory(root, path))
    else if (entry.isFile()) files.push({ path, content: (await readFile(join(root, path))).toString('base64'), encoding: 'base64' })
  }
  return files
}

async function submitHistorySnapshot(req, name, root) {
  const daemon = req.app?.locals?.sourceRoomDaemon
  if (!daemon?.submitFiles) throw new Error('source-room Git submission is not configured')
  const files = await snapshotFromDirectory(root)
  const result = await daemon.submitFiles(name, {
    files,
    sourceManifest: files.map(file => file.path).sort(),
  })
  if (!result.body?.ok) throw new Error(result.body?.error || result.body?.status || `source snapshot failed (${result.status})`)
  return result
}

async function readJsonOr(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return fallback
  }
}

// ---- Diff highlight helpers (mirrored from mcp-server draw_highlight logic) ----
const _PDF_WIDTH = 612, _TARGET_WIDTH = 800, _PDF_HEIGHT = 792, _PAGE_GAP = 32
const _SCALE = _TARGET_WIDTH / _PDF_WIDTH
const _PAGE_H = _PDF_HEIGHT * _SCALE
const _VBOX = 72  // dvisvgm viewBox offset in PDF points

function _pdfToCanvas(page, pdfX, pdfY) {
  return {
    x: (pdfX + _VBOX) * _SCALE,
    y: (page - 1) * (_PAGE_H + _PAGE_GAP) + (pdfY + _VBOX) * _SCALE,
  }
}

function _toF16(v) {
  if (v === 0) return 0
  if (!isFinite(v)) return v > 0 ? 0x7c00 : 0xfc00
  const s = v < 0 ? 1 : 0; v = Math.abs(v)
  if (v > 65504) return s ? 0xfc00 : 0x7c00
  if (v < 5.96e-8) return s << 15
  const l = Math.log2(v); let e = Math.floor(l), f = v / 2**e - 1
  if (e < -14) { f = v / 2**-14; return (s<<15)|Math.round(f*1024) }
  e += 15; if (e >= 31) return s ? 0xfc00 : 0x7c00
  return (s<<15)|(e<<10)|Math.round(f*1024)
}
function _f16(u) {
  const s = (u>>15) ? -1 : 1, e = (u>>10)&0x1f, f = u&0x3ff
  if (!e) return s * 2**-14 * (f/1024)
  if (e===31) return f ? NaN : s*Infinity
  return s * 2**(e-15) * (1+f/1024)
}
function _encodeB64Path(pts) {
  if (!pts.length) return ''
  const buf = Buffer.alloc(12 + (pts.length-1)*6)
  buf.writeFloatLE(pts[0].x, 0); buf.writeFloatLE(pts[0].y, 4); buf.writeFloatLE(pts[0].z??0.5, 8)
  let px=pts[0].x, py=pts[0].y, pz=pts[0].z??0.5
  for (let i=1; i<pts.length; i++) {
    const dx=pts[i].x-px, dy=pts[i].y-py, dz=(pts[i].z??0.5)-pz, o=12+(i-1)*6
    const dxu=_toF16(dx), dyu=_toF16(dy), dzu=_toF16(dz)
    buf.writeUInt16LE(dxu,o); buf.writeUInt16LE(dyu,o+2); buf.writeUInt16LE(dzu,o+4)
    px+=_f16(dxu); py+=_f16(dyu); pz+=_f16(dzu)
  }
  return buf.toString('base64')
}

/** Extract content of a {…} block starting just after the opening brace. */
function _readBraced(str, start) {
  let depth = 1, i = start
  while (i < str.length && depth > 0) {
    if (str[i] === '{') depth++
    else if (str[i] === '}') { depth--; if (depth === 0) break }
    i++
  }
  return { content: str.slice(start, i), nextI: i + 1 }
}

/**
 * Parse latexdiff output → arrays of changed text strings.
 * Ordinary text and text inside floats use the same markers with an optional FL suffix.
 */
function _parseDiffOutput(diffText) {
  const addTexts = [], delTexts = []
  const marker = /\\DIF(add|del)(?:FL)?\{/g
  let match
  while ((match = marker.exec(diffText)) !== null) {
    const { content, nextI } = _readBraced(diffText, marker.lastIndex)
    const texts = match[1] === 'add' ? addTexts : delTexts
    if (content.trim()) texts.push(content.trim())
    marker.lastIndex = nextI
  }
  return { addTexts, delTexts }
}

// Measured, not chosen: latexdiff on the two ends of a real manuscript --
// `bregman-duality`'s `main.tex` at 6013 lines against its 2324-line
// successor, with these same flags -- takes 45.4 s. The 30 s this carried
// refused that pair by timeout, and a timeout arrives as a bare failure with
// nothing to say which comparison was too large. Adjacent builds, which is
// what the overlay usually compares, finish in seconds and are unaffected.
const LATEXDIFF_TIMEOUT_MS = 180000

export async function runLatexdiffFiles(oldPath, newPath, opts = {}) {
  try {
    const { stdout } = await execFileAsync(
      'latexdiff',
      // We read change markers without compiling the marked-up document.
      // The default float macros themselves contain \DIFadd{#1} and \DIFdel{#1}.
      ['--math-markup=0', '--encoding=utf8', '--preamble=/dev/null', oldPath, newPath],
      { timeout: LATEXDIFF_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024, ...opts },
    )
    return stdout
  } catch (e) {
    if (e?.code === 'ENOENT') {
      const err = new Error('latexdiff is not installed on this server')
      err.status = 503
      err.dependency = 'latexdiff'
      throw err
    }
    throw e
  }
}

// Keep git's source coordinates alongside latexdiff's semantic classification.
// In porcelain output, a context run advances both cursors. Newlines in a
// changed block need not occur on both sides, so resolve tokens independently
// from each hunk's old/new line starts.
function changedTokenRanges(patch, oldText, newText) {
  const sides = [oldText, newText].map(text => ({
    lines: text.split('\n'), line: 0, col: 0, changed: new Map(),
  }))
  let inHunk = false
  for (const row of patch.split('\n')) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row)
    if (hunk) {
      sides.forEach((side, i) => { side.line = Math.max(0, Number(hunk[i + 1]) - 1); side.col = 0 })
      inHunk = true
      continue
    }
    if (!inHunk || ![' ', '+', '-'].includes(row[0])) continue
    for (const [i, side] of sides.entries()) {
      if (row[0] === (i === 0 ? '+' : '-')) continue
      for (const match of row.slice(1).matchAll(/\S+/g)) {
        while (side.line < side.lines.length && !side.lines[side.line].slice(side.col).trim()) {
          side.line++
          side.col = 0
        }
        const line = side.lines[side.line] ?? ''
        const start = side.col + (line.slice(side.col).match(/^\s*/)?.[0].length ?? 0)
        if (!line.startsWith(match[0], start)) throw new Error('Cannot locate changed token in TeX source')
        side.col = start + match[0].length
        if (row[0] !== ' ') {
          if (!side.changed.has(side.line)) side.changed.set(side.line, [])
          side.changed.get(side.line).push([start, side.col])
        }
      }
    }
  }
  return sides.map(side => side.changed)
}

// A repeated phrase is identifiable when its changed source occurrences and
// semantic occurrences agree in count and order. Otherwise report ambiguity.
export function locateSemanticChanges(texts, source, ranges) {
  const lines = source.split('\n')
  const starts = [0]
  for (const line of lines) starts.push(starts.at(-1) + line.length + 1)
  const groups = new Map()
  for (const text of texts) {
    const key = text.trim().replace(/\s+/g, ' ')
    if (!groups.has(key)) groups.set(key, { count: 0, hits: [], used: 0 })
    groups.get(key).count++
  }
  for (const [key, group] of groups) {
    const pattern = key.split(' ').map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+')
    let index = 0
    for (const match of source.matchAll(new RegExp(pattern, 'g'))) {
      const start = match.index
      const end = start + match[0].length
      if ((/\w/.test(key[0]) && /\w/.test(source[start - 1] ?? '')) ||
          (/\w/.test(key.at(-1)) && /\w/.test(source[end] ?? ''))) continue
      while (starts[index + 1] <= start) index++
      let changed = false
      const spans = []
      for (let i = index; i < lines.length && starts[i] < end; i++) {
        const colStart = Math.max(0, start - starts[i])
        const colEnd = Math.min(lines[i].length, end - starts[i])
        if (colStart >= colEnd) continue
        spans.push({ lineNum: i + 1, colStart, colEnd })
        if (ranges.get(i)?.some(([a, b]) => a < colEnd && colStart < b)) changed = true
      }
      if (changed) group.hits.push({ start, end, spans })
    }
  }
  const spans = [], unmatched = []
  let lastEnd = 0
  for (const [index, text] of texts.entries()) {
    const group = groups.get(text.trim().replace(/\s+/g, ' '))
    const hit = group.hits[group.used++]
    if (group.count !== group.hits.length || !hit || hit.start < lastEnd) {
      unmatched.push({ index, reason: group.hits.length ? 'ambiguous occurrence or order' : 'no exact changed occurrence' })
      continue
    }
    spans.push(...hit.spans)
    lastEnd = hit.end
  }
  return { spans, total: texts.length, mapped: texts.length - unmatched.length, unmatched }
}

// Read one complete projection against its own input, retaining original UTF-16
// columns. latexdiff can change ordinary whitespace inside a marked deletion.
// Each non-space character must still occur at the same ordinal in the source.
function sourceProjection(source, changedRanges) {
  const spans = []
  const space = /[ \t\r\n]/
  let pos = 0, lineNum = 1, lineStart = 0
  function consume(text, marked = false) {
    let first = -1
    const firstSpan = spans.length
    for (let i = 0; i < text.length; i++) {
      if (space.test(text[i])) continue
      const gap = pos
      while (space.test(source[pos])) {
        if (source[pos++] === '\n') { lineNum++; lineStart = pos }
      }
      if (source[pos] !== text[i]) return false
      if (first < 0) first = pos
      else if (!marked && (pos > gap) !== space.test(text[i - 1])) return false
      if (marked) {
        const col = pos - lineStart
        if (spans.length === firstSpan || spans.at(-1).lineNum !== lineNum) {
          spans.push({ lineNum, colStart: col, colEnd: col + 1 })
        } else {
          spans.at(-1).colEnd = col + 1
        }
      }
      pos++
    }
    if (!marked) return true
    if (first < 0 || (/\w/.test(source[first]) && /\w/.test(source[first - 1] ?? '')) ||
        (/\w/.test(source[pos - 1]) && /\w/.test(source[pos] ?? ''))) return false
    return spans.slice(firstSpan).some(({ lineNum, colStart, colEnd }) =>
      changedRanges.get(lineNum - 1)?.some(([a, b]) => a < colEnd && colStart < b))
  }
  return { consume, spans, finished: () => !/[^ \t\r\n]/.test(source.slice(pos)) }
}

// Resolve ambiguous phrase searches only when ordinary marked blocks can be
// read back as BOTH complete inputs, including all intervening unchanged text.
// Other latexdiff constructs keep their existing incomplete-coverage result.
function locateProjectedChanges(diff, oldText, newText, removed, added) {
  if (oldText.includes('\\DIF') || newText.includes('\\DIF')) return null
  const sides = { del: sourceProjection(oldText, removed), add: sourceProjection(newText, added) }
  const context = text => sides.del.consume(text) && sides.add.consume(text)
  const marker = /\\DIF(add|del)(begin|end)?(FL)?(?![a-zA-Z])/g
  let active = null, last = 0, match
  while ((match = marker.exec(diff))) {
    const between = diff.slice(last, match.index)
    if (active ? /[^ \t\r\n]/.test(between) : !context(between)) return null
    const [, side, boundary, float] = match
    const block = side + (float ?? '')
    if (boundary === 'begin') {
      if (active) return null
      active = block
    } else if (boundary === 'end') {
      if (active !== block) return null
      active = null
    } else {
      if (active !== block || diff[marker.lastIndex] !== '{') return null
      const { content, nextI } = _readBraced(diff, marker.lastIndex + 1)
      if (nextI > diff.length || content.includes('\\DIF') || !sides[side].consume(content, true)) return null
      marker.lastIndex = nextI
    }
    last = marker.lastIndex
  }
  if (active || !context(diff.slice(last)) || !sides.del.finished() || !sides.add.finished()) return null
  return { addedSpans: sides.add.spans, deletedSpans: sides.del.spans }
}

/**
 * Build a diff highlight shape record WITHOUT writing it (pure).
 * Geometry and identity are exactly what _createHighlightShape writes;
 * whole-document callers publish the returned records themselves, once,
 * after every page succeeds — so a failed run writes nothing anywhere.
 */
function _buildHighlightShape(span, color, xColumnOffset, yColumnOffset, triggerId) {
  const start = _pdfToCanvas(span.page, span.xStart, span.y)
  const end = _pdfToCanvas(span.page, span.xEnd, span.y)
  const xs = start.x + xColumnOffset
  const xe = end.x + xColumnOffset
  const w  = Math.max(xe - xs, 4)
  const stableKey = triggerId.startsWith('whole-doc:')
    ? createHash('sha256').update(JSON.stringify({ triggerId, span, color, xColumnOffset, yColumnOffset })).digest('hex').slice(0, 24)
    : `${Date.now()}-${Math.random().toString(36).slice(2,8)}`
  const shapeId = `shape:diff-${stableKey}`
  return {
    id: shapeId, type: 'highlight', typeName: 'shape',
    x: xs, y: start.y + yColumnOffset - 3,
    rotation: 0, isLocked: false, opacity: 0.5,
    parentId: 'page:page', index: 'a1',
    props: {
      segments: [{ type: 'free', path: _encodeB64Path([{x:0,y:0,z:0.5},{x:w,y:0,z:0.5}]) }],
      color, size: 's', isComplete: true, isPen: false, scale: 1, scaleX: 1, scaleY: 1,
    },
    meta: { diffTrigger: triggerId, diffType: color.includes('green') ? 'addition' : 'deletion' },
  }
}

/** Create a single horizontal highlight shape and write it to the Yjs room. */
async function _createHighlightShape(docName, span, color, xColumnOffset, yColumnOffset, triggerId) {
  const shape = _buildHighlightShape(span, color, xColumnOffset, yColumnOffset, triggerId)
  await putShape(`doc-${docName}`, shape)
  return shape.id
}

const router = Router({ mergeParams: true })

// Operator tooling reads the original retained render, including its relative
// assets. This route never rebuilds a missing artifact or follows a selection.
router.get('/retained/:branch/:root/:buildId/*filePath', requireOperatorWrite, async (req, res) => {
  try {
    const { name: project, branch, root, buildId, filePath } = req.params
    const file = Array.isArray(filePath) ? filePath.join('/') : filePath
    const held = await retainedBuildFile({ project, branch, root, buildId, file })
    res.set('Cache-Control', 'private, max-age=31536000, immutable')
    res.set('X-Tlda-Source-Revision', held.provenance.sourceRevision)
    res.set('X-Tlda-Build-Id', held.provenance.buildId)
    res.sendFile(basename(held.path), { root: dirname(held.path), dotfiles: 'deny' }, (error) => {
      if (error && !res.headersSent) {
        res.status(404).json({ error: `Retained build unavailable: ${error.message}` })
      }
    })
  } catch (error) {
    res.status(404).json({ error: `Retained build unavailable: ${error.message}` })
  }
})

/**
 * GET /shadow/diff?ref1=<hash>&ref2=<hash> — Diff between two shadow repo refs.
 * ref2 defaults to HEAD if omitted.
 * NOTE: must be defined before /:id/diff or Express routes it as id="shadow".
 */
router.get('/shadow/diff', requireRead, async (req, res) => {
  const { name } = req.params
  const { ref1, ref2 = 'HEAD' } = req.query

  if (!ref1) return res.status(400).json({ error: 'ref1 is required' })
  // The refs went into a shell string, so a crafted ref ran commands. Accept
  // only commit hashes (as /shadow/source does) and HEAD, and call git
  // without a shell.
  const refPattern = /^(?:[0-9a-f]{7,40}|HEAD)$/i
  if (![ref1, ref2].every(r => typeof r === 'string' && refPattern.test(r))) {
    return res.status(400).json({ error: `ref1/ref2 must be commit hashes or HEAD; got ref1=${JSON.stringify(ref1)} ref2=${JSON.stringify(ref2)}` })
  }

  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  const repoDir = getShadowRepoDir(name)
  if (!await pathExists(join(repoDir, '.git'))) {
    return res.status(400).json({ error: 'Shadow repo not initialized for this project' })
  }

  try {
    res.json({ diff: await shadowDiff(repoDir, ref1, ref2), ref1, ref2 })
  } catch (e) {
    if (e.tooLarge) return res.status(422).json(e.tooLarge)
    res.status(500).json({ error: `shadow diff failed: ${e.message}` })
  }
})

export const SHADOW_DIFF_MAX_BYTES = 10 * 1024 * 1024

/**
 * The text diff between two shadow refs, or an error carrying `tooLarge` when
 * it exceeds `maxBytes`. The same request will exceed the limit every time,
 * so the refusal says so and carries the size of the change -- files,
 * insertions, deletions and the largest files -- read from git's numstat.
 */
export async function shadowDiff(repoDir, ref1, ref2, { maxBytes = SHADOW_DIFF_MAX_BYTES } = {}) {
  try {
    const { stdout } = await execFileAsync('git', ['diff', ref1, ref2], { cwd: repoDir, timeout: 15000, maxBuffer: maxBytes })
    return stdout
  } catch (e) {
    if (e?.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw e
    const { stdout } = await execFileAsync('git', ['diff', '--numstat', ref1, ref2], { cwd: repoDir, timeout: 15000, maxBuffer: 64 * 1024 * 1024 })
    const files = stdout.split('\n').filter(Boolean).map(line => {
      const [added, deleted, ...path] = line.split('\t')
      const binary = added === '-'
      return { path: path.join('\t'), added: binary ? null : Number(added), deleted: binary ? null : Number(deleted), binary }
    })
    const lines = f => (f.added || 0) + (f.deleted || 0)
    const err = new Error('diff too large')
    err.tooLarge = {
      error: 'diff too large',
      detail: `git diff ${ref1} ${ref2} exceeds ${maxBytes} bytes; this request will fail the same way on every retry`,
      ref1, ref2, limitBytes: maxBytes, retryable: false,
      files: files.length,
      insertions: files.reduce((n, f) => n + (f.added || 0), 0),
      deletions: files.reduce((n, f) => n + (f.deleted || 0), 0),
      binaryFiles: files.filter(f => f.binary).length,
      largest: [...files].sort((a, b) => lines(b) - lines(a)).slice(0, 10),
    }
    throw err
  }
}

/**
 * GET /shadow/bridge?from=<hash>&to=<hash> — the builds between two versions,
 * oldest first, each with the files it changed and who changed them.
 *
 * This is the edit bridge's one read. It answers a question `/shadow` cannot:
 * that route walks back from the tip by a count and has no cursor, by a
 * decision written into it, so it can say what the recent builds are and never
 * what happened between two chosen ones.
 *
 * Provenance is joined here rather than shipped as a second resource because
 * the join is a server fact: neither repository records an author. A shadow
 * commit says `Build at <time>`; the daemon's revision commit says `tlda
 * project revision`; the git author is whoever's identity the machine holds.
 * The only record of who edited a file is the activity event the daemon
 * stamps with the project and the project-relative path.
 *
 * A build with no matching activity returns an empty `editors` array and is a
 * perfectly ordinary build -- edits predating the event store, edits made by a
 * person outside a bound checkout, and edits whose path the daemon could not
 * resolve all land there. It is not an error and it must not be presented as
 * one. Nothing here infers an author it was not told.
 */
router.get('/shadow/bridge', requireRead, async (req, res) => {
  const { name } = req.params
  const from = String(req.query.from || '')
  const to = String(req.query.to || '')

  if (!from || !to) return res.status(400).json({ error: 'from and to are required' })

  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  try {
    // Both endpoints are resolved BEFORE the range is walked, and not
    // concurrently with it. Run together, an unknown ref makes `git log`
    // throw first and the caller gets a 500 quoting a git command line
    // instead of being told which version does not exist -- measured on a
    // running server, which is the only place the ordering shows.
    const fromTime = await versionTimestamp(name, from)
    if (fromTime === null) return res.status(404).json({ error: `Unknown version: ${from}` })
    if (await versionTimestamp(name, to) === null) {
      return res.status(404).json({ error: `Unknown version: ${to}` })
    }
    const builds = await listVersionRange(name, from, to)

    // One store read for the whole interval, attributed below. Per-build reads
    // would be one query per build, and a bridge over a busy week is hundreds.
    //
    // The window is the earliest and latest time in the range rather than its
    // first and last entries, because commit order is topological and commit
    // TIME need not agree with it -- a clock adjustment on the box, or a
    // rebuilt history, is enough. Taking the ends on faith produced a window
    // that started after it finished, which is not an error anywhere: the
    // query is simply empty and every build truthfully reports no author.
    // Silent, and indistinguishable from a project no agent has touched.
    const fleetStore = req.app.locals.fleetStore
    const times = [fromTime, ...builds.map(build => build.timestamp)]
    const activity = fleetStore
      ? await fleetStore.listSourceEditActivity({
        project: name,
        sinceMs: Math.min(...times),
        untilMs: Math.max(...times),
      })
      : []

    // The attribution itself lives in edit-bridge-attribution.mjs and is
    // pinned by tests there. It is the only step of this route that decides
    // rather than reads, so it is the only part that can be confidently wrong.
    const withEditors = attributeEditsToBuilds(builds, editsFromActivity(activity))

    // Cards name agents, never fleet ids -- a friendly name is the pointer and
    // the id is the address. Looked up by the ids actually present, which is a
    // handful, rather than by reading the whole roster.
    const editorIds = [...new Set(withEditors.flatMap(b => b.editors.map(e => e.agentId)).filter(Boolean))]
    const agents = editorIds.length && fleetStore ? await fleetStore.getAgentsByIds(editorIds) : []
    const nameById = new Map(agents.map(agent => [agent.id, agent.friendly_name || null]))

    res.json({
      project: name,
      from,
      to,
      fromTimestamp: fromTime,
      builds: withEditors.map(({ patch, ...build }) => ({
        ...build,
        // What the edit DID, which is the question the card is named for. The
        // patch itself is not sent: the card shows the prose that changed, and
        // shipping every build's full diff to render a two-line excerpt is the
        // payload doing the opposite of what §11's "visually compact" asks.
        change: summarizeChange(patch),
        editors: build.editors.map(editor => ({
          ...editor,
          name: nameById.get(editor.agentId) || null,
        })),
      })),
    })
  } catch (e) {
    res.status(500).json({ error: `shadow bridge failed: ${e.message}` })
  }
})

/**
 * POST /shadow/bridge/annotate — write a note on one build of a bridge.
 *
 * The spec's §14: an agent reads an interval and annotates it -- groups edits,
 * summarises a run, flags a likely mistake -- without touching the document.
 * That is how the cheap organisational work in §1 is supposed to get done, and
 * until this existed only a person clicking in a browser could record anything.
 *
 * It writes the same card a person writes on, found by the same id, so an
 * agent's note and a reader's note are one object rather than two surfaces
 * that have to be reconciled. Writing while the bridge is closed is normal:
 * the card is created, and opening the bridge later finds it and keeps it.
 *
 * `author` is required and is not decoration. A card where an agent's guess
 * and a person's judgement look identical is lying about the one thing it
 * exists to say, which is the same rule as never inventing an author for a
 * build.
 */
router.post('/shadow/bridge/annotate', requireOperatorWrite, async (req, res) => {
  const { name } = req.params
  const hash = String(req.body?.hash || '')
  const note = String(req.body?.note ?? '')
  const author = String(req.body?.author || '').trim()

  if (!/^[0-9a-f]{7,40}$/i.test(hash)) {
    return res.status(400).json({ error: 'hash must be a Git commit hash' })
  }
  if (!author) return res.status(400).json({ error: 'author is required — an unsigned note is not one' })

  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  // The build has to exist, or the note is about nothing. Cheap, and it stops
  // a typo becoming a card nobody can explain.
  if (await versionTimestamp(name, hash) === null) {
    return res.status(404).json({ error: `Unknown version: ${hash}` })
  }

  const hash7 = hash.slice(0, 7)
  const shapeId = `shape:edit-card-${hash7}`
  try {
    await upsertShape(`doc-${name}`, shapeId, (current) => {
      const base = current || {
        id: shapeId,
        typeName: 'shape',
        type: 'edit-card',
        x: 0,
        y: 0,
        rotation: 0,
        index: 'a1',
        parentId: 'page:page',
        isLocked: false,
        opacity: 1,
        meta: {},
        props: {
          w: EDIT_CARD_W, h: EDIT_CARD_H, hash, timestamp: 0,
          filesJson: '[]', editorsJson: '[]', note: '', noteAuthor: '',
        },
      }
      // Only the note and its author. Everything else on the card is what the
      // bridge read from history, and an annotator does not get to change it.
      return { ...base, props: { ...base.props, note, noteAuthor: note.trim() ? author : '' } }
    })
    res.json({ ok: true, project: name, hash, shapeId, author })
  } catch (e) {
    res.status(500).json({ error: `annotate failed: ${e.message}` })
  }
})

/**
 * GET /shadow/source?version=<hash>&file=<project-relative-path>
 * Read one source file from the per-project Git history.
 */
router.get('/shadow/source', requireRead, async (req, res) => {
  const { name } = req.params
  const version = String(req.query.version || '')
  const file = String(req.query.file || '')

  if (!/^[0-9a-f]{7,40}$/i.test(version)) {
    return res.status(400).json({ error: 'version must be a Git commit hash' })
  }
  if (!file) return res.status(400).json({ error: 'file is required' })

  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  try {
    validateSourceFilePath(name, file)
  } catch (e) {
    return res.status(400).json({ error: e.message })
  }

  try {
    const { repoDir, input, revision, sourceRevision = revision, timestamp, producerAcceptSeq } = await historicalRenderInput(name, version)
    const { stdout } = await execFileAsync(
      'git',
      ['show', `${input}:${file}`],
      { cwd: repoDir, encoding: 'utf8', timeout: 10000, maxBuffer: 20 * 1024 * 1024 },
    )
    res.json({ project: name, version, sourceRevision, input, ...(producerAcceptSeq && { producerAcceptSeq }), timestamp, file, content: stdout })
  } catch (e) {
    res.status(404).json({ error: `Could not read ${file} at ${version}: ${e.message}` })
  }
})

/**
 * GET /shadow/:hash7/quarto?root=<root> — render a Quarto root as it was at a
 * shadow version (once; cached), and say where the page is served. The compare
 * view calls this before pointing a frame at the page, so the wait is a
 * request it can show as loading rather than a blank frame.
 */
router.get('/shadow/:hash7/quarto', requireRead, async (req, res) => {
  const { name, hash7 } = req.params
  const root = String(req.query.root || '')
  if (!/^[0-9a-f]{7,40}$/i.test(hash7)) return res.status(400).json({ error: 'version must be a commit hash' })
  if (!root) return res.status(400).json({ error: 'root is required' })
  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  try {
    validateSourceFilePath(name, root)
  } catch (e) {
    return res.status(400).json({ error: e.message })
  }
  try {
    const { ensureHistoricalPage } = await import('../lib/historical-page.mjs')
    const fleetStore = req.app?.locals?.fleetStore
    const resolveAgentNames = fleetStore ? () => fleetStore.getAgentDisplayNames() : null
    const { page } = await ensureHistoricalPage(name, hash7, root, console.log, { resolveAgentNames })
    res.json({ hash7, root, page, url: `/docs/${encodeURIComponent(name)}/history/shadow-${hash7}/quarto/${page}` })
  } catch (e) {
    res.status(422).json({ error: `Version ${hash7} of ${root} did not render: ${e.message}` })
  }
})

/**
 * GET /shadow/:hash7/lookup — SyncTeX lookup table for a shadow version.
 * Returns the lookup.json if compiled with synctex, 404 if not available.
 */
router.get('/shadow/:hash7/lookup', requireRead, async (req, res) => {
  const { name, hash7 } = req.params

  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  // Use the ensure system: chains lookup → synctex → DVI → source.
  const texBase = defaultTexTarget(project)?.texBase || 'main'
  const ctx = historicalCtx(name, hash7, texBase)
  ensure(ctx, `${texBase}-lookup.json`)
    .then(async lookupPath => {
      const data = await readFile(lookupPath, 'utf8')
      res.setHeader('Content-Type', 'application/json')
      res.send(data)
    })
    .catch(e => {
      console.warn(`[history] lookup build failed (${name}@${hash7}):`, e.message)
      res.status(404).json({ error: 'Lookup not available', detail: e.message })
    })
})

/**
 * GET /shadow/:hash7/meta — Page count and compile status for a shadow version.
 * Projects with a per-target build record get measured per-target counts:
 * { pages, targets: [{ texBase, pages }], hash7, compiledAt }, with pages the
 * sum across targets. Anything else keeps the legacy scalar behavior below.
 */
router.get('/shadow/:hash7/meta', requireRead, async (req, res) => {
  const { name, hash7 } = req.params

  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  const shadowDir = join(projectDir(name), 'history', `shadow-${hash7}`)
  const liveTargets = Array.isArray(project.targets) ? project.targets.filter(t => t?.texBase) : []

  // Every live-record target gets its historical count measured: sidecars
  // when present, otherwise the sidecar ensure-recipe (which backfills from
  // the existing DVI's postamble, or compiles first when no DVI exists).
  // A document added later has no pages in this revision. The historical root
  // resolver distinguishes that absence (after following renames) from an
  // unreadable history or failed compile, which must still fail loudly.
  if (liveTargets.length > 0) {
    const targets = []
    for (const t of liveTargets) {
      let sidecar = await readJsonOr(join(shadowDir, `${t.texBase}.meta.json`), null)
      if (!sidecar || !Number.isInteger(sidecar.pages) || sidecar.pages < 1) {
        try {
          await ensure(historicalCtx(name, hash7, t.texBase), `${t.texBase}.meta.json`)
        } catch (e) {
          if (e.code === 'HISTORICAL_DOCUMENT_ABSENT') continue
          return res.status(500).json({ error: `Historical build failed for target ${t.texBase}: ${e.message}` })
        }
        sidecar = await readJsonOr(join(shadowDir, `${t.texBase}.meta.json`), null)
      }
      if (!sidecar || !Number.isInteger(sidecar.pages) || sidecar.pages < 1) {
        return res.status(500).json({ error: `No measured historical page count for target ${t.texBase}` })
      }
      // Labels as this revision compiled them; null for a version whose
      // sidecar predates their recording (not today's labels in their place).
      targets.push({ texBase: t.texBase, pages: sidecar.pages, labels: Array.isArray(sidecar.labels) ? sidecar.labels : null })
    }
    if (targets.length === 0) {
      let selected
      try {
        selected = await historicalRenderInput(name, hash7)
      } catch (error) {
        return res.status(409).json({ error: error.message })
      }
      if (!selected.named) {
        return res.status(409).json({
          error: `Historical version ${hash7}: the recorded projection contains none of the selected document roots. The producing build input and rendered root could not be verified for this selection.`,
        })
      }
      return res.status(404).json({ error: `No selected document root in the verified build input ${selected.input} for ${name}@${hash7}` })
    }
    const total = targets.reduce((sum, t) => sum + t.pages, 0)
    return res.json({ pages: total, targets, hash7, compiledAt: Date.now() })
  }

  const metaPath = join(shadowDir, 'meta.json')
  if (await pathExists(metaPath)) {
    const meta = await readJsonOr(metaPath, null)
    if (meta) return res.json(meta)
  }

  // Not yet compiled — check if cached SVGs exist (older entries from cacheSvgSnapshot)
  const svgDir = join(projectDir(name), 'history', `shadow-${hash7}`)
  if (await pathExists(svgDir)) {
    const svgs = (await readdir(svgDir)).filter(f => /page-\d+\.svg$/.test(f))
    if (svgs.length > 0) {
      return res.json({ pages: svgs.length, hash7, compiledAt: null })
    }
  }

  res.json({ pages: null, hash7 })
})

/**
 * GET /shadow — List recent shadow repo versions.
 * ?timestamp=<unix_ms> — find the version active at that time.
 * ?limit=<n> — max entries (default 20).
 */
router.get('/shadow', requireRead, async (req, res) => {
  const { name } = req.params
  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  const ts = req.query.timestamp ? parseInt(req.query.timestamp, 10) : null
  const limit = parseInt(req.query.limit, 10) || 20

  try {
    if (ts) {
      const version = await versionAt(name, ts)
      res.json({ version })
    } else {
      // Ask for one more than we will return, so overflow is known without a
      // second count. `versions` is unchanged — the extra row is dropped here.
      // Length alone cannot prove exhaustion, because listVersions filters the
      // init commit out after its own limit, so only a strict overshoot is
      // treated as "there is more".
      const probed = await listVersions(name, { limit: limit + 1 })
      const paged = probed.length > limit
      const versions = paged ? probed.slice(0, limit) : probed
      res.json({
        versions,
        page_limited: paged,
        // No cursor exists on this surface: listVersions takes a limit and
        // nothing else, so there is no way to ask for the page after this one.
        // Saying that is the honest announcement; printing a cursor parameter
        // that does not exist would be a call the reader cannot make.
        pagination: announcePageJson({
          shown: versions.length,
          total: paged ? null : versions.length,
          noun: 'version',
          nextCursor: paged ? 'more' : null,
          nextCall: paged
            ? `GET ?limit=${limit * 2} — this surface has no cursor, so a larger limit is the only continuation.`
            : null,
        }),
      })
    }
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/**
 * GET /source-revisions?limit=<n> — the project's accepted source revisions,
 * newest first, as the same `{ hash, timestamp, message }` rows `/shadow`
 * returns for builds.
 *
 * **The scrubber's own list cannot answer this.** `/shadow` lists builds, and
 * a project's builds begin when it was linked, so on `bregman-duality` that
 * list reaches 2026-10-31 and the manuscript it was assembled from, written
 * from April onward, is not in it at all. This route reads the accepted source
 * history instead, which is the one that goes back as far as the writing does.
 *
 * Ancestry of the accepted head, so every row named here is a revision the
 * comparison routes will accept: `/source-changes` admits only revisions in
 * the accepted history, and `historicalRepoDir` extracts from the same
 * repository this walks.
 */
router.get('/source-revisions', requireRead, async (req, res) => {
  const { name } = req.params
  if (!await readProject(name)) return res.status(404).json({ error: 'Project not found' })
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 2000)
  try {
    const git = await (await sourceLifecycleStore(name)).gitRepository()
    const head = await git.head(name)
    if (!head) return res.json({ versions: [], head: null })
    const { stdout } = await execFileAsync(
      'git',
      ['--git-dir', git.gitDir, 'log', '--format=%H %at %s', '-n', String(limit), head],
      { encoding: 'utf8', timeout: 15000, maxBuffer: 10 * 1024 * 1024 },
    )
    const versions = stdout.trim().split('\n').filter(Boolean).map(line => {
      const [hash, unixTime, ...messageParts] = line.split(' ')
      return { hash, timestamp: parseInt(unixTime, 10) * 1000, message: messageParts.join(' ') }
    })
    res.set('Cache-Control', 'no-store')
    res.json({ versions, head })
  } catch (e) {
    res.status(503).json({ error: `Source revisions unavailable for ${name}: ${e.message}` })
  }
})

/**
 * GET /shadow/at?time=<string> — Find version at a time string.
 * time can be ISO, unix ms, or relative like "20 minutes ago".
 */
router.get('/shadow/at', requireRead, async (req, res) => {
  const { name } = req.params
  const { time } = req.query
  if (!time) return res.status(400).json({ error: 'time is required' })

  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  try {
    // If time is a pure number string, treat as unix milliseconds so git
    // doesn't interpret it as a literal year-58000 date string.
    const parsedTime = /^\d+$/.test(time) ? parseInt(time, 10) : time
    const version = await versionAt(name, parsedTime)
    res.json({ version })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/**
 * POST /shadow/:ref/checkout — Restore source at a shadow repo ref.
 * Extracts source from shadow repo, copies to project source dir, triggers a build.
 */
router.post('/shadow/:ref/checkout', requireOperatorWrite, async (req, res) => {
  const { name, ref } = req.params
  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  try {
    const tmpDir = await checkoutSource(name, ref)
    await submitHistorySnapshot(req, name, tmpDir)
    await rm(tmpDir, { recursive: true, force: true })

    // Tell the viewer it's showing a pinned old version (cleared when daemon pushes fresh files)
    broadcastSignal(`doc-${name}`, 'signal:view-pin', { ref: ref.slice(0, 7), timestamp: Date.now() })

    res.json({ ok: true, ref, message: `Source restored to ${ref.slice(0, 7)}, build triggered` })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/**
 * POST /shadow/:ref/revert — Permanent revert.
 * Like /checkout but ALSO writes to the author's working copy (project.sourceDir)
 * so the watcher picks up the restored files and doesn't overwrite them on next edit.
 * Destructive: overwrites any uncommitted changes in project.sourceDir.
 */
router.post('/shadow/:ref/revert', requireOperatorWrite, async (req, res) => {
  const { name, ref } = req.params
  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  try {
    const tmpDir = await checkoutSource(name, ref)
    const authorDir = project.sourceDir

    // Also write to author's working copy — this is what makes revert permanent
    const authorDirExists = !!(authorDir && await pathExists(authorDir))
    if (authorDirExists) {
      for (const entry of await readdir(tmpDir)) {
        if (entry === '.gitignore') continue
        const dest = join(authorDir, entry)
        await cp(join(tmpDir, entry), dest, { recursive: true })
      }
    }

    await submitHistorySnapshot(req, name, tmpDir)
    await rm(tmpDir, { recursive: true, force: true })

    res.json({
      ok: true,
      ref,
      author_dir_updated: authorDirExists,
      message: `Reverted to ${ref.slice(0, 7)} — server source + author working copy updated, build triggered`,
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/**
 * POST /diff-region — Word-level diff between current and historical version in a page region.
 *
 * Body: { hash7, page, pdfYMin, pdfYMax, columnX, triggerId, publish? }
 * Response: { shapeIds: string[] } plus, when publish is false, { shapes }
 *
 * Uses synctex reverse lookup → latexdiff → forward lookup → creates highlight shapes.
 *
 * With publish:false the server writes nothing and returns the computed shape
 * records for the caller to publish itself. Failure behavior is unchanged:
 * any error status aborts the run with no partial writes to clean up.
 */
/**
 * Source-relative path for a synctex-recorded input, or null when the
 * recorded path cannot be mapped. Both diff sides share this: the current
 * read joins it onto the source dir, the historical `git show` uses it
 * directly. No main-file substitution anywhere — distinct inputs must
 * resolve to distinct files, and an unmappable input fails explicitly
 * at the call site rather than silently comparing the wrong source.
 *
 * A synctex records the absolute path of each input AT BUILD TIME. Builds
 * run in an ephemeral instance directory, so that path is usually gone by
 * the time anyone asks for a diff. Measured on the deployed box:
 *
 *   Cannot read current source: ENOENT: no such file or directory,
 *   open '/tmp/tlda-build-instance-QMhD52/build-card-proof/source/main.tex'
 *
 * which the user saw as `Show diff` turning into `Diff failed`.
 *
 * The mapping is the instance layout itself (build-instance.mjs):
 * instances are mkdtemp'd under a stable `tlda-build-instance-` prefix
 * and assemble `<instance>/<name>/source/<tree>`, so the tail after
 * `/<name>/source/` is the source-relative path. In-place builds record
 * source-dir paths, which map by prefix strip. Anything else — including
 * relative inputs, whose relativeness the synctex parse already destroyed
 * by resolving against the server CWD — is unmappable and returns null.
 */
export function synctexInputToRel(hitFileAbsolute, srcDir) {
  // Path-boundary prefix: a sibling whose name merely begins with the same
  // text (source-evil/, source2/) is not inside the project source.
  const root = srcDir.endsWith('/') ? srcDir : srcDir + '/'
  if (hitFileAbsolute && hitFileAbsolute.startsWith(root)) {
    return hitFileAbsolute.slice(root.length)
  }
  const m = hitFileAbsolute && hitFileAbsolute.match(/\/tlda-build-instance-[^/]*\/[^/]+\/source\/(.+)$/)
  if (m) {
    const segs = m[1].split('/').filter(seg => seg && seg !== '.')
    if (segs.length > 0 && !segs.some(seg => seg === '..')) return segs.join('/')
  }
  return null
}

/**
 * Where to read a project's CURRENT source for a synctex hit.
 *
 * Resolution follows the recorded path via synctexInputToRel; an
 * unmappable input throws, and the route turns that into an explicit
 * per-input failure. mainFile is retained for signature compatibility
 * (callers pass the resolved target's main) but no input resolves to it
 * by default: distinct inputs must compare distinct sources.
 */
export function resolveCurrentSourcePath(hitFileAbsolute, srcDir, mainFile) {
  const rel = synctexInputToRel(hitFileAbsolute, srcDir)
  if (rel == null) {
    throw new Error(
      `Cannot map synctex input to project source: ${hitFileAbsolute || '(missing path)'}` +
      (mainFile ? ` (target main: ${mainFile})` : ''),
    )
  }
  return join(srcDir, rel)
}

/**
 * Measured historical page count for one target: its sidecar when present,
 * otherwise the sidecar ensure-recipe (DVI-postamble backfill, or compile
 * first when no DVI exists). Throws with target context when the
 * measurement fails; returns zero when the root did not exist, and null
 * only when an existing target has no measured count.
 */
async function _historicalTargetPages(name, hash7, texBase, cachedOnly) {
  const shadowDir = join(projectDir(name), 'history', `shadow-${hash7}`)
  const sidecarPath = join(shadowDir, `${texBase}.meta.json`)
  let sidecar = await readJsonOr(sidecarPath, null)
  if (!sidecar || !Number.isInteger(sidecar.pages) || sidecar.pages < 1) {
    try {
      await ensure({ ...historicalCtx(name, hash7, texBase), cachedOnly }, `${texBase}.meta.json`)
    } catch (e) {
      if (e.code === 'HISTORICAL_DOCUMENT_ABSENT') return 0
      if (cachedOnly) throw e
      throw new Error(`Historical build failed for target ${texBase}: ${e.message}`)
    }
    sidecar = await readJsonOr(sidecarPath, null)
  }
  if (!sidecar || !Number.isInteger(sidecar.pages) || sidecar.pages < 1) return null
  return sidecar.pages
}

/**
 * When one side of a latexdiff comparison is empty (a later-added or removed
 * document) and the other side is a standalone LaTeX document with a preamble
 * (`\begin{document}` ... `\end{document}`), supply a matching empty-body
 * document so latexdiff diffs the document body instead of failing with
 * "Either both texts must have preamble or neither text must have the preamble."
 * Fragment inputs without `\begin{document}` (e.g. `\input` files or `.bbl`)
 * remain untouched.
 */
export function normalizeLatexdiffPair(historicalFull, currentFull) {
  const matchEmpty = (side, other) => {
    if (side.trim() !== '') return side
    const m = /\\begin\s*\{\s*document\s*\}/.exec(other)
    if (!m) return side
    const preamble = other.slice(0, m.index) || '%\n'
    return `${preamble}${m[0]}\n\\end{document}\n`
  }
  return {
    oldText: matchEmpty(historicalFull, currentFull),
    newText: matchEmpty(currentFull, historicalFull),
  }
}

/**
 * latexdiff on a full old/new file pair. Shared by the .tex per-file loop
 * and the .bbl branch; errors propagate raw for the call site to format.
 */
export async function _latexdiffFullFiles(historicalFull, currentFull, locate = false) {
  const { oldText, newText } = normalizeLatexdiffPair(historicalFull, currentFull)
  if (historicalFull === currentFull) return locate ? { addedSpans: [], deletedSpans: [] } : { addTexts: [], delTexts: [] }
  const dir = await mkdtemp(join(tmpdir(), 'tlda-ldiff-'))
  const tmpOld = join(dir, 'old.tex')
  const tmpNew = join(dir, 'new.tex')
  try {
    await writeFile(tmpOld, oldText)
    await writeFile(tmpNew, newText)
    const ldOut = await runLatexdiffFiles(tmpOld, tmpNew)
    const parsed = _parseDiffOutput(ldOut)
    if (!locate) return parsed
    let patch = ''
    try {
      await execFileAsync('git', ['diff', '--no-index', '--no-ext-diff', '--no-color', '-U0', '--word-diff=porcelain', '--word-diff-regex=[^[:space:]]+', '--', tmpOld, tmpNew], { maxBuffer: 20 * 1024 * 1024 })
    } catch (error) {
      if (error.code !== 1 || typeof error.stdout !== 'string') throw error
      patch = error.stdout
    }
    const [removed, added] = changedTokenRanges(patch, oldText, newText)
    const additions = locateSemanticChanges(parsed.addTexts, newText, added)
    const deletions = locateSemanticChanges(parsed.delTexts, oldText, removed)
    if (additions.unmatched.length || deletions.unmatched.length) {
      const projected = locateProjectedChanges(ldOut, oldText, newText, removed, added)
      if (projected) return projected
      const { spans: addedSpans, ...addedCoverage } = additions
      const { spans: deletedSpans, ...deletedCoverage } = deletions
      const error = new Error(`Exact source mapping incomplete: additions ${additions.mapped}/${additions.total}, deletions ${deletions.mapped}/${deletions.total}`)
      error.coverage = { additions: addedCoverage, deletions: deletedCoverage }
      throw error
    }
    return { addedSpans: additions.spans, deletedSpans: deletions.spans }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// Reuse only pure source-coordinate results within the lifetime of the loaded
// render map. Every page still reads its own source and verifies its BBL pair.
const comparisonsByRenderMap = new WeakMap()
export async function compareRenderSources(renderMap, before, after, compare = _latexdiffFullFiles) {
  if (!renderMap || before === after) return compare(before, after, true)
  let entries = comparisonsByRenderMap.get(renderMap)
  if (!entries) {
    entries = new Map()
    comparisonsByRenderMap.set(renderMap, entries)
  }
  const digest = text => createHash('sha256').update(text).digest('hex')
  const key = digest(before) + digest(after)
  if (entries.has(key)) return entries.get(key)
  const pending = compare(before, after, true)
  if (entries.size >= 32) entries.delete(entries.keys().next().value)
  entries.set(key, pending)
  try {
    const result = await pending
    if (result.addedSpans.length + result.deletedSpans.length > 10000 && entries.get(key) === pending) entries.delete(key)
    return result
  } catch (error) {
    if (entries.get(key) === pending) entries.delete(key)
    throw error
  }
}

function _latexdiffErrorBody(e, file) {
  if (e.coverage) return [422, { error: 'Incomplete TeX diff coverage', detail: `${file}: ${e.message}`, coverage: e.coverage }]
  const status = e?.status || 500
  const detail = e?.stderr ? String(e.stderr).trim() : String(e?.message || e)
  return [status, {
    error: status === 503 ? 'history diff dependency unavailable' : 'latexdiff failed',
    dependency: e?.dependency || 'latexdiff',
    detail,
  }]
}

/**
 * Historical generated-bibliography read for one target: lines plus the
 * file identity labeled atomically at open. The recipe preserves the
 * shadow .bbl for fresh builds and backfills older caches behind both
 * gates; every failure throws with its cause (target context here, recipe
 * reason inside). Never null: a missing file after a successful ensure is
 * a real error, not an absence.
 */
async function _historicalBblLines(name, hash7, texBase, cachedOnly) {
  const bblName = `${texBase}.bbl`
  let bblPath
  try {
    bblPath = await ensure({ ...historicalCtx(name, hash7, texBase), cachedOnly }, bblName)
  } catch (e) {
    throw new Error(`Historical bibliography unavailable for target ${texBase} at ${hash7}: ${e.message}`)
  }
  // Labeled like the current read (one sync block): the branch re-stats
  // both shadow files at check time, so any rewrite between this read and
  // the check refuses rather than mixing.
  try {
    const bblFd = openSync(bblPath, 'r')
    try {
      const lines = readFileSync(bblFd, 'utf8').split('\n')
      const st = fstatSync(bblFd)
      return { lines, path: bblPath, ino: st.ino, mtimeMs: st.mtimeMs }
    } finally {
      closeSync(bblFd)
    }
  } catch (e) {
    throw new Error(`Cannot read ensured historical ${bblName} at ${bblPath}: ${e.message}`)
  }
}

/**
 * True only when git successfully reads this revision's tree and names
 * nothing for the exact path. The global literal-pathspecs flag pins the
 * path argument to literal interpretation; only the strictly empty result
 * establishes absence. Command failure, non-empty output, and malformed
 * results all return false so the caller retains its error.
 */
async function historicalPathAbsent(repoDir, hash7, relPath) {
  let out
  try {
    ({ stdout: out } = await execFileAsync('git', ['--literal-pathspecs', 'ls-tree', hash7, '--', relPath], { cwd: repoDir, encoding: 'utf8', timeout: 10000 }))
  } catch {
    return false
  }
  return out === ''
}

function recordedRelativePath(path, srcDir, name, historical) {
  if (!path) return null
  if (historical) {
    // extractHistoricalTree calls mkdtemp on the service's temp directory
    // with the producing input, which need not equal the selected revision.
    if (historical.extractPrefix && path.startsWith(historical.extractPrefix)) {
      const rel = /^[a-zA-Z0-9]{6}\/(.+)$/.exec(path.slice(historical.extractPrefix.length))
      if (rel) return rel[1]
    }
    // Previously published maps carry the selected revision and Date.now().
    const prefix = '/tlda-shadow-' + name + '-' + historical.version + '-'
    const index = path.lastIndexOf(prefix)
    if (index >= 0) return /^\d{13}\/(.+)$/.exec(path.slice(index + prefix.length))?.[1] ?? null
  }
  if (path.includes('/tlda-build-instance-') && !path.includes('/' + name + '/source/')) return null
  return synctexInputToRel(path, srcDir)
}

function exactInputId(map, file, srcDir, name, historical) {
  const ids = [...(map?.recordedInputMap ?? [])]
    .filter(([, path]) => recordedRelativePath(path, srcDir, name, historical) === file)
  return ids.length === 1 ? ids[0][0] : null
}

async function publishedTexInput(name, occurrence) {
  const stamp = readPublishedAcceptSeq(outputDir(name))
  if (!Number.isSafeInteger(stamp) || stamp < 1 || stamp !== occurrence?.acceptSeq) {
    throw new Error('displayed acceptance does not match the published build stamp')
  }
  const sentinel = await getRecord(`doc-${name}`, 'shape:doc-version--sentinel')
  const props = sentinel?.props
  if (sentinel?.type !== 'doc-version' || !/^[0-9a-f]{40}$/.test(props?.sourceRevision ?? '') ||
      !Number.isFinite(props.buildReadyAt) ||
      ['sourceRevision', 'commitHash', 'acceptSeq', 'buildReadyAt'].some(key => props[key] !== occurrence[key])) {
    throw new Error('displayed acceptance does not identify the published source occurrence')
  }
  return historicalRenderInput(name, props.sourceRevision)
}

router.post('/diff-region', requireRead, async (req, res) => {
  const { name } = req.params
  const { hash7, page, pdfYMin, pdfYMax, columnX = 848, shadowYOffset = 0, triggerId = '', publish = true } = req.body ?? {}

  if (!hash7 || page == null || pdfYMin == null || pdfYMax == null) {
    return res.status(400).json({ error: 'Required: hash7, page, pdfYMin, pdfYMax' })
  }

  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  // Records mode (whole-document): compute only, write nothing. Divider
  // callers send the default publish:true and keep the legacy putShape path.
  const wantRecords = publish === false
  const wholeDocument = wantRecords && typeof triggerId === 'string' && triggerId.startsWith('whole-doc:')
  const wholePage = wholeDocument && pdfYMin === 0 && pdfYMax === _PDF_HEIGHT
  if (wholePage && !Object.hasOwn(req.body, 'currentOccurrence')) {
    return res.status(428).json({
      error: 'Reload this tab to use Show diff',
      detail: 'The request is missing proof of the displayed version. Reload the paper and try again.',
    })
  }

  // 0. Resolve the requested GLOBAL page to its target block and LOCAL page.
  // Both callers (whole-document loop, divider) address global pages; the
  // build's per-target record is the block layout. Projects without one
  // keep global == local exactly as today.
  const liveTargets = Array.isArray(project.targets) ? project.targets.filter(t => t?.texBase) : []
  let texBase = defaultTexTarget(project)?.texBase || 'main'
  let local = page
  let currentOffset = 0
  if (liveTargets.length > 0) {
    let remaining = page
    let found = false
    for (const t of liveTargets) {
      if (!Number.isInteger(t.pages) || t.pages < 1) {
        return res.status(500).json({ error: `Target layout unknown: no page count for target ${t.texBase}` })
      }
      if (remaining <= t.pages) {
        texBase = t.texBase
        local = remaining
        found = true
        break
      }
      remaining -= t.pages
      currentOffset += t.pages
    }
    if (!found) {
      const total = liveTargets.reduce((sum, t) => sum + t.pages, 0)
      return res.status(404).json({ error: `Page ${page} is outside the ${liveTargets.length}-target layout (${total} pages)` })
    }
  }

  // Historical block offset for deletion-side canvas placement: the shadow
  // column stacks measured historical counts in the same target order.
  // Sidecars are the single authority; a missing one is built on demand
  // (coalesced with the column's own ensure), never substituted.
  let historicalOffset = 0
  let historicalTargetAbsent = false
  let historicalTargetPages
  if (liveTargets.length > 0) {
    try {
      for (const t of liveTargets) {
        if (t.texBase === texBase) break
        const histPages = await _historicalTargetPages(name, hash7, t.texBase, wholePage)
        if (histPages == null) {
          return res.status(500).json({ error: `No measured historical page count for target ${t.texBase}` })
        }
        historicalOffset += histPages
      }
      // A later-added document has only additions and needs no deletion map.
      const ownHistPages = await _historicalTargetPages(name, hash7, texBase, wholePage)
      if (ownHistPages == null) {
        return res.status(500).json({ error: `No measured historical page count for target ${texBase}` })
      }
      historicalTargetPages = ownHistPages
      historicalTargetAbsent = ownHistPages === 0
    } catch (e) {
      return res.status(wholePage ? 422 : 500).json({ error: e.message })
    }
  }

  // 1. Reverse synctex: find source line range covering this y-region
  const synctex = await loadSynctex(name, texBase)
  const comparisonMap = wholeDocument ? synctex : null
  if (!synctex) return res.status(404).json({ error: `No synctex data for current version (target ${texBase})` })

  const margin = 8
  const { records, inputMap } = synctex
  const texFileIds = new Set()
  for (const [id, p] of inputMap) { if (p.endsWith('.tex')) texFileIds.add(id) }

  const regionRecords = records.filter(r =>
    r.page === local &&
    (wholePage || (r.y >= pdfYMin - margin && r.y <= pdfYMax + margin)),
  )
  const pageRecords = regionRecords.filter(r => texFileIds.has(r.inputId))
  // Generated-input split: the target's OWN .bbl (basename match) is
  // diffable below; any other .bbl input is foreign (another target's
  // bibliography) and is refused by name rather than diffed against the
  // wrong bytes.
  const ownBblName = `${texBase}.bbl`
  const ownBblRecords = regionRecords.filter(r => {
    const p = inputMap.get(r.inputId)
    return p != null && basename(p) === ownBblName
  })
  const foreignBblInputs = [...new Set(regionRecords.map(r => inputMap.get(r.inputId))
    .filter(p => p != null && p.endsWith('.bbl') && basename(p) !== ownBblName))].sort()
  if (pageRecords.length === 0 && ownBblRecords.length === 0) {
    if (foreignBblInputs.length > 0) {
      return res.status(404).json({
        error: `Unsupported diff region (target ${texBase} page ${local}): foreign-bbl-input; ` +
          `${regionRecords.length} synctex record(s) in region name no input of this target: ${foreignBblInputs.join(', ')}`,
        unsupported: 'foreign-bbl-input',
        texBase,
        page: local,
        regionRecords: regionRecords.length,
        inputs: foreignBblInputs,
      })
    }
    // Explicit unsupported, never a silent skip or a success: absence of
    // .tex geometry proves neither blank content nor no meaningful change,
    // and a name that does not end in .tex is not necessarily bibliography,
    // empty, or unmappable — so the evidence travels with the failure.
    const inputs = [...new Set(regionRecords.map(r => inputMap.get(r.inputId)).filter(Boolean))].sort()
    const reason = regionRecords.length === 0 ? 'no-records' : 'non-tex-inputs'
    return res.status(404).json({
      error: `Unsupported diff region (target ${texBase} page ${local}): ${reason}; ` +
        `${regionRecords.length} synctex record(s) in region, ${inputs.length} input(s): ${inputs.join(', ') || '(none)'}`,
      unsupported: reason,
      texBase,
      page: local,
      regionRecords: regionRecords.length,
      inputs,
    })
  }
  if (pageRecords.length === 0 && foreignBblInputs.length > 0) {
    // The target's own .bbl is present (otherwise the block above already
    // returned) but the region also names another target's bibliography:
    // refuse rather than diff half the region.
    return res.status(404).json({
      error: `Unsupported diff region (target ${texBase} page ${local}): foreign-bbl-input; ` +
        `region also names another target's bibliography: ${foreignBblInputs.join(', ')}`,
      unsupported: 'foreign-bbl-input',
      texBase,
      page: local,
      regionRecords: regionRecords.length,
      inputs: foreignBblInputs,
    })
  }


  const srcDir = getSourceDir(name)
  // The version may be a build in the shadow repo or a revision in this
  // project's accepted source history, so ask which repository holds it
  // rather than assuming the build history (see `historicalRepoDir`).
  let renderInput
  try {
    renderInput = await historicalRenderInput(name, hash7)
  } catch (e) {
    return res.status(404).json({ error: e.message })
  }

  if (Object.hasOwn(req.body, 'currentOccurrence') && comparisonMap && req.body.historicalRevision !== renderInput.revision) {
    return res.status(422).json({ error: 'Incomplete TeX diff coverage', detail: 'selected historical revision differs from the resolved render input' })
  }
  // 2-4. Once per distinct .tex input in the region: read FULL current and
  // historical sources, run latexdiff on the FULL pair. One latexdiff per
  // distinct file — typically one; regions where \input files meet pay a few.
  // (The old code diffed only the first hit's file.)
  const fileDiffs = []
  // Checked generated-input maps, carried through emission: the .bbl branch
  // pair-validates these against the compared bytes, and the emission loop
  // resolves .bbl rows against them instead of reloading mid-emission.
  let bblCheckedCurrent = null
  let bblCheckedHistorical = null
  // The resolved target's own main scopes source resolution; the primary's
  // main is only correct when the target IS the primary.
  const targetMain = liveTargets.length > 0
    ? (liveTargets.find(t => t.texBase === texBase)?.mainFile || defaultTexTarget(project)?.mainFile)
    : (defaultTexTarget(project)?.mainFile || 'main.tex')
  const strictTex = comparisonMap && Object.hasOwn(req.body, 'currentOccurrence')
  const tempRoot = strictTex ? await realpath(tmpdir()).catch(() => null) : null
  const historicalLocation = {
    version: hash7,
    extractPrefix: tempRoot && join(tempRoot, `tlda-shadow-${name}-${renderInput.input.slice(0,7)}-`),
  }
  let historicalMap
  let publishedInput, publicationError
  if (strictTex && (wholePage || pageRecords.length)) try {
    publishedInput = await publishedTexInput(name, req.body.currentOccurrence)
  } catch (e) {
    publicationError = e
  }
  const seenInputIds = publicationError ? [] : [...new Set(pageRecords.map(r => r.inputId))]
  for (const inputId of seenInputIds) {
    const hitFileAbsolute = (strictTex ? synctex.recordedInputMap : inputMap).get(inputId)
    const relHitFile = synctexInputToRel(hitFileAbsolute, srcDir)
    if (relHitFile == null) {
      return res.status(404).json({
        error: `Unsupported diff region (target ${texBase} page ${local}): ` +
          `cannot map synctex input ${inputId} (${hitFileAbsolute || 'missing path'}) to project source`,
        unsupported: 'unmappable-input',
        texBase,
        page: local,
        inputId,
      })
    }

    // 2. Read FULL current source file.
    //
    // Resolved rather than taken from the synctex: that path is absolute and
    // recorded at build time, so on a build that ran in an instance directory it
    // no longer exists. See `resolveCurrentSourcePath`.
    const currentSourcePath = resolveCurrentSourcePath(hitFileAbsolute, srcDir, targetMain)
    let currentLines
    try {
      const text = publishedInput
        ? (await execFileAsync('git', ['show', `${publishedInput.input}:${relHitFile}`],
          { cwd: publishedInput.repoDir, timeout: 10000, maxBuffer: 10 * 1024 * 1024 })).stdout
        : await readFile(currentSourcePath, 'utf8')
      currentLines = text.split('\n')
    } catch (e) {
      return res.status(500).json({ error: `Cannot read current source: ${e.message}` })
    }
    const currentFull = currentLines.join('\n')

    // 3. Read FULL historical source via git show in shadow-repo
    let historicalLines = []
    if (!historicalTargetAbsent) try {
      const { stdout } = await execFileAsync(
        'git', ['show', `${renderInput.input}:${relHitFile}`],
        { cwd: renderInput.repoDir, timeout: 10000, maxBuffer: 10 * 1024 * 1024 },
      )
      historicalLines = stdout.split('\n')
    } catch (e) {
      // Historical absence is measured, never inferred from this failure:
      // only a successful empty tree read falls through with empty lines.
      if (!await historicalPathAbsent(renderInput.repoDir, renderInput.input, relHitFile)) {
        return res.status(404).json({ error: `Historical source not found at ${hash7}:${relHitFile}: ${e.message}` })
      }
    }
    const historicalFull = historicalLines.join('\n')

    // 4. Run latexdiff on FULL files — avoids line-alignment issues from excerpts
    let addedSpans = [], deletedSpans = []
    try {
      ;({ addedSpans, deletedSpans } = await compareRenderSources(comparisonMap, historicalFull, currentFull))
    } catch (e) {
      const [status, body] = _latexdiffErrorBody(e, relHitFile)
      return res.status(status).json(body)
    }
    fileDiffs.push({ relHitFile, currentLines, historicalLines, addedSpans, deletedSpans })
  }

  // Generated-input branch: regions whose records come from the target's
  // own .bbl compare generated bytes with .bbl-line geometry — a real
  // diff, not a skip and not unchanged. Current bytes are the live build's
  // published .bbl from the source mirror, next to the synctex the
  // geometry came from; historical bytes are the preserved shadow .bbl,
  // backfilled on demand behind DVI byte-equality plus a synctex
  // line-mapping proof.
  if (ownBblRecords.length > 0) {
    // One unambiguous bibliography input: the resolver maps only the FIRST
    // basename match, so two same-named inputs make the selected mapping
    // undefined. Refuse by name (the backfill gate enforces the same rule
    // on the historical and throwaway renders).
    const ownBblInputs = []
    for (const [, p] of inputMap) { if (basename(p) === ownBblName) ownBblInputs.push(p) }
    if (ownBblInputs.length > 1) {
      return res.status(404).json({
        error: `Unsupported diff region (target ${texBase} page ${local}): ambiguous-bbl-input; ` +
          `${ownBblInputs.length} inputs named ${ownBblName}: ${[...ownBblInputs].sort().join(', ')}`,
        unsupported: 'ambiguous-bbl-input',
        texBase,
        page: local,
        inputs: [...ownBblInputs].sort(),
      })
    }
    // Mirror path mirrors loadSynctex's resolution: the .bbl sits in the same
    // directory as the synctex the geometry came from. Missing means no
    // build since the publish landed — an explicit rebuild-required.
    const bblMainDir = targetMain ? dirname(targetMain) : '.'
    const currentBblPath = synctex?.synctexPath
      ? join(dirname(synctex.synctexPath), ownBblName)
      : (bblMainDir && bblMainDir !== '.')
        ? join(getSourceDir(name), bblMainDir, ownBblName)
        : join(getSourceDir(name), ownBblName)
    // Open, read, and label in one sync block: the fd pins the bytes and
    // the containing directory's identity names their source generation,
    // so no same-process swap can interleave the three. Any I/O failure
    // reports its actual path and cause below — never a claimed swap.
    let currentBblLines
    let bblDirIno, bblDirMtimeMs
    try {
      const bblFd = openSync(currentBblPath, 'r')
      try {
        currentBblLines = readFileSync(bblFd, 'utf8').split('\n')
        const bblDirFd = openSync(dirname(currentBblPath), 'r')
        try {
          const dst = fstatSync(bblDirFd)
          bblDirIno = dst.ino
          bblDirMtimeMs = dst.mtimeMs
        } finally {
          closeSync(bblDirFd)
        }
      } finally {
        closeSync(bblFd)
      }
    } catch (e) {
      // Measured at the actual open: only ENOENT means not-published.
      // Anything else is an explicit I/O failure with path and cause.
      if (e?.code === 'ENOENT') {
        return res.status(404).json({
          error: `Current ${ownBblName} not published for ${name} (target ${texBase}): rebuild required`,
          unsupported: 'bbl-not-published',
          texBase,
          page: local,
        })
      }
      return res.status(500).json({ error: `Cannot read current ${ownBblName} at ${currentBblPath}: ${e.message}` })
    }
    // Consumed-pair validation: the geometry map and the .bbl bytes each
    // carry their containing directory's identity, labeled atomically with
    // their own open. Equal generations mean one mirror generation was read
    // twice; anything else — a publish or rollback between the two reads —
    // is refused explicitly (retryable) rather than diffed as a mixed pair.
    // Pure comparison: I/O failures already returned above with path and
    // cause, so stale-read fires only on a measured mismatch.
    if (bblDirIno !== synctex.dirIno || bblDirMtimeMs !== synctex.dirMtimeMs) {
      return res.status(409).json({
        error: `Diff region (target ${texBase} page ${local}): live tree changed mid-read (geometry vs bibliography generations differ); retry`,
        unsupported: 'stale-read',
        texBase,
        page: local,
      })
    }
    let historicalBbl = { lines: [] }
    if (!historicalTargetAbsent) try {
      historicalBbl = await _historicalBblLines(name, hash7, texBase, wholePage)
    } catch (e) {
      return res.status(wholePage ? 422 : 500).json({ error: e.message })
    }
    const historicalBblLines = historicalBbl.lines
    // Historical pair, loaded once and carried through emission like the
    // current side: the shadow tree rewrites in place (no generation flip
    // to compare), so both files are re-statted here in one sync block —
    // any rewrite between the reads and this check refuses rather than
    // mixing. Stat failure is an explicit I/O error, never stale-read.
    const historicalMap = historicalTargetAbsent ? null : await loadSynctex(name, texBase, { version: hash7, cachedOnly: wholePage })
    if (!historicalTargetAbsent && !historicalMap) {
      return res.status(500).json({ error: `Historical synctex unavailable for target ${texBase} at ${hash7} after successful bibliography ensure` })
    }
    let histBblNow, histMapNow
    if (!historicalTargetAbsent) try {
      histBblNow = statSync(historicalBbl.path)
      histMapNow = statSync(historicalMap.synctexPath)
    } catch (e) {
      return res.status(500).json({ error: `Cannot re-stat historical bibliography pair for target ${texBase} at ${hash7}: ${e.message}` })
    }
    if (!historicalTargetAbsent && (histBblNow.ino !== historicalBbl.ino || histBblNow.mtimeMs !== historicalBbl.mtimeMs ||
        histMapNow.ino !== historicalMap.ino || histMapNow.mtimeMs !== historicalMap.mtimeMs)) {
      return res.status(409).json({
        error: `Diff region (target ${texBase} page ${local}): historical tree changed mid-read (bibliography vs geometry changed under the read); retry`,
        unsupported: 'stale-read',
        texBase,
        page: local,
      })
    }
    bblCheckedCurrent = synctex
    bblCheckedHistorical = historicalMap
    let bblAddedSpans = [], bblDeletedSpans = []
    try {
      ;({ addedSpans: bblAddedSpans, deletedSpans: bblDeletedSpans } =
        await compareRenderSources(comparisonMap, historicalBblLines.join('\n'), currentBblLines.join('\n')))
    } catch (e) {
      const [status, body] = _latexdiffErrorBody(e, ownBblName)
      return res.status(status).json(body)
    }
    fileDiffs.push({ relHitFile: ownBblName, currentLines: currentBblLines, historicalLines: historicalBblLines, addedSpans: bblAddedSpans, deletedSpans: bblDeletedSpans, generated: true })
  }

  if (wholePage && strictTex && !historicalTargetAbsent && (historicalTargetPages == null || local <= historicalTargetPages)) {
    const currentCount = liveTargets.find(t => t.texBase === texBase)?.pages
    if (local === currentCount && historicalTargetPages > currentCount) {
      return res.status(422).json({ error: 'Incomplete TeX diff coverage', detail: `Historical target ${texBase} has pages beyond the compared range` })
    }
    historicalMap = await loadSynctex(name, texBase, { version: hash7, cachedOnly: true })
    if (!historicalMap) return res.status(422).json({ error: 'Incomplete TeX diff coverage', detail: `No cached historical SyncTeX for ${texBase} at ${hash7}` })
    const currentFiles = new Set(pageRecords.map(r => recordedRelativePath(synctex.recordedInputMap.get(r.inputId), srcDir, name)))
    const historicalIds = new Set(historicalMap.records.filter(r => r.page === local).map(r => r.inputId))
    for (const id of historicalIds) {
      const path = historicalMap.recordedInputMap.get(id)
      const rel = recordedRelativePath(path, srcDir, name, historicalLocation)
      if (!path || (path.endsWith('.tex') && (!rel || !currentFiles.has(rel))) ||
          (path?.endsWith('.bbl') && (!ownBblRecords.length || basename(path) !== ownBblName))) {
        return res.status(422).json({ error: 'Incomplete TeX diff coverage', detail: `Unpaired historical input ${path ? basename(path) : id} on target ${texBase} page ${local}` })
      }
    }
  }
  if (publicationError) return res.status(422).json({ error: 'Incomplete TeX diff coverage', detail: publicationError.message })

  // 5. Resolve exact source spans through the shared current/historical SyncTeX algorithm.
  // Span pages are per-target locals; the canvas stacks global pages, so each
  // side globalizes through its own block layout (current counts for the main
  // column, measured historical counts for the shadow column).
  const currentGlobal = (localPage) => currentOffset + localPage
  const historicalGlobal = (localPage) => historicalOffset + localPage

  // 6. Create highlight shapes for changes in the highlighted Y-region
  // Filter: only include changes whose PDF position falls in the requested page/Y range
  const shapeIds = []
  const shapes = []
  let placement
  const renderedPages = new Map()
  const pageProofs = []
  const unverified = []
  const checkedMaps = new Set(historicalMap ? [historicalMap] : [])
  async function pageGeometry(version, localPage, globalPage) {
    const pane = version ? 'historical' : 'current'
    const key = `${pane}:${localPage}`
    if (!renderedPages.has(key)) {
      const dir = version ? historicalCtx(name, version, texBase).outDir : outputDir(name)
      // Read only the exact cached artifact. A request for comparison never
      // makes a new render to fill a gap in the evidence.
      const filename = `${texBase}-page-${localPage}.svg`
      const bytes = await readFile(join(dir, filename)).catch(error => {
        if (error.code === 'ENOENT') throw new Error(`cached ${pane} ${filename} missing (ENOENT)`)
        throw error
      })
      renderedPages.set(key, placement.positionedPage(bytes.toString('utf8'),localPage))
      pageProofs.push({ pane, page: globalPage, sha256: createHash('sha256').update(bytes).digest('hex') })
    }
    return renderedPages.get(key)
  }
  const yMargin = 20  // allow some slack around the highlighted region

  for (const { relHitFile, currentLines, historicalLines, addedSpans, deletedSpans, generated } of fileDiffs) {
    for (const side of [
      { changes: addedSpans, lines: currentLines, color: 'light-green', offsetX: 0, offsetY: 0, globalPage: currentGlobal, map: bblCheckedCurrent },
      { changes: deletedSpans, lines: historicalLines, color: 'light-red', offsetX: columnX, offsetY: shadowYOffset, globalPage: historicalGlobal, map: bblCheckedHistorical, version: hash7 },
    ]) {
      const seen = new Set()
      for (const info of side.changes) {
        let geometry
        if (comparisonMap && (!generated || wholePage)) {
          try {
            if (side.version && historicalMap === undefined) historicalMap = await loadSynctex(name, texBase, { version: hash7, cachedOnly: true })
            const map = side.version ? historicalMap : synctex
            const inputId = exactInputId(map, relHitFile, srcDir, name, side.version && historicalLocation)
            placement ??= await import('../lib/history-rendered-text.mjs')
            const records = placement.changedLineRecords(map, inputId, side.lines, info)
            checkedMaps.add(map)
            const pages = new Set(records.map(r => r.page))
            const count = liveTargets.find(t => t.texBase === texBase)?.pages
            if (count && [...pages].some(p => p > count)) throw new Error('changed text falls outside the compared page range')
            if (!pages.has(local)) continue
            if (pages.size > 2 || Math.max(...pages) - Math.min(...pages) > 1) {
              throw new Error('source line extends beyond a single page break')
            }
            if (!publishedInput) throw new Error('displayed producing occurrence unavailable')
            const candidates = []
            for (const p of pages) candidates.push(await pageGeometry(side.version, p, side.globalPage(p)))
            // Verification is per run: literal prose is placed on the
            // measured glyphs, and a macro, citation or math run is reported
            // unverified and drawn nowhere.
            const line = side.lines[info.lineNum - 1]
            const pdfSpans = []
            for (const run of placement.literalProseRuns(line, info)) {
              if (run.literal) {
                pdfSpans.push(...placement.renderedSpanOnPages(candidates, side.lines.join('\n'), line, { ...info, colStart: run.colStart, colEnd: run.colEnd }, records))
              } else {
                unverified.push({ pane: side.version ? 'historical' : 'current', file: relHitFile, line: info.lineNum, pages: [...pages].map(p => side.globalPage(p)), text: run.text, reason: 'not literal prose' })
              }
            }
            geometry = { pdfSpans }
          } catch (e) {
            return res.status(422).json({
              error: 'Incomplete TeX diff coverage',
              detail: `${side.version || 'current'} ${relHitFile}:${info.lineNum}: ${e.message}`,
            })
          }
        } else {
          geometry = await sourceTextSpanToPdfSpans(name, relHitFile, side.lines, {
            startLine: info.lineNum, startCol: info.colStart, endLine: info.lineNum, endCol: info.colEnd,
          }, { texBase, version: side.version, includeTargetInput: generated === true, synctexData: generated ? side.map : undefined })
          if (comparisonMap && !geometry?.pdfSpans.length) {
            return res.status(422).json({ error: 'Incomplete TeX diff coverage', detail: `${side.version || 'current'} ${relHitFile}:${info.lineNum}: no SyncTeX position for the changed text` })
          }
        }
        for (const span of geometry?.pdfSpans ?? []) {
          if (span.page !== local || (!wholePage && (span.y < pdfYMin - yMargin || span.y > pdfYMax + yMargin))) continue
          const key = JSON.stringify([span.xStart, span.xEnd, span.y])
          if (seen.has(key)) continue
          seen.add(key)
          const globalSpan = { ...span, page: side.globalPage(span.page) }
          if (wantRecords) {
            const shape = _buildHighlightShape(globalSpan, side.color, side.offsetX, side.offsetY, triggerId)
            if (strictTex && wholePage) shape.meta.diffPage = globalSpan.page
            shapes.push(shape)
            shapeIds.push(shape.id)
          } else {
            const id = await _createHighlightShape(name, globalSpan, side.color, side.offsetX, side.offsetY, triggerId)
            if (id) shapeIds.push(id)
          }
        }
      }
    }
  }

  if (comparisonMap && pageRecords.length && !publishedInput) {
    return res.status(422).json({ error: 'Incomplete TeX diff coverage', detail: 'displayed producing occurrence unavailable' })
  }
  for (const map of checkedMaps) {
    const st = await stat(map.synctexPath).catch(() => null)
    if (!st || st.ino !== map.ino || st.mtimeMs !== map.mtimeMs) {
      return res.status(409).json({ error: 'Compared SyncTeX input changed during placement' })
    }
  }
  if (publishedInput && readPublishedAcceptSeq(outputDir(name)) !== req.body.currentOccurrence.acceptSeq) {
    return res.status(409).json({ error: 'Published TeX occurrence changed during comparison' })
  }
  res.json(wantRecords ? { shapeIds, shapes, ...(strictTex ? { pageProofs, unverified } : {}) } : { shapeIds })
})

/**
 * GET /shadow/bounds — Time range of the shadow repo history.
 * Returns { oldest: {hash, timestamp}, newest: {hash, timestamp} }.
 * Used by the time-axis scrubber to set its range without fetching the full list.
 */
router.get('/shadow/bounds', requireRead, async (req, res) => {
  const { name } = req.params
  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  try {
    const bounds = await getTimeBounds(name)
    if (!bounds) return res.json({ oldest: null, newest: null })
    res.json(bounds)
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/**
 * GET /shadow/adjacent?hash=<hash>&dir=older|newer
 * Returns the build immediately before or after the given hash.
 * Returns { version: {hash, timestamp} } or { version: null } if at boundary.
 */
router.get('/shadow/adjacent', requireRead, async (req, res) => {
  const { name } = req.params
  const { hash, dir } = req.query

  if (!hash) return res.status(400).json({ error: 'hash is required' })
  if (dir !== 'older' && dir !== 'newer') return res.status(400).json({ error: 'dir must be older or newer' })

  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  try {
    const version = await adjacentVersion(name, hash, dir)
    res.json({ version })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/** Parse `git diff -U0` output into OLD-side hunk ranges. */
export function parseOldSideHunks(diffOut) {
  const hunks = []
  for (const line of diffOut.split('\n')) {
    if (!line.startsWith('@@')) continue
    const m = line.match(/^@@ -(\d+)(?:,(\d+))? \+/)
    if (!m) continue
    const start = parseInt(m[1], 10)
    const count = m[2] != null ? parseInt(m[2], 10) : 1
    hunks.push({ start, count })
  }
  return hunks
}

/** Does an old-side hunk touch the inclusive line range [lo, hi]? */
export function hunkIntersectsRange(hunk, lo, hi) {
  if (hunk.count === 0) {
    // Pure insertion after old line `start`: the text lands between start and
    // start+1. Count it only when that point is strictly interior to the span,
    // so an insertion abutting either boundary doesn't false-alarm.
    return hunk.start >= lo && hunk.start <= hi - 1
  }
  const hStart = hunk.start
  const hEnd = hunk.start + hunk.count - 1
  return hStart <= hi && hEnd >= lo
}

const _COMMIT_RE = /^[0-9a-fA-F]{4,40}$|^HEAD$/

/**
 * POST /ribbon-stale — Given approved ribbon segments, report which have gone
 * stale because their source lines changed since the commit they were approved at.
 *
 * Body: { segments: [{ file, startLine, endLine, approvedAtCommit }], currentCommit? }
 * Response: { results: [{ stale, reason? }] } in the same order as the input.
 *
 * Each segment's line numbers are relative to its approvedAtCommit (the build that
 * was on screen when it was approved), so we diff approvedAtCommit..currentCommit
 * and intersect the OLD-side hunk ranges with the segment's [startLine, endLine].
 */
router.post('/ribbon-stale', requireRead, async (req, res) => {
  const { name } = req.params
  const { segments = [], currentCommit = 'HEAD' } = req.body ?? {}

  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  if (!Array.isArray(segments)) return res.status(400).json({ error: 'segments must be an array' })
  if (typeof currentCommit !== 'string' || !_COMMIT_RE.test(currentCommit)) {
    return res.status(400).json({ error: 'currentCommit must be a git hash or HEAD' })
  }

  const repoDir = getShadowRepoDir(name)
  if (!await pathExists(join(repoDir, '.git'))) {
    return res.json({ results: segments.map(() => ({ stale: false, reason: 'no-shadow-repo' })) })
  }

  const mainFile = defaultTexTarget(project)?.mainFile || 'main.tex'
  const relFileFor = (f) => (f && f !== '') ? f : mainFile

  // One git diff per distinct (commit, file) pair; test every segment in the pair.
  const results = segments.map(() => ({ stale: false }))
  const groups = new Map()
  segments.forEach((seg, i) => {
    if (!seg || typeof seg.approvedAtCommit !== 'string' || !_COMMIT_RE.test(seg.approvedAtCommit)) {
      results[i] = { stale: false, reason: 'no-anchor' }
      return
    }
    const file = relFileFor(seg.file)
    if (file.includes('\0') || file.includes('\n')) { results[i] = { stale: false, reason: 'bad-file' }; return }
    const key = `${seg.approvedAtCommit}\0${file}`
    if (!groups.has(key)) groups.set(key, { commit: seg.approvedAtCommit, file, idxs: [] })
    groups.get(key).idxs.push(i)
  })

  for (const { commit, file, idxs } of groups.values()) {
    if (commit === currentCommit) {
      for (const i of idxs) results[i] = { stale: false, reason: 'current' }
      continue
    }
    let hunks
    try {
      // execFile (no shell) — file/commit are client-supplied; never interpolate into a shell.
      const { stdout } = await execFileAsync(
        'git', ['diff', '-U0', commit, currentCommit, '--', file],
        { cwd: repoDir, timeout: 15000, maxBuffer: 20 * 1024 * 1024 },
      )
      hunks = parseOldSideHunks(stdout)
    } catch (e) {
      // Unknown commit / git failure: can't determine — report it, don't false-alarm.
      for (const i of idxs) results[i] = { stale: false, reason: `diff-failed: ${String(e.message).split('\n')[0]}` }
      continue
    }
    for (const i of idxs) {
      const seg = segments[i]
      const lo = Math.min(seg.startLine, seg.endLine)
      const hi = Math.max(seg.startLine, seg.endLine)
      results[i] = { stale: hunks.some(h => hunkIntersectsRange(h, lo, hi)) }
    }
  }

  res.json({ results })
})

/**
 * POST /invalidation/dry-run — structural (dependency-graph) invalidation of a
 * PROPOSED edit, without committing it.
 *
 * Body: { fromLine, toLine, file? }  — the source line range the edit would touch.
 * Response: { directlyStale: [...], cascadeStale: [...] }
 *   directlyStale: proof nodes whose own statement the edit changes
 *   cascadeStale:  nodes that transitively depend on a changed node (with depth + via)
 *
 * Pure graph + interval logic over proof-info.json — no git needed, because the
 * proposed range IS the change. Line numbers are relative to `file` (omit it for
 * the project's main file), matched against each pair's `statementAnchor`.
 */
router.post('/invalidation/dry-run', requireRead, async (req, res) => {
  const { name } = req.params
  const { fromLine, toLine, file } = req.body ?? {}

  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  const lo = Number(fromLine)
  const hi = Number(toLine)
  if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < 1 || hi < 1) {
    return res.status(400).json({ error: 'fromLine and toLine must be positive integers' })
  }
  if (file != null && typeof file !== 'string') {
    return res.status(400).json({ error: 'file must be a string' })
  }
  // The main file is addressable both ways: omitted, or named explicitly the way
  // a source-edit event names it. statementAnchor.file is null for the main file.
  const anchorFile = !file || file === defaultTexTarget(project)?.mainFile ? null : file

  const proofInfo = loadProofInfo(outputDir(name))
  if (!proofInfo) return res.json({ directlyStale: [], cascadeStale: [], reason: 'no-proof-info' })

  res.json(dryRunInvalidation(proofInfo, lo, hi, anchorFile))
})

export default router
