/**
 * build-qmd.mjs — build-service helpers for the Quarto renderer.
 *
 * The render itself lives in the shared engine
 * (`incremental-qmd-build.mjs`), which takes explicit inputs and keeps no
 * project store, no credentials and no publication path. This module holds
 * the tlda coupling the engine must not carry: the pinned course-generator
 * provisioning, the per-unit byte publish, and re-exports of the engine's
 * helpers so the existing importers (adapter registry, tests) keep their
 * import path.
 */

import { execFile } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'

import {
  normalizedBookSource,
  qmdDeclaredOutputFilesForSource,
  qmdDeckChapterPairs,
  qmdDocumentRootPaths,
  quartoBookRoots,
  renderSingleQmdDocument,
  retainFreezeOutsideRender,
} from './incremental-qmd-build.mjs'
import { getBuildReporter } from './build-runner.mjs'
import { readClientSourceManifest, readProject, sourceDir as getSourceDir, outputDir as getOutputDir, sourceLifecycleStore } from './project-store.mjs'

const execFileAsync = promisify(execFile)

export function coursePublicationGenerator(name, raw = process.env.TLDA_COURSE_PUBLICATION_GENERATORS) {
  if (!raw) return null
  let configured
  try {
    configured = JSON.parse(raw)
  } catch {
    throw new Error('TLDA_COURSE_PUBLICATION_GENERATORS must be a JSON object')
  }
  if (!configured || typeof configured !== 'object' || Array.isArray(configured)) {
    throw new Error('TLDA_COURSE_PUBLICATION_GENERATORS must be a JSON object')
  }
  const entry = configured[name]
  if (entry === undefined) return null
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`TLDA_COURSE_PUBLICATION_GENERATORS[${JSON.stringify(name)}] must be an object`)
  }
  if (typeof entry.repository !== 'string' || !/^https:\/\//.test(entry.repository)) {
    throw new Error(`course publication generator for ${name} requires an HTTPS repository`)
  }
  if (typeof entry.revision !== 'string' || !/^[0-9a-f]{40}$/i.test(entry.revision)) {
    throw new Error(`course publication generator for ${name} requires an exact 40-character Git revision`)
  }
  return {
    repository: entry.repository,
    revision: entry.revision.toLowerCase(),
    builder: typeof entry.builder === 'string' && entry.builder ? entry.builder : 'build-site.py',
    requirements: typeof entry.requirements === 'string' && entry.requirements ? entry.requirements : 'requirements.txt',
  }
}

