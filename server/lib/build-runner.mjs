/**
 * Build runner for TeX projects.
 *
 * Runs the build pipeline as child processes:
 *   1. latexmk → DVI + synctex
 *   2. Publish <texBase>.dvi to output/, clear stale SVGs, signal reload
 *   3. extract-preamble.js → macros.json
 *   4. extract-synctex-lookup.mjs → lookup.json
 *   5. compute-proof-pairing.mjs → proof-info.json
 *
 * SVG pages are built on demand by buildCurrentPage() (shadow-repo.mjs) when
 * the client requests them. The build never runs dvisvgm — ensure does.
 * Each step writes output to server/projects/{name}/output/.
 */

import { exec as execCb, execFileSync, execSync, spawn } from 'child_process'
import { promisify } from 'util'
// Same read as server/routes/projects.mjs and mcp-server/lib/pdfCoords.mjs — one
// JSON file is the source of truth for page geometry, and this is how the
// server side already reads it.
import { createDocumentManifest } from './document-manifest.mjs'
import {
  setBuildOutputSink,
  getBuildOutputSink,
  streamChildOutput,
  describeChildFailure,
  childFailureDetail,
} from './child-output.mjs'
const layoutConstants = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'shared', 'layout-constants.json'), 'utf8'))
const _execAsync = promisify(execCb)
// Ensure TeX binaries are available (launchd doesn't inherit full shell PATH).
// Check common TeX locations across platforms.
for (const texbin of ['/Library/TeX/texbin', '/usr/local/texlive/2024/bin/x86_64-linux', '/usr/local/texlive/2025/bin/x86_64-linux']) {
  if (!process.env.PATH?.includes(texbin)) {
    try { if (statSync(texbin).isDirectory()) process.env.PATH = `${texbin}:${process.env.PATH || '/usr/bin:/bin'}` }
    catch {}
  }
}
const execAsync = (cmd, opts = {}) => _execAsync(cmd, { maxBuffer: 50 * 1024 * 1024, ...opts })

function readBuildFilesForEvent(name, projDir = projectDir(name)) {
  const relPath = join(projDir, 'output', 'relevant-files.json')
  if (!existsSync(relPath)) return null
  try {
    const files = JSON.parse(readFileSync(relPath, 'utf8'))?.files
    return Array.isArray(files) ? files : null
  } catch (e) {
    console.warn(`[build:${name}] relevant-files.json unavailable for build-card: ${e.message}`)
    return null
  }
}

async function _gitRetryOnLock(fn, retries = 3, delayMs = 500) {
  for (let i = 0; i < retries; i++) {
    try { return await fn() }
    catch (err) {
      if (i < retries - 1 && /index\.lock|Unable to create.*lock|cannot lock ref|unable to update local ref/i.test(err.message)) {
        await new Promise(r => setTimeout(r, delayMs))
        continue
      }
      throw err
    }
  }
}
import { existsSync, readdirSync, writeFileSync, readFileSync, unlinkSync, renameSync, mkdirSync, cpSync, rmSync, statSync, realpathSync } from 'fs'
import { createHash } from 'crypto'
import { join, basename, dirname, relative } from 'path'
import { tmpdir, homedir } from 'os'
import { fileURLToPath } from 'url'
import { updateProject, sourceDir, outputDir, projectDir, readProject, extractBuildErrors, sourceLifecycleStore } from './project-store.mjs'
import { broadcastSignal, putShape, updateShape, emitGlobalEvent } from './sync-rooms.mjs'
import { writeSentinel } from './sentinel.mjs'
import { commitSnapshot, currentVersion, initShadowFromProjectRepo, initShadowFromGitRef, listVersions, createShadowBundleBase64, readShadowSourceScope, shadowRepoDir } from './shadow-repo.mjs'
import { appendBuildEntry } from './changelog.mjs'
import { emitBuildComplete as emitBuildCompleteWebhook } from './webhooks.mjs'
import { clearSynctexCache } from './synctex-query.mjs'
import { generateWordSynctexSourceTree } from './word-synctex.mjs'
import { bibliographyInputs, bibliographyInputsChanged, bibliographyRunReason } from './build-bibliography-decision.mjs'
import { projectRevisionStatus } from './source-lifecycle.mjs'
import { buildFormatOf, latexDocumentRootPaths } from '../../shared/document-roots.mjs'
import { isCacheFailure } from '../../shared/cache-failure.mjs'
import { parseActorTrailers } from '../../shared/revision-actor-trailers.mjs'
import { normalizeBuildTimings } from './build-timings.mjs'
import { completedBuildEvent } from './build-completion.mjs'
import { orientationWarnings } from './orientation-warnings.mjs'
import { sourceLabelNames, sourceLabelTypes, labelIndexType } from '../../shared/tex-label-types.mjs'
import { collectReadingBlocks, currentReadingIndex, leanReadingWarnings, leanReadingRefusalWarnings } from './lean-reading.mjs'
import { writePaperLean } from './paper-lean.mjs'
import { parseAuxCrefTypes, parseAuxLabels, sourceCrefNames } from '../../shared/tex-aux-labels.mjs'

// --- Side-effect reporter ----------------------------------------------------
// Everything in the build that reaches the live server — client broadcasts
// (sync-rooms) and project.json writes — goes through this indirection so the
// pipeline can run in a separate process. In the server, the default reporter
// calls the real functions directly. In a forked build-worker, setBuildReporter
// swaps these for IPC sends back to the server, which performs them there.
// All four are fire-and-forget (no return value) → clean to ship over IPC.
const _directReporter = {
  broadcastSignal: (room, signal, payload) => broadcastSignal(room, signal, payload),
  putShape: (docName, shape) => putShape(docName, shape),
  writeSentinel: (docName, propsPatch) => writeSentinel(docName, propsPatch),
  patchShape: async (docName, shapeId, propsPatch) => {
    try {
      await updateShape(docName, shapeId, cur => ({
        ...cur,
        props: { ...(cur.props || {}), ...(propsPatch || {}) },
      }))
    } catch (e) {
      if (!/not found/i.test(e?.message || '')) throw e
      await putShape(docName, {
        id: shapeId,
        typeName: 'shape',
        type: 'doc-version',
        x: 0,
        y: 0,
        rotation: 0,
        index: 'a0',
        parentId: 'page:page',
        isLocked: true,
        opacity: 0,
        meta: {},
        props: {
          w: 1,
          h: 1,
          commitHash: 'unknown',
          timestamp: Date.now(),
          buildReadyAt: Date.now(),
          warningsJson: '',
          errorsJson: '',
          ...(propsPatch || {}),
        },
      })
    }
  },
  emitGlobalEvent: (type, payload) => emitGlobalEvent(type, payload),
  emitBuildComplete: (name, payload) => emitBuildCompleteWebhook(name, payload),
  updateProject: (name, patch) => updateProject(name, patch),
  recordRevisionPhase: async (name, sourceRevision, phase, state, result) => {
    if (!sourceRevision) return null
    return (await sourceLifecycleStore(name)).recordRevisionPhase(name, sourceRevision, phase, state, result)
  },
}
let _reporter = _directReporter
export function setBuildReporter(r) { _reporter = r || _directReporter }
export function getBuildReporter() { return _reporter }
// Test seam for the optional tex-diff enrichment inside finalizeBuildVersion:
// when set, the tex diff resolves to this value ('__throw__' throws) instead
// of shelling to the shadow repo. Production never sets it, so the real git
// path is the only one the app exercises.
let _texDiffForTest = null
export function setTexDiffForTest(v) { _texDiffForTest = v }
async function texDiffOutput(name, shadowDir) {
  if (_texDiffForTest === '__throw__') throw new Error('injected tex-diff failure')
  if (_texDiffForTest !== null) return _texDiffForTest
  return (await _execAsync(
    `git diff HEAD~1 HEAD -- "*.tex" 2>/dev/null || true`,
    { cwd: shadowDir, encoding: 'utf8', timeout: 10000 }
  ))?.stdout || ''
}

/**
 * Build-output streaming and child-failure reporting live in the shared
 * incremental engine now (`incremental-qmd-build.mjs`), which owns their only
 * render callers. Re-exported here so the worker and existing importers keep
 * their import path — alongside the import above, which is what `trackedExec`
 * below calls. (A bare `export ... from` creates no local binding, so the
 * import is load-bearing: without it every `run()` rejects with
 * `ReferenceError` before its command starts.)
 */
export {
  setBuildOutputSink,
  getBuildOutputSink,
  streamChildOutput,
  describeChildFailure,
  childFailureDetail,
}

export function assertLatexBuildHasNoErrors(errors) {
  if (errors.length > 0) {
    throw new Error(`LaTeX produced ${errors.length} error(s); keeping the last successful render`)
  }
}

const __dirname = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = join(__dirname, '..', '..')
const SCRIPTS_DIR = join(PROJECT_ROOT, 'scripts')
const DOC_VERSION_SENTINEL_ID = 'shape:doc-version--sentinel'

let mirrorShadowSnapshot = null

export function setShadowMirrorHandler(handler) {
  mirrorShadowSnapshot = typeof handler === 'function' ? handler : null
}

/**
 * The inbound half of the mirror. A daemon offers us a project's history
 * because the paper was just linked here and its working copy has been
 * receiving that history on every build. We clone what the previous server
 * mirrored out; the two servers never talk.
 *
 * A project that already has history is not this operation. Reconciling two
 * histories is a different thing with different rules — which of them wins,
 * whether they share ancestry — and quietly doing nothing here would hide that
 * an offer arrived and was dropped. So it throws rather than skipping.
 */
export async function adoptShadowHistoryRef({ name, gitDir, ref, head }) {
  if (!name || !gitDir || !ref || !/^[0-9a-f]{40}$/i.test(String(head || ''))) {
    throw new Error('adoptShadowHistoryRef requires a project name, Git repository, ref, and commit')
  }
  const advertised = (await execAsync(`git --git-dir="${gitDir}" rev-parse --verify "${ref}^{commit}"`, { encoding: 'utf8' })).stdout.trim()
  if (advertised !== head) throw new Error(`${name} history ref ${ref} does not point at ${head}`)
  const shadowDir = shadowRepoDir(name)
  if (existsSync(join(shadowDir, '.git'))) {
    const { stdout } = await execAsync('git rev-parse --verify HEAD', { cwd: shadowDir, encoding: 'utf8' })
    const existingHead = stdout.trim()
    if (existingHead === String(head || '').trim()) return true
    throw new Error(`${name} already has version history on this server; adopting another copy is a different operation`)
  }
  await initShadowFromGitRef(name, gitDir, ref)
  // Ask git whether the adoption landed a commit, rather than asking listVersions
  // whether it can see a NON-INIT one. listVersions runs `git log -n <limit>` and
  // filters out entries whose message is exactly `init` AFTER that limit, so with
  // limit 1 the single row it fetches is the row the filter removes -- and every
  // repository whose newest commit is named `init` reported "no versions" and
  // failed to link. `init` is an ordinary first-commit message, so this was an
  // ordinary repository, not a corner case.
  //
  // What this line needs to know is only whether the ref landed, which is a
  // question about HEAD and has no opinion about commit messages at all.
  //
  // STILL OPEN, and deliberately not changed here: that filter-after-limit
  // remains for listVersions' other callers, and it cannot be fixed by moving the
  // predicate into the query without deciding something nobody has -- whether a
  // person's own commit named `init` is a version. For a freshly created project
  // the `init` being hidden is the shadow repo's synthetic root; for an adopted
  // history it is the author's first real commit. One message, two meanings.
  const adoptedHead = (await execAsync('git rev-parse --verify HEAD', { cwd: shadowRepoDir(name), encoding: 'utf8' }).catch(() => ({ stdout: '' }))).stdout.trim()
  if (!adoptedHead) throw new Error(`adopted ref for ${name} landed no commit`)
  return true
}

export async function mirrorShadow(name, hash, sourceRevision, acceptSeq) {
  if (!mirrorShadowSnapshot) {
    throw new Error('no daemon mirror handler registered')
  }
  const bundleBase64 = await createShadowBundleBase64(name, hash)
  const sourceScope = await readShadowSourceScope(name)
  if (!sourceScope) throw new Error(`no shadow source scope available for ${name}`)
  return mirrorShadowSnapshot({ name, hash, bundleBase64, sourceScope, sourceRevision, acceptSeq })
}

