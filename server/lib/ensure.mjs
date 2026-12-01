/**
 * ensure.mjs — make-like lazy build system for tlda.
 *
 * ensure(ctx, target) builds `target` if it is missing or stale relative to
 * its declared dependencies, recursively ensuring deps first. Concurrent
 * callers for the same (name, version, target) share one in-flight promise.
 *
 * ctx = {
 *   name,      // project name
 *   version,   // null = current live version | hash7 = frozen historical snapshot
 *   texBase,   // basename of this target's .tex file (e.g. 'arXiv_v2')
 *   outDir,    // directory where artifacts are read/written
 *   srcDir,    // source dir (current version only; null for historical)
 * }
 *
 * Targets are filenames inside ctx.outDir. All target filenames carry the
 * texBase prefix — there is no "main.dvi" or bare "page-N.svg":
 *
 *   <texBase>.dvi          — LaTeX compilation
 *   <texBase>.synctex.gz   — produced alongside the DVI
 *   <texBase>-page-N.svg   — dvisvgm for page N
 *   <texBase>-lookup.json  — synctex → line-label lookup table
 *   <texBase>-macros.json  — preamble macro extraction
 *
 * Staleness counterpart for the live version: output/build.stamp, written
 * by runBuild on success. Compared against source.stamp.
 */

import { exec as execCb, execFile } from 'child_process'
import { promisify } from 'util'
const _execRaw = promisify(execCb)
const execFileAsync = promisify(execFile)
const execAsync = (cmd, opts = {}) => _execRaw(cmd, { maxBuffer: 50 * 1024 * 1024, ...opts })

import {
  existsSync, statSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync,
  copyFileSync, renameSync, rmSync,
} from 'fs'
import { join, dirname, resolve, basename } from 'path'
import { fileURLToPath } from 'url'
import { availableParallelism, tmpdir } from 'os'

import { parseAuxLabels } from '../../shared/tex-aux-labels.mjs'
import { acceptedReadingFiles, collectReadingBlocks, historicalReadingIndex, pageReading, stampReadingPage } from './lean-reading.mjs'
import { projectDir, outputDir, sourceDir, readProject } from './project-store.mjs'

const SCRIPTS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../scripts')
const COLD_SVG_RENDER_LIMIT = Math.max(1, availableParallelism() - 1)
export const PDF_EXPORT_RECIPE_VERSION = 3

// pdfTeX writes the absolute path of every included PDF into the output
// (PTEX.FileName), which names the server's account and data directory in a
// PDF any reader can download. Every pass suppresses all of pdfTeX's PTEX
// entries. A shell double-quoted string keeps these backslashes literally.
const PDFTEX_NO_PTEX_INFO = '\\pdfsuppressptexinfo=-1'
export function pdfExportCommands(texBase, buildDir) {
  return {
    latexmk: `latexmk -pdf -f -interaction=nonstopmode -usepretex="${PDFTEX_NO_PTEX_INFO}" -output-directory="${buildDir}" "${texBase}.tex"`,
    pdflatex: `pdflatex -interaction=nonstopmode -output-directory="${buildDir}" -jobname="${texBase}" "${PDFTEX_NO_PTEX_INFO}\\input{${texBase}.tex}"`,
  }
}
let coldSvgActive = 0
const coldSvgWaiters = []

async function withColdSvgRenderSlot(fn) {
  while (coldSvgActive >= COLD_SVG_RENDER_LIMIT) {
    await new Promise(resolve => coldSvgWaiters.push(resolve))
  }
  coldSvgActive++
  try {
    return await fn()
  } finally {
    coldSvgActive = Math.max(0, coldSvgActive - 1)
    coldSvgWaiters.shift()?.()
  }
}

// ─── Path helpers ────────────────────────────────────────────────────────────

/** Absolute path to an artifact within ctx.outDir. */
export function artifactPath(ctx, target) {
  return join(ctx.outDir, target)
}

/** source.stamp path — touched by the daemon push handler when source changes. */
function stampPath(name) {
  return join(projectDir(name), 'source.stamp')
}

/** build.stamp path — touched by runBuild on each successful build. */
function buildStampPath(name) {
  return join(outputDir(name), 'build.stamp')
}

// ─── Target name decoding ───────────────────────────────────────────────────

/**
 * Decode a target filename into { texBase, kind, pageNum? }. Returns null if
 * the name doesn't match any known pattern. Recipes use this to derive deps.
 */
function decodeTarget(target) {
  let m
  if ((m = target.match(/^(.+)-page-(\d+)\.svg$/))) {
    return { texBase: m[1], kind: 'svg', pageNum: parseInt(m[2], 10) }
  }
  if ((m = target.match(/^(.+)-lookup\.json$/))) {
    return { texBase: m[1], kind: 'lookup' }
  }
  if ((m = target.match(/^(.+)-macros\.json$/))) {
    return { texBase: m[1], kind: 'macros' }
  }
  if ((m = target.match(/^(.+)\.synctex\.gz$/))) {
    return { texBase: m[1], kind: 'synctex' }
  }
  if ((m = target.match(/^(.+)\.dvi$/))) {
    return { texBase: m[1], kind: 'dvi' }
  }
  if ((m = target.match(/^(.+)\.pdf$/))) {
    return { texBase: m[1], kind: 'pdf' }
  }
  if ((m = target.match(/^(.+)\.meta\.json$/))) {
    return { texBase: m[1], kind: 'meta' }
  }
  if ((m = target.match(/^(.+)\.bbl$/))) {
    return { texBase: m[1], kind: 'bbl' }
  }
  return null
}

// ─── Staleness ───────────────────────────────────────────────────────────────

/**
 * Returns true if `target` needs to be (re)built.
 *
 * Rules:
 *  1. Target file missing → stale.
 *  2. Any dep file newer than target → stale.
 *  3. Live version: if source.stamp is newer than build.stamp, the whole
 *     build is stale (any DVI artifact rebuilds).
 */