async function withCoursePublicationGenerator(config, run) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-course-publication-generator-'))
  const checkout = join(root, 'checkout')
  const venv = join(root, 'venv')
  try {
    await execFileAsync('git', ['clone', '--quiet', '--no-checkout', config.repository, checkout])
    await execFileAsync('git', ['-C', checkout, 'checkout', '--quiet', '--detach', config.revision])
    const { stdout } = await execFileAsync('git', ['-C', checkout, 'rev-parse', 'HEAD'])
    if (stdout.trim().toLowerCase() !== config.revision) throw new Error('course publication generator checkout did not resolve the configured revision')
    await execFileAsync('python3', ['-m', 'venv', venv])
    await execFileAsync(join(venv, 'bin', 'pip'), ['install', '--quiet', '-r', join(checkout, config.requirements)])
    return await run({
      builder: join(checkout, config.builder),
      python: join(venv, 'bin', 'python3'),
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}


/**
 * Copy one rendered unit's file bytes from the render workspace into the
 * publication tree both surfaces serve from: `_book/<unit>` lands under
 * `app/book/` and `static/book/`, and a deck's beside-source slides (the
 * `*-slides.html` glob the site builder copies to top-level `decks/`)
 * lands under `static/decks/`. Sidecar `_files` directories ride along.
 *
 * File bytes only — manifests, index, schedule and links stay end-assembly
 * work, which rebuilds the whole tree exactly and overwrites everything
 * this copies. That division is what keeps this function from drifting out
 * of agreement with the builder: it replicates two pure copies (the
 * builder's `copytree` of the book dir, the app assembler's copy of the
 * built dir), and anything subtler waits for the authoritative pass.
 *
 * Missing outputs copy nothing and say nothing: a failed deck has no new
 * bytes (its standing render serves).
 *
 * A failed unit's bytes copy only where nothing stands: failing to render a
 * page is not the page ceasing to exist, so a failure stub must never
 * overwrite a previously published good page. The engine normally resolves
 * this upstream — a failed chapter stages its standing page, not a stub —
 * and this is the backstop for the states it cannot see: a standing page
 * the render clobbered past restoring, a tree seeded on one side only.
 * Measured 2026-09-29: a disk-full rebuild published a stub over every
 * chapter and reported success.
 */
/**
 * Build ONE Quarto document: the quarto adapter's entry. Renders the row's
 * document through the shared engine, stages this completion's live manifest
 * merge, and prunes the instance output to exactly the paths the scoped
 * publish carries. The worker publishes sourceless (output plus caches, no
 * source, no head advance); the live manifests merge under the publication
 * lock; the revision aggregates to a full source/head publication once every
 * required document row succeeds.
 *
 * A failed render is not a thrown build: the engine stages a standing page
 * or an honest stub, marks the unit failed, and this returns `partial`, so
 * the last good render keeps serving and the failure reads on the errors
 * surface. Only a render that produces nothing, or a workspace that cannot
 * be linked, throws to the worker's catch.
 */
export async function buildSingleQmdDocument(name, addLog = console.log, {
  documentRoot,
  changedFiles = [],
  scopeChangedFiles = null,
  sourceRevision = null,
  acceptSeq = null,
  figureStamp = null,
} = {}) {
  if (!documentRoot) throw new Error(`[qmd] ${name}: a single-document build requires documentRoot`)
  const reporter = getBuildReporter()
  const srcDir = getSourceDir(name)
  const outDir = getOutputDir(name)
  const project = await readProject(name)
  // The book's declared membership is the truthful scope when the client
  // manifest is empty: a project whose rows were never populated (or whose
  // submit path bypassed the watcher) still declares its chapters in
  // `_quarto.yml` plus its deck pairs, and those are the files the render
  // actually read. Manifest membership wins when present; the declared tree
  // is the fallback, never a fabrication in the finalizer.
  const manifestScopeFiles = (await readClientSourceManifest(name))
    .filter((rel) => existsSync(join(srcDir, rel)))
  let sourceScopeFiles = manifestScopeFiles
  if (sourceScopeFiles.length === 0) {
    const mainFiles = qmdDocumentRootPaths(project)
    const declared = new Set([
      ...quartoBookRoots(srcDir),
      ...qmdDeckChapterPairs(srcDir, () => {}).flatMap(({ deck, chapter }) => chapter ? [deck, chapter] : [deck]),
      ...mainFiles,
    ])
    sourceScopeFiles = [...declared].filter((rel) => existsSync(join(srcDir, rel))).sort()
  }
  const result = await renderSingleQmdDocument({
    sourceDir: srcDir,
    outputDir: outDir,
    documentRoot,
    name,
    log: addLog,
    figureStamp,
    projectMeta: project,
    sourceScopeFiles,
    scopeChangedFiles: scopeChangedFiles ?? changedFiles,
  })
  // Course projects serve `app/` and `static/` trees: copy this document's
  // bytes there in-instance, beside the native book outputs. File bytes
  // only — the course index, schedule, and links stay assembly work.
  if (coursePublicationGenerator(name)) {
    publishQmdUnitOutputs({ renderedDir: outDir, outputDir: outDir, root: documentRoot, kind: result.kind, ok: result.ok })
  }
  // Staged before the finalizer runs, so it applies before the finalizer's
  // project update and reload: reports apply in staged order, and the viewer
  // must reload onto merged manifests.
  await reporter.mergeChapterManifest?.(name, {
    sourceRevision,
    acceptSeq,
    document: documentRoot,
    kind: result.kind,
    entries: result.entries,
    quartoYml: result.quartoYml,
    deckPairs: result.deckPairs,
    declaredSources: result.declaredSources,
  })
  retainFreezeOutsideRender(outDir, addLog)
  pruneInstanceOutputToPublished(outDir, qmdAdapterPublishedPaths(outDir, documentRoot, result), addLog)
  return {
    manifest: result.manifest,
    regenerateBookTocs: true,
    ...(result.ok ? {} : { buildStatus: 'partial' }),
  }
}

// This completion's scoped publish set: the engine's owned paths plus, on
// course projects, the `app/` and `static/` copies `publishQmdUnitOutputs`
// just laid down. Derived from the same declared mapping that function
// copies from — anything subtler waits for the authoritative assembly.
function qmdAdapterPublishedPaths(outDir, documentRoot, result) {
  const paths = [...result.publishedPaths]
  const declared = qmdDeclaredOutputFilesForSource(outDir, documentRoot)
  for (const candidate of declared) {
    for (const root of ['app', 'static']) {
      const rel = `${root}/book/${candidate}`
      if (existsSync(join(outDir, rel))) {
        paths.push(rel)
        // Same sidecar mapping `publishQmdUnitOutputs` copies with: beside
        // the page, which for a nested page is not the book root.
        const nested = join(dirname(rel), `${basename(rel, '.html')}_files`).replace(/\\/g, '/')
        if (existsSync(join(outDir, nested))) paths.push(nested)
      }
    }
  }
  if (result.kind === 'deck') {
    for (const candidate of declared) {
      if (!candidate.endsWith('-slides.html')) continue
      const rel = `static/decks/${basename(candidate)}`
      if (existsSync(join(outDir, rel))) {
        paths.push(rel)
        const nested = join(dirname(rel), `${basename(rel, '.html')}_files`).replace(/\\/g, '/')
        if (existsSync(join(outDir, nested))) paths.push(nested)
      }
    }
  }
  return [...new Set(paths)]
}

// Prune the instance output to exactly the scoped publish set: this
// document's bytes plus the diagnostic riders. Everything else — the seed,
// the copied source, other documents' renders, the in-instance manifests —
// stays out of the overlay, so concurrent chapters cannot clobber each
// other through a stale seed. Directories in the keep set are kept wholly;
// manifests merge on the live tree under the publication lock.
function pruneInstanceOutputToPublished(outDir, keepRels, addLog = () => {}) {
  const keep = new Set(keepRels.map(rel => String(rel).replace(/\\/g, '/')))
  let removed = 0
  const sweep = (dir, rel) => {
    for (const entry of readdirSync(dir)) {
      const entryRel = rel ? `${rel}/${entry}` : entry
      if (keep.has(entryRel)) continue
      const full = join(dir, entry)
      let isDir = false
      try {
        isDir = lstatSync(full).isDirectory()
      } catch {
        continue
      }
      if (isDir) {
        const prefix = `${entryRel}/`
        let hasKeptInside = false
        for (const kept of keep) {
          if (kept.startsWith(prefix)) { hasKeptInside = true; break }
        }
        if (!hasKeptInside) {
          rmSync(full, { recursive: true, force: true })
          removed += 1
          continue
        }
        sweep(full, entryRel)
      } else {
        // build.log and latex.log ride the output like before: the former is
        // written after this returns, the latter never by this format, and
        // both stay when some other step already placed them.
        if (entryRel === 'build.log' || entryRel === 'latex.log') continue
        rmSync(full, { force: true })
        removed += 1
      }
    }
  }
  sweep(outDir, '')
  addLog(`[qmd] pruned the instance output to ${keep.size} published path(s), removed ${removed}`)
}

/**
 * Refuse a chapter publish whose document a newer build already published.
 * Sourceless publishes carry no head advance, so the head CAS cannot refuse
 * them — this per-document ancestry check is the sourceless CAS. The staged
 * revision must descend every live entry revision for its document, or a
 * slow older build would overlay newer bytes. Same-revision republishes
 * (retries) proceed; entries without a stamped revision predate stamping
 * and are therefore older than any staged revision, so they proceed too.
 * Anything unreadable — no marker, no live page list — fails open to
 * proceed: the check refuses only what it can prove stale.
 */
export async function refuseStaleDocumentPublish(name, sourceRevision, instanceProject, liveProject) {
  let document = null
  try {
    document = readFileSync(join(instanceProject, '.tlda-document'), 'utf8').trim()
  } catch {
    return null
  }
  if (!document) return null
  let live = null
  try {
    live = JSON.parse(readFileSync(join(liveProject, 'output', 'page-info.json'), 'utf8'))
  } catch {
    return null
  }
  if (!Array.isArray(live)) return null
  const key = normalizedBookSource(document)
  const git = await (await sourceLifecycleStore(name)).gitRepository()
  for (const page of live) {
    if (normalizedBookSource(page?.source?.file) !== key) continue
    const liveRev = page?.sourceRevision
    if (!liveRev || liveRev === sourceRevision) continue
    if (!(await git.isAncestor(liveRev, sourceRevision))) {
      return {
        reason: `live ${document} is at ${String(liveRev).slice(0, 12)}, which is not an ancestor of ${sourceRevision.slice(0, 12)}; a newer build published first`,
        liveRevision: liveRev,
      }
    }
  }
  return null
}

export function publishQmdUnitOutputs({ renderedDir, outputDir, root, kind, ok = true }) {
  const declared = qmdDeclaredOutputFilesForSource(renderedDir, root)
  const bookOutputs = declared
    .map(candidate => `_book/${candidate}`)
    .filter(rel => existsSync(join(renderedDir, rel)))
  const copyOne = (fromRel, toRel) => {
    const from = join(renderedDir, fromRel)
    const to = join(outputDir, toRel)
    if (ok === false && existsSync(to)) return
    mkdirSync(dirname(to), { recursive: true })
    cpSync(from, to)
    const filesDir = join(dirname(from), `${basename(from, '.html')}_files`)
    if (existsSync(filesDir)) {
      cpSync(filesDir, join(dirname(to), `${basename(to, '.html')}_files`), { recursive: true })
    }
  }
  for (const rel of bookOutputs) {
    const bookRel = rel.replace(/^_book\//, 'book/')
    copyOne(rel, `app/${bookRel}`)
    copyOne(rel, `static/${bookRel}`)
  }
  // The builder copies beside-source `*-slides.html` into top-level `decks/`
  // (see build-site.py); the app side has no equivalent — its deck rows
  // point under `book/decks/`, copied above. Only slides-named decks match,
  // exactly like the builder's glob.
  if (kind === 'deck') {
    for (const candidate of declared) {
      if (!candidate.endsWith('-slides.html')) continue
      if (!existsSync(join(renderedDir, candidate))) continue
      copyOne(candidate, `static/decks/${basename(candidate)}`)
    }
  }
  return bookOutputs.length
}

export {
  setBuildOutputSink,
  getBuildOutputSink,
  streamChildOutput,
  describeChildFailure,
  childFailureDetail,
  stripAnsiForLog,
  parseQuartoDocMarker,
  quartoFailingDocFromOutput,
  logAttributedQuartoOutput,
  measureTree,
  describeTreeSize,
  qmdOutputFileForSource,
  qmdRenderedOutputFileForSource,
  qmdDeclaredOutputFilesForSource,
  qmdRenderedOutputFilesForSource,
  qmdMissingDeclaredOutputFiles,
  qmdDeckPageInfo,
  qmdDocumentRootPaths,
  writeTocJson,
  assembleQuartoBookToc,
  quartoBookRoots,
  resolveQuartoBookPageSources,
  quartoBookToc,
  orderQuartoBookPages,
  qmdIncrementalRenderRoots,
  changedFilesWithSeedFallback,
  clearQmdFreeze,
  qmdDocumentsStaleByDependency,
  publishIncrementalQmdOutput,
  qmdDeckRenderRoots,
  qmdDeckChapterPairs,
  publishDeckIntoBook,
  renderDeckSet,
  qmdLinearRenderRoots,
  publishLinearIntoBook,
  renderLinearSet,
  qmdManifest,
  PERSISTENT_FREEZE_DIR,
  stageFreezeIntoRender,
  retainFreezeOutsideRender,
  retainNativeTldaRender,
  writeSourceScopeFile,
} from './incremental-qmd-build.mjs'