// The scratch AUTHORING path was deleted deliberately -- see commit ff6674937.
// This reader stays so documents that already contain scratch/*.md files keep
// building. Do not "finish" the cut by removing it; that breaks real papers.
function convertScratchMarkdown(srcDir, addLog) {
  const scratchDir = join(srcDir, '.tlda', 'scratch')
  if (!existsSync(scratchDir)) return
  let converted = 0
  for (const f of readdirSync(scratchDir)) {
    if (!f.endsWith('.md')) continue
    const mdPath = join(scratchDir, f)
    const texPath = join(scratchDir, f.replace(/\.md$/, '.tex'))
    const mdContent = readFileSync(mdPath, 'utf8')
    let texContent = mdContent.replace(/(?<![\\@\w])@([\w:.-]+[\w])/g, '\\ref{$1}')
    try {
      texContent = execSync('pandoc -f markdown -t latex --wrap=none', { input: texContent, encoding: 'utf8', timeout: 10000 })
    } catch (e) {
      const stderr = (e.stderr || '').toString()
      const msg = (stderr || e.message || 'unknown error').slice(0, 800)
      const sanitized = msg.replace(/[\\{}#%&^_~$]/g, '?').replace(/\n/g, ' / ')
      const errTex = `\\par\\noindent\\fbox{\\footnotesize\\ttfamily [scratch: pandoc failed for ${sanitized.slice(0, 200)} — check source]}\\par\n`
      writeFileSync(texPath, errTex)
      addLog(`pandoc failed for ${f}: ${e.message} — wrote warning marker to ${texPath}`)
      continue
    }
    if (!texContent.endsWith('\n')) texContent += '\n'
    writeFileSync(texPath, texContent)
    converted++
  }
  if (converted > 0) addLog(`Converted ${converted} markdown scratch file(s) to LaTeX`)
}

// ─── Utilities ───────────────────────────────────────────────────────────────

/**
 * acceptSeq of the build whose artifacts are currently published, or null when
 * nothing has published yet or the stamp is unreadable. build.stamp is written
 * with String(acceptSeq) at the end of every successful build, so it already
 * answers "how new is what is on disk" -- this only reads it.
 *
 * null, not 0, on a missing or unparseable stamp: 0 would rank as older than
 * every real build and silently discard the first one after a wipe.
 */
export function readPublishedAcceptSeq(outDir) {
  try {
    const raw = readFileSync(join(outDir, 'build.stamp'), 'utf8').trim()
    const seq = Number(raw)
    return Number.isInteger(seq) ? seq : null
  } catch {
    return null   // no stamp yet, or unreadable: nothing published to be newer than
  }
}

/**
 * Is this build older than what is already on disk?
 *
 * Only a build carrying a real acceptSeq can lose. A manual or bootstrap build
 * has none, and ranking it as 0 would make it lose to everything and silently
 * do nothing -- the opposite of what asking for a rebuild means. Equal is not
 * older, so rebuilding the same revision stays idempotent.
 */
export function isSupersededByPublished(acceptSeq, publishedSeq) {
  return Number.isInteger(acceptSeq) && Number.isInteger(publishedSeq) && acceptSeq < publishedSeq
}

/** Atomically publish a file: copy to dest.tmp, then rename into place. */
function publishFile(src, dest) {
  const tmp = dest + '.tmp'
  cpSync(src, tmp)
  renameSync(tmp, dest)
}

/**
 * Size SVG figures for the DVI compile: a `.bb` from each SVG's dimensions,
 * and, for an SVG with no PDF beside it, a minimal stub PDF (just a MediaBox)
 * so `\includegraphics` has a file to find.
 *
 * A real PDF beside the SVG is left alone. This runs in the build's source
 * tree, which publication swaps into the project's source, and the served PDF
 * is compiled from there: overwriting the figure's PDF printed it as a blank
 * box. The DVI never reads it -- PRETEX's `\DeclareGraphicsRule{.pdf}{eps}{.bb}`
 * sizes a PDF figure from the `.bb` written here -- so a real PDF with a
 * broken MediaBox cannot misplace it either.
 */
function generateStubPdfs(buildDir, addLog) {
  let count = 0
  let kept = 0
  const svgFiles = findSvgFigures(buildDir)
  for (const svgPath of svgFiles) {
    const pdfPath = svgPath.replace(/\.svg$/, '.pdf')
    // Parse SVG dimensions
    const head = readFileSync(svgPath, 'utf8').slice(0, 500)
    let w, h
    const vbMatch = head.match(/viewBox=['"]([^'"]+)['"]/)
    if (vbMatch) {
      const parts = vbMatch[1].split(/\s+/).map(Number)
      w = parts[2]; h = parts[3]
    } else {
      const wm = head.match(/width=['"]([.\d]+)/)
      const hm = head.match(/height=['"]([.\d]+)/)
      if (wm && hm) { w = parseFloat(wm[1]); h = parseFloat(hm[1]) }
    }
    if (!w || !h) continue
    // Write minimal PDF with correct xref byte offsets so pdflatex can read the MediaBox.
    // Hardcoded offsets break when w/h vary in length — compute them dynamically.
    const obj1 = '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n'
    const obj2 = '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n'
    const obj3 = `3 0 obj<</Type/Page/MediaBox[0 0 ${w} ${h}]/Parent 2 0 R>>endobj\n`
    const hdr = '%PDF-1.0\n'
    const off1 = hdr.length
    const off2 = off1 + obj1.length
    const off3 = off2 + obj2.length
    const xrefOffset = off3 + obj3.length
    const pad = (n) => String(n).padStart(10, '0')
    const pdf = hdr + obj1 + obj2 + obj3 +
      `xref\n0 4\n0000000000 65535 f \n${pad(off1)} 00000 n \n${pad(off2)} 00000 n \n${pad(off3)} 00000 n \n` +
      `trailer<</Size 4/Root 1 0 R>>\nstartxref\n${xrefOffset}\n%%EOF`
    if (isRealPdf(pdfPath, pdf)) kept++
    else writeFileSync(pdfPath, pdf)
    // Write .bb file for graphicx in DVI mode — latex cannot read PDF MediaBox,
    // so without this it falls back to a square placeholder (width × width).
    const bbPath = svgPath.replace(/\.svg$/, '.bb')
    const bb = `%%BoundingBox: 0 0 ${Math.ceil(w)} ${Math.ceil(h)}\n%%HiResBoundingBox: 0.0 0.0 ${w} ${h}\n`
    writeFileSync(bbPath, bb)
    count++
  }
  if (count > 0) addLog(`Generated .bb files for ${count} SVG figure(s): ${count - kept} stub PDF(s), ${kept} real PDF(s) kept`)
}

// A PDF at the stub's path that is not the stub itself. The stub pass runs over
// texDir and then srcDir, which contains it, so the second pass meets the
// first pass's stubs; those are rewritten, not counted as kept.
function isRealPdf(pdfPath, stub) {
  let size
  try { size = statSync(pdfPath).size } catch (e) {
    if (e.code === 'ENOENT') return false
    throw e
  }
  return size !== stub.length || readFileSync(pdfPath, 'latin1') !== stub
}

/** Recursively find .svg files in a directory (skipping node_modules, hidden dirs). */
function findSvgFigures(dir) {
  return findFiguresByExtension(dir, ['.svg'])
}

/** Recursively find figures with any of `exts` (skipping node_modules, hidden dirs). */
function findFiguresByExtension(dir, exts) {
  const results = []
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        results.push(...findFiguresByExtension(full, exts))
      } else if (exts.some(e => entry.name.toLowerCase().endsWith(e))) {
        results.push(full)
      }
    }
  } catch (e) {
    // Discovery is advisory: a directory we cannot read yields no sidecars, and
    // LaTeX then reports the figure it could not size. Throwing here would fail
    // the whole build over one unreadable subdirectory, which is worse than the
    // error the author already gets. Pre-existing behaviour, kept deliberately.
    console.warn(`[build] figure discovery I/O error in ${dir}: ${e.message}`)
  }
  return results
}

// ─── Bounding boxes for figures LaTeX cannot measure in DVI mode ─────────────
//
// DVI-mode `latex` can read an EPS bounding box and nothing else, so a PNG, a
// JPEG or a PDF include fails with "Cannot determine size of graphic". The
// existing SVG path solves this by writing a `.bb` sidecar and declaring
// `\DeclareGraphicsRule{.pdf}{eps}{.bb}{}`; these readers extend the same
// mechanism to the formats an author actually ships.
//
// THE UNIT IS bp (PostScript big points, 1/72 inch), because that is what a
// `%%BoundingBox` means. Pixels are not bp, so a raster needs a resolution to
// convert, and the honest source for that is the file's own metadata:
//   - PNG  — the pHYs chunk, when present.
//   - JPEG — the JFIF APP0 density fields, when present.
// WHEN ABSENT WE ASSUME 72 dpi, which makes one pixel one bp. That is the
// conventional default and it is a choice, not a measurement: a 300-dpi
// screenshot with no pHYs will come out four times too large on the page. The
// author's `[width=...]` overrides it in every case, which is why this is a
// reasonable default rather than a correctness problem.

const BP_PER_INCH = 72
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** PNG size in bp, from IHDR dimensions and the pHYs resolution when present. */
export function pngBoundingBox(buf) {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return null
  // IHDR is required to be the first chunk: 8-byte signature, 4-byte length,
  // 4-byte type, then width and height as big-endian uint32.
  const wpx = buf.readUInt32BE(16)
  const hpx = buf.readUInt32BE(20)
  if (!wpx || !hpx) return null
  let dpiX = 72, dpiY = 72
  for (let off = 8; off + 12 <= buf.length;) {
    const len = buf.readUInt32BE(off)
    const type = buf.subarray(off + 4, off + 8).toString('latin1')
    if (type === 'IDAT' || type === 'IEND') break   // past the metadata chunks
    if (type === 'pHYs' && len === 9 && off + 8 + 9 <= buf.length) {
      // pHYs unit 1 is metres; unit 0 means "aspect ratio only", no real
      // resolution, so it is ignored and the 72 dpi default stands.
      if (buf[off + 8 + 8] === 1) {
        const ppmX = buf.readUInt32BE(off + 8)
        const ppmY = buf.readUInt32BE(off + 12)
        if (ppmX > 0 && ppmY > 0) { dpiX = ppmX * 0.0254; dpiY = ppmY * 0.0254 }
      }
      break
    }
    off += 12 + len
  }
  return { w: wpx * BP_PER_INCH / dpiX, h: hpx * BP_PER_INCH / dpiY }
}

/** JPEG size in bp, by walking segment markers to a start-of-frame. */
export function jpegBoundingBox(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null
  let dpiX = 72, dpiY = 72
  let off = 2
  while (off + 4 <= buf.length) {
    if (buf[off] !== 0xff) { off++; continue }      // resynchronise on fill bytes
    const marker = buf[off + 1]
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { off += 2; continue }
    const len = buf.readUInt16BE(off + 2)
    if (len < 2) return null
    // APP0/JFIF carries the density this file claims.
    if (marker === 0xe0 && buf.subarray(off + 4, off + 9).toString('latin1') === 'JFIF\0') {
      const units = buf[off + 11]
      const xd = buf.readUInt16BE(off + 12)
      const yd = buf.readUInt16BE(off + 14)
      if (xd > 0 && yd > 0) {
        if (units === 1) { dpiX = xd; dpiY = yd }                      // dots per inch
        else if (units === 2) { dpiX = xd * 2.54; dpiY = yd * 2.54 }   // dots per cm
      }
    }
    // SOF0..SOF15 carry the frame dimensions. DHT/JPG/DAC are not frames.
    const isSof = marker >= 0xc0 && marker <= 0xcf
      && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isSof) {
      const hpx = buf.readUInt16BE(off + 5)
      const wpx = buf.readUInt16BE(off + 7)
      if (!wpx || !hpx) return null
      return { w: wpx * BP_PER_INCH / dpiX, h: hpx * BP_PER_INCH / dpiY }
    }
    if (marker === 0xda) break                       // start of scan: no frame found
    off += 2 + len
  }
  return null
}

/**
 * PDF size in bp, from the first /MediaBox.
 *
 * A real PDF is already in bp and already carries its box, so it is READ rather
 * than stubbed. The stub path above exists because *cairo SVG output* had
 * MediaBoxes LaTeX could not use; that reason does not extend to a PDF an author
 * drew themselves, and overwriting one with a stub would destroy the figure.
 */
export function pdfBoundingBox(buf) {
  if (buf.subarray(0, 5).toString('latin1') !== '%PDF-') return null
  // latin1 keeps byte offsets intact through binary streams.
  const m = buf.toString('latin1').match(/\/MediaBox\s*\[\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s*\]/)
  if (!m) return null
  const w = parseFloat(m[3]) - parseFloat(m[1])
  const h = parseFloat(m[4]) - parseFloat(m[2])
  if (!(w > 0) || !(h > 0)) return null
  return { w, h }
}

/**
 * PDF size in bp from TeX's own `extractbb`, for a PDF whose /MediaBox is not
 * in its plain bytes: PDF 1.5+ may keep page dictionaries in compressed object
 * streams (`/ObjStm`), which the byte scan above cannot read. extractbb parses
 * the file the way LaTeX's driver does. Measured on fine-balance's figures:
 * TeX Live 2021's `extractbb 20210318` (the iMac build host) and 2025's
 * extractbb.lua both size them. Throws, naming the cause, when it cannot.
 */
export function extractbbBoundingBox(path, { execFile = execFileSync } = {}) {
  let out
  try {
    out = execFile('extractbb', ['-O', path], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (e) {
    const said = String(e?.stderr || '').trim().split('\n')[0]
    throw new Error(e?.code === 'ENOENT' ? 'extractbb is not on PATH' : `extractbb failed${said ? `: ${said}` : `: ${e?.message || e}`}`)
  }
  const m = String(out).match(/^%%HiResBoundingBox:\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)/m)
  if (!m) throw new Error('extractbb printed no %%HiResBoundingBox')
  // extractbb prints six decimals of floating-point noise (252.000007 for a
  // 252 bp page); rounded to 1/1000 bp so the integer box is not a point wide.
  const thousandths = value => Math.round(value * 1000) / 1000
  const w = thousandths(parseFloat(m[3]) - parseFloat(m[1]))
  const h = thousandths(parseFloat(m[4]) - parseFloat(m[2]))
  if (!(w > 0) || !(h > 0)) throw new Error(`extractbb gave an empty box (${m.slice(1).join(' ')})`)
  return { w, h }
}

export function figureBoundingBox(path, buf) {
  const ext = path.slice(path.lastIndexOf('.')).toLowerCase()
  if (ext === '.png') return pngBoundingBox(buf)
  if (ext === '.jpg' || ext === '.jpeg') return jpegBoundingBox(buf)
  if (ext === '.pdf') return pdfBoundingBox(buf)
  return null
}

/**
 * Write `.bb` sidecars for PNG, JPEG and real PDF figures.
 *
 * Runs alongside generateStubPdfs, which owns the SVG case. A PDF that sits
 * beside a same-named SVG is skipped: that PDF is the stub the SVG path just
 * wrote, and its `.bb` came with it.
 *
 * NOTE the sidecar name drops the extension, so `foo.png` and `foo.pdf` in one
 * directory both map to `foo.bb`. That ambiguity is inherited from the existing
 * SVG rule rather than introduced here — `\DeclareGraphicsRule` keys on the
 * extension of the include, but the sidecar it reads does not carry one.
 *
 * A source PNG beside an exported PDF of the same figure is an ordinary thing in
 * a paper directory, so this WILL happen to somebody, and the symptom is a build
 * that succeeds with one figure the wrong size — which nobody reads as a bug in
 * the sizing code. So the last writer is named in the build log rather than left
 * to be rediscovered: a comment does not reach the person it happens to.
 */
export function generateRasterBoundingBoxes(buildDir, addLog, { pdfFallback = extractbbBoundingBox } = {}) {
  let count = 0
  const writtenBy = new Map()   // .bb path → the figure that wrote it
  // A figure left unsized fails later as LaTeX's "File <name>.bb not found",
  // which names the sidecar and not why; the reason is known here.
  const unsized = []
  for (const figPath of findFiguresByExtension(buildDir, ['.png', '.jpg', '.jpeg', '.pdf'])) {
    const bbPath = figPath.replace(/\.[^.]+$/, '.bb')
    const isPdf = figPath.toLowerCase().endsWith('.pdf')
    if (isPdf && existsSync(figPath.replace(/\.[^.]+$/, '.svg'))) continue
    let box = null
    let reason = null
    try {
      box = figureBoundingBox(figPath, readFileSync(figPath))
    } catch (e) {
      reason = `could not be read: ${e.message}`
    }
    if (!box && !reason && isPdf) {
      try { box = pdfFallback(figPath) } catch (e) { reason = `no /MediaBox in its plain bytes, and ${e.message}` }
    }
    if (!box) {
      unsized.push(`${relative(buildDir, figPath)} (${reason || 'no size could be read from the file'})`)
      continue
    }
    const previous = writtenBy.get(bbPath)
    if (previous) {
      addLog(`Two figures share the stem "${basename(bbPath, '.bb')}" in ${dirname(bbPath)}: `
        + `${basename(figPath)} overwrites the bounding box from ${basename(previous)}. `
        + `Both are sized from ${basename(figPath)} — rename one if they differ.`)
    }
    writtenBy.set(bbPath, figPath)
    writeFileSync(bbPath, `%%BoundingBox: 0 0 ${Math.ceil(box.w)} ${Math.ceil(box.h)}\n`
      + `%%HiResBoundingBox: 0.0 0.0 ${box.w} ${box.h}\n`)
    count++
  }
  if (count > 0) addLog(`Generated ${count} .bb file(s) for raster/PDF figures`)
  if (unsized.length) addLog(`Could not size ${unsized.length} figure(s); LaTeX will report their .bb as not found: ${unsized.join('; ')}`)
}

// ─── Build state management ──────────────────────────────────────────────────

// Active builds tracked in memory
const activeBuilds = new Map()

// Per-project build lock: prevents concurrent runBuild for the same project.
// When a build is running and a new one is requested, the new one waits for
// the current one to finish (after killing it), ensuring no orphaned processes.
const _buildLocks = new Map()  // name → Promise

// Track active child processes per build instance.
// Keyed by unique build ID (not project name) to avoid race conditions
// when a new build starts while the old one's finally block is still running.
const buildChildProcesses = new Map() // buildId → Set<ChildProcess>

let buildIdCounter = 0

/**
 * Run a command, tracking the child process for cleanup.
 * The build worker owns one process group. Commands inherit it so cancellation
 * reaches the worker and every descendant through the transport's group signal.
 */
// Exported for one reason, so nobody removes it as an export nothing imports:
// the fix for the format-dump log line is HERE (attaching output to the error)
// and in `latexErrorSummary`, and a proof that exercised only the summary would
// be the receiver-with-no-sender shape this repository keeps being bitten by.
// `bin/a-failed-format-dump-says-what-it-could-not-resolve-test.mjs` crosses it.
export function trackedExec(buildId, cmd, opts = {}) {
  return new Promise((resolve, reject) => {
    let detachOutput = () => {}
    const child = execCb(cmd, { maxBuffer: 50 * 1024 * 1024, ...opts, detached: false }, (err, stdout, stderr) => {
      detachOutput()
      const children = buildChildProcesses.get(buildId)
      if (children) children.delete(child)
      if (err) {
        // Carry the output on the error. `exec` hands stdout and stderr to this
        // callback as separate arguments and does NOT put them on `err`, so
        // rejecting with `err` alone threw away everything the command said —
        // and for a TeX command everything it said IS the error. `err.message`
        // is the shell wrapper (`Command failed: pdflatex -ini …`); the reason
        // is in stdout.
        //
        // ADDITIVE, and this is the part to check rather than take on trust,
        // because "I attached fields to an error in a shared helper" is a line
        // that should make a reviewer uneasy. Nothing consumed these before —
        // they did not exist on this error. Measured 2026-08-23 across
        // `server/`, `daemon/`, `cli/` and `shared/`: every other site reading
        // `.stdout`/`.stderr` off a caught value is catching `execSync` or
        // `promisify(exec)`, both of which set them natively, and none of them
        // is downstream of `trackedExec`. `daemon/shadow-mirror.mjs` already
        // does exactly this attach for the same reason.
        err.stdout = stdout
        err.stderr = stderr
        reject(err)
      } else resolve({ stdout, stderr })
    })
    if (!buildChildProcesses.has(buildId)) buildChildProcesses.set(buildId, new Set())
    buildChildProcesses.get(buildId).add(child)
    // `exec` buffers stdout and hands it over only once the command has
    // finished, so a pass that takes two minutes said nothing for two minutes
    // and the build looked identical to a stalled one. The stream was always on
    // the child object; nothing read it.
    detachOutput = streamChildOutput(child, buildId)
  })
}

/**
 * Kill all child processes for a build instance.
 * The transport owns whole-tree cancellation. This only terminates commands
 * when runBuild is aborted inside a still-live worker.
 */
function killBuildProcesses(buildId) {
  const children = buildChildProcesses.get(buildId)
  if (!children) return
  const errors = []
  for (const child of children) {
    try {
      child.kill('SIGKILL')
    } catch (error) {
      errors.push(error)
    }
  }
  children.clear()
  buildChildProcesses.delete(buildId)
  if (errors.length > 0) throw new AggregateError(errors, `failed to terminate ${errors.length} build process(es)`)
}

/**
 * Kill all active build processes across all builds. Used during shutdown.
 */
export function killAllBuilds() {
  for (const [buildId] of buildChildProcesses) {
    killBuildProcesses(buildId)
  }
}

// ─── Build phases ────────────────────────────────────────────────────────────

/**
 * Phase 1: LaTeX compilation.
 * Copies source into a fresh build dir, seeds with cached .aux/.bbl,
 * runs latexmk, preserves the log, and signals build errors immediately.
 */
// Pretex commands injected before \documentclass.
// draft mode for graphicx (placeholder boxes instead of images),
// hypertex driver for hyperref, and ensure hyperref loads.
// DeclareGraphicsRule tells dvips driver (used by pdflatex --output-format=dvi)
// to read bounding box for .pdf files from the .bb companion file we generate.
// Without this, dvips falls back to width×width square placeholders.
//
// The same rule is declared for .png/.jpg/.jpeg because DVI-mode latex cannot
// read a raster's dimensions either — without it, every non-SVG figure fails
// the build outright with "Cannot determine size of graphic". The sidecars come
// from generateRasterBoundingBoxes; a figure with no readable box gets no
// sidecar and fails exactly as it does today.
// Rules live in the general begindocument hook, not package/graphicx/after:
// TL2021-era kernels predate file hooks, so the package hook never fires
// there. The \ifcsname guard keeps graphics-less documents compiling.
// A graphics rule does not add its extension to dvips' filename search.
// Append the generated PDF stub after the existing extensions, preserving
// their priority for an extensionless figure that also has an EPS version.
const PRETEX = '\\PassOptionsToPackage{draft}{graphics}\\PassOptionsToPackage{draft}{graphicx}\\PassOptionsToPackage{hypertex,hidelinks}{hyperref}\\AddToHook{begindocument/before}{\\RequirePackage{hyperref}}\\AddToHook{begindocument}{\\ifcsname DeclareGraphicsRule\\endcsname\\DeclareGraphicsRule{.pdf}{eps}{.bb}{}\\DeclareGraphicsExtensions{\\csname Gin@extensions\\endcsname,.pdf}\\DeclareGraphicsRule{.png}{eps}{.bb}{}\\DeclareGraphicsRule{.jpg}{eps}{.bb}{}\\DeclareGraphicsRule{.jpeg}{eps}{.bb}{}\\fi}'

/**
 * Extract preamble from a .tex file (everything before \begin{document}).
 * Returns the preamble text, or null if \begin{document} not found.
 */
function extractPreamble(texPath) {
  const src = readFileSync(texPath, 'utf8')
  const idx = src.search(/^\s*\\begin\s*\{document\}/m)
  if (idx < 0) return null
  return src.slice(0, idx)
}

/**
 * Ensure a precompiled .fmt exists for the project's preamble.
 * Returns the format base name if available, null otherwise.
 *
 * The .fmt bakes in PRETEX + all preamble packages/macros, so subsequent
 * builds skip ~3s of package loading.
 */
/**
 * The LaTeX error out of a TeX run's output, or null if it did not report one.
 *
 * WHY THIS EXISTS. When the format dump fails, the operator was shown
 * `Format creation failed: Command failed: pdflatex -ini …` — the shell command
 * that failed, never the reason it failed. The build then carries on without a
 * format, publishes a DVI anyway, and the status reads `error` while pages
 * serve. So the one line an operator gets names the wrapper and not the cause,
 * and a project sits in an unexplained `error` with nobody able to say why.
 *
 * WHAT IT LOOKS FOR, measured against real `pdflatex -ini` output on fixtures
 * (2026-08-23) rather than assumed: TeX writes its errors to **stdout**, one per
 * line beginning `!`. Both failure shapes that produce this — a package that is
 * not installed, and an `\input` target absent from the build directory — come
 * out as `! LaTeX Error: File \`NAME' not found.`, which names exactly the thing
 * that could not be resolved.
 *
 * `! Emergency stop.` is dropped. It always follows and it is the consequence,
 * not the cause; leading with it would be the same failure in a new costume.
 * If nothing but `Emergency stop` is present it IS returned, because a stop with
 * no stated cause is itself the finding and must not read as no output at all.
 *
 * KNOWN LIMIT, stated rather than discovered later: TeX wraps long lines, so an
 * error naming a very long path can be split across lines and this reports only
 * the first part. It is truncation of a real answer, not a wrong one.
 */
export function latexErrorSummary(output) {
  if (!output) return null
  const lines = String(output).split('\n').map(line => line.trimEnd())
  const bangs = lines.filter(line => line.startsWith('!'))
  const causes = []
  for (const line of bangs) {
    if (/^!\s*Emergency stop/i.test(line)) continue
    if (/^!\s*==>\s*Fatal error occurred/i.test(line)) continue
    if (causes.includes(line)) continue
    causes.push(line)
    if (causes.length === 3) break
  }
  if (causes.length) return causes.join(' ')
  const stop = bangs.find(line => /^!\s*Emergency stop/i.test(line))
  return stop || null
}

// The environment every pdflatex run of a target uses. The format dump and the
// compile must resolve `\input`, `\documentclass` and friends from the same
// directories, or a preamble that inputs a source file can never be dumped.
// TEXMFOUTPUT lets pdflatex write to buildDir whatever its cwd; TEXINPUTS lists
// buildDir first so cached .aux/.bbl and build overrides win over srcDir.
function texEnv({ buildDir, texDir, srcDir }) {
  return {
    ...process.env,
    TEXMFOUTPUT: buildDir,
    TEXINPUTS: `${buildDir}:${texDir}:${srcDir}:`,
  }
}

// The format cache key: PRETEX, the preamble text, and the contents of every
// file the dump read outside the TeX tree. `inputs` are { root, path }: root
// 'source' is srcDir-relative; root 'build' is buildDir-relative, a file seeded
// from build-cache, such as another target's .aux that \externaldocument bakes
// into the format. Returns { key }, or { unreadable } naming the first input
// that cannot be read.
function formatCacheKey(preamble, { srcDir, buildDir }, inputs) {
  const hash = createHash('sha256').update(PRETEX + '\n' + preamble)
  const named = inputs.map(({ root, path }) => ({ root, path, name: root === 'build' ? `${path} (build dir)` : path }))
  for (const { root, path, name } of named.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    let content
    try { content = readFileSync(join(root === 'build' ? buildDir : srcDir, path)) } catch (e) { return { unreadable: `${name} (${e.code || e.message})` } }
    hash.update(`\0${name}\0${createHash('sha256').update(content).digest('hex')}`)
  }
  return { key: hash.digest('hex') }
}

// The files a format dump read outside the TeX tree, from its -recorder .fls:
// INPUT lines under srcDir (texDir is inside it) or buildDir, relative to that
// root. Relative lines are relative to the dump's cwd, buildDir. The generated
// .hdr is the preamble itself, already in the key, and falls out.
function formatInputs(flsPath, { srcDir, buildDir, fmtBase }) {
  const inSource = { srcDir: buildDir, realSrcDir: realDirOf(srcDir) }
  const inBuild = { srcDir: buildDir, realSrcDir: realDirOf(buildDir) }
  const inputs = new Map()
  for (const line of readFileSync(flsPath, 'utf8').split('\n')) {
    if (!line.startsWith('INPUT ')) continue
    const raw = line.slice(6).trim()
    const source = relevantPathForInput(raw, inSource)
    const build = source ? null : relevantPathForInput(raw, inBuild)
    if (source) inputs.set(`source:${source}`, { root: 'source', path: source })
    else if (build && build !== `${fmtBase}.hdr`) inputs.set(`build:${build}`, { root: 'build', path: build })
  }
  return [...inputs.values()]
}

// A recorded source input that another file would now hide on the dump's
// search path (cwd and TEXINPUTS: buildDir, texDir, srcDir). The .fls records
// where a name resolved, not the name, so try each name the file could have
// been asked for -- relative to srcDir, or to texDir when it lies under it --
// in every directory ahead of the one that would have found it under that
// name. The content key cannot see this: the hidden file is unchanged, and
// what the dump would read now is a different file. Returns a description of
// the first such input, or null.
function shadowedFormatInput(inputs, { srcDir, texDir, buildDir }) {
  const texRel = relative(srcDir, texDir)
  for (const { root, path } of inputs) {
    if (root !== 'source') continue
    const found = join(srcDir, path)
    const candidates = [join(buildDir, path), join(texDir, path)]
    if (texRel && !texRel.startsWith('..') && path.startsWith(`${texRel}/`)) {
      candidates.push(join(buildDir, path.slice(texRel.length + 1)))
    }
    for (const candidate of candidates) {
      if (candidate !== found && existsSync(candidate)) return `${candidate} now precedes recorded input ${path} on TEXINPUTS`
    }
  }
  return null
}

async function ensureFormat(ctx) {
  const { srcDir, buildDir, projDir, texBase, texDir, addLog, run } = ctx
  const cacheDir = join(projDir, 'build-cache')

  const preamble = extractPreamble(ctx.texPath)
  if (!preamble) {
    addLog('Could not extract preamble — skipping format')
    return null
  }
  // mylatexformat cannot dump a preamble with a filecontents environment: the
  // dump typesets its body ("Missing \begin{document}"), wherever it sits and
  // with or without PRETEX. Nor could a format stand in for it, since a format
  // compile skips the preamble and the file would never be written
  // (one paper's whole bibliography is one). The wrapper runs it.
  if (/^[^%\n]*\\begin\s*\{filecontents\*?\}/m.test(preamble)) {
    addLog('No format: the preamble writes files with filecontents, which a format would skip')
    return null
  }

  const fmtBase = `${texBase}-fmt`
  const fmtFile = join(cacheDir, `${fmtBase}.fmt`)
  // One key file per target: a paper's targets share build-cache, and a single
  // shared key file let each target's dump invalidate the other's.
  const keyFile = join(cacheDir, `${fmtBase}.key.json`)

  // Reuse the cached format only if the preamble and every file the dump
  // recorded reading outside the TeX tree are unchanged. An input that cannot
  // be read is a rebuild, never a reuse.
  let cached = null
  if (existsSync(keyFile)) {
    try { cached = JSON.parse(readFileSync(keyFile, 'utf8')) } catch (e) {
      addLog(`Rebuilding format: its cache key ${keyFile} could not be read (${e.code || e.message})`)
    }
  }
  if (cached && Array.isArray(cached.inputs) && existsSync(fmtFile)) {
    const current = formatCacheKey(preamble, { srcDir, buildDir }, cached.inputs)
    const shadowed = current.unreadable ? null : shadowedFormatInput(cached.inputs, { srcDir, texDir, buildDir })
    if (current.unreadable) {
      addLog(`Rebuilding format: recorded preamble input ${current.unreadable} cannot be read`)
    } else if (shadowed) {
      addLog(`Rebuilding format: ${shadowed}`)
    } else if (current.key === cached.key) {
      cpSync(fmtFile, join(buildDir, `${fmtBase}.fmt`))
      addLog('Using cached format')
      return fmtBase
    }
  }

  // Build new format: write .hdr with pretex + preamble + \endofdump
  addLog('Building preamble format...')
  const fmtStart = Date.now()
  const hdrContent = PRETEX + '\n' + preamble + '\\csname endofdump\\endcsname\n'
  writeFileSync(join(buildDir, `${fmtBase}.hdr`), hdrContent)

  try {
    await run(
      `pdflatex -ini -recorder -interaction=nonstopmode -output-format=dvi ` +
      `-jobname="${fmtBase}" "&pdflatex" mylatexformat.ltx "${fmtBase}.hdr"`,
      { cwd: buildDir, timeout: 60000, env: texEnv({ buildDir, texDir, srcDir }) },
    )
  } catch (e) {
    // Say what could not be resolved, not which command exited nonzero. The
    // command is already known — it is three lines above this one.
    const cause = latexErrorSummary(`${e.stdout || ''}\n${e.stderr || ''}`)
    addLog(cause
      ? `Format creation failed: ${cause}`
      : `Format creation failed with no LaTeX error in its output: ${e.message.split('\n')[0]}`)
    return null
  }

  if (!existsSync(join(buildDir, `${fmtBase}.fmt`))) {
    addLog('Format file not created — falling back to direct compilation')
    return null
  }

  addLog(`Format built in ${((Date.now() - fmtStart) / 1000).toFixed(1)}s`)

  // Cache the format under a key over what it read. Without a readable record
  // of its inputs the key could not cover them, so the format serves this
  // build and is not cached.
  const flsPath = join(buildDir, `${fmtBase}.fls`)
  let inputs
  try { inputs = formatInputs(flsPath, { srcDir, buildDir, fmtBase }) } catch (e) {
    addLog(`Format not cached: its input record ${flsPath} could not be read (${e.code || e.message})`)
    return fmtBase
  }
  const { key, unreadable } = formatCacheKey(preamble, { srcDir, buildDir }, inputs)
  if (unreadable) {
    addLog(`Format not cached: recorded preamble input ${unreadable} cannot be read`)
    return fmtBase
  }
  mkdirSync(cacheDir, { recursive: true })
  cpSync(join(buildDir, `${fmtBase}.fmt`), fmtFile)
  writeFileSync(keyFile, JSON.stringify({ key, inputs }))

  return fmtBase
}

/**
 * Phase 1: LaTeX compilation.
 * Runs pdflatex with source dir as cwd and -output-directory to the build dir.
 * No source file copying — pdflatex reads .tex from source, writes .dvi/.log/.aux
 * to the build dir. Cached .aux/.bbl/.fmt seeded into build dir from build-cache.
 */
// Biber ships as a PAR-packed binary that unpacks its Perl runtime + Unicode
// tables into a cache dir. That cache can corrupt, after which biber crashes
// silently (exit 2) mid-decode and emits a 0-byte .bbl — so every \cite renders
// undefined. We point PAR_GLOBAL_TEMP at a per-project dir (see biberParCacheDir)
// so each doc gets its own isolated cache: a corrupt cache can be cleared for
// that one doc without touching any other in-flight build's cache. Removing the
// dir forces biber to re-extract a fresh copy on the next run (~10s one-time;
// warm reuse is the same speed as a shared global cache).
function biberParCacheDir(projDir) {
  return join(projDir, '.biber-par-cache')
}
// The bibliography tool's limit. Measured on balancing-act (build 89826, the
// iMac at load 17): biber took 30 s with a cold PAR cache and 4 s warm, and a
// cold run under build load overran 60 s three times. 180 s is three times the
// limit that failed and six times the measured cold run.
const BIBLIOGRAPHY_TIMEOUT_MS = 180_000

// What a failed bibliography run says, and whether it ran out of time. `exec`
// stops a command that exceeds its timeout with SIGTERM and reports only
// `Command failed: …`; a cancelled build kills its children with SIGKILL.
function bibliographyFailure(tool, error, timeoutMs = BIBLIOGRAPHY_TIMEOUT_MS) {
  const timedOut = error?.killed === true && error?.signal === 'SIGTERM'
  return {
    timedOut,
    line: timedOut ? `${tool} timed out after ${timeoutMs / 1000}s and was stopped` : String(error?.message || '').split('\n')[0],
  }
}

function clearBiberParCache(parCacheDir, addLog) {
  try {
    rmSync(parCacheDir, { recursive: true, force: true })
    addLog('Cleared this project’s biber PAR cache (biber will re-extract)')
  } catch (e) {
    addLog(`Could not clear biber PAR cache ${parCacheDir}: ${e.message}`)
  }
}

export async function compileLaTeX(ctx) {
  const { name, srcDir, buildDir, projDir, texBase, texDir, addLog, run } = ctx
  const cacheDir = join(projDir, 'build-cache')

  // Seed build dir with cached state (.aux, .bbl, .fmt) from last build
  if (existsSync(cacheDir)) {
    for (const f of readdirSync(cacheDir)) {
      cpSync(join(cacheDir, f), join(buildDir, f))
    }
  }

  // Generate stub PDFs in the source dir so LaTeX draft mode reads correct dimensions.
  // Image pipeline: SVG is the authoritative figure format.
  //   1. generateStubPdfs() creates minimal PDFs from SVG dimensions
  //   2. pdflatex runs in draft mode — reads stub PDFs for bounding boxes
  //   3. dvisvgm converts DVI → SVG pages with placeholder boxes
  //   4. patch-svg-images.mjs replaces placeholders with actual SVG content
  // Do NOT use dvipdfmx driver — it requires .xbb files, causing corrupt DVI.
  generateStubPdfs(texDir, addLog)
  if (texDir !== srcDir) generateStubPdfs(srcDir, addLog)
  // Rasters and author-drawn PDFs get a .bb the same way, so a document whose
  // figures are not SVG can be sized at all. Runs after the stub pass so a
  // stub PDF's own .bb is already on disk and is not recomputed.
  generateRasterBoundingBoxes(texDir, addLog)
  if (texDir !== srcDir) generateRasterBoundingBoxes(srcDir, addLog)

  // Try to use precompiled preamble format
  const fmtBase = await ensureFormat(ctx)

  const env = texEnv({ buildDir, texDir, srcDir })

  // Per-project biber PAR cache. PAR_GLOBAL_TEMP makes biber unpack its runtime
  // into this doc's own dir, so a corrupt cache is isolated to one project and
  // recovery can clear it without disturbing concurrent builds of other docs.
  const parCacheDir = biberParCacheDir(projDir)
  mkdirSync(parCacheDir, { recursive: true })
  const biberEnv = {
    ...process.env,
    PAR_GLOBAL_TEMP: parCacheDir,
    BIBINPUTS: `${texDir}:${srcDir}:`,
  }

  // The scratch AUTHORING path (the routes/MCP tools that created new scratch
  // sections) was deleted deliberately -- see commit ff6674937. This stays so
  // documents that already contain \inputscratch{} sections keep building. Do
  // not "finish" the cut by removing it; that breaks real, already-written papers.
  //
  // Override the scratch-template for THIS build. The user's source dir has
  // the marker version of \inputscratch (so local vanilla-latex builds show
  // a visible placeholder per scratch section); the build runner writes a
  // version into buildDir/.tlda/scratch/ that actually \input{}s the scratch
  // content. TEXINPUTS lists buildDir first, so pdflatex resolves
  // \input{.tlda/scratch/scratch-template} from here, not srcDir.
  const buildScratchDir = join(buildDir, '.tlda', 'scratch')
  mkdirSync(buildScratchDir, { recursive: true })
  // Scan scratch dir for .tex files and generate per-label mappings so the
  // macro can resolve label → internal path without string manipulation packages.
  const srcScratchDir = join(srcDir, '.tlda', 'scratch')
  const labelMappings = []
  if (existsSync(srcScratchDir)) {
    for (const f of readdirSync(srcScratchDir)) {
      if (!f.endsWith('.tex') || f === 'scratch-template.tex') continue
      const label = 'scratch:' + f.replace(/^scratch-/, '').replace(/\.tex$/, '')
      labelMappings.push(`\\@namedef{tlda@scratch@${label}}{.tlda/scratch/${f}}`)
    }
  }
  writeFileSync(join(buildScratchDir, 'scratch-template.tex'),
    '% scratch-template — server-build override\n' +
    '% #1 = agent file path (display only), #2 = label, #3 = header\n' +
    '\\usepackage{xcolor}\n' +
    '\\makeatletter\n' +
    '\\newcommand{\\inputscratch}[3]{%\n' +
    '  \\@ifundefined{tlda@scratch@#2}{%\n' +
    '    \\par\\noindent\\fbox{\\footnotesize\\ttfamily [scratch: unknown label \\detokenize{#2}]}\\par\n' +
    '  }{%\n' +
    '    \\begingroup\\synctex=1\\color[gray]{0.3}\\par\\noindent{\\footnotesize\\ttfamily[#3]}\\par\\label{#2}\\input{\\csname tlda@scratch@#2\\endcsname}\\endgroup\\par\n' +
    '  }%\n' +
    '}\n' +
    (labelMappings.length > 0 ? labelMappings.join('\n') + '\n' : '') +
    '\\makeatother\n'
  )

  // Build the pdflatex command — cwd is srcDir, output goes to buildDir.
  // -recorder emits <jobname>.fls listing every file read (INPUT) and
  // written (OUTPUT); we parse it after a successful build to populate
  // the project's relevant-files set, which the server uses to filter
  // source proposal events.
  if (!fmtBase) {
    addLog('No format available — using pretex wrapper')
    const wrapperContent = PRETEX + '\n\\input{' + texBase + '.tex}\n'
    writeFileSync(join(buildDir, `${texBase}-wrapped.tex`), wrapperContent)
  }
  const cmd = pdflatexCommand({ fmtBase, texBase, outputDir: buildDir, recorder: true })

  const compileStart = Date.now()
  addLog(`Compiling${fmtBase ? ' (fmt)' : ''}...`)
  try {
    await run(cmd, { cwd: texDir, timeout: 120000, env })
  } catch (e) {
    addLog(`pdflatex exited with warnings (continuing): ${e.message.split('\n')[0]}`)
  }

  // Check if bibliography processing is needed. Biblatex can explicitly request
  // Biber even when a cached .bbl keeps citations defined.
  const bblPath = join(buildDir, `${texBase}.bbl`)
  const bcfPath = join(buildDir, `${texBase}.bcf`)
  const logPath = join(buildDir, `${texBase}.log`)
  let bibliographyTool = null
  let citationRecoveryAttempted = false
  // The bibliography inputs this pass names, against the ones recorded with the
  // cached .bbl (seeded from build-cache with it). Written once the .bbl is current.
  const bibInputsPath = join(buildDir, `${texBase}.bib-inputs.json`)
  const readText = path => existsSync(path) ? readFileSync(path, 'utf8') : ''
  const currentBibInputs = bibliographyInputs({ auxText: readText(join(buildDir, `${texBase}.aux`)), bcfText: readText(bcfPath), searchDirs: [texDir, srcDir] })
  let recordedBibInputs = null
  try { recordedBibInputs = existsSync(bibInputsPath) ? JSON.parse(readFileSync(bibInputsPath, 'utf8')) : null } catch { recordedBibInputs = null }
  let bibliographyCurrent = true
  if (existsSync(logPath)) {
    const logText = readFileSync(logPath, 'utf8')
    const bibliographyReason = bibliographyRunReason({
      hasBbl: existsSync(bblPath),
      logText,
      inputsChanged: bibliographyInputsChanged(recordedBibInputs, currentBibInputs),
    })
    if (bibliographyReason) addLog(`Bibliography: ${bibliographyReason}`)
    if (bibliographyReason) {
      const useBiblatex = existsSync(bcfPath)
      const bibCmd = useBiblatex
        ? `biber --output-directory="${buildDir}" "${texBase}"`
        : `BIBINPUTS="${texDir}:${srcDir}:" BSTINPUTS="${texDir}:${srcDir}:" bibtex "${texBase}"`
      const bibTool = useBiblatex ? 'biber' : 'bibtex'
      bibliographyTool = bibTool
      // Remove stale .bbl — if we're here, citations are broken anyway.
      // Prevents format-switch corruption (biblatex↔bibtex cached .bbl).
      if (existsSync(bblPath)) unlinkSync(bblPath)
      addLog(`Running ${bibTool} for citations...`)
      signalBuildProgress(name, 'compiling', bibTool)
      let bibFailed = false
      try {
        await run(bibCmd, { cwd: buildDir, timeout: BIBLIOGRAPHY_TIMEOUT_MS, env: biberEnv })
        addLog(`${bibTool} done — recompiling`)
      } catch (e) {
        const failure = bibliographyFailure(bibTool, e)
        addLog(`${bibTool} failed: ${failure.line}`)
        bibFailed = true

        // Detect biber corruption — clean state files + PAR cache and retry
        if (useBiblatex) {
          // Biber fails silently with exit code 2 when its PAR cache is corrupt
          // (Unicode::UCD error). Also fails with XML/malformed errors on bad .bcf.
          const isCorrupt = true // Always retry on biber failure — cleaning is safe
          if (isCorrupt) {
            addLog(failure.timedOut
              ? 'Biber timed out — retrying with its PAR cache kept (a timeout is slowness, not a corrupt cache; clearing it would make the retry start cold)'
              : 'Biber failed — clearing PAR cache and retrying')
            // Clear stale biber outputs. Keep the .bcf: it's pdflatex's control
            // file (biber's required input, regenerated every compile) — deleting
            // it would make the retry fail with "cannot find control file".
            for (const ext of ['.bbl', '.blg', '.run.xml']) {
              const f = join(buildDir, `${texBase}${ext}`)
              if (existsSync(f)) { try { unlinkSync(f) } catch {} }
              const cacheF = join(projDir, 'build-cache', `${texBase}${ext}`)
              if (existsSync(cacheF)) { try { unlinkSync(cacheF) } catch {} }
            }
            if (!failure.timedOut) clearBiberParCache(parCacheDir, addLog)
            // Retry biber
            try {
              await run(bibCmd, { cwd: buildDir, timeout: BIBLIOGRAPHY_TIMEOUT_MS, env: biberEnv })
              addLog('Biber retry succeeded')
              bibFailed = false
            } catch (e2) {
              addLog(`Biber retry also failed: ${bibliographyFailure('biber', e2).line}`)
            }
          }
        }
      }
      // bibunits writes one .aux per unit (bu1.aux, bu2.aux, ...), each naming
      // its own \bibdata, and the main .aux may name none, so BibTeX on the main
      // file alone leaves every unit's citations undefined. Run each unit too.
      if (!useBiblatex) {
        const units = readdirSync(buildDir).filter(f => /^bu\d+\.aux$/.test(f)).map(f => f.slice(0, -4)).sort()
        if (units.length && bibFailed && !/\\bibdata\{/.test(readText(join(buildDir, `${texBase}.aux`)))) {
          addLog(`bibtex: ${texBase}.aux names no \\bibdata (bibunits); its failure is expected`)
          bibFailed = false
        }
        for (const unit of units) {
          try {
            await run(`BIBINPUTS="${texDir}:${srcDir}:" BSTINPUTS="${texDir}:${srcDir}:" bibtex "${unit}"`, { cwd: buildDir, timeout: BIBLIOGRAPHY_TIMEOUT_MS, env: biberEnv })
            addLog(`bibtex ${unit} done`)
          } catch (e) {
            addLog(`bibtex ${unit} failed: ${bibliographyFailure('bibtex', e).line}`)
            bibFailed = true
          }
        }
      }
      // Recompile with bibliography — pdflatex may exit non-zero on warnings, that's fine
      try {
        await run(cmd, { cwd: texDir, timeout: 120000, env })
      } catch (e) {
        addLog(`pdflatex exited with warnings after ${bibTool} (continuing): ${e.message.split('\n')[0]}`)
      }
      // Report the tool actually invoked, including the no-.bcf BibTeX path.
      if (bibFailed) {
        addLog(`⚠ Citations may show as raw keys — ${bibTool} could not process the bibliography`)
        bibliographyCurrent = false
      }
    }
  }

  // Record the inputs the .bbl now reflects; a failed run records nothing, so
  // the next build tries again.
  if (bibliographyCurrent && Object.keys(currentBibInputs.files).length) {
    writeFileSync(bibInputsPath, `${JSON.stringify(currentBibInputs)}\n`)
  }

  // Check if a second pass is needed (unresolved references)
  if (existsSync(logPath)) {
    const logText = readFileSync(logPath, 'utf8')
    if (logText.includes('Label(s) may have changed') || logText.includes('Rerun to get')) {
      addLog('References changed — running second pass')
      try {
        await run(cmd, { cwd: texDir, timeout: 120000, env })
      } catch {}
    }

    // Many undefined citations trigger another pass, then Biber recovery when
    // its control file exists. The count alone does not establish the cause.
    const postSecondLog = readFileSync(logPath, 'utf8')
    const undefinedCites = (postSecondLog.match(/Citation .* undefined/g) || []).length
    if (undefinedCites > 5) {
      addLog(`${undefinedCites} undefined citations — running third pass`)
      try { await run(cmd, { cwd: texDir, timeout: 120000, env }) } catch (e) { addLog(`third pass failed: ${e.message}`) }
      const finalLog = readFileSync(logPath, 'utf8')
      const stillUndefined = (finalLog.match(/Citation .* undefined/g) || []).length
      if (stillUndefined > 5 && existsSync(bcfPath)) {
        addLog(`${stillUndefined} citations still undefined — clearing PAR cache and retrying biber`)
        bibliographyTool = 'biber'
        citationRecoveryAttempted = true
        // Keep the .bcf (biber's input); clear only stale biber outputs.
        for (const ext of ['.bbl', '.blg', '.run.xml']) {
          const f = join(buildDir, `${texBase}${ext}`)
          if (existsSync(f)) { try { unlinkSync(f) } catch {} }
          const cacheF = join(projDir, 'build-cache', `${texBase}${ext}`)
          if (existsSync(cacheF)) { try { unlinkSync(cacheF) } catch {} }
        }
        clearBiberParCache(parCacheDir, addLog)
        const bibCmd2 = `biber --output-directory="${buildDir}" "${texBase}"`
        let recovered = false
        try {
          await run(bibCmd2, { cwd: buildDir, timeout: BIBLIOGRAPHY_TIMEOUT_MS, env: biberEnv })
          recovered = true
        } catch (e) {
          addLog(`biber recovery failed: ${bibliographyFailure('biber', e).line}`)
        }
        if (recovered) {
          try {
            await run(cmd, { cwd: texDir, timeout: 120000, env })
            addLog('biber recovery command completed — checking citations')
          } catch (e) {
            addLog(`biber recovery failed: ${e.message?.split('\n')[0]}`)
          }
        }
      }

      const recoveredLog = readFileSync(logPath, 'utf8')
      const unresolvedAfterRecovery = (recoveredLog.match(/Citation .* undefined/g) || []).length
      if (unresolvedAfterRecovery > 5) {
        const attempt = citationRecoveryAttempted ? 'biber recovery'
          : bibliographyTool ? `${bibliographyTool} and LaTeX passes` : 'LaTeX passes (no bibliography tool ran)'
        throw new Error(`${unresolvedAfterRecovery} undefined citations after ${attempt}`)
      }
    }
  }

  addLog(`pdflatex done in ${((Date.now() - compileStart) / 1000).toFixed(1)}s`)

  // Preserve the LaTeX log for error extraction (build dir gets cleaned up later)
  const latexLog = join(buildDir, `${texBase}.log`)
  if (existsSync(latexLog)) {
    cpSync(latexLog, join(projDir, 'latex.log'))
  }

  // Signal build errors (or clear previous ones) immediately after pdflatex
  const { errors: logErrors } = await extractBuildErrors(name)
  if (logErrors.length > 0) {
    addLog(`Found ${logErrors.length} error(s) in log — signaling immediately`)
    await signalBuildStatus(name, `Build has errors`)
    assertLatexBuildHasNoErrors(logErrors)
  } else {
    await signalBuildStatus(name, null)
  }

  const dviFile = join(buildDir, `${texBase}.dvi`)
  if (!existsSync(dviFile)) throw new Error('DVI file not created')

  // Parse expected page count from log for later verification against dvisvgm output
  // TeX wraps long lines at 79 chars — join continuations before matching.
  let expectedPages = null
  if (existsSync(logPath)) {
    const raw = readFileSync(logPath, 'utf8')
    const rawLines = raw.split('\n')
    const joined = []
    let prevRawLen = 0
    for (const line of rawLines) {
      if (joined.length > 0 && prevRawLen === 79) {
        joined[joined.length - 1] += line
      } else {
        joined.push(line)
      }
      prevRawLen = line.length
    }
    const logText = joined.join('\n')
    const m = logText.match(/Output written on .+\((\d+) pages?/)
    if (m) expectedPages = parseInt(m[1])
  }
  return { expectedPages, fmtBase }
}

/**
 * The pdflatex invocation for one target. With a format the preamble (and
 * PRETEX) is in the .fmt; without one, compileLaTeX has written
 * `<texBase>-wrapped.tex` into the build dir, which prepends PRETEX and
 * inputs the target under its own jobname.
 */
function pdflatexCommand({ fmtBase, texBase, outputDir, recorder = false }) {
  const head = `pdflatex --output-format=dvi -synctex=1${recorder ? ' -recorder' : ''} -interaction=nonstopmode ` +
    `-output-directory="${outputDir}"`
  return fmtBase
    ? `${head} -fmt="${fmtBase}" "${texBase}.tex"`
    : `${head} -jobname="${texBase}" "${texBase}-wrapped.tex"`
}

/** Phase 3: Extract macros from preamble. */
async function extractMacros(ctx) {
  const { texPath, buildDir, outDir, texBase, addLog, run } = ctx
  addLog('Extracting preamble macros...')
  try {
    await run(
      `node "${join(SCRIPTS_DIR, 'extract-preamble.js')}" "${texPath}" "${join(buildDir, 'macros.json')}"`,
      { cwd: PROJECT_ROOT },
    )
    publishFile(join(buildDir, 'macros.json'), join(outDir, `${texBase}-macros.json`))
  } catch (e) {
    addLog(`Macro extraction failed (non-fatal): ${e.message}`)
  }
}

/** Phase 4: Extract synctex lookup. Returns true if successful. */
export async function extractSynctex(ctx) {
  const { texBase, mainFile, srcDir, buildDir, outDir, addLog, run } = ctx
  const synctexFile = join(buildDir, `${texBase}.synctex.gz`)
  if (!existsSync(synctexFile)) {
    addLog('No synctex.gz found, skipping lookup + proof pairing')
    return false
  }

  // The extractor derives synctex.gz location from the .tex path's directory.
  // Copy synctex.gz next to the source .tex so the script finds both.
  // mainFile may have a subdir prefix (e.g. "revision/foo.tex"), so use dirname(mainFile).
  //
  // The diff route reads the CURRENT .bbl from this same mirror dir, next to
  // the synctex it diffs against. This build runs in a private instance and
  // the swap publishes the whole source tree or nothing, so no delete-first
  // or cache clear is needed here: a failed build never reaches the live
  // swap, and live readers validate the parsed map against the swapped
  // files. Guarded: targets without a bibliography produce no .bbl; any
  // copy failure throws and fails the build before anything publishes.
  cpSync(synctexFile, join(srcDir, dirname(mainFile), `${texBase}.synctex.gz`))
  const mirrorBblSrc = join(buildDir, `${texBase}.bbl`)
  if (existsSync(mirrorBblSrc)) {
    publishFile(mirrorBblSrc, join(srcDir, dirname(mainFile), `${texBase}.bbl`))
  }

  addLog('Extracting synctex lookup...')
  const synctexStart = Date.now()
  try {
    await run(
      `node "${join(SCRIPTS_DIR, 'extract-synctex-lookup.mjs')}" "${join(srcDir, mainFile)}" "${join(buildDir, 'lookup.json')}"`,
      { cwd: PROJECT_ROOT, timeout: 600000 },
    )
    publishFile(join(buildDir, 'lookup.json'), join(outDir, `${texBase}-lookup.json`))
    // Also publish the synctex.gz and any generated .bbl so ensure recipes and
    // live diff readers find a coherent pair in output/ alongside the dvi.
    const outBblDest = join(outDir, `${texBase}.bbl`)
    if (!existsSync(mirrorBblSrc)) {
      rmSync(outBblDest, { force: true })
    }
    publishFile(synctexFile, join(outDir, `${texBase}.synctex.gz`))
    if (existsSync(mirrorBblSrc)) {
      publishFile(mirrorBblSrc, outBblDest)
    }
    addLog(`Synctex done in ${((Date.now() - synctexStart) / 1000).toFixed(1)}s`)
    return true
  } catch (e) {
    addLog(`Synctex extraction failed (non-fatal): ${e.message}`)
    return false
  }
}

/**
 * Extra highlighter index: compile a generated one-word-per-source-line tree.
 *
 * The word index is only usable if it lays out exactly like the DVI the reader
 * sees, so this compile reproduces the target's compile rather than a cousin of
 * it: the same format, or the same PRETEX wrapper when there is none, and the
 * same auxiliary inputs. The generated tree drops .aux/.bbl/.toc, so the
 * target's buildDir comes right after it on TEXINPUTS -- its .aux, .bbl and xr
 * siblings' .aux are the ones the published DVI was set from. Reading those,
 * one pass already has final labels, citations and page breaks.
 */
export async function extractWordSynctex(ctx) {
  const { texBase, mainFile, srcDir, buildDir, outDir, fmtBase, addLog, run } = ctx
  const wordSrcDir = join(buildDir, 'word-synctex-source')
  const wordBuildDir = join(buildDir, 'word-synctex-build')
  mkdirSync(wordBuildDir, { recursive: true })
  const started = Date.now()

  try {
    const wordMap = generateWordSynctexSourceTree(srcDir, mainFile, wordSrcDir)
    const mapPath = join(wordBuildDir, `${texBase}-word-map.json`)
    writeFileSync(mapPath, JSON.stringify(wordMap))

    if (fmtBase) cpSync(join(buildDir, `${fmtBase}.fmt`), join(wordBuildDir, `${fmtBase}.fmt`))

    const wordTexDir = join(wordSrcDir, dirname(mainFile))
    const env = {
      ...process.env,
      TEXMFOUTPUT: wordBuildDir,
      TEXINPUTS: `${wordBuildDir}:${wordTexDir}:${wordSrcDir}:${buildDir}:${join(srcDir, dirname(mainFile))}:${srcDir}:`,
    }
    const cmd = pdflatexCommand({ fmtBase, texBase, outputDir: wordBuildDir })
    try { await run(cmd, { cwd: wordTexDir, timeout: 120000, env }) } catch (e) {
      addLog(`Word synctex compile exited with errors (continuing): ${e.message.split('\n')[0]}`)
    }

    const synctexPath = join(wordBuildDir, `${texBase}.synctex.gz`)
    if (!existsSync(synctexPath)) {
      addLog('Word synctex unavailable: no synctex.gz produced')
      return false
    }

    publishFile(mapPath, join(outDir, `${texBase}-word-map.json`))
    publishFile(synctexPath, join(outDir, `${texBase}-word.synctex.gz`))
    addLog(`Word synctex${fmtBase ? ' (fmt)' : ''}: ${wordMap.lineMap.length} generated source lines in ${((Date.now() - started) / 1000).toFixed(1)}s`)
    return true
  } catch (e) {
    addLog(`Word synctex failed (non-fatal): ${e.message}`)
    return false
  }
}

/** Phase 5: Compute proof pairing (depends on lookup.json). */
async function computeProofPairing(ctx) {
  const { texPath, buildDir, outDir, texBase, addLog, run } = ctx
  addLog('Computing proof pairing...')
  try {
    await run(
      `node "${join(SCRIPTS_DIR, 'compute-proof-pairing.mjs')}" "${texPath}" ` +
      `"${join(buildDir, 'lookup.json')}" "${join(buildDir, 'proof-info.json')}" ` +
      `"${join(buildDir, `${texBase}.aux`)}"`,
      { cwd: PROJECT_ROOT, timeout: 120000 },
    )
    publishFile(join(buildDir, 'proof-info.json'), join(outDir, `${texBase}-proof-info.json`))
  } catch (e) {
    addLog(`Proof pairing failed (non-fatal): ${e.message}`)
  }
}

/** Phase 7: Generate source-map.json — unified client index.
 * Combines synctex positions + label data into one file:
 * - labels: all \label{} items with page, position, type, number
 * - pages: per-page line index (y → file:line) for forward/reverse lookup
 */
async function generateSourceMap(ctx) {
  const { name, texBase, buildDir, outDir, srcDir, addLog } = ctx
  const { loadSynctex } = await import('./synctex-query.mjs')

  try {
    const synctex = await loadSynctex(name, texBase)
    if (!synctex) { addLog('Source map: no synctex data'); return }

    // Build per-page line index: sorted list of { y, file, line }
    // Deduplicate by file:line (keep the first y for each source location).
    // Hoist realpathSync out of the loop — was being called per-record (350+ records on
    // bregman), blocking the event loop ~750ms. Now resolved once per build.
    let realSrcDir = null
    try { realSrcDir = realpathSync(sourceDir(name)) } catch {}
    const pageIndex = {}
    const seen = new Set()
    for (const r of synctex.records) {
      const filePath = synctex.inputMap.get(r.inputId)
      if (!filePath || !filePath.endsWith('.tex')) continue
      // Derive relative file name
      let relFile = filePath
      if (realSrcDir && filePath.startsWith(realSrcDir)) {
        relFile = filePath.slice(realSrcDir.length + 1)
      }
      const key = `${r.page}:${relFile}:${r.line}`
      if (seen.has(key)) continue
      seen.add(key)
      if (!pageIndex[r.page]) pageIndex[r.page] = []
      pageIndex[r.page].push({ y: Math.round(r.y * 10) / 10, file: relFile, line: r.line })
    }
    // Sort each page's entries by y
    for (const page of Object.keys(pageIndex)) {
      pageIndex[page].sort((a, b) => a.y - b.y)
    }

    // Parse labels directly from .aux file
    const auxFile = join(buildDir, `${texBase}.aux`)
    let labels = []
    if (existsSync(auxFile)) {
      const declaredTypes = sourceLabelTypes(ctx.texPath, srcDir)
      const auxText = readFileSync(auxFile, 'utf8')
      const proofPath = join(buildDir, 'proof-info.json')
      const regions = existsSync(proofPath) ? JSON.parse(readFileSync(proofPath, 'utf8')).labelRegions || {} : {}
      labels = parseAuxLabels(auxText).map(label => {
        const region = regions[label.label]
        return {
          ...label, type: labelIndexType(label.label, declaredTypes),
          ...(region?.page === label.page ? { yTop: region.yTop, yBottom: region.yBottom } : {}),
        }
      })
    }

    let leanReading
    try {
      leanReading = currentReadingIndex(ctx, labels, pageIndex, synctex.synctexPath)
    } catch (error) { addLog(`Lean reading unavailable for ${texBase}: ${error.message}`) }
    const sourceMap = { ...(leanReading && { leanReading }), labels, pages: pageIndex, ...(ctx.mapPublication && { publication: ctx.mapPublication }) }
    const outPath = join(outDir, `${texBase}-source-map.json`)
    writeFileSync(outPath, JSON.stringify(sourceMap))
    const sizeKB = Math.round(statSync(outPath).size / 1024)
    addLog(`Source map: ${labels.length} labels, ${Object.keys(pageIndex).length} pages (${sizeKB} KB)`)
  } catch (e) {
    addLog(`Source map generation failed: ${e.message}`)
  }
}

/** Summarize a git diff into a structural change outline.
 *  Groups changes by section/subsection and identifies formal results (theorems, lemmas, etc.)
 *  and their proofs. Returns a markdown-formatted summary or null if no meaningful changes.
 */
async function summarizeDiff(diffText, projectName) {
  const projDir = projectDir(projectName)
  const outDir = outputDir(projectName)

  // 1. Parse diff hunks: extract file, old/new line ranges, and +/- counts
  const hunks = parseDiffHunks(diffText)
  if (hunks.length === 0) return null

  // 2. Build section tree from tex source in shadow repo
  const shadowDir = shadowRepoDir(projectName)
  const project = await readProject(projectName)
  const mainFile = project?.mainFile || ''
  const texPath = join(shadowDir, mainFile)
  let texLines = []
  try { texLines = readFileSync(texPath, 'utf8').split('\n') } catch { return null }
  const sections = buildSectionTree(texLines)

  // Diff summary is keyed off the primary target's metadata.
  const primaryTexBase = basename(mainFile, '.tex')

  // 3. Load <primary>-proof-info.json for result/proof line ranges
  let proofPairs = []
  try {
    const pi = JSON.parse(readFileSync(join(outDir, `${primaryTexBase}-proof-info.json`), 'utf8'))
    proofPairs = pi.pairs || pi
  } catch (e) {
    // Optional metadata: a project without proof pairing still builds and renders.
    console.warn(`[build] proof-info.json parse failed for ${projectName}: ${e.message}`)
  }

  // 4. Load <primary>-source-map.json labels for numbering
  const labelNumbers = new Map()
  try {
    const sm = JSON.parse(readFileSync(join(outDir, `${primaryTexBase}-source-map.json`), 'utf8'))
    for (const l of sm.labels || []) {
      labelNumbers.set(l.label, l.number)
    }
  } catch (e) {
    // Optional metadata: label numbering is cosmetic, the build proceeds without it.
    console.warn(`[build] source-map.json parse failed for ${projectName}: ${e.message}`)
  }

  // 5. Parse result titles from tex source (the [...] optional argument)
  const resultTitles = new Map()
  for (const pair of proofPairs) {
    const startLine = pair.statementLines?.[0]
    if (startLine && startLine <= texLines.length) {
      const line = texLines[startLine - 1]
      const titleMatch = line.match(/\\begin\{(?:theorem|lemma|proposition|corollary|definition)\}\[([^\]]*)\]/)
      if (titleMatch) {
        // Strip \cite/\citep/\citet commands to get clean title
        let title = titleMatch[1].replace(/\\(?:cite[pt]?)\{[^}]*\}/g, '').replace(/[{}]/g, '').trim()
        // Check if it's a borrowed result (had a citation)
        const isBorrowed = /\\(?:cite[pt]?)\{/.test(titleMatch[1])
        resultTitles.set(pair.id, { title, isBorrowed })
      }
    }
  }

  // 6. Classify each hunk
  const changes = []
  for (const hunk of hunks) {
    // Find containing section/subsection
    const section = findContainingSection(sections, hunk.newStart)

    // Check if hunk overlaps any formal result statement or proof
    let resultHit = null
    for (const pair of proofPairs) {
      const [stmtStart, stmtEnd] = pair.statementLines || [0, 0]
      const [proofStart, proofEnd] = pair.proofLines || [0, 0]

      if (hunkOverlaps(hunk, stmtStart, stmtEnd)) {
        const num = labelNumbers.get(pair.id) || ''
        const titleInfo = resultTitles.get(pair.id)
        const typeName = pair.type.charAt(0).toUpperCase() + pair.type.slice(1)
        resultHit = { type: 'statement', resultType: typeName, id: pair.id, number: num, title: titleInfo?.title || '' }
        break
      }
      if (hunkOverlaps(hunk, proofStart, proofEnd)) {
        const num = labelNumbers.get(pair.id) || ''
        const titleInfo = resultTitles.get(pair.id)
        const typeName = pair.type.charAt(0).toUpperCase() + pair.type.slice(1)
        resultHit = { type: 'proof', resultType: typeName, id: pair.id, number: num, title: titleInfo?.title || '' }
        break
      }
    }

    changes.push({ section, result: resultHit, added: hunk.added, deleted: hunk.deleted, file: hunk.file })
  }

  // 7. Aggregate by section, then by result
  return formatChangeSummary(changes, labelNumbers)
}

function parseDiffHunks(diffText) {
  const hunks = []
  let currentFile = null
  for (const line of diffText.split('\n')) {
    if (line.startsWith('diff --git')) {
      const m = line.match(/^diff --git a\/(.+?) b\//)
      if (m) currentFile = m[1]
      continue
    }
    const hunkMatch = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/)
    if (hunkMatch) {
      hunks.push({
        file: currentFile,
        oldStart: parseInt(hunkMatch[1]),
        oldCount: parseInt(hunkMatch[2] || '1'),
        newStart: parseInt(hunkMatch[3]),
        newCount: parseInt(hunkMatch[4] || '1'),
        added: 0,
        deleted: 0,
      })
      continue
    }
    if (hunks.length > 0) {
      if (line.startsWith('+') && !line.startsWith('+++')) hunks[hunks.length - 1].added++
      if (line.startsWith('-') && !line.startsWith('---')) hunks[hunks.length - 1].deleted++
    }
  }
  return hunks
}

function buildSectionTree(texLines) {
  const sections = []
  for (let i = 0; i < texLines.length; i++) {
    const m = texLines[i].match(/\\(section|subsection|subsubsection)\{(.+?)\}/)
    if (m) {
      const title = m[2].replace(/\\[a-zA-Z]+\{[^}]*\}/g, '').replace(/[{}\\]/g, '').trim()
      // Check next few lines for \label{sec:...} (may not be immediately after)
      let label = null
      for (let k = 1; k <= 3 && i + k < texLines.length; k++) {
        const labelMatch = texLines[i + k].match(/\\label\{(sec:[^}]+)\}/)
        if (labelMatch) { label = labelMatch[1]; break }
        // Stop if we hit another sectioning command or begin/end
        if (texLines[i + k].match(/\\(?:section|subsection|begin|end)\{/)) break
      }
      sections.push({ level: m[1], title, line: i + 1, label })
    }
  }
  // Assign end lines (each section ends where the next same-or-higher level section begins)
  for (let i = 0; i < sections.length; i++) {
    const levelRank = { section: 0, subsection: 1, subsubsection: 2 }
    const myRank = levelRank[sections[i].level] ?? 0
    let endLine = texLines.length
    for (let j = i + 1; j < sections.length; j++) {
      const nextRank = levelRank[sections[j].level] ?? 0
      if (nextRank <= myRank) { endLine = sections[j].line - 1; break }
    }
    sections[i].endLine = endLine
  }
  return sections
}

function findContainingSection(sections, line) {
  // Find the deepest (most specific) section containing this line
  let best = null
  for (const s of sections) {
    if (line >= s.line && line <= s.endLine) {
      if (!best || ({ section: 0, subsection: 1, subsubsection: 2 }[s.level] ?? 0) > ({ section: 0, subsection: 1, subsubsection: 2 }[best.level] ?? 0)) {
        best = s
      }
    }
  }
  return best
}

function hunkOverlaps(hunk, startLine, endLine) {
  if (!startLine || !endLine) return false
  const hunkEnd = hunk.newStart + hunk.newCount - 1
  return hunk.newStart <= endLine && hunkEnd >= startLine
}

function formatChangeSummary(changes, labelNumbers) {
  // Group by section title, then by result
  const groups = new Map()
  for (const c of changes) {
    const secKey = c.section ? (c.section.label || c.section.title) : '(preamble)'
    if (!groups.has(secKey)) groups.set(secKey, { section: c.section, items: [] })
    groups.get(secKey).items.push(c)
  }

  const lines = []
  for (const [secKey, group] of groups) {
    let sectionLabel
    if (!group.section) {
      sectionLabel = '**Preamble**'
    } else {
      const num = group.section.label ? labelNumbers?.get(group.section.label) : null
      const prefix = num ? `§${num}` : '§'
      sectionLabel = `**${prefix} "${group.section.title}"**`
    }
    lines.push(sectionLabel)

    // Sub-group by result
    const resultItems = new Map()
    const textItems = []
    for (const item of group.items) {
      if (item.result) {
        const rKey = `${item.result.id}:${item.result.type}`
        if (!resultItems.has(rKey)) resultItems.set(rKey, { result: item.result, added: 0, deleted: 0 })
        const r = resultItems.get(rKey)
        r.added += item.added
        r.deleted += item.deleted
      } else {
        textItems.push(item)
      }
    }

    for (const [, r] of resultItems) {
      const { result, added, deleted } = r
      const numStr = result.number ? ` ${result.number}` : ''
      const titleStr = result.title ? ` (${result.title})` : ''
      const locStr = result.type === 'proof' ? 'proof' : 'statement'
      const countStr = formatCounts(added, deleted)
      lines.push(`  - ${result.resultType}${numStr}${titleStr} ${locStr}: ${countStr}`)
    }

    if (textItems.length > 0) {
      const totalAdded = textItems.reduce((s, i) => s + i.added, 0)
      const totalDeleted = textItems.reduce((s, i) => s + i.deleted, 0)
      lines.push(`  - text: ${formatCounts(totalAdded, totalDeleted)}`)
    }
  }

  return lines.length > 0 ? lines.join('\n') : null
}

function formatCounts(added, deleted) {
  const parts = []
  if (added > 0) parts.push(`+${added}`)
  if (deleted > 0) parts.push(`-${deleted}`)
  return parts.join(' / ') || 'modified'
}

/** Phase 6: Generate theorem-map.json from .aux file. */
export async function generateTheoremMap(ctx) {
  const { texBase, texDir, srcDir, buildDir, outDir, addLog } = ctx
  const auxFile = join(buildDir, `${texBase}.aux`)
  if (!existsSync(auxFile)) {
    addLog('No .aux file, skipping theorem map')
    return
  }

  const auxText = readFileSync(auxFile, 'utf8')
  const declaredTypes = sourceLabelTypes(ctx.texPath, srcDir)
  // The paper's printed name for the theorem environment each label is in.
  const declaredNames = sourceLabelNames(ctx.texPath, srcDir)

  // Parse \newlabel{LABEL}{{NUMBER}{PAGE}{TITLE}{...}} — skip @cref variants
  // Include ALL labels (theorems, equations, sections, figures, etc.)
  const re = /\\newlabel\{([^}@]+)\}\{\{([^}]*)\}\{([^}]*)\}\{([^}]*)\}/g
  const entries = []
  let m
  while ((m = re.exec(auxText)) !== null) {
    const [, label, number, page, title] = m
    const pageNum = parseInt(page, 10)
    if (isNaN(pageNum)) continue
    const type = labelIndexType(label, declaredTypes)
    const envName = declaredNames.get(label)
    entries.push({ label, type, number: number.trim(), page: pageNum, title: title.trim(), ...(envName ? { envName } : {}) })
  }

  if (entries.length === 0) {
    addLog('Theorem map: no entries found')
    return
  }

  // Find source line by searching .tex files in texDir (non-recursive)
  const texFilesInDir = (dir) => {
    try { return readdirSync(dir).filter(f => f.endsWith('.tex')).map(f => join(dir, f)) }
    catch { return [] }
  }
  const texFiles = [...new Set([...texFilesInDir(texDir), ...(texDir !== srcDir ? texFilesInDir(srcDir) : [])])]

  for (const entry of entries) {
    const pattern = `\\label{${entry.label}}`
    for (const texFile of texFiles) {
      try {
        const lines = readFileSync(texFile, 'utf8').split('\n')
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].includes(pattern)) {
            entry.file = basename(texFile)
            entry.line = i + 1
            break
          }
        }
        if (entry.line != null) break
      } catch {}
    }
  }

  // The cleveref type and the paper's name for it, where the paper loads
  // cleveref; what \Cref would print for the label.
  const crefTypes = parseAuxCrefTypes(auxText)
  const crefNames = sourceCrefNames(texFiles.map(file => { try { return readFileSync(file, 'utf8') } catch { return '' } }))
  for (const entry of entries) {
    const cref = crefTypes.get(entry.label)
    if (!cref) continue
    entry.cref = cref
    if (crefNames.has(cref)) entry.crefName = crefNames.get(cref)
  }

  const map = {}
  for (const entry of entries) map[entry.label] = entry

  const tmpPath = join(buildDir, 'theorem-map.json')
  writeFileSync(tmpPath, JSON.stringify(map, null, 2))
  publishFile(tmpPath, join(outDir, `${texBase}-theorem-map.json`))

  addLog(`Theorem map: ${entries.length} entries`)
}