export function isStale(ctx, target, deps = []) {
  const tp = artifactPath(ctx, target)
  if (!existsSync(tp)) return true

  const tMtime = statSync(tp).mtimeMs

  for (const dep of deps) {
    const dp = artifactPath(ctx, dep)
    if (!existsSync(dp)) return true
    if (statSync(dp).mtimeMs > tMtime) return true
  }

  const decoded = decodeTarget(target)

  // Live version: source.stamp newer than build.stamp drives DVI staleness.
  if (!ctx.version && decoded?.kind === 'dvi') {
    const sp = stampPath(ctx.name)
    const bp = buildStampPath(ctx.name)
    const buildMtime = existsSync(bp) ? statSync(bp).mtimeMs : 0
    if (existsSync(sp) && statSync(sp).mtimeMs > buildMtime) return true
  }

  // The exported PDF asks the same question of source.stamp, but against ITSELF
  // rather than against build.stamp. It is a separate compile from the DVI (see
  // the .pdf recipe) with no dep to carry staleness for it, so what makes it
  // current is when it was last exported — not when the project last built.
  //
  // Against build.stamp instead, a document edited but not yet rebuilt would
  // recompile its PDF on every single request, because the stamps stay in that
  // order until a build finally lands.
  if (!ctx.version && decoded?.kind === 'pdf') {
    const sp = stampPath(ctx.name)
    if (existsSync(sp) && statSync(sp).mtimeMs > tMtime) return true
    try {
      const recipe = JSON.parse(readFileSync(`${tp}.recipe.json`, 'utf8'))
      if ((recipe?.version ?? 1) < PDF_EXPORT_RECIPE_VERSION) return true
    } catch { return true }
  }

  // Historical versions: synctex.gz and lookup.json are produced atomically
  // by buildHistoricalDvi (which has access to source). A deficient lookup
  // forces a full recompile. Staleness propagates through dvi → synctex →
  // lookup so any consumer triggers the full chain.
  const LOOKUP_VERSION = 2
  if (ctx.version && decoded && (decoded.kind === 'dvi' || decoded.kind === 'synctex')) {
    const synctex = `${decoded.texBase}.synctex.gz`
    const lookup = `${decoded.texBase}-lookup.json`
    if (!existsSync(artifactPath(ctx, synctex))) return true
    const lookupPath = artifactPath(ctx, lookup)
    if (!existsSync(lookupPath)) return true
    try {
      const data = JSON.parse(readFileSync(lookupPath, 'utf8'))
      if (!data.lines || Object.keys(data.lines).length === 0) return true
      if ((data.meta?.version ?? 1) < LOOKUP_VERSION) return true
    } catch { return true }
  }

  return false
}

// ─── In-flight coalescing ────────────────────────────────────────────────────

const _inflight = new Map()

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Ensure `target` exists and is up to date.
 * Returns the absolute path to the artifact.
 */
export async function ensure(ctx, target) {
  // A comparison may inspect an existing publication but must never start
  // or join a rebuild. Validate its ordinary recipe and dependencies.
  if (ctx.cachedOnly) return _ensureImpl(ctx, target)
  const key = `${ctx.name}:${ctx.version ?? 'current'}:${target}`
  if (_inflight.has(key)) return _inflight.get(key)

  const p = _ensureImpl(ctx, target).finally(() => _inflight.delete(key))
  _inflight.set(key, p)
  return p
}

async function _ensureImpl(ctx, target) {
  const recipe = findRecipe(target)
  if (!recipe) throw new Error(`[ensure] No recipe for target: ${target}`)

  const deps = recipe.deps(target)

  await Promise.all(deps.map(dep => ensure(ctx, dep)))

  if (!isStale(ctx, target, deps)) return artifactPath(ctx, target)

  if (ctx.cachedOnly) throw new Error(`Missing or stale cached ${target} for ${ctx.name}@${ctx.version ?? 'current'}`)
  await recipe.build(ctx, target)
  return artifactPath(ctx, target)
}

// ─── Recipes ─────────────────────────────────────────────────────────────────

function findRecipe(target) {
  for (const r of RECIPES) {
    if (r.match.test(target)) return r
  }
  return null
}

/**
 * Copy of a DVI buffer with the preamble comment masked to zero.
 * Per the TeX DVItype spec (§17) byte 0 is the pre opcode (247), byte 1
 * is the id byte (2), byte 14 is the comment length k, and bytes 15..15+k
 * are the comment, which the spec leaves uninterpreted — so every byte
 * outside it is compared and the comment itself is excluded. Returns null
 * when the buffer does not parse as a standard DVI preamble; callers then
 * compare raw bytes, preserving strict equality for other files.
 */
function dviMaskedPreambleComment(buf) {
  if (!buf || buf.length < 15 || buf[0] !== 247 || buf[1] !== 2) return null
  const k = buf[14]
  if (15 + k > buf.length) return null
  const masked = Buffer.from(buf)
  masked.fill(0, 15, 15 + k)
  return masked
}