/** Cache build state (.aux, .bbl, etc.) for next incremental build. */
function saveBuildCache(ctx) {
  const { buildDir, projDir, addLog } = ctx
  const cacheDir = join(projDir, 'build-cache')
  const CACHE_EXTS = /\.(aux|bbl|bib-inputs\.json|toc|out|synctex\.gz|fmt)$/
  try {
    mkdirSync(cacheDir, { recursive: true })
    for (const f of readdirSync(buildDir)) {
      if (CACHE_EXTS.test(f)) cpSync(join(buildDir, f), join(cacheDir, f))
    }
  } catch (e) {
    addLog(`Cache save failed (non-fatal): ${e.message}`)
  }
}

// Parse the .fls file pdflatex -recorder produced and write a
// relevant-files.json listing every INPUT path that lives inside the
// project's sourceDir (the authoring directory, not the per-project
// mirror under server/projects). The server uses this set to filter
// source proposals from the daemon — changes to files outside the
// set don't trigger rebuilds.
function writeRelevantFiles(ctx) {
  const { name, buildDir, texBase, srcDir, outDir, project, addLog } = ctx
  const flsPath = join(buildDir, `${texBase}.fls`)
  if (!existsSync(flsPath)) {
    addLog(`Relevant files: .fls not found at ${flsPath} (skipping)`)
    return
  }
  // The authoring source dir lives at project.sourceDir (daemon-watched).
  // srcDir is the per-project mirror under server/projects/<name>/source/;
  // pdflatex compiled from srcDir, so INPUT lines reference srcDir paths.
  // Scope is emitted PROJECT-RELATIVE, so it names the same file in both
  // places and neither root leaks into the record.
  const authorDir = project?.sourceDir
  // Resolve the source/author dirs once. On Fly, /app/server/projects is a
  // symlink to /app/server/persist/projects (fly-entrypoint-live.sh), so
  // realpathSync(<input>) yields the persist path and must be compared against
  // the RESOLVED dirs. Before this, the post-realpath input was tested against
  // the un-resolved srcDir, never matched, and the paper scope came out empty —
  // which silently froze shadow commits after the 2026-06-14 persist migration
  // (commit 28e4abd7 introduced the symlink). Relative output is what keeps
  // that class closed: there is no second path space left to disagree with.
  const dirs = { srcDir, realSrcDir: realDirOf(srcDir), realAuthorDir: realDirOf(authorDir) }
  const relevant = new Set()
  let lineCount = 0
  try {
    const fls = readFileSync(flsPath, 'utf8')
    for (const line of fls.split('\n')) {
      if (!line.startsWith('INPUT ')) continue
      lineCount++
      const raw = line.slice(6).trim()
      if (!raw) continue
      const rel = relevantPathForInput(raw, dirs)
      if (rel) relevant.add(rel)
    }
  } catch (e) {
    addLog(`Relevant files: parse failed (non-fatal): ${e.message}`)
    return
  }
  // Augment with bibtex inputs (.bib, .bst) — pdflatex doesn't read these
  // but bibtex does. Parse \bibdata and \bibstyle from the .aux file.
  const auxPath = join(buildDir, `${texBase}.aux`)
  if (existsSync(auxPath)) {
    try {
      const aux = readFileSync(auxPath, 'utf8')
      const bibdataMatch = aux.match(/\\bibdata\{([^}]+)\}/)
      if (bibdataMatch) {
        for (const stem of bibdataMatch[1].split(',')) {
          addRelevantPath(relevant, stem.trim() + '.bib', srcDir, authorDir)
        }
      }
      const bibstyleMatch = aux.match(/\\bibstyle\{([^}]+)\}/)
      if (bibstyleMatch) {
        addRelevantPath(relevant, bibstyleMatch[1].trim() + '.bst', srcDir, authorDir)
      }
    } catch {}
  }
  // Augment with SVG siblings of included PDF figures — tlda's patch pipeline
  // renders SVGs, not the PDFs that pdflatex reads.
  for (const rel of [...relevant]) {
    if (!rel.endsWith('.pdf')) continue
    addRelevantPath(relevant, rel.replace(/\.pdf$/, '.svg'), srcDir, authorDir)
  }
  // Augment with markdown source files for generated scratch .tex files.
  // The build runner converts .tlda/scratch/*.md → .tex; pdflatex only
  // sees the .tex, but the daemon needs to watch the .md source.
  for (const rel of [...relevant]) {
    if (!rel.includes('.tlda/scratch/') || !rel.endsWith('.tex')) continue
    addRelevantPath(relevant, rel.replace(/\.tex$/, '.md'), srcDir, authorDir)
  }
  // Augment with xr / xr-hyper externally-referenced documents. When main
  // does \externaldocument{X}, xr writes \@input{X.aux} into main's .aux —
  // that's the marker. Treat X as a paper file: include X.tex + (if
  // present) the inputs reachable from X via its own .fls.
  if (existsSync(auxPath)) {
    try {
      const aux = readFileSync(auxPath, 'utf8')
      for (const m of aux.matchAll(/\\@input\{([^}]+)\.aux\}/g)) {
        const stem = m[1]
        addRelevantPath(relevant, stem + '.tex', srcDir, authorDir)
        // If pdflatex has been run on the xr target separately, its .fls is
        // available — pull its INPUT lines into the paper scope too.
        const xrFls = join(srcDir, stem + '.fls')
        if (existsSync(xrFls)) {
          try {
            for (const line of readFileSync(xrFls, 'utf8').split('\n')) {
              if (!line.startsWith('INPUT ')) continue
              const raw = line.slice(6).trim()
              if (!raw) continue
              const rel = relevantPathForInput(raw, dirs)
              if (rel) relevant.add(rel)
            }
          } catch {}
        }
      }
    } catch {}
  }
  const outPath = join(outDir, `${texBase}-relevant-files.json`)
  try {
    writeFileSync(outPath, JSON.stringify({
      generated_at: new Date().toISOString(),
      files: [...relevant].sort(),
    }, null, 2))
    addLog(`Relevant files: ${relevant.size} entries from ${lineCount} INPUT lines`)
  } catch (e) {
    addLog(`Relevant files: write failed (non-fatal): ${e.message}`)
  }
}

/** Add a project-relative path to the relevant set, if it exists in either
 * root. One entry per paper file — the server mirror and the author's machine
 * name the same file with the same relative path, so there is nothing to
 * reconcile downstream. */
function addRelevantPath(relevant, relPath, srcDir, authorDir) {
  if (existsInProject(relPath, srcDir, authorDir)) relevant.add(relPath)
}

/** Does this project-relative path exist in the server mirror or the author's
 * copy? Either one means the file is real; consumers resolve against whichever
 * root they hold. */
function existsInProject(relPath, srcDir, authorDir) {
  if (existsSync(join(srcDir, relPath))) return true
  return Boolean(authorDir) && existsSync(join(authorDir, relPath))
}

/** realpathSync(dir), or the dir itself if it can't be resolved (e.g. doesn't
 * exist yet). Used to make symlinked source dirs (Fly's persist volume) compare
 * correctly without changing the literal paths we store. */
function realDirOf(dir) {
  if (!dir) return dir
  try { return realpathSync(dir) } catch { return dir }
}

/**
 * Map one .fls INPUT path to the project-relative path it contributes, or null
 * if it is not a paper file.
 *
 * THIS IS WHERE SCOPE IS DECIDED, and the only place it can be. An input that
 * does not live under the project's source or author dir — /usr/share/texmf,
 * the texlive tree, anything else on the build machine — is not part of the
 * paper and must never enter a version. A relative path cannot express "outside
 * the project", which is exactly the point of using one; it also means this
 * exclusion cannot move downstream. Do not re-add a prefix check in a consumer.
 *
 * The result is relative, so it is the same string in the server mirror and on
 * the author's machine, and each consumer joins it against the root it holds.
 * Symlink-safe: the input is realpath-resolved (on Fly the project dirs are
 * symlinks into the persist volume) and compared against the RESOLVED dirs.
 *
 * `dirs` = { srcDir, realSrcDir, realAuthorDir }. Exported for tests.
 */