const RECIPES = [
  // ── <texBase>.dvi ─────────────────────────────────────────────────────────
  // Live: handed off to runBuild which builds the entire project.
  // Historical: compiled in isolation from a checkout of the shadow source.
  {
    match: /^.+\.dvi$/,
    deps: () => [],
    build: async (ctx) => {
      if (ctx.version) {
        await buildHistoricalDvi(ctx)
      } else {
        await buildCurrentDvi(ctx)
      }
    },
  },

  // ── <texBase>.synctex.gz ──────────────────────────────────────────────────
  {
    match: /^.+\.synctex\.gz$/,
    deps: (target) => {
      const { texBase } = decodeTarget(target)
      return [`${texBase}.dvi`]
    },
    build: async (ctx, target) => {
      const synctex = artifactPath(ctx, target)
      if (!existsSync(synctex)) {
        throw new Error(`[ensure] ${target} not produced for ${ctx.name}`)
      }
    },
  },

  // ── <texBase>.meta.json ───────────────────────────────────────────────────
  // The target's measured historical page count. Fresh historical builds
  // write it inline (buildHistoricalDvi, from the build log); this recipe
  // backfills it for caches built before sidecars existed, WITHOUT
  // recompiling: the count is parsed from the existing DVI's own postamble.
  // Deps ensure the DVI exists first; a fresh DVI is never rebuilt for this.
  // (The scalar meta.json matches no recipe, before and after.)
  {
    match: /^.+\.meta\.json$/,
    deps: (target) => {
      const { texBase } = decodeTarget(target)
      return [`${texBase}.dvi`]
    },
    build: async (ctx, target) => {
      const { texBase } = decodeTarget(target)
      const pages = dviPageCount(artifactPath(ctx, `${texBase}.dvi`))
      writeFileSync(
        artifactPath(ctx, target),
        JSON.stringify({ texBase, pages, version: ctx.version ?? null, compiledAt: Date.now() }),
      )
      console.log(`[ensure] ${target} backfilled for ${ctx.name}@${ctx.version ?? 'current'} (${pages} pages)`)
    },
  },

  // ── <texBase>.bbl ─────────────────────────────────────────────────────────
  // The target's generated bibliography bytes for a historical version.
  // Fresh historical builds preserve it inline (buildHistoricalDvi and
  // ensureShadowDvi copy it next to the DVI); this recipe backfills it for
  // caches built before that publish existed. Deps ensure the DVI exists
  // first; a missing DVI compiles fresh (which publishes a fresh .bbl, so
  // the build below is then a no-op) and a fresh DVI is never rebuilt for
  // this.
  //
  // Coherence is MEASURED on two independent gates, never assumed. First,
  // the throwaway DVI must equal the cached DVI outside the uninterpreted
  // preamble comment (DVItype §17: not interpreted further), showing the
  // current toolchain still reproduces this render. That alone does not
  // prove the line mapping: a nonprinting .bbl change can preserve rendered
  // bytes while shifting line numbers, and the resolver indexes
  // sourceLines[r.line-1]. So second, the throwaway synctex's bibliography
  // records must equal the cached synctex's (same lines to same positions).
  // Either mismatch throws loud: no .bbl is supplied rather than a
  // possibly-wrong one. The cached DVI, synctex and lookup are never
  // written; only the missing .bbl is.
  // (Live builds publish their .bbl to the source mirror next to the
  // synctex instead; the diff route reads it there, and a missing file is
  // an explicit rebuild-required. There is deliberately no live recipe.)
  {
    match: /^(.+)\.bbl$/,
    deps: (target) => {
      const { texBase } = decodeTarget(target)
      return [`${texBase}.dvi`]
    },
    build: async (ctx, target) => {
      const { texBase } = decodeTarget(target)
      const dest = artifactPath(ctx, target)
      if (existsSync(dest)) return
      if (!ctx.version) {
        throw new Error(`[ensure] ${target} is historical-only; live .bbl is published to the source mirror (rebuild required)`)
      }
      const { checkoutHistoricalRenderInput, compileHistoricalDvi, historicalMainFile, historicalRepoDir } = await import('./shadow-repo.mjs')
      const mainFile = await targetMainFile(ctx.name, texBase)
      const cachedDvi = readFileSync(artifactPath(ctx, `${texBase}.dvi`))
      const tmpSrc = await checkoutHistoricalRenderInput(ctx.name, ctx.version)
      try {
        // The root as this revision names it: today's name when it is there,
        // its former name across a rename. See `historicalMainFile`.
        const historicalRoot = await historicalMainFile(ctx.name, ctx.version, mainFile, tmpSrc)
        const { compileDir, dviPath, synctexPath } = await compileHistoricalDvi({ srcDir: tmpSrc, mainFile: historicalRoot })
        const freshDvi = readFileSync(dviPath)
        // Gate 1 compares every byte outside the preamble comment
        // (DVItype §17: uninterpreted); other files compare raw.
        const freshMasked = dviMaskedPreambleComment(freshDvi)
        const cachedMasked = dviMaskedPreambleComment(cachedDvi)
        const dviEqual = (freshMasked && cachedMasked)
          ? freshMasked.equals(cachedMasked)
          : freshDvi.equals(cachedDvi)
        if (!dviEqual) {
          throw new Error(
            `[ensure] ${target} backfill refused for ${ctx.name}@${ctx.version}: ` +
            `throwaway DVI (${freshDvi.length} bytes) differs from cached DVI (${cachedDvi.length} bytes) ` +
            `outside the preamble comment; ` +
            `the current toolchain does not reproduce this render, so no coherent .bbl can be supplied`,
          )
        }
        // Named for the root that was actually compiled. Built from today's
        // texBase this looked for `main.bbl` beside a `bregman-lower-bound.bbl`
        // and threw "this version has no bibliography" -- loud, and false.
        const freshBbl = join(compileDir, `${basename(historicalRoot, '.tex')}.bbl`)
        if (!existsSync(freshBbl)) {
          // What the compile actually produced, since the reader's next
          // question is whether the bibliography is missing or merely
          // named something else. Saying "this version has no
          // bibliography" without looking sent that reader after a lost
          // .bib across a rename that had not lost anything.
          const produced = readdirSync(compileDir).filter(entry => entry.endsWith('.bbl')).sort()
          throw new Error(
            `[ensure] no ${target} for ${ctx.name}@${ctx.version}: a recompile equal outside the ` +
            `preamble comment produced no ${basename(freshBbl)} in ${compileDir} ` +
            `(document root at this revision: ${historicalRoot}; ` +
            `.bbl files it did produce: ${produced.length ? produced.join(', ') : 'none'}), ` +
            `so this version has no bibliography for this target`,
          )
        }
        const cachedSynctex = artifactPath(ctx, `${texBase}.synctex.gz`)
        if (!existsSync(cachedSynctex)) {
          throw new Error(
            `[ensure] ${target} backfill refused for ${ctx.name}@${ctx.version}: ` +
            `cached synctex is absent, so the bibliography line mapping cannot be established`,
          )
        }
        if (synctexPath == null) {
          throw new Error(
            `[ensure] ${target} backfill refused for ${ctx.name}@${ctx.version}: ` +
            `throwaway recompile produced no synctex, so the bibliography line mapping cannot be established`,
          )
        }
        const { synctexInputGeometry } = await import('./synctex-query.mjs')
        const oldGeo = await synctexInputGeometry(cachedSynctex, `${texBase}.bbl`)
        const newGeo = await synctexInputGeometry(synctexPath, `${texBase}.bbl`)
        if (oldGeo == null) {
          throw new Error(
            `[ensure] ${target} backfill refused for ${ctx.name}@${ctx.version}: ` +
            `cached synctex names no ${texBase}.bbl input, so there is no bibliography geometry to cohere with`,
          )
        }
        if (newGeo == null) {
          throw new Error(
            `[ensure] ${target} backfill refused for ${ctx.name}@${ctx.version}: ` +
            `throwaway synctex names no ${texBase}.bbl input, so the bibliography line mapping cannot be established`,
          )
        }
        if (oldGeo.text !== newGeo.text) {
          throw new Error(
            `[ensure] ${target} backfill refused for ${ctx.name}@${ctx.version}: ` +
            `throwaway bibliography geometry differs from cached geometry ` +
            `(${oldGeo.records} vs ${newGeo.records} records); same DVI bytes do not prove same line mapping`,
          )
        }
        copyFileSync(freshBbl, `${dest}.partial`)
        renameSync(`${dest}.partial`, dest)
        console.log(`[ensure] ${target} backfilled for ${ctx.name}@${ctx.version} (DVI-verified)`)
      } finally {
        rmSync(tmpSrc, { recursive: true, force: true })
      }
    },
  },

  // ── <texBase>-page-N.svg ──────────────────────────────────────────────────
  {
    match: /^.+-page-\d+\.svg$/,
    deps: (target) => {
      const { texBase } = decodeTarget(target)
      return [`${texBase}.dvi`]
    },
    build: async (ctx, target) => {
      const { pageNum } = decodeTarget(target)
      await buildSvgPage(ctx, pageNum, target)
    },
  },

  // ── <texBase>-lookup.json ─────────────────────────────────────────────────
  // Declared for its DEPENDENCY, not for a build of its own: naming the
  // synctex here is what makes asking for a lookup pull the whole chain, and
  // `isStale` treats a historical dvi or synctex as stale while its lookup is
  // missing or deficient. So the ordinary repair for an absent lookup is a
  // full recompile, which writes it inline from the document root that
  // revision actually carries.
  //
  // There used to be a second extraction here, described as a backfill for
  // caches predating the inline write. No such cache ever existed -- this
  // recipe and the inline write arrived in the same commit, 02a1fc71f -- and
  // it rebuilt the .tex path from the project's CURRENT mainFile, so across a
  // rename it retried a failed extraction with a worse input than the attempt
  // that had just failed. Measured on `bregman-duality`: of 49 shadow
  // versions, none was in the only state that reached it.
  {
    match: /^.+-lookup\.json$/,
    deps: (target) => {
      const { texBase } = decodeTarget(target)
      return [`${texBase}.synctex.gz`]
    },
    build: async (ctx, target) => {
      // Reached only when the chain above ran and still produced no usable
      // lookup, which the inline extraction now refuses to do quietly.
      throw new Error(
        `[ensure] ${target} is missing for ${ctx.name}${ctx.version ? '@' + ctx.version : ''} after its ` +
        `synctex was built: the lookup is written by the historical compile, from the document root that ` +
        `revision carries, and there is no second way to produce it. Expected it at ` +
        `${artifactPath(ctx, target)}.`,
      )
    },
  },

  // ── <texBase>.pdf ─────────────────────────────────────────────────────────
  // The document as a file the reader can keep. Deliberately NOT derived from
  // <texBase>.dvi: that DVI is compiled with `draft` passed to graphics and
  // graphicx, so every figure in it is a placeholder box which the SVG pipeline
  // fills in afterwards. Converting it would export a paper with blank figures.
  // So this is its own non-draft compile, and it takes no deps — asking for the
  // PDF must not drag a DVI rebuild along with it.
  {
    match: /^.+\.pdf$/,
    deps: () => [],
    build: async (ctx, target) => {
      await buildPdfExport(ctx, target)
    },
  },

  // ── <texBase>-macros.json ─────────────────────────────────────────────────
  {
    match: /^.+-macros\.json$/,
    deps: (target) => {
      const { texBase } = decodeTarget(target)
      return [`${texBase}.dvi`]
    },
    build: async (ctx, target) => {
      await buildMacros(ctx, target)
    },
  },
]