export function relevantPathForInput(raw, { srcDir, realSrcDir, realAuthorDir }) {
  if (!raw) return null
  // Relative inputs are relative to srcDir — pdflatex's source base.
  let p = raw.startsWith('/') ? raw : join(srcDir, raw)
  // Resolve symlinks / collapse .. so the prefix test is apples-to-apples.
  // A path that no longer resolves is a file that is gone, and a file that is
  // gone is not paper scope — it falls out of both tests below.
  try { p = realpathSync(p) } catch { /* file may not exist anymore */ }
  if (realSrcDir && p.startsWith(realSrcDir + '/')) return p.slice(realSrcDir.length + 1)
  if (realAuthorDir && p.startsWith(realAuthorDir + '/')) return p.slice(realAuthorDir.length + 1)
  return null
}

// Detect xr-referenced sibling .tex files in the project's primary main.
// Scans main's .tex source (top-level only; doesn't follow \input chains —
// most papers put \externaldocument near \usepackage{xr}, not nested).
// Returns relative .tex filenames that exist next to main.
//
// Used when project.json doesn't explicitly declare mainFiles[], so the
// user can flip arxiv-mode by editing source — toggling \arxivtrue (which
// controls whether xr loads) implicitly adds/removes secondary targets.
function detectXrSiblings(srcDir, mainFile, tree) {
  const mainPath = join(srcDir, mainFile)
  if (tree ? !tree.file(mainFile) : !existsSync(mainPath)) return []
  let source
  try { source = tree ? tree.read(mainFile) : readFileSync(mainPath, 'utf8') } catch { return [] }
  // Strip comments so commented-out \externaldocument lines don't trigger.
  // (Inline % comments only — not full-line escape handling.)
  const stripped = source.replace(/(^|[^\\])%[^\n]*/g, '$1')
  const out = []
  for (const m of stripped.matchAll(/\\externaldocument(?:\[[^\]]*\])?\{([^}]+)\}/g)) {
    const stem = m[1].trim()
    const rel = stem.endsWith('.tex') ? stem : stem + '.tex'
    if (rel === mainFile) continue
    if (tree ? tree.file(rel) : existsSync(join(srcDir, rel))) out.push(rel)
  }
  return out
}

export function texRenderRoots(project, srcDir, tree) {
  const mainFile = project.mainFile || 'main.tex'
  return latexDocumentRootPaths(project.documentRoots, {
    mainFile, xrSiblings: detectXrSiblings(srcDir, mainFile, tree),
  })
}

// Topologically sort mainFiles so xr-dependents come AFTER their targets.
// "Dependent": main with \externaldocument{X} reads X.aux at compile time, so
// X must be built first. We scan main's .tex source (and inputs reachable
// from it) for \externaldocument{...} references. Any referenced X that's
// also a mainFile in the project gets ordered before main. Falls back to
// the declared order on parse failure or unresolvable cycles.
function orderTargetsByXrDeps(mainFiles, srcDir) {
  if (mainFiles.length <= 1) return { ordered: [...mainFiles], hasCycle: false, hasXrDeps: false }
  const stems = new Set(mainFiles.map(f => basename(f, '.tex')))
  // Map texBase → set of texBases it depends on (xr-references).
  const deps = new Map()
  let hasXrDeps = false
  for (const mf of mainFiles) {
    const stem = basename(mf, '.tex')
    deps.set(stem, new Set())
    const path = join(srcDir, mf)
    if (!existsSync(path)) continue
    let source
    try { source = readFileSync(path, 'utf8') } catch { continue }
    // Match \externaldocument[prefix]{X} — prefix optional.
    for (const m of source.matchAll(/\\externaldocument(?:\[[^\]]*\])?\{([^}]+)\}/g)) {
      const target = m[1].trim()
      if (stems.has(target)) {
        deps.get(stem).add(target)
        hasXrDeps = true
      }
    }
  }
  // Topo sort: emit nodes whose deps are all already emitted.
  const remaining = new Set(mainFiles.map(f => basename(f, '.tex')))
  const ordered = []
  let hasCycle = false
  while (remaining.size > 0) {
    let progress = false
    for (const stem of remaining) {
      const ds = deps.get(stem) || new Set()
      const unmet = [...ds].some(d => remaining.has(d))
      if (!unmet) {
        ordered.push(stem)
        remaining.delete(stem)
        progress = true
        break
      }
    }
    if (!progress) {
      // Cycle — fall back to declared order for the rest.
      hasCycle = true
      for (const stem of remaining) ordered.push(stem)
      break
    }
  }
  // Map back to mainFile names in the resolved order.
  const byStem = new Map(mainFiles.map(f => [basename(f, '.tex'), f]))
  const orderedFiles = ordered.map(s => byStem.get(s)).filter(Boolean)
  return { ordered: orderedFiles, hasCycle, hasXrDeps }
}

// If the project's working copy is a git repo and the shadow is still
// empty (or has only the initial init commit), seed the shadow by filtering
// the working-copy git history to paper-scope. Skip if the shadow already
// has real commits — bootstrap runs once, then commitSnapshot takes over.
async function maybeBootstrapShadowFromProjectRepo(name) {
  const project = await readProject(name)
  if (!project?.sourceDir) return
  const sourceDir = project.sourceDir
  if (!existsSync(join(sourceDir, '.git'))) return

  const shadowDir = shadowRepoDir(name)
  // Already has real history? Skip. The >1 test dates from when a blank
  // `git init` shadow seeded a lone "init" commit; such shadows still exist in
  // deployed stores, so the test stays until they age out.
  if (existsSync(join(shadowDir, '.git'))) {
    try {
      const { stdout: cntOut } = await _execAsync('git rev-list --count HEAD 2>/dev/null', {
        cwd: shadowDir, timeout: 5000,
      })
      const cnt = cntOut.trim()
      if (parseInt(cnt, 10) > 1) return
    } catch { /* missing HEAD or empty repo — proceed with bootstrap */ }
  }

  // Need a paper-scope to filter — written by writeRelevantFiles just above.
  const relPath = join(outputDir(name), 'relevant-files.json')
  if (!existsSync(relPath)) return
  let parsed
  try { parsed = JSON.parse(readFileSync(relPath, 'utf8')) } catch (e) { console.warn(`[build] corrupt relevant-files.json for ${name}: ${e.message}`); return }
  const files = Array.isArray(parsed?.files) ? parsed.files : []
  // Scope is project-relative; the working copy at sourceDir uses the same names.
  const scope = files.filter(p => typeof p === 'string' && p.length > 0)
  if (scope.length === 0) return

  // Move existing blank shadow out of the way so initShadowFromProjectRepo
  // can clone fresh. The blank shadow is just an init commit + .gitignore;
  // safe to discard.
  if (existsSync(shadowDir)) {
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    renameSync(shadowDir, shadowDir + '-pre-init-' + ts)
  }
  await initShadowFromProjectRepo(name, sourceDir, scope)
  // The re-init created a new git history. Clean up stale shadow/* tags from the
  // working copy — they pointed at the old history and would cause `git fetch --tags`
  // to fail on the next build (git refuses to overwrite tags without --force).
  try {
    const { stdout: staleOut } = await _execAsync(`git tag -l "shadow/*"`, { cwd: sourceDir, timeout: 5000 })
    const stale = staleOut.trim()
    if (stale) {
      const tagList = stale.split('\n').filter(Boolean)
      await _execAsync(`git tag -d ${tagList.map(t => `"${t}"`).join(' ')}`, { cwd: sourceDir, timeout: 5000 })
      console.log(`[build:${name}] cleared ${tagList.length} stale shadow/* tags from working copy after bootstrap`)
    }
  } catch (e) {
    console.warn(`[build:${name}] failed to clear stale shadow tags: ${e.message}`)
  }
}

// ─── Exported helpers ────────────────────────────────────────────────────────

export async function emitDocArrived(name) {
  try {
    const updated = await readProject(name)
    const durableStatus = projectRevisionStatus((await sourceLifecycleStore(name)).listRevisionLifecycles(name))
    if (updated && durableStatus.status === 'success') {
      _reporter.emitGlobalEvent('doc-arrived', {
        name, title: updated.title || name,
        format: updated.format, pages: updated.pages || 0,
      })
    }
  } catch {}
}

/**
 * Record the version for a build that just succeeded — the one path EVERY
 * format goes through.
 *
 * This is the abstraction the versioning was missing. It used to live inside
 * the LaTeX branch, so markdown, HTML and slides built without ever recording
 * a version and wrote a fabricated `<format>-<timestamp>` hash into the
 * sentinel instead — a hash the viewer accepted as real and that only failed
 * when someone clicked it.
 *
 * Everything a format cannot supply is derived from the project, so a caller
 * that just knows "a build happened" can call this with only the name.
 */
export async function recordBuildVersion({
  name,
  ctx = { addLog: (m) => console.log(`[build:${name}] ${m}`) },
  expectedPages,
  svgsReadyAt,
  buildErrSnapshot,
  buildWarnSnapshot,
  sourceRevision,
  acceptSeq,
  forceEmpty = false,
  snapshotSourceDir,
  expectedHistoryHead,
} = {}) {
  const versionStartedAt = Date.now()
  const project = await readProject(name)
  const afterReadProjectAt = Date.now()
  const pages = expectedPages ?? project?.pages ?? 0
  const readyAt = svgsReadyAt ?? Date.now()
  let errors = buildErrSnapshot
  let warnings = buildWarnSnapshot
  if (errors === undefined || warnings === undefined) {
    const extracted = await extractBuildErrors(name)
    errors = errors ?? extracted.errors
    warnings = warnings ?? extracted.warnings
  }

  if (snapshotSourceDir && sourceRevision) {
    const lifecycle = await sourceLifecycleStore(name)
    const previous = lifecycle.listRevisionLifecycles(name).find(row => row.sourceRevision === sourceRevision)?.version
    if (previous?.state === 'versioned' && previous.result?.buildReadyAt >= readyAt) {
      const current = await currentVersion(name)
      if (!current?.hash || current.hash !== expectedHistoryHead) {
        throw new Error(`History tip changed before confirming repeated publication for ${name}`)
      }
      return { hash: current.hash, committed: false, status: 'repeated-publication' }
    }
  }

  const beforeCommitSnapshotAt = Date.now()
  const result = await commitSnapshot(name, sourceRevision, { forceEmpty, snapshotSourceDir, expectedHistoryHead })
  const afterCommitSnapshotAt = Date.now()
  // A paper's section orientations, read from the version just recorded, go
  // in its document warnings (orientation-warnings.mjs).
  if (project && buildFormatOf(project) === 'svg') {
    warnings = [...(warnings || []), ...await orientationWarnings(shadowRepoDir(name))]
    // A cited Lean quotation that diverges from the paper is a build warning.
    warnings = [...warnings, ...leanReadingWarnings(outputDir(name))]
  }
  // Reported at each terminal point below rather than here: a line printed at
  // this position covers only the prefix and leaves the sentinel write and the
  // phase record -- the rest of the step -- unmeasured.
  const reportVersionSpans = tail => console.log(
    `[build-version] ${name}: readProject ${afterReadProjectAt - versionStartedAt}ms,`
    + ` pre-commit ${beforeCommitSnapshotAt - afterReadProjectAt}ms,`
    + ` commitSnapshot ${afterCommitSnapshotAt - beforeCommitSnapshotAt}ms, ${tail},`
    + ` step total ${Date.now() - versionStartedAt}ms`,
  )
  if (result.status !== 'committed') {
    // 'unchanged' and 'volatile-only' are correct and quiet — either the source
    // is identical, or the only edits are inside explicitly volatile Markdown.
    // 'no-scope' means this build recorded NO version. That is data not being
    // recorded, so it goes on the surfaces someone actually reads: the build
    // log, the server log, the event stream, and — because the viewer must not
    // show a version it does not have — the doc's own warnings in the sentinel.
    if (result.status === 'no-scope') {
      const message = `No version recorded for this build: ${result.reason}`
      console.error(`[build:${name}] ${message}`)
      ctx.addLog(message)
      warnings = [...(warnings || []), { message, file: 'build', line: null, category: 'version' }]
      _reporter.emitGlobalEvent('version-skipped', { name, reason: result.reason, timestamp: Date.now() })
    }
    const current = await currentVersion(name)
    if (result.status === 'no-scope') {
      await _reporter.recordRevisionPhase(name, sourceRevision, 'version', 'version_failed', {
        shadowVersion: current?.hash || null,
        disposition: result.status,
        reason: result.reason || null,
      })
    }
    if (current?.hash) {
      await updateDocVersionSentinel(name, current.hash, readyAt, errors, warnings, sourceRevision, acceptSeq)
      if (result.status !== 'no-scope') {
        await _reporter.recordRevisionPhase(name, sourceRevision, 'version', 'versioned', {
          shadowVersion: current.hash,
          disposition: result.status,
          buildReadyAt: readyAt,
          forceEmpty,
        })
      }
    }
    reportVersionSpans(`uncommitted tail ${Date.now() - afterCommitSnapshotAt}ms (status ${result.status})`)
    return { hash: current?.hash || null, committed: false, status: result.status }
  }

  // Say so when a version IS recorded. Only the failure was ever audible, so a
  // build that versioned nothing and a build that versioned everything produced
  // the same build log -- nothing. That silence is what let commitSnapshot write
  // into a deleted build instance for four days with every build reporting
  // success, and it is the same silence Skip means when he says he cannot tell
  // whether the app is working. One line, on the surface a person already reads.
  ctx.addLog(`Version ${result.hash.slice(0, 7)} recorded`)
  const beforeSentinelAt = Date.now()
  await updateDocVersionSentinel(name, result.hash, readyAt, errors, warnings, sourceRevision, acceptSeq)
  const afterSentinelAt = Date.now()
  await _reporter.recordRevisionPhase(name, sourceRevision, 'version', 'versioned', { shadowVersion: result.hash, buildReadyAt: readyAt, forceEmpty })
  _reporter.emitGlobalEvent('version-committed', { name, hash: result.hash, timestamp: result.timestamp })
  reportVersionSpans(
    `sentinel ${afterSentinelAt - beforeSentinelAt}ms, phase record ${Date.now() - afterSentinelAt}ms`,
  )
  return { hash: result.hash, committed: true, result, warnings }
}

/**
 * Announce a finished build, for adapters that do not announce their own.
 *
 * `runBuild` has always ended with these two lines (the `done` progress signal
 * and the build-complete webhook) inside its own tail. Markdown, Quarto, HTML,
 * slides and native PDF never had them: they updated the project record and
 * broadcast a reload, and nothing told the webhook or the progress pill that
 * the build was over.
 *
 * `buildDocument()` calls this for every adapter that does not own its own
 * completion, which is what makes "one build, one completion" a property of
 * the boundary rather than of each builder remembering.
 *
 * It was imported by `build-document.mjs` from the day that module landed and
 * was never written -- an ESM link error, so `buildDocument()` could not be
 * imported at all and neither could anything importing it.
 */
export function completeBuildSuccess(name, { elapsed, pages }) {
  signalBuildProgress(name, 'done', `${elapsed}s`)
  // Through the reporter, not direct: in a forked build worker this stages the
  // webhook beside the card and the sentinel, and the server replays it only
  // after publication. A direct call fires success while the instance is still
  // private — before the swap can refuse it — so a build that then fails to
  // publish has already announced success.
  _reporter.emitBuildComplete(name, { status: 'success', elapsed, pages, errors: [] })
}

// The warnings the app's own checks write (`[qmd] <file>: WARN: ...`, read by
// parseQmdWarnLine) belong on the success card a writer reads: a canvas-marks
// figure that cannot calibrate reached /build/status and not the card
// (2026-11-16). Compiler warnings (overfull boxes and the like) stay off it;
// writers see those where they look today. Capped like the failure card.
export function appBuildWarnings(warnings) {
  return (warnings || []).filter(w => /(?:^|: )WARN: /.test(String(w?.message ?? ''))).slice(0, 5)
}

export async function finalizeBuildVersion({
  name,
  ctx = { addLog: (message) => console.log(`[build:${name}] ${message}`) },
  projDir,
  expectedPages,
  svgsReadyAt,
  buildErrSnapshot,
  buildWarnSnapshot,
  sourceRevision,
  acceptSeq,
  lastBuildSuccess,
  emitSuccessCard = true,
  forceEmpty = false,
  snapshotSourceDir,
  expectedHistoryHead,
  timings = null,
  revisionActor = null,
}) {
  // Workers prepare immutable inputs; the publication owner chooses the final
  // accepted parent and records the hash. No worker hash is announced early.
  if (typeof _reporter.finalizeBuildVersion === 'function') {
    await _reporter.finalizeBuildVersion(name, {
      expectedPages, svgsReadyAt: svgsReadyAt ?? Date.now(), buildErrSnapshot, buildWarnSnapshot,
      sourceRevision, acceptSeq, lastBuildSuccess, forceEmpty, emitSuccessCard,
      ...(timings ? { timings: normalizeBuildTimings(timings) } : {}),
    })
    return { hash: null, committed: false, deferred: true }
  }
  const recorded = await recordBuildVersion({
    name, ctx, expectedPages, svgsReadyAt, buildErrSnapshot, buildWarnSnapshot, sourceRevision, acceptSeq, forceEmpty,
    snapshotSourceDir, expectedHistoryHead,
  })
  const completedTimings = timings
    ? normalizeBuildTimings({ ...timings, completedAt: timings.completedAt ?? new Date().toISOString() })
    : null
  if (!recorded.hash) {
    return completedTimings ? { ...recorded, timings: completedTimings } : recorded
  }

  // Mirroring is no longer a build phase. It is driven by the accept, in
  // `mirrorAcceptedRevision`, because a paper that fails to build is still a
  // paper whose author's work has to be committed -- and this call sitting in
  // the build's tail is why three hours of somebody's prose lived only in a
  // working directory on 2026-08-18.
  //
  // Deleting it also removes the damage `mirrorPaused` existed to prevent. That
  // switch was needed because the build mirror committed the SHADOW's content,
  // which lags the accepted source and does not converge: while a render was
  // wedged it re-applied its stale copy on every build, and on 2026-08-17 four
  // mirror commits took the same two changes out of bregman's HEAD. The accept
  // mirror commits the accepted revision, which IS the head -- so it cannot be
  // stale by construction, and the next accept carries anything newer.

  // `recorded.hash` is `git rev-parse HEAD` in commitSnapshot — the full sha,
  // and the build card has always carried the short form. fe92f71ce deleted the
  // mirror block this local was declared in and left the uses below it behind,
  // which is what made every change summary since throw.
  const hash7 = recorded.hash.slice(0, 7)

  if (!recorded.committed || !emitSuccessCard) {
    return completedTimings ? { ...recorded, timings: completedTimings } : recorded
  }
  // The server persists this fact before addressed-card fan-out. The
  // publication owner supplies attribution read from this revision, never
  // project.lastEditedBy. Readers use the retained render named by page-info.
  let completion = null
  let completionFailure = null
  try {
    // Only Quarto renders the QMD decks Grammar checks. LaTeX and native PDF
    // successes legitimately have no page-info; they still publish a completion
    // with no eligible decks. Missing Quarto metadata remains an actual failure.
    const project = await readProject(name)
    const pages = buildFormatOf(project) === 'qmd'
      ? JSON.parse(await import('node:fs/promises').then(fs =>
        fs.readFile(join(projDir || projectDir(name), 'output', 'page-info.json'), 'utf8')))
      : []
    completion = completedBuildEvent({
      name, hash: recorded.hash, sourceRevision, acceptSeq, revisionActor, pages,
    })
  } catch (error) {
    completionFailure = { name, hash: recorded.hash, sourceRevision, reason: error.message, observedAt: new Date().toISOString() }
  }
  try {
    // A committed shadow version IS the success record, so the success
    // `build-card` is emitted for every committed version — not only when the
    // tex-scoped change summary or lint produced content. A qmd-only (or any
    // non-tex) edit commits a real version whose `*.tex` diff is empty, and
    // under the old gate that successful build reached the viewer as
    // progress+reload only, with no visible card. The summary and lint stay
    // tex-scoped and truthful: a non-tex change carries summary null and no
    // lint findings, and the card's identity (name, hash, buildFiles) is what
    // names the build.
    //
    // Ask shadow-repo.mjs where the shadow repo is rather than rebuilding the
    // path here. This one line was why NO BUILD CARD WAS EVER EMITTED, by two
    // different routes, and both were invisible because the whole block —
    // change summary, lint findings, AND the `build-card` event at its end —
    // sits inside one try whose catch only logs.
    //
    //   bin/build-worker.mjs passes no projDir at all, so this was
    //   join(undefined, ...) and threw `The "path" argument must be of type
    //   string` before anything in the block ran.
    //
    //   The other caller passes projectDir(name), which during a build is
    //   OVERRIDDEN to the build instance — and materializeBuildInstance creates
    //   source/, output/, build-cache and .biber-par-cache and no shadow-repo,
    //   so that path does not exist either.
    //
    // Measured on the deployed box: every build logged `Version <hash>
    // recorded` immediately followed by `Change summary failed`, and no card
    // reached the app.
    let summary = null
    let lintFindings = []
    let shadowDir = null
    let diffOutput = ''
    try {
      shadowDir = shadowRepoDir(name)
      diffOutput = await texDiffOutput(name, shadowDir)
    } catch (enrichErr) {
      // Fail soft by design: the tex diff is optional enrichment for the
      // terminal card, so a lookup failure leaves null/empty defaults while
      // emission below still runs.
      console.error(`[build:${name}] Change summary failed:`, enrichErr.message)
    }
    if (String(diffOutput || '').trim()) {
      try {
        summary = await summarizeDiff(diffOutput, name)
      } catch (summarizeErr) {
        // Fail soft by design: summarization is optional enrichment, so a
        // failure keeps the null summary while emission below still runs.
        console.error(`[build:${name}] Change summary failed:`, summarizeErr.message)
      }
      console.log(`[build:${name}] Change summary: ${summary ? summary.split('\n').length + ' lines' : 'null'}`)
      if (summary) {
        _reporter.broadcastSignal(`doc-${name}`, 'signal:build-summary', {
          hash: hash7,
          summary,
          timestamp: Date.now(),
        })
      }
      try {
        const lintersDir = join(homedir(), '.config', 'tlda', 'linters')
        if (existsSync(lintersDir)) {
          const scripts = readdirSync(lintersDir).filter(f => !f.startsWith('.'))
          for (const script of scripts) {
            const scriptPath = join(lintersDir, script)
            try {
              const output = await new Promise((resolve, reject) => {
                const child = spawn(process.execPath, [scriptPath], {
                  env: { ...process.env, TLDA_SRCDIR: shadowDir },
                  stdio: ['pipe', 'pipe', 'inherit'],
                })
                const chunks = []
                child.stdout.on('data', d => chunks.push(d))
                child.stdin.write(diffOutput)
                child.stdin.end()
                child.on('close', () => resolve(Buffer.concat(chunks).toString('utf8').trim()))
                child.on('error', reject)
              })
              if (output) {
                lintFindings.push({ source: script, text: output })
                console.log(`[build:${name}] Lint (${script}): ${output.split('\n')[0]}`)
              }
            } catch (scriptErr) {
              console.error(`[build:${name}] Lint script ${script} failed:`, scriptErr.message)
            }
          }
        }
      } catch (lintErr) {
        console.error(`[build:${name}] BYOL lint failed:`, lintErr.message)
      }
    } else {
      console.log(`[build:${name}] No tex diff between shadow commits`)
    }
    const buildFiles = readBuildFilesForEvent(name, projDir)
    let editedBy = null
    try {
      editedBy = await resolveEditedBy(name, sourceRevision)
    } catch (editedByErr) {
      // Fail soft by design: attribution is optional card metadata, so a
      // lookup failure leaves null while emission below still runs.
      console.error(`[build:${name}] resolveEditedBy failed:`, editedByErr.message)
    }
    if (lintFindings.length > 0) {
      await signalBuildStatus(name, null, lintFindings.map(f => ({
        message: f.text, file: null, line: null, category: 'lint',
      })))
    }
    const card = {
      name,
      completion,
      completionFailure,
      hash: hash7,
      summary,
      lintFindings,
      buildFiles,
      lastBuildSuccess,
      editedBy,
      timings: completedTimings,
      // The warnings the version just recorded: a QMD deck's build hands no
      // snapshot (buildDocument calls this without one) and recordBuildVersion
      // reads build.log itself. Reading only the snapshot left every deck card
      // without its WARN lines on testing (2026-11-16, submission 87571).
      warnings: appBuildWarnings(recorded.warnings),
    }
    _reporter.emitGlobalEvent('build-card', card)
  } catch (cardErr) {
    // Last-resort guard only: enrichment above already fails soft, so reaching
    // here means the terminal emit itself threw; log with build identity.
    console.error(`[build:${name}] Success build-card failed:`, cardErr.message)
  }

  return completedTimings ? { ...recorded, timings: completedTimings } : recorded
}