// ─── Build steps ─────────────────────────────────────────────────────────────

/**
 * Live version: trigger a full runBuild. Dynamic import breaks the cycle
 * ensure.mjs → build-runner.mjs → shadow-repo.mjs → ensure.mjs.
 */
let currentBuildRequester = null

export function setCurrentBuildRequester(requester) {
  currentBuildRequester = typeof requester === 'function' ? requester : null
}

async function buildCurrentDvi(ctx) {
  const { emitDocArrived } = await import('./build-runner.mjs')
  if (!currentBuildRequester) throw new Error('source-room daemon build submission is not configured')
  await currentBuildRequester(ctx.name)
  await emitDocArrived?.(ctx.name)
}

/**
 * Where a target's `.tex` actually lives, asked of the build's own record.
 *
 * Both callers below used to GUESS `<texBase>.tex` at the checkout root for a
 * non-primary target, which is wrong for any project whose documents sit in a
 * subdirectory — a second root at `revision/appendix.tex` was looked for at
 * `appendix.tex`, and the target's historical compile could not run at all.
 * The per-target record the build writes carries the real path, so ask it. No
 * default: a texBase that has no build target is a caller bug, and it says so
 * rather than compiling something else or looking in the wrong place.
 *
 * The stored document-root declaration is deliberately not consulted: it is
 * not entry-point authority — the build's per-target record is.
 */
async function targetMainFile(name, texBase) {
  const project = await readProject(name)

  const targets = [
    ...(Array.isArray(project?.targets) ? project.targets : []),
    ...(Array.isArray(project?.otherTexTargets) ? project.otherTexTargets : []),
  ]
  const target = targets.find(t => t?.texBase === texBase && t?.mainFile)
  if (target) return target.mainFile

  throw new Error(
    `no build target named "${texBase}" in ${name} — ` +
    `targets: ${targets.map(t => t?.texBase).filter(Boolean).join(', ') || '(none)'}`,
  )
}

/**
 * Page count from a DVI file's own postamble (TeX DVItype spec): the file
 * ends with 0xDF padding, preceded by id byte 2 and a 4-byte pointer q to
 * the `post` opcode (248), whose fixed fields end in s[2] (max stack depth)
 * and t[2] — the total page count. Every step is validated; a corrupt DVI
 * fails the measurement loudly, never silently.
 */
function dviPageCount(dviPath) {
  const buf = readFileSync(dviPath)
  if (buf.length < 14) throw new Error(`DVI too short to hold a postamble: ${dviPath}`)
  let end = buf.length
  while (end > 0 && buf[end - 1] === 0xDF) end -= 1
  if (buf.length - end < 4) throw new Error(`DVI missing 0xDF trailer padding: ${dviPath}`)
  if (end < 6) throw new Error(`DVI truncated before post pointer: ${dviPath}`)
  const id = buf[end - 1]
  if (id !== 2) throw new Error(`DVI bad id byte ${id} (want 2): ${dviPath}`)
  const q = buf.readUInt32BE(end - 5)
  if (q >= end - 5) throw new Error(`DVI post pointer ${q} outside file: ${dviPath}`)
  if (buf[q] !== 248) throw new Error(`DVI no post opcode at ${q}: ${dviPath}`)
  // post: p[4] num[4] den[4] mag[4] l[4] u[4] s[2] t[2]
  const tOff = q + 1 + 24 + 2
  if (tOff + 2 > buf.length) throw new Error(`DVI postamble truncated: ${dviPath}`)
  const pages = buf.readUInt16BE(tOff)
  if (pages < 1) throw new Error(`DVI reports ${pages} pages: ${dviPath}`)
  return pages
}

/**
 * Historical version: check out source at ctx.version, compile LaTeX,
 * save DVI + synctex.gz to ctx.outDir, extract lookup.json.
 */