// ─── Orchestrator ────────────────────────────────────────────────────────────

/**
 * A target's real page size, from its DVI.
 *
 * Not from the emitted SVG, because a LaTeX build emits none: pages are
 * rendered on demand by `buildCurrentPage`, so at build time there is no image
 * to measure. Listing a real build's whole `output/` shows the DVI, the synctex
 * and the lookup maps, and no `-page-N.svg` at all.
 *
 * The DVI is what dvisvgm reads, and it is invoked with `--bbox=papersize` — so
 * the paper size the renderer will use is the `papersize` special written into
 * the DVI. Reading the same special is reading the same fact, one step earlier,
 * and it needs no renderer: measured on a real Beamer DVI as
 * `!papersize=364.19536pt,273.14662pt`, which is Beamer's 128x96mm landscape.
 *
 * A plain `article` writes no such special — `geometry` and `beamer` do — and
 * for that case the driver's default page is what dvisvgm falls back to, which
 * is the US Letter constant. So the fallback here is not a guess; it is the
 * same answer by the same rule.
 */
export function dviPaperSize(dviPath) {
  const fallback = { width: layoutConstants.PDF_WIDTH, height: layoutConstants.PDF_HEIGHT }
  try {
    if (!existsSync(dviPath)) return fallback
    const match = readFileSync(dviPath, 'latin1').match(/papersize=([\d.]+)pt,([\d.]+)pt/)
    if (!match) return fallback
    const width = Number(match[1])
    const height = Number(match[2])
    if (!(width > 0) || !(height > 0)) return fallback
    return { width, height }
  } catch {
    return fallback
  }
}

/**
 * Compile LaTeX targets into `outDir`, every output prefixed by its texBase:
 * the per-target phases of a LaTeX build, without its completion. `runBuild`
 * calls this for a LaTeX project's targets; a project of another format calls
 * it for its TeX roots (compileTexDocument), whose completion is the build's.
 * Returns `{ discarded: true }` when a newer published build supersedes this
 * one, else the targets in declared order and their total page count.
 */
async function compileLatexTargets({ name, ctx, status, mainFiles, srcDir, outDir, sourceRevision = null, acceptSeq = null, readingInput = null, readAcceptedReadings }) {
  let totalPages = 0
  const targetMeta = []   // [{ texBase, mainFile, expectedPages }]

  // Order targets by xr dependency: documents pulled in by
  // \externaldocument{X} must be built BEFORE the documents that
  // reference them, since each pdflatex run reads X.aux at compile-time.
  // Mutual cross-refs (cycle) preserve declared order and converge with a
  // second pass.
  const { ordered: orderedMainFiles, hasCycle, hasXrDeps } =
    orderTargetsByXrDeps(mainFiles, srcDir)
  if (orderedMainFiles.join(',') !== mainFiles.join(',')) {
    ctx.addLog(`Targets reordered for xr deps: ${orderedMainFiles.join(' → ')}`)
  }
  const passCount = hasXrDeps ? 2 : 1
  if (passCount > 1) ctx.addLog(`xr cross-refs detected — running ${passCount} passes`)

  // Capture associations from the instance's named input before any TeX
  // pass can write files. Render-only calls have no source attribution.
  const readingBlocks = new Map()
  const readingRefusals = []
  if (readingInput && sourceRevision && existsSync(join(srcDir, 'checks'))) {
    for (const root of mainFiles) {
      try { readingBlocks.set(root, await collectReadingBlocks(srcDir, root, mainFiles, readAcceptedReadings, readingRefusals)) }
      catch (error) { ctx.addLog(`Lean reading unavailable for ${root}: ${error.message}`) }
    }
  }
  for (let pass = 0; pass < passCount; pass++) {
  const isFinalPass = pass === passCount - 1
  for (const mf of orderedMainFiles) {
    const tBase = basename(mf, '.tex')
    const tPath = join(srcDir, mf)
    const tDir = join(srcDir, dirname(mf))
    // Each target gets its own scratch buildDir; outDir is shared and
    // collisions are avoided via texBase-prefixed filenames.
    const tBuildDir = join(tmpdir(), `tlda-build-${name}-${tBase}-${Date.now()}`)
    mkdirSync(tBuildDir, { recursive: true })

    const tCtx = {
      ...ctx,
      mainFile: mf,
      texBase: tBase,
      texPath: tPath,
      texDir: tDir,
      buildDir: tBuildDir,
      readingBlocks: isFinalPass ? readingBlocks.get(mf) : null, readingInput, sourceRevision,
    }

    convertScratchMarkdown(tDir, tCtx.addLog)

    // Phase 1: LaTeX compilation
    status.phase = 'compiling'
    signalBuildProgress(name, mainFiles.length > 1 ? `compiling ${tBase}` : 'compiling', null)
    const { expectedPages, fmtBase } = await compileLaTeX(tCtx)
    tCtx.fmtBase = fmtBase

    // Phase 2: Publish DVI for on-demand SVG builds, then signal reload.
    // SVGs are built lazily when pages are first requested.
    //
    // Skip, 2026-08-18: "you just dont use a earlier build even if it ends
    // later". A build that finishes after a newer one must not publish over
    // it. The per-project lock in runBuild serializes builds and orders them
    // by INVOCATION, which is not the same as ordering them by source: a
    // build started from an older accepted revision can still be the last
    // one to reach this line, and until now it overwrote the newer DVI and
    // wiped the SVG cache, so every later page request re-rendered older
    // text. The document went backwards and stayed there -- the sentinel is
    // already guarded the same way, so it kept the newer hash and the
    // viewer's reload observer saw nothing to correct.
    //
    // acceptSeq is the ordering key because it is the only one that orders:
    // sourceRevision is a content hash and identifies without ranking, and
    // wall-clock start times drift. This is the same comparison the sentinel
    // (sentinel.mjs shouldSkipSentinelWrite) and the persistent build status
    // already make -- of the three publish points this was the only one that
    // made none, and it is the one he reads.
    const publishedSeq = readPublishedAcceptSeq(outDir)
    if (isSupersededByPublished(acceptSeq, publishedSeq)) {
      ctx.addLog(`discarded: build for acceptSeq ${acceptSeq} finished after published acceptSeq ${publishedSeq}`)
      return { discarded: true }
    }
    status.phase = 'converting'
    const dviFile = join(tBuildDir, `${tBase}.dvi`)
    publishFile(dviFile, join(outDir, `${tBase}.dvi`))
    // Drop stale SVGs for THIS target only. Other targets' SVGs (different
    // texBase prefix) are untouched.
    const stalePagePrefix = `${tBase}-page-`
    for (const f of readdirSync(outDir)) {
      if (f.startsWith(stalePagePrefix) && /^.+-page-\d+\.svg$/.test(f)) {
        try { unlinkSync(join(outDir, f)) } catch { /* a concurrent page request may have removed it first; a missing stale page is the goal */ }
      }
    }
    tCtx.addLog(`DVI published (${tBase}) — signaling reload`)

    // Phases 3-8: extract macros, synctex, proof pairing, theorem map,
    // source map, relevant files (per-target, written under texBase prefix).
    await extractMacros(tCtx)
    status.phase = 'extracting'
    const hasSynctex = await extractSynctex(tCtx)
    // An earlier xr pass's word index is overwritten by the final pass's
    // before anyone can rely on it, so only the final pass builds one.
    if (hasSynctex && isFinalPass) await extractWordSynctex(tCtx)
    if (hasSynctex) await computeProofPairing(tCtx)
    await generateTheoremMap(tCtx)
    if (isFinalPass && /^[a-f0-9]{40}$/.test(sourceRevision) && /^[a-f0-9]{40}$/.test(readingInput) && Number.isSafeInteger(acceptSeq) && acceptSeq > 0) {
      tCtx.mapPublication = { project: name, sourceRevision, input: readingInput, acceptSeq, root: mf,
        target: tBase, roots: mainFiles, pages: expectedPages ?? null }
    }
    await generateSourceMap(tCtx)
    writeRelevantFiles(tCtx)

    if (isFinalPass) {
      targetMeta.push({ texBase: tBase, mainFile: mf, expectedPages: expectedPages ?? 0 })
      totalPages += expectedPages ?? 0
    }
    saveBuildCache(tCtx)

    // Clean up this target's scratch build dir before the next iteration.
    try { rmSync(tBuildDir, { recursive: true, force: true }) } catch { /* scratch cleanup is best-effort; the temp dir is outside every published tree */ }
  }
  } // end pass loop

  // Every target's theorem and source maps are published: the paper beside
  // its Lean, ordered from the primary target's body results.
  if (readingInput && sourceRevision) {
    try {
      await writePaperLean({ name, srcDir, outDir, mainFiles, sourceRevision, readingInput, readAcceptedReadings, log: ctx.addLog })
      // Its document is one of the paper's parts: list it with them.
      const { buildProjectPartsView } = await import('./project-parts-build.mjs')
      await buildProjectPartsView(name)
    } catch (error) { ctx.addLog(`Paper ⇄ Lean unavailable: ${error.message}`) }
  }

  // Reorder targetMeta back into declared (reading) order — the loop
  // iterates in topo / build order which puts xr-deps first. We want the
  // primary first, dependents after.
  targetMeta.sort((a, b) => mainFiles.indexOf(a.mainFile) - mainFiles.indexOf(b.mainFile))
  return { targetMeta, totalPages, readingRefusals }
}

/**
 * The TeX roots of a project whose record format is another -- a TeX paper
 * beside a deck. They compile with the LaTeX adapter's own target
 * phases into the project's output (texBase-prefixed, exactly where the live
 * page renderer and synctex look), and report their targets; the versioning,
 * reload, card and completion are the project build's, which this runs inside.
 * Null when a newer published build superseded it.
 */
export async function compileTexDocument(name, { roots, sourceRevision = null, acceptSeq = null, log = console.log } = {}) {
  const srcDir = sourceDir(name)
  const outDir = outputDir(name)
  const projDir = projectDir(name)
  const project = await readProject(name)
  if (!project) throw new Error(`Project "${name}" not found`)
  for (const root of roots) {
    if (!existsSync(join(srcDir, root))) throw new Error(`TeX root "${root}" not found in source`)
  }
  const buildId = `${name}-tex-${++buildIdCounter}`
  const status = { building: true, buildId, phase: 'compiling', log: [] }
  const ctx = {
    name, project, buildId, srcDir, outDir, projDir,
    run: (cmd, opts = {}) => trackedExec(buildId, cmd, opts),
    addLog: (msg) => {
      status.log.push(`[${new Date().toISOString()}] ${msg}`)
      log(`[latex] ${msg}`)
    },
  }
  ctx.mainFile = roots[0]
  ctx.texBase = basename(ctx.mainFile, '.tex')
  ctx.texPath = join(srcDir, ctx.mainFile)
  ctx.texDir = join(srcDir, dirname(ctx.mainFile))
  mkdirSync(outDir, { recursive: true })
  try {
    const compiled = await compileLatexTargets({ name, ctx, status, mainFiles: roots, srcDir, outDir, sourceRevision, acceptSeq })
    if (compiled.discarded) return null
    clearSynctexCache(name)
    return compiled.targetMeta.map(t => ({ texBase: t.texBase, mainFile: t.mainFile, pages: t.expectedPages }))
  } finally {
    buildChildProcesses.delete(buildId)
  }
}

export async function runBuild(name, { sourceRevision = null, readingInput = null, readAcceptedReadings, acceptSeq = null, view = null, timings = null } = {}) {
  // Serialize builds per project: wait for any in-flight build to finish before starting.
  while (_buildLocks.has(name)) {
    // Kill the running build so we don't wait for it to complete naturally.
    const existing = activeBuilds.get(name)
    if (existing?.building) {
      console.log(`[build:${name}] Killing in-progress build, restarting`)
      killBuildProcesses(existing.buildId)
      existing.building = false
      existing.phase = 'cancelled'
    }
    await _buildLocks.get(name).catch(e => console.warn(`[build:${name}] previous build lock error:`, e.message))
  }
  let releaseLock
  _buildLocks.set(name, new Promise(r => { releaseLock = r }))
  const previousActiveBuild = activeBuilds.get(name)

  try {
    return await _runBuildInner(name, { sourceRevision, readingInput, readAcceptedReadings, acceptSeq, view, timings })
  } catch (e) {
    // _runBuildInner marks the project building before validating its inputs.
    // Its own catch starts later, after the active-build record is created, so
    // validation failures can escape without clearing the persisted status.
    // Once this invocation's inner catch has set its own status to failed, it
    // is the sole publisher of the persistent transition. A retained failed
    // status from an older invocation must not suppress recovery here.
    const currentActiveBuild = activeBuilds.get(name)
    const handledByCurrentAttempt = currentActiveBuild !== previousActiveBuild && currentActiveBuild?.phase === 'failed'
    if (!handledByCurrentAttempt) {
      try { await _reporter.updateProject(name, { buildStatus: 'failed' }) }
      catch (e2) { console.error(`[build] failed to recover escaped build status for ${name}: ${e2.message}`) }
    }
    throw e
  } finally {
    _buildLocks.delete(name)
    releaseLock()
  }
}