async function buildHistoricalDvi(ctx) {
  const { checkoutHistoricalRenderInput, compileHistoricalDvi, historicalMainFile, historicalRepoDir } = await import('./shadow-repo.mjs')

  const texBase = ctx.texBase
  const mainFile = await targetMainFile(ctx.name, texBase)

  console.log(`[ensure] Compiling ${ctx.name}@${ctx.version}...`)
  mkdirSync(ctx.outDir, { recursive: true })

  let origin, readingDir
  const tmpSrc = await checkoutHistoricalRenderInput(ctx.name, ctx.version, selected => { origin = selected })
  try {
    // The root as this revision names it: today's name when it is there, its
    // former name across a rename. See `historicalMainFile`.
    const historicalRoot = await historicalMainFile(ctx.name, ctx.version, mainFile, tmpSrc)
    let blocks = [], requestPath
    if (existsSync(join(tmpSrc, 'checks'))) {
      try {
        const roots = [historicalRoot]
        for (const sibling of (await readProject(ctx.name)).targets || []) {
          if (!sibling.mainFile || sibling.mainFile === mainFile) continue
          try { roots.push(await historicalMainFile(ctx.name, ctx.version, sibling.mainFile, tmpSrc)) }
          catch (error) { if (error.code !== 'HISTORICAL_DOCUMENT_ABSENT') throw error }
        }
        const revision = origin.sourceRevision || origin.revision
        blocks = await collectReadingBlocks(tmpSrc, historicalRoot, roots, async paths =>
          acceptedReadingFiles(await historicalRepoDir(ctx.name, revision), revision, paths, origin.input, origin.repoDir))
        if (blocks.length) {
          readingDir = mkdtempSync(join(tmpdir(), 'tlda-reading-lines-'))
          const file = join(readingDir, 'lines.json')
          writeFileSync(file, JSON.stringify(blocks.map(b => ({
            path: join(tmpSrc, b.file), file: b.file, lines: [b.definitionLine, b.passageLine].filter(Boolean),
          }))))
          requestPath = file
        }
      } catch (error) { console.warn(`[ensure] historical Lean reading unavailable: ${error.message}`) }
    }
    // Directory-aware, loud-on-failure compile (shared with shadow-repo).
    const { dviPath, synctexPath, compileDir, logPath } = await compileHistoricalDvi({ srcDir: tmpSrc, mainFile: historicalRoot })

    // Delete any preserved .bbl BEFORE the new DVI lands (same atomic-pair
    // reasoning as the live publish): a failure or crash between the copies
    // must leave a missing .bbl for the recipe to backfill, never the
    // previous render's bytes next to new geometry. Only a measured ENOENT
    // is ignored; any other delete failure throws and stops this build.
    const staleBbl = artifactPath(ctx, `${texBase}.bbl`)
    try {
      rmSync(staleBbl)
    } catch (e) {
      if (e?.code !== 'ENOENT') {
        throw new Error(`Cannot remove stale ${texBase}.bbl at ${staleBbl} for ${ctx.name}@${ctx.version}: ${e.message}`)
      }
    }
    copyFileSync(dviPath, artifactPath(ctx, `${texBase}.dvi`))

    if (synctexPath) {
      copyFileSync(synctexPath, artifactPath(ctx, `${texBase}.synctex.gz`))
    }

    // Preserve the generated bibliography alongside the DVI: .bbl-only
    // regions compare .bbl bytes with .bbl-line geometry. Bib-less targets
    // produce no .bbl; nothing is written for them.
    const bblSrc = join(compileDir, `${basename(historicalRoot, '.tex')}.bbl`)
    if (existsSync(bblSrc)) {
      // Atomic tmp+rename (same shape as the PDF publish in this module): a failed
      // copy must never leave truncated bytes at the final path.
      const bblDest = artifactPath(ctx, `${texBase}.bbl`)
      copyFileSync(bblSrc, `${bblDest}.partial`)
      renameSync(`${bblDest}.partial`, bblDest)
    }

    // The checked-out root under the name this revision gives it. With
    // today's name across a rename this path does not exist, the guard below
    // is false, and the lookup is skipped WITHOUT a word -- which is the
    // SyncTeX alignment gone and nothing said about it.
    const srcTexFile = join(tmpSrc, historicalRoot)
    const lookupPath = artifactPath(ctx, `${texBase}-lookup.json`)
    let leanReading
    if (synctexPath && existsSync(srcTexFile)) {
      // Loud. This used to warn and continue, which left a version that
      // compiled and rendered and had no line mapping -- the compare column
      // placed against nothing, with the reason in a log nobody reads. The
      // lookup is not an optional extra of a historical build; it is the
      // half that makes the render navigable.
      try {
        const args = [join(SCRIPTS_DIR, 'extract-synctex-lookup.mjs'), srcTexFile, lookupPath]
        if (requestPath) args.push(requestPath)
        await execFileAsync(process.execPath, args, { timeout: 30000 })
        console.log(`[ensure] ${texBase}-lookup.json ready for ${ctx.name}@${ctx.version}`)
      } catch (e) {
        throw new Error(
          `[ensure] could not extract ${texBase}-lookup.json for ${ctx.name}@${ctx.version}: ` +
          `the document root at that revision is ${historicalRoot} (read from ${srcTexFile}), ` +
          `its synctex is ${synctexPath}, and extract-synctex-lookup.mjs reported: ` +
          `${String(e?.stderr || e?.message || e).trim().split('\n').slice(0, 5).join(' / ')}`,
        )
      }
    }

    // The labels this revision compiled, placed the way the live build's
    // source map places them: the aux's \newlabel entries, with the label's
    // region from compute-proof-pairing over this revision's own lookup. A
    // reader asking for a label at this revision reads it here, never from
    // the current build's map.
    let labels = null
    const historicalAux = join(compileDir, basename(historicalRoot, '.tex') + '.aux')
    if (existsSync(historicalAux)) {
      const auxText = readFileSync(historicalAux, 'utf8')
      let regions = {}
      if (existsSync(lookupPath) && existsSync(srcTexFile)) {
        const pairingDir = mkdtempSync(join(tmpdir(), 'tlda-historical-pairing-'))
        try {
          const proofPath = join(pairingDir, 'proof-info.json')
          await execFileAsync(process.execPath, [join(SCRIPTS_DIR, 'compute-proof-pairing.mjs'), srcTexFile, lookupPath, proofPath, historicalAux], { timeout: 120000 })
          regions = JSON.parse(readFileSync(proofPath, 'utf8')).labelRegions || {}
        } catch (error) {
          console.warn(`[ensure] ${ctx.name}@${ctx.version} ${texBase}: label regions unavailable, labels carry pages only: ${String(error?.stderr || error?.message || error).trim().split('\n')[0]}`)
        } finally {
          rmSync(pairingDir, { recursive: true, force: true })
        }
      }
      labels = parseAuxLabels(auxText).map(label => {
        const region = regions[label.label]
        return { ...label, ...(region?.page === label.page ? { yTop: region.yTop, yBottom: region.yBottom } : {}) }
      })
    }

    if (requestPath && synctexPath && existsSync(lookupPath)) {
      try {
        const aux = readFileSync(historicalAux, 'utf8')
        leanReading = historicalReadingIndex({
          project: ctx.name, root: historicalRoot, target: texBase, revision: origin.revision, sourceRevision: origin.sourceRevision || origin.revision, input: origin.input,
        }, blocks, parseAuxLabels(aux), JSON.parse(readFileSync(requestPath, 'utf8')), dviPath)
      } catch (error) { console.warn(`[ensure] historical reading placement unavailable: ${error.message}`) }
    }
    // The compile's own log, as it reported it. Rebuilt by hand from today's
    // texBase this named `main.log` while the compile had written
    // `bregman-lower-bound.log`, so the match below never ran, `pages` stayed
    // null, and the sidecar was written with no count -- a historical version
    // that compiled, rendered and then had no measured layout. The compiler
    // already says where its log is; ask it rather than reconstruct the name.
    let pages = null
    if (logPath && existsSync(logPath)) {
      const raw = readFileSync(logPath, 'utf8')
      const joined = raw.split('\n').reduce((acc, line) => {
        if (acc.length > 0 && acc[acc.length - 1].length === 79) {
          acc[acc.length - 1] += line
        } else {
          acc.push(line)
        }
        return acc
      }, []).join('\n')
      const m = joined.match(/Output written on .+\((\d+) pages?/)
      if (m) pages = parseInt(m[1], 10)
    }
    writeFileSync(
      join(ctx.outDir, 'meta.json'),
      JSON.stringify({ pages, version: ctx.version, compiledAt: Date.now() }),
    )
    // Per-target sidecar: the scalar above is last-writer-wins across
    // targets, so each target also records its own measured count where
    // no other target's build can overwrite it.
    writeFileSync(
      join(ctx.outDir, `${texBase}.meta.json`),
      JSON.stringify({ ...(leanReading && { leanReading }), ...(labels && { labels }), texBase, pages, version: ctx.version, compiledAt: Date.now() }),
    )
    console.log(`[ensure] DVI ready: ${ctx.name}@${ctx.version} (${pages ?? '?'} pages)`)
  } finally {
    if (readingDir) rmSync(readingDir, { recursive: true, force: true })
    rmSync(tmpSrc, { recursive: true, force: true })
  }
}

/** Run dvisvgm for one page → ctx.outDir/<texBase>-page-N.svg. */
async function buildSvgPage(ctx, pageNum, target) {
  if (ctx.coldPageRender) {
    // Cold prefetch can ask for many pages at once. Keep one core free for
    // ordinary visible-page requests, which do not go through this cap.
    return withColdSvgRenderSlot(() => buildSvgPageNow(ctx, pageNum, target))
  }
  return buildSvgPageNow(ctx, pageNum, target)
}

async function buildSvgPageNow(ctx, pageNum, target) {
  const { texBase } = decodeTarget(target)
  const dviFile = artifactPath(ctx, `${texBase}.dvi`)
  const svgFile = artifactPath(ctx, target)
  const tmpSvg = svgFile + '.tmp'
  let reading
  try { reading = await pageReading(ctx, texBase, pageNum) }
  catch (error) { console.warn(`[ensure] page reading unavailable: ${error.message}`) }

  await execAsync(
    `dvisvgm --page=${pageNum} --font-format=woff2 --bbox=papersize --linkmark=none ` +
    `--output="${tmpSvg}" "${dviFile}"`,
    { cwd: ctx.outDir, timeout: 30000 },
  )
  if (!existsSync(tmpSvg)) throw new Error(`dvisvgm did not produce page-${pageNum} for ${ctx.name}/${texBase}`)
  try { stampReadingPage(tmpSvg, reading) }
  catch (error) { console.warn(`[ensure] page reading unavailable: ${error.message}`) }
  renameSync(tmpSvg, svgFile)

  if (ctx.srcDir) {
    try {
      await execAsync(
        `node "${join(SCRIPTS_DIR, 'patch-svg-images.mjs')}" "${ctx.outDir}" "${ctx.srcDir}"`,
        { timeout: 60000 },
      )
    } catch (e) {
      console.warn(`[ensure] image patching failed for ${ctx.name} ${texBase} p${pageNum}: ${e.message.split('\n')[0]}`)
    }
  }
}

/**
 * Compile the document to a PDF the reader can keep → ctx.outDir/<texBase>.pdf.
 *
 * This is a SECOND, independent compile, not a conversion of <texBase>.dvi. The
 * DVI is built with `draft` passed to graphics and graphicx (build-runner's
 * PRETEX, shadow-repo's SHADOW_PRETEX), so its figures are placeholder boxes
 * that the SVG pipeline fills in afterwards — a PDF made from it would have a
 * blank rectangle where every figure belongs. There is no cheaper correct
 * route: a real PDF costs a real compile.
 *
 * `latexmk` rather than a bare `pdflatex` run, so the cross-references settle
 * and bibtex/biber runs when the document cites anything.
 *
 * Nothing is written into the project's source: `-output-directory` sends every
 * aux file to a scratch dir under tmpdir(), the same convention the live build
 * uses per target, and only the finished PDF is copied into outDir. Writing
 * build junk into a linked checkout would publish it back through source sync.
 */
function readBalancedBraceGroup(str, startIdx) {
  if (str[startIdx] !== '{') return null
  let depth = 0
  for (let i = startIdx; i < str.length; i++) {
    if (str[i] === '\\') { i++; continue }
    if (str[i] === '{') depth++
    else if (str[i] === '}') {
      depth--
      if (depth === 0) return { group: str.slice(startIdx, i + 1), end: i + 1 }
    }
  }
  return null
}

/**
 * Normalize 5-tuple hyperref `\newlabel{key}{{ref}{page}{title}{anchor}{unused}}`
 * entries from the DVI build's `PRETEX`-injected `.aux` cache to standard 2-tuple
 * `\newlabel{key}{{ref}{page}}` for PDF export targets that do not load `hyperref`.
 *
 * Why: the live DVI build injects `\RequirePackage{hyperref}` via `PRETEX`, so
 * every cached `.aux` file carries 5-tuple `\newlabel` definitions. In a PDF
 * export where the target does not load `hyperref` and imports a companion
 * `.aux` via `\usepackage{xr}` or `\usepackage{xr-hyper}` (`\externaldocument`),
 * the package reads `\newlabel` lines with `\read` in the preamble (bypassing
 * `\HyperFirstAtBeginDocument`'s `\newlabelxx` fallback) and stores all 5 brace
 * groups in `\r@<label>`. Standard non-hyperref `\ref` then applies
 * `\@firstoftwo`, leaving `{title}{anchor}{}` in the token stream to print
 * directly in the PDF. Targets that DO load `hyperref` keep the 5-tuple
 * companion `.aux` untouched so `\nameref`, `\autoref`, and external anchors
 * survive.
 */
export function stripHyperrefNewlabels(auxText) {
  return String(auxText).split('\n').map(line => {
    const prefixMatch = /^(\s*\\newlabel\*?\s*)/.exec(line)
    if (!prefixMatch) return line
    const keyGroup = readBalancedBraceGroup(line, prefixMatch[0].length)
    if (!keyGroup) return line
    let pos = keyGroup.end
    while (pos < line.length && (line[pos] === ' ' || line[pos] === '\t')) pos++
    const valGroup = readBalancedBraceGroup(line, pos)
    if (!valGroup) return line
    const inner = valGroup.group.slice(1, -1)
    const items = []
    let p = 0
    while (p < inner.length) {
      while (p < inner.length && /\s/.test(inner[p])) p++
      if (p >= inner.length) break
      const g = readBalancedBraceGroup(inner, p)
      if (!g) { items.length = 0; break }
      items.push(g.group)
      p = g.end
    }
    if (items.length <= 2) return line
    const rest = line.slice(valGroup.end)
    return `${prefixMatch[1]}${keyGroup.group}{${items[0]}${items[1]}}${rest}`
  }).join('\n')
}

export async function buildPdfExport(ctx, target) {
  const { texBase } = decodeTarget(target)

  // Live only. A historical version would need its own checkout, and nothing
  // asks for one — say so rather than silently exporting the current source
  // under a version label.
  if (ctx.version) {
    throw new Error(`[ensure] ${texBase}.pdf is only built for the live version, not @${ctx.version}`)
  }
  if (!ctx.srcDir) throw new Error(`[ensure] ${ctx.name} has no source dir to compile a PDF from`)

  const mainFile = await targetMainFile(ctx.name, texBase)
  const texDir = join(ctx.srcDir, dirname(mainFile))
  const buildDir = join(tmpdir(), `tlda-pdf-${ctx.name}-${texBase}-${process.pid}-${Date.now()}`)
  mkdirSync(buildDir, { recursive: true })
  mkdirSync(ctx.outDir, { recursive: true })

  try {
    const cacheDir = join(projectDir(ctx.name), 'build-cache')
    if (existsSync(cacheDir)) {
      for (const file of readdirSync(cacheDir)) {
        if (file.endsWith('.bbl') || file.endsWith('.aux')) {
          copyFileSync(join(cacheDir, file), join(buildDir, file))
        }
      }
    }
    const compileOpts = {
      cwd: texDir,
      timeout: 180000,
      env: {
        ...process.env,
        FLEET_ID: '',
        TEXINPUTS: `${buildDir}:${texDir}:${ctx.srcDir}:`,
        BIBINPUTS: `${texDir}:${ctx.srcDir}:`,
      },
    }
    const commands = pdfExportCommands(texBase, buildDir)
    let execErr = null
    try {
      await execAsync(commands.latexmk, compileOpts)
    } catch (e) { execErr = e }

    // If the compiled target did not load hyperref (its regenerated .aux lacks
    // \hyper@newdestlabel), strip 5-tuple PRETEX hyperref \newlabel entries in
    // any companion .aux files using byte-preserving latin1 and rerun pdflatex
    // once so external references do not print {title}{anchor} into the PDF.
    // Targets that do load hyperref keep the byte-copied 5-tuple companion .aux
    // files intact for \nameref, \autoref, and external anchors.
    const mainAuxPath = join(buildDir, `${texBase}.aux`)
    const mainAuxLatin1 = existsSync(mainAuxPath) ? readFileSync(mainAuxPath, 'latin1') : ''
    const targetLoadsHyperref = mainAuxLatin1.includes('\\hyper@newdestlabel')
    if (!targetLoadsHyperref) {
      let strippedAny = false
      for (const file of readdirSync(buildDir)) {
        if (!file.endsWith('.aux')) continue
        const auxPath = join(buildDir, file)
        const rawLatin1 = readFileSync(auxPath, 'latin1')
        const strippedLatin1 = stripHyperrefNewlabels(rawLatin1)
        if (strippedLatin1 !== rawLatin1) {
          writeFileSync(auxPath, Buffer.from(strippedLatin1, 'latin1'))
          strippedAny = true
        }
      }
      if (strippedAny) {
        const beforePassMainAux = existsSync(mainAuxPath) ? readFileSync(mainAuxPath, 'latin1') : ''
        try {
          await execAsync(commands.pdflatex, compileOpts)
        } catch (e) { execErr = e }
        const afterPassMainAux = existsSync(mainAuxPath) ? readFileSync(mainAuxPath, 'latin1') : ''
        if (afterPassMainAux !== beforePassMainAux) {
          try {
            await execAsync(commands.pdflatex, compileOpts)
          } catch (e) { execErr = e }
        }
      }
    }

    // `-f` keeps latexmk going through errors, so a nonzero exit does not mean
    // no PDF. The artifact is the answer; the log is only how we explain its
    // absence.
    const pdfPath = join(buildDir, `${texBase}.pdf`)
    if (!existsSync(pdfPath)) {
      const logPath = join(buildDir, `${texBase}.log`)
      const detail = existsSync(logPath)
        ? readFileSync(logPath, 'utf8').split('\n').slice(-40).join('\n')
        : (execErr?.message || 'latexmk produced no log and no PDF')
      throw new Error(`PDF compile produced no PDF for ${ctx.name}/${texBase}:\n${detail}`)
    }

    // Rename into place so a reader never downloads a half-written file.
    const dest = artifactPath(ctx, target)
    const tmpDest = `${dest}.partial`
    copyFileSync(pdfPath, tmpDest)
    renameSync(tmpDest, dest)
    writeFileSync(`${dest}.recipe.json`, JSON.stringify({ version: PDF_EXPORT_RECIPE_VERSION }))
    console.log(`[ensure] ${texBase}.pdf ready for ${ctx.name}`)
  } finally {
    // Best-effort: the PDF is already copied out by here, so a scratch dir that
    // will not delete must not turn a good export into a failed one. The worst
    // case is one stale directory under tmpdir().
    try { rmSync(buildDir, { recursive: true, force: true }) } catch { /* scratch dir, already harvested */ }
  }
}

/** Extract macros.json from the preamble (live version only). */
async function buildMacros(ctx, target) {
  if (!ctx.srcDir) return
  const macrosPath = artifactPath(ctx, target)
  try {
    await execAsync(
      `node "${join(SCRIPTS_DIR, 'extract-preamble.js')}" "${ctx.srcDir}" "${macrosPath}"`,
      { timeout: 30000 },
    )
  } catch (e) {
    console.warn(`[ensure] macros build failed for ${ctx.name}: ${e.message.split('\n')[0]}`)
  }
}

// ─── Context factories ────────────────────────────────────────────────────────

/**
 * Build context for the live version of a project's target.
 * texBase identifies which target — single-target projects pass the project's
 * primary texBase; multi-target projects pass each sibling's texBase.
 */
export function currentCtx(name, texBase) {
  if (!texBase) throw new Error('currentCtx requires texBase')
  return {
    name,
    version: null,
    texBase,
    outDir: outputDir(name),
    srcDir: sourceDir(name),
  }
}

/** Build context for a frozen historical snapshot. */
export function historicalCtx(name, hash7, texBase) {
  if (!texBase) throw new Error('historicalCtx requires texBase')
  return {
    name,
    version: hash7,
    texBase,
    outDir: join(projectDir(name), 'history', `shadow-${hash7}`),
    srcDir: null,
  }
}