async function _runBuildInner(name, { sourceRevision = null, readingInput = null, readAcceptedReadings, acceptSeq = null, view = null, timings = null } = {}) {
  // Increment version so any in-flight mirror callbacks from previous builds
  // can detect they've been superseded and skip.

  // Set buildStatus early — before any validation that might throw.
  try { await _reporter.updateProject(name, { buildStatus: 'building', lastBuild: new Date().toISOString() }) } catch (e) { console.error(`[build] failed to set building status for ${name}: ${e.message}`) }

  const srcDir = sourceDir(name)
  const outDir = outputDir(name)
  const projDir = projectDir(name)

  const project = await readProject(name)
  if (!project) throw new Error(`Project "${name}" not found`)

  // Explicit document roots are render entry points. xr siblings remain
  // source-derived additions so toggling an externaldocument declaration can
  // still add or remove a dependent document.
  const mainFiles = texRenderRoots(project, srcDir)

  // Validate all targets exist before starting any work.
  for (const mf of mainFiles) {
    if (!existsSync(join(srcDir, mf))) {
      throw new Error(`Main file "${mf}" not found in source`)
    }
  }

  const buildId = `${name}-${++buildIdCounter}`
  const log = []
  const status = {
    building: true,
    buildId,
    startedAt: new Date().toISOString(),
    phase: 'compiling',
    log,
  }
  activeBuilds.set(name, status)

  // Project-level ctx shared across targets — per-target fields (texBase,
  // texPath, texDir, mainFile, buildDir, outDir) are filled in per iteration.
  const ctx = {
    name, project, buildId,
    srcDir, outDir, projDir,
    run: (cmd, opts = {}) => trackedExec(buildId, cmd, opts),
    addLog: (msg) => {
      const line = `[${new Date().toISOString()}] ${msg}`
      log.push(line)
      console.log(`[build:${name}] ${msg}`)
    },
  }
  // Backward-compat: keep top-level ctx.texBase etc. set to the *primary*
  // target so legacy single-target ctx callers still see what they expect.
  ctx.mainFile = mainFiles[0]
  ctx.texBase = basename(ctx.mainFile, '.tex')
  ctx.texPath = join(srcDir, ctx.mainFile)
  ctx.texDir = join(srcDir, dirname(ctx.mainFile))
  // Output dir may not exist (e.g. after a wipe). All targets publish here.
  mkdirSync(outDir, { recursive: true })

  const buildStart = Date.now()
  const elapsed = () => ((Date.now() - buildStart) / 1000).toFixed(1)

  try {
    // Per-target phases (compile, publish DVI, extract macros / synctex /
    // proof-pairing / theorem-map / source-map / relevant-files). All
    // outputs land flat in outDir, prefixed by texBase:
    //   outDir/<texBase>.dvi
    //   outDir/<texBase>-page-N.svg              (built lazily, by ensure)
    //   outDir/<texBase>-{lookup,macros,proof-info,source-map,theorem-map,relevant-files}.json
    const compiled = await compileLatexTargets({ name, ctx, status, mainFiles, srcDir, outDir, sourceRevision, acceptSeq, readingInput, readAcceptedReadings })
    if (compiled.discarded) {
      // Leaving early with the status still 'building' would strand the
      // project there forever, since nothing later in this invocation runs.
      // What is on disk is the newer build that wrote the stamp at its own
      // finalization, and that build succeeded -- so 'success' describes the
      // published state, not this discarded build. The per-project lock in
      // runBuild means no other build can be mid-flight to contradict it.
      try { await _reporter.updateProject(name, { buildStatus: 'success' }) }
      catch (e) {
        // Report, don't rethrow: throwing would route the discard into the
        // failure path and publish 'failed' over artifacts that are fine.
        console.error(`[build:${name}] failed to restore status after discard: ${e.message}`)
      }
      // Superseded, not a build without a manifest: the boundary reads a
      // bare return as a failure and fails the row over the newer output.
      return { disposition: 'superseded' }
    }
    const { targetMeta, totalPages, readingRefusals } = compiled

    // Project-level relevant-files union — daemon's source proposal filter
    // uses this to decide whether to rebuild. Combines every target's set.
    {
      const union = new Set()
      for (const t of targetMeta) {
        const p = join(outDir, `${t.texBase}-relevant-files.json`)
        if (existsSync(p)) {
          try {
            const j = JSON.parse(readFileSync(p, 'utf8'))
            for (const f of j.files || []) union.add(f)
          } catch {}
        }
      }
      writeFileSync(
        join(outDir, 'relevant-files.json'),
        JSON.stringify({
          generated_at: new Date().toISOString(),
          targets: targetMeta.map(t => ({ texBase: t.texBase, mainFile: t.mainFile, pages: t.expectedPages })),
          files: [...union].sort(),
        }, null, 2),
      )
    }

    // Publish the build once all targets finish.
    const svgsReadyAt = Date.now()
    // Snapshot the current build errors/warnings to persist in the sentinel.
    //
    // Write THIS build's log first. For a non-LaTeX build the snapshot reads
    // `build.log` (there is no latex.log), and until the success path wrote
    // that file below, the file on disk was the PREVIOUS build's. A deck that
    // built clean after a failure therefore carried the failure's `[build]`
    // lines into its sentinel, and the document showed an error badge on a
    // build that passed (Skip, 2026-10-20: "there's an error ... I click it
    // and it's like ... error message: blank space"). The later write still
    // happens and carries the completion lines added after this point.
    writeFileSync(join(projDir, 'build.log'), log.join('\n'))
    const { errors: buildErrSnapshot, warnings: extractedWarnings } = await extractBuildErrors(name)
    // A Lean block whose bare label two TeX targets define attaches to
    // neither; the document says which block and how to choose.
    const buildWarnSnapshot = [...(extractedWarnings || []), ...leanReadingRefusalWarnings(readingRefusals)]

    // Total pages across all targets — what the viewer reports as project.pages.
    const expectedPages = totalPages

    // Store the target shape before finalization. `targets` always reflects the
    // viewer doesn't have to special-case single-target — it just renders
    // a one-element list.
    const lastBuildSuccess = (await readProject(name))?.lastBuildSuccess || null
    await _reporter.updateProject(name, {
      pages: expectedPages,
      buildStatus: 'finalizing',
      lastBuild: new Date().toISOString(),
      targets: targetMeta.map(t => ({ texBase: t.texBase, mainFile: t.mainFile, pages: t.expectedPages })),
    })
    clearSynctexCache(name)

    // Touch build.stamp — staleness counterpart to source.stamp. Replaces
    // the previous role of `output/main.dvi` mtime (which broke once we
    // had multiple per-target DVIs).
    try {
      writeFileSync(join(outDir, 'build.stamp'), String(acceptSeq ?? 0))
    } catch (e) {
      ctx.addLog(`build.stamp write failed (non-fatal): ${e.message}`)
    }

    // Append changelog entry with TeX diff
    try {
      const clEntry = appendBuildEntry(name, [], null)
      if (clEntry) ctx.addLog(`Changelog: diff ${clEntry.texDiff.length} chars`)
    } catch (e) {
      ctx.addLog(`Changelog failed (non-fatal): ${e.message}`)
    }

    // Bootstrap: if the project's working copy is a git repo AND the shadow
    // doesn't have real history yet, seed the shadow by filtering the
    // working-copy git to paper-scope. Folds into the normal back-and-forth
    // bootstrap — first build computes scope; if there's an extant project
    // git, that scope filters the project's existing history into the shadow.
    // Idempotent: skipped on subsequent builds (shadow already has commits).
    await maybeBootstrapShadowFromProjectRepo(name).catch(e => {
      ctx.addLog(`shadow bootstrap from project repo skipped (non-fatal): ${e.message}`)
    })

    try {
      await finalizeBuildVersion({
        name,
        ctx,
        projDir,
        expectedPages,
        svgsReadyAt,
        buildErrSnapshot,
        buildWarnSnapshot,
        sourceRevision,
        acceptSeq,
        lastBuildSuccess,
        timings,
      })
    } catch (e) {
      ctx.addLog(`build publish/finalize failed: ${e.message}`)
      await _reporter.updateProject(name, { buildStatus: 'finalize-failed' })
      signalBuildProgress(name, 'failed', `publish failed: ${e.message}`)
      // Direct, not staged: this rethrows into the worker catch where no
      // publication follows, so a staged webhook would be dropped with it.
      // A terminal failure announces itself now; only success waits for the swap.
      emitBuildCompleteWebhook(name, { status: 'failed', elapsed: elapsed(), pages: expectedPages ?? 0, errors: [e.message] })
      throw e
    }

    signalReload(name, null)

    // Describe what was built, so a LaTeX render can pass through the same
    // completion boundary as every other renderer.
    //
    // `buildDocument()` refuses an adapter that returns no manifest, and the
    // LaTeX adapter is `runBuild` — so until this existed, LaTeX could not be
    // routed through the shared boundary at all, and production kept its own
    // dispatch. That is the gap: the registry named a `latex` adapter that
    // nothing could call.
    //
    // Built from `targetMeta`, which already carries every target's tex base,
    // main file and page count — the same three facts the `targets` patch above
    // writes. Page geometry is the US Letter constant here and that is correct:
    // a LaTeX document's size comes from its class, and dvisvgm's viewBox is
    // `-72 -72 612 792`. Only a PDF needs its size measured.
    //
    // ADDITIVE for now. Nothing consumes this yet; `runBuild` still performs
    // its own completion below, and the worker still dispatches directly. The
    // cutover removes both, and doing it in one commit is how the behaviours
    // main grew after the RC branch get deleted without anyone noticing.
    const manifest = createDocumentManifest(
      { ...(await readProject(name)), mainFile: targetMeta[0]?.mainFile || null },
      targetMeta.flatMap(t => {
        const size = dviPaperSize(join(outDir, `${t.texBase}.dvi`))
        return Array.from({ length: t.expectedPages || 0 }, (_, i) => ({
          file: `${t.texBase}-page-${i + 1}.svg`,
          width: size.width,
          height: size.height,
        }))
      }),
      {
        sourceMapping: 'synctex',
        // The adapter's own declaration when there is one. `latex-slides`
        // carries `presentation: true` and `latex` carries false, and hardcoding
        // the second labelled every Beamer deck as not a presentation. The
        // fallback is the paged case, which is what a direct caller of runBuild
        // is building.
        view: view || { kind: 'svg-pages', capabilities: { presentation: false, sourceMapping: true, searchableText: false } },
      },
    )
    status.manifest = manifest

    await _reporter.updateProject(name, {
      buildStatus: 'success',
      lastBuild: new Date().toISOString(),
      lastBuildSuccess: new Date().toISOString(),
    })

    const totalElapsed = elapsed()
    ctx.addLog(`Build complete in ${totalElapsed}s`)
    signalBuildProgress(name, 'done', `${totalElapsed}s`)
    _reporter.emitBuildComplete(name, { status: 'success', elapsed: totalElapsed, pages: expectedPages ?? 0, errors: [] })

    status.building = false
    status.phase = 'done'
    status.completedAt = new Date().toISOString()

    writeFileSync(join(projDir, 'build.log'), log.join('\n'))
    return status
  } catch (e) {
    ctx.addLog(`BUILD FAILED: ${e.message}`)
    status.building = false
    status.phase = 'failed'
    status.error = e.message

    try { await _reporter.updateProject(name, { buildStatus: 'failed' }) } catch (e2) { console.error(`[build] failed to set failed status for ${name}: ${e2.message}`) }
    try { writeFileSync(join(projDir, 'build.log'), log.join('\n')) } catch (e2) { console.error(`[build] failed to write build.log for ${name}: ${e2.message}`) }

    await reportBuildFailure(
      name,
      e.message,
      sourceRevision,
      acceptSeq,
      timings ? { timings: normalizeBuildTimings({ ...timings, completedAt: timings.completedAt ?? new Date().toISOString() }) } : {},
    )
    emitBuildCompleteWebhook(name, { status: 'failed', elapsed: elapsed(), errors: [e.message] })
    throw e
  } finally {
    buildChildProcesses.delete(buildId)
  }
}

// ─── Yjs signals ─────────────────────────────────────────────────────────────

// Viewer pill convention: phase is the fixed-width pill label ("compiling", "converting",
// "patched", "rebuilt", "failed"). detail is quiet text to the right ("biber", "3 pages
// missing", "compiled in 2.1s"). Keep phase to a single word — the pill has min-width 56px.
function signalBuildProgress(name, phase, detail) {
  try {
    _reporter.broadcastSignal(`doc-${name}`, 'signal:build-progress', {
      phase,       // 'compiling' | 'converting' | 'extracting' | 'hot' | 'done' | 'failed'
      detail,      // quiet text beside pill: 'biber' | '3 pages missing' | 'compiled in 2.1s'
      timestamp: Date.now(),
    })
  } catch (e) {
    console.error(`[build:${name}] Failed to send build progress signal: ${e.message}`)
  }
}

async function currentBuildStatusPayload(name, errorMessage, extraWarnings = [], options = {}) {
  if (options.rootFailures?.length) {
    return { errors: options.rootFailures.map(({ root, error }) => ({ file: root, message: error })), warnings: extraWarnings }
  }
  const { errors, warnings } = await extractBuildErrors(name, options)
  const signaledErrors = (errorMessage && errors.length === 0)
    ? [{ message: errorMessage, file: 'build' }]
    : errors
  const allWarnings = extraWarnings.length ? [...warnings, ...extraWarnings] : warnings
  return { errors: signaledErrors, warnings: allWarnings }
}

async function signalBuildStatus(name, errorMessage, extraWarnings = [], options = {}) {
  try {
    const { errors, warnings } = await currentBuildStatusPayload(name, errorMessage, extraWarnings, options)
    _reporter.broadcastSignal(`doc-${name}`, 'signal:build-status', {
      error: errorMessage,
      errors,
      warnings,
      timestamp: Date.now(),
    })
    console.log(`[build:${name}] Build status signal sent (${errors.length} errors, ${warnings.length} warnings)`)
  } catch (e) {
    console.error(`[build:${name}] Failed to send build status signal: ${e.message}`)
  }
}

async function recordPersistentBuildStatus(name, errorMessage, sourceRevision, acceptSeq, extraWarnings = [], options = {}) {
  try {
    const { errors, warnings } = await currentBuildStatusPayload(name, errorMessage, extraWarnings, options)
    const seq = Number.isInteger(acceptSeq) ? acceptSeq : 0
    Promise.resolve(_reporter.writeSentinel(`doc-${name}`, {
      timestamp: Date.now(),
      sourceRevision: sourceRevision || null,
      acceptSeq: seq,
      errorsJson: errors.length ? JSON.stringify(errors) : '',
      warningsJson: warnings.length ? JSON.stringify(warnings) : '',
    })).then(result => {
      if (result?.skipped) {
        console.log(`[build:${name}] skipped out-of-order persistent build status write: acceptSeq ${seq} ≤ committed`)
        return
      }
      console.log(`[build:${name}] persistent build status updated: src=${sourceRevision || 'unknown'} seq=${seq} (${errors.length} errors, ${warnings.length} warnings)`)
    }).catch(e => console.error(`[build:${name}] persistent build status relay failed: ${e.message}`))
  } catch (e) {
    console.error(`[build:${name}] Failed to update persistent build status: ${e.message}`)
  }
}

// `alreadyReported`: the worker that ran this build already reported the same
// failure, card and notice included; the queue's settle path then records the
// status again but must not send a second card. 2026-11-10 23:32Z: one failed
// build of card-wrap-owner-card-check sent two identical cards in one second.
export async function reportBuildFailure(name, message, sourceRevision = null, acceptSeq = null, options = {}) {
  await recordPersistentBuildStatus(name, message, sourceRevision, acceptSeq, [], options)
  await signalBuildStatus(name, message, [], options)
  signalBuildProgress(name, 'failed', message)
  if (options.alreadyReported) return
  if (options.rootFailures?.length) {
    for (const failure of options.rootFailures) {
      const published = options.publishedRoots?.length
        ? ` Successful roots published: ${options.publishedRoots.join(', ')}.` : ''
      await emitBuildFailureCard(name, `${failure.root}: ${failure.error}.${published}`, {
        ...options, rootFailures: [failure],
      }, sourceRevision)
    }
  } else {
    await emitBuildFailureCard(name, message, options, sourceRevision)
  }
  await maybeNotifyCacheFailure(name, message, sourceRevision)
}

// Cache-failure notification delivery, wired by the server at startup (it owns
// fleet chat; this module must not import the fleet store). Mirrors
// configureTldaFeedback: unified-server passes a closure, builds call it.
let _cacheFailureNotifier = null
export function setCacheFailureNotifier(fn) {
  _cacheFailureNotifier = typeof fn === 'function' ? fn : null
}

// A build that died on a stale compiler cache notifies who triggered it.
// Never throws: notification is best-effort beside a failure that already
// happened, and must not replace the real error with one about notifying.
async function maybeNotifyCacheFailure(name, message, sourceRevision) {
  try {
    if (!_cacheFailureNotifier) return
    let text = String(message || '')
    try {
      const parsed = await currentBuildStatusPayload(name, message, [], {})
      const parts = [...(parsed.errors || []), ...(parsed.warnings || [])]
        .map(entry => (entry && typeof entry === 'object' ? entry.message : entry))
        .map(entry => String(entry ?? '').trim())
        .filter(Boolean)
      if (parts.length > 0) text = `${text}\n${parts.join('\n')}`
    } catch {
      // Fall back to the summary line: classification on less text.
    }
    if (!isCacheFailure(text)) return
    const to = await resolveEditedBy(name)
    await _cacheFailureNotifier({
      project: name,
      sourceRevision,
      triggeredBy: to,
      excerpt: String(message || '').split('\n')[0].slice(0, 300),
    })
  } catch (error) {
    // Best-effort beside an already-failed build: never replace the real error.
    console.error(`[build:${name}] cache-failure notify failed: ${error?.message || error}`)
  }
}

async function emitBuildFailureCard(name, message, options = {}, sourceRevision = null) {
  let errors = []
  let warnings = []
  try {
    const parsed = await currentBuildStatusPayload(name, message, [], options)
    errors = parsed.errors || []
    warnings = parsed.warnings || []
  } catch (e) {
    console.error(`[build:${name}] extractBuildErrors for build-card failed: ${e.message}`)
  }
  const buildFiles = readBuildFilesForEvent(name)
  _reporter.emitGlobalEvent('build-card', {
    name,
    hash: null,
    summary: null,
    lintFindings: [],
    buildFailed: message,
    errors: errors.slice(0, 5),
    warnings: warnings.slice(0, 5),
    buildFiles,
    lastBuildSuccess: options.publishedRoots?.length ? null : (await readProject(name))?.lastBuildSuccess || null,
    editedBy: await resolveEditedBy(name, sourceRevision),
    timings: normalizeBuildTimings(options.timings),
  })
}

// Edit attribution: the daemon records who last Edited/Wrote a source file and
// stamps lastEditedBy/lastEditedByAt on the project when it pushes a change.
// Return that agent if the edit is recent enough to plausibly be the trigger.
const EDIT_ATTRIBUTION_WINDOW_MS = 10 * 60 * 1000
// The saver of the revision a build built, from its commit's actor trailer.
// The trailer is written when the revision is committed, before any build; the
// project's lastEditedBy is written by the admission message, which arrives
// late often enough (median 44 s, measured 2026-10-20/21) that a quick failing
// build's card went out with no saver. 2026-11-11 00:35Z: a LaTeX failure on
// card-wrap-owner-card-check went to app-pm although its commit named the saver.
async function revisionActor(name, sourceRevision) {
  if (!sourceRevision) return null
  try {
    const git = await (await sourceLifecycleStore(name)).gitRepository()
    const meta = await git.readCommitMeta(sourceRevision)
    return parseActorTrailers(meta?.message)?.actor || null
  } catch {
    return null
  }
}

async function resolveEditedBy(name, sourceRevision = null) {
  const actor = await revisionActor(name, sourceRevision)
  if (actor) return actor
  try {
    const proj = await readProject(name)
    if (proj?.lastEditedBy && proj.lastEditedByAt &&
        Date.now() - proj.lastEditedByAt < EDIT_ATTRIBUTION_WINDOW_MS) {
      return proj.lastEditedBy
    }
  } catch (e) {
    console.error(`[build:${name}] resolveEditedBy failed: ${e.message}`)
  }
  return null
}

function signalReload(name, pages) {
  try {
    const signal = pages
      ? { type: 'partial', pages, timestamp: Date.now() }
      : { type: 'full', timestamp: Date.now() }
    _reporter.broadcastSignal(`doc-${name}`, 'signal:reload', signal)
    const desc = pages ? `pages [${pages.join(',')}]` : 'full'
    console.log(`[build:${name}] Reload signal (${desc}) sent`)
  } catch (e) {
    console.error(`[build:${name}] Failed to send reload signal: ${e.message}`)
  }
}

/**
 * Update the doc-version sentinel shape in the Yjs room with the current
 * source git commit hash. Build finalization awaits this: the sentinel is
 * viewer-visible version state, not a best-effort side effect.
 */
async function updateDocVersionSentinel(name, shadowHash, buildReadyAt, errors, warnings, sourceRevision, acceptSeq) {
  const commitHash = shadowHash || 'unknown'
  const docName = `doc-${name}`
  const seq = Number.isInteger(acceptSeq) ? acceptSeq : 0
  const result = await _reporter.writeSentinel(docName, {
    commitHash,
    timestamp: Date.now(),
    buildReadyAt: buildReadyAt || Date.now(),
    sourceRevision: sourceRevision || null,
    acceptSeq: seq,
    // Build errors/warnings live HERE — convergent Yjs state, not a
    // fire-and-forget signal. A build's error status is a stable property
    // that must survive reconnect/restart, so the viewer reads it straight
    // from the sentinel (single source of truth, no signal fallback).
    warningsJson: warnings ? JSON.stringify(warnings) : '',
    errorsJson: errors ? JSON.stringify(errors) : '',
  })
  if (result.skipped) {
    console.log(`[build:${name}] skipped out-of-order sentinel write: acceptSeq ${seq} ≤ committed`)
    return
  }
  console.log(`[build:${name}] doc-version sentinel updated: ${commitHash.slice(0, 7)} src=${sourceRevision || 'unknown'} seq=${seq} (${errors?.length || 0} errors, ${warnings?.length || 0} warnings)`)
}
