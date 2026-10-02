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
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { promisify } from 'node:util'

import {
  failedChapterPage,
  normalizedBookSource,
  qmdDeclaredOutputFilesForSource,
  qmdDeckChapterPairs,
  qmdDocumentRootPaths,
  qmdFilesReferencedByDocuments,
  qmdManifest,
  qmdUnplacedChangedFiles,
  quartoBookRoots,
  renderSingleQmdDocument,
  retainFreezeOutsideRender,
  syncUnplacedChangedFiles,
  writeTocJson,
} from './incremental-qmd-build.mjs'
import { getBuildReporter } from './build-runner.mjs'
import { readClientSourceManifest, readProject, sourceDir as getSourceDir, outputDir as getOutputDir, sourceLifecycleStore } from './project-store.mjs'
import { readTldaManifest } from './tlda-manifest.mjs'
import { applyCourseBookRenderSelection, deriveCourseBookSpec } from './course-book-spec.mjs'
import { deriveCourseAppSpec, filterTocToSelected, mergeStaticScheduleLinks, scheduleDeclaredNames, selectMembershipPages } from './course-app-build.mjs'
import { ROOT_REDIRECT } from './course-publication-build.mjs'
import { writeDocumentManifest } from './document-manifest.mjs'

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
/**
 * Restrict an instance workspace to the course's selected membership, in
 * place: the per-document path's equivalent of the old adapter's selected
 * temp source. The instance source is already a per-build copy, so no
 * second temp dir is staged. Generic courses (no publication generator)
 * and bookless workspaces pass through untouched, as do books whose
 * selector selects everything.
 */
export async function applySelectedRenderSource(name, srcDir) {
  if (!coursePublicationGenerator(name)) return false
  if (quartoBookRoots(srcDir).length === 0) return false
  // Awaited either way: the selector is synchronous today and a Promise
  // after its owner's guard repair, with the same output shape.
  applyCourseBookRenderSelection(srcDir, await deriveCourseBookSpec(srcDir))
  return true
}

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
  // Selected workspace before anything reads it: the render, the link, and
  // the declared-sources accounting all see the course's current
  // membership, exactly as the old adapter's selected temp source did.
  await applySelectedRenderSource(name, srcDir)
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
  // Artifacts no document renders (a regenerated handout zip pages link but
  // none inlines): admission implicated this document for them, so their
  // bytes move here, in-instance, before the prune decides the publish set.
  // Deletions sync as removals in-instance; the scope settle carries them
  // live, since the per-file apply only lands bytes that exist.
  const unplaced = qmdUnplacedChangedFiles(srcDir, scopeChangedFiles ?? changedFiles)
  let syncedUnplaced = []
  if (unplaced.length > 0) {
    const bookDir = result.bookDir || outDir
    const referenced = qmdFilesReferencedByDocuments(outDir)
    syncUnplacedChangedFiles(outDir, bookDir, unplaced, referenced, addLog, srcDir)
    syncedUnplaced = unplaced
      .map(rel => relative(outDir, join(bookDir, rel)).replace(/\\/g, '/'))
      .filter(rel => rel && !rel.startsWith('..') && existsSync(join(outDir, rel)))
  }
  // Course projects serve `app/` and `static/` trees: copy this document's
  // bytes there in-instance, beside the native book outputs. File bytes
  // only — the course index, schedule, and links stay assembly work. The
  // collector carries every mirror rel laid down, so the prune keeps
  // exactly what the copy wrote.
  const unitMirrorRels = []
  if (coursePublicationGenerator(name)) {
    publishQmdUnitOutputs({ renderedDir: outDir, outputDir: outDir, root: documentRoot, kind: result.kind, ok: result.ok, collected: unitMirrorRels })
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
  pruneInstanceOutputToPublished(outDir, qmdAdapterPublishedPaths(outDir, documentRoot, result, [...syncedUnplaced, ...unitMirrorRels]), addLog)
  return {
    manifest: result.manifest,
    regenerateBookTocs: true,
    ok: result.ok,
    // A failed chapter with no standing render serves the honest stub the
    // engine just staged; anything else failed keeps serving its last good
    // render, or nothing when nothing was ever published. The worker tells
    // those apart from this flag plus the live tree.
    ...(result.ok ? {} : { buildStatus: 'partial', error: result.error, stubServed: result.kind !== 'deck' && result.keptStanding !== true }),
  }
}

// This completion's scoped publish set: the engine's owned paths, the synced
// unplaced artifacts, and — on course projects — the `app/` and `static/`
// copies `publishQmdUnitOutputs` just laid down, as collected. The declared
// mapping below backstops the collector for the unit pages themselves, so a
// copy the collector missed still publishes; anything subtler waits for the
// authoritative assembly.
function qmdAdapterPublishedPaths(outDir, documentRoot, result, extraRels = []) {
  const paths = [...result.publishedPaths, ...extraRels]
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
 * Ordinary absence proceeds: no marker (a legacy incremental shape), an
 * empty marker, or no live page list yet (first publish). Anything
 * corrupt or unreadable throws loudly instead of bypassing the check —
 * the publish fails rather than overlaying blades it cannot see.
 */
export async function refuseStaleDocumentPublish(name, sourceRevision, instanceProject, liveProject) {
  const markerPath = join(instanceProject, '.tlda-document')
  let document = null
  try {
    document = readFileSync(markerPath, 'utf8').trim()
  } catch (error) {
    if (error?.code !== 'ENOENT') throw new Error(`[qmd] cannot read stale-check marker ${markerPath}: ${error?.message || error}`)
  }
  if (!document) return null
  const livePath = join(liveProject, 'output', 'page-info.json')
  let raw = null
  try {
    raw = readFileSync(livePath, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') throw new Error(`[qmd] cannot read live page list ${livePath}: ${error?.message || error}`)
    return null
  }
  let live = null
  try {
    live = JSON.parse(raw)
  } catch (error) {
    throw new Error(`[qmd] live page list ${livePath} is not JSON: ${error?.message || error}`)
  }
  if (!Array.isArray(live)) throw new Error(`[qmd] live page list ${livePath} is not a page array`)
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

/**
 * The live page list, read for a merge. Absent is a first publish and merges
 * onto empty; corrupt or unreadable throws, same as the stale check — a merge
 * onto bytes it cannot read would bless them.
 */
function readLivePageList(liveOutput) {
  const livePath = join(liveOutput, 'page-info.json')
  let raw = null
  try {
    raw = readFileSync(livePath, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') throw new Error(`[qmd] cannot read live page list ${livePath}: ${error?.message || error}`)
    return []
  }
  let live = null
  try {
    live = JSON.parse(raw)
  } catch (error) {
    throw new Error(`[qmd] live page list ${livePath} is not JSON: ${error?.message || error}`)
  }
  if (!Array.isArray(live)) throw new Error(`[qmd] live page list ${livePath} is not a page array`)
  return live
}

// Declaration order for merged entries: the workspace's declared sources
// carry the book's order, which the live tree alone cannot reconstruct (its
// output holds no _quarto.yml). Entries for undeclared sources keep their
// live-relative order at the end. Stable: sort never reorders equal keys.
function orderPagesByDeclaration(pages, declaredSources) {
  const order = new Map((declaredSources || []).map((source, index) => [normalizedBookSource(source), index]))
  pages.sort((a, b) => {
    const left = order.get(normalizedBookSource(a?.source?.file)) ?? Infinity
    const right = order.get(normalizedBookSource(b?.source?.file)) ?? Infinity
    return left - right
  })
}

// The publication path beneath every coordinate form: `_book/x`, `book/x`
// and `app/book/x` all name the page whose rest is `x`, and a bare render
// (`decks/x.html` beside-source) is already its rest. One rule in both
// directions so the manifests cannot disagree with the byte publish, which
// copies `_book/<page>` to `app/book/<page>` and `static/book/<page>` and
// lays bare renders under `book/` the same way.
function qmdPageRest(file) {
  const rel = String(file || '').replace(/\\/g, '/')
  if (rel.startsWith('app/')) return rel.slice('app/'.length).replace(/^book\//, '')
  if (rel.startsWith('_book/')) return rel.slice('_book/'.length)
  if (rel.startsWith('book/')) return rel.slice('book/'.length)
  return rel
}

const qmdMirrorFile = file => `book/${qmdPageRest(file)}`
const qmdRootFile = file => `app/book/${qmdPageRest(file)}`

// The native tree path for a root-form entry: `_book/<rest>` when the live
// tree holds it there, else the bare `<rest>` a beside-source render wrote.
// Existence decides — the mirror mapping is not invertible by string alone
// (a bare `decks/x.html` and `_book/decks/x.html` share the root form), and
// the tlda manifest must name the file that is actually standing, since the
// engine's seed fallback joins it and refuses a missing page.
function qmdNativeFile(liveOutput, file) {
  const rel = String(file || '').replace(/\\/g, '/')
  if (!rel.startsWith('app/')) return rel
  const rest = qmdPageRest(rel)
  for (const candidate of [`_book/${rest}`, rest]) {
    if (existsSync(join(liveOutput, candidate))) return candidate
  }
  return `_book/${rest}`
}

// Rewrite every live manifest from one merged page list: the page list
// itself, the ToC the viewer panel reads, the tlda manifest the engine's
// seed fallback reads, and the document manifest the viewer shell reads.
// Same entries everywhere, so the four cannot describe different documents.
//
// On publication courses the merged list arrives in root form and the root
// carries the membership in served coordinates: the canvas list names
// `app/book/…`, the halves name `book/…`, and the root ToC is the app ToC —
// the end assembly's contract, which the full-copy canvas fetch and the
// destination bridge injector both read. Native trees keep the full merged
// list untouched.
async function writeLiveQmdManifests(name, liveOutput, pages, declaredSources = []) {
  const course = coursePublicationGenerator(name) != null
  const rootPages = course ? selectMembershipPages(pages, declaredSources) : pages
  writeFileSync(join(liveOutput, 'page-info.json'), JSON.stringify(rootPages, null, 2))
  const rootToc = writeTocJson(liveOutput, rootPages)
  if (course) {
    const mirrorPages = rootPages.map(page => ({ ...page, file: qmdMirrorFile(page.file) }))
    for (const dir of ['app', 'static']) {
      mkdirSync(join(liveOutput, dir), { recursive: true })
      writeFileSync(join(liveOutput, dir, 'page-info.json'), `${JSON.stringify(mirrorPages, null, 2)}\n`)
      writeFileSync(join(liveOutput, dir, 'toc.json'), `${JSON.stringify(rootToc, null, 2)}\n`)
    }
    const landing = join(liveOutput, 'index.html')
    if (!existsSync(landing) || readFileSync(landing, 'utf8') !== ROOT_REDIRECT) {
      writeFileSync(landing, ROOT_REDIRECT)
    }
  }
  const existing = readTldaManifest(liveOutput)
  const manifestPath = existing?.path
    ?? (pages.some(page => /^(app\/book\/|_book\/)/.test(String(page?.file || ''))) ? join(liveOutput, '_book', 'tlda-manifest.json') : null)
  if (manifestPath) {
    const bookDir = dirname(manifestPath)
    const manifestPages = pages
      .filter(page => page.format !== 'slides')
      .map(page => ({
        file: relative(bookDir, join(liveOutput, course ? qmdNativeFile(liveOutput, page.file) : page.file)).replace(/\\/g, '/'),
        title: page.title,
        source: page.source,
      }))
    mkdirSync(bookDir, { recursive: true })
    writeFileSync(manifestPath, `${JSON.stringify({ version: 1, kind: 'tlda', pages: manifestPages }, null, 2)}\n`)
  }
  const project = await readProject(name)
  const renderedFormat = rootPages.length > 0 && rootPages.every(page => page.format === 'slides') ? 'slides' : 'html'
  writeDocumentManifest(liveOutput, qmdManifest(project, rootPages, renderedFormat))
}

/**
 * Merge one chapter completion into the LIVE manifests: the staged report the
 * quarto adapter files per document. Runs server-side under the publication
 * lock, after this completion's bytes applied — so the HTML the merged
 * entries name is already standing. Replaces only this document's entries
 * and stamps them with the built revision, which is what the per-document
 * CAS reads; every other entry passes through byte-identical.
 *
 * Empty entries merge nothing: a failed unit with no usable output (a deck
 * whose slides never materialized) keeps serving its standing page, and
 * deleting the nav entry for bytes that still stand would unlist a readable
 * page. The failure itself reads on the errors surface, not here.
 */
export async function mergeQmdChapterManifest(name, { sourceRevision, document, entries = [], declaredSources = [] } = {}) {
  if (!document) throw new Error(`[qmd] ${name}: chapter manifest merge requires document`)
  // Live, not instance: sinks run in the server, where no path override
  // points the project dirs at a build instance.
  const liveOutput = getOutputDir(name)
  const live = readLivePageList(liveOutput)
  if (entries.length === 0) return { pages: live.length, merged: 0 }
  const key = normalizedBookSource(document)
  const merged = [
    ...live.filter(page => normalizedBookSource(page?.source?.file) !== key),
    ...entries.map(entry => ({ ...entry, sourceRevision })),
  ]
  orderPagesByDeclaration(merged, declaredSources)
  // Course entries merge in root form: fresh renders arrive native and the
  // standing list may predate the coordinate repair, so the whole working
  // list normalizes — matching and ordering key on the source, never the
  // file, so the translation cannot disturb either.
  if (coursePublicationGenerator(name) != null) {
    for (const page of merged) page.file = qmdRootFile(page.file)
  }
  await writeLiveQmdManifests(name, liveOutput, merged, declaredSources)
  return { pages: merged.length, merged: entries.length }
}

// Delete one pruned entry's live outputs: its page and _files sidecar, plus
// the app/static mirrors the unit publish laid down. Contained to the live
// output tree — a manifest entry must never delete outside it.
function removeLivePageOutputs(liveOutput, page) {
  const rel = String(page?.file || '').replace(/\\/g, '/')
  if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) return
  const targets = [rel]
  if (rel.startsWith('_book/')) targets.push(`app/book/${rel.slice('_book/'.length)}`, `static/book/${rel.slice('_book/'.length)}`)
  else if (rel.startsWith('app/book/')) {
    const rest = rel.slice('app/book/'.length)
    targets.push(`_book/${rest}`, `static/book/${rest}`)
  }
  for (const target of targets) {
    const full = join(liveOutput, target)
    if (relative(liveOutput, full).startsWith('..')) continue
    rmSync(full, { force: true })
    if (target.endsWith('.html')) {
      rmSync(join(dirname(full), `${basename(full, '.html')}_files`), { recursive: true, force: true })
    }
  }
}

/**
 * Settle the LIVE manifests for a revision: the staged report the scope row
 * files. Prunes entries (and their live outputs) for sources the revision no
 * longer declares, deletes the live published copies of unplaced files the
 * revision deleted, then rewrites every live manifest from what remains. A
 * first publish settles nothing — absence is empty, not corrupt — and a
 * revision that prunes nothing rewrites nothing.
 */
export async function settleQmdManifests(name, { sourceRevision = null, declaredSources = [], changedFiles = [] } = {}) {
  const liveOutput = getOutputDir(name)
  if (!existsSync(join(liveOutput, 'page-info.json'))) return { pages: 0, pruned: 0 }
  const live = readLivePageList(liveOutput)
  const declared = new Set((declaredSources || []).map(normalizedBookSource))
  const kept = []
  const pruned = []
  for (const page of live) {
    const key = normalizedBookSource(page?.source?.file)
    if (key && !declared.has(key)) pruned.push(page)
    else kept.push(page)
  }
  // Unplaced deletions: changed files the revision no longer carries that no
  // entry pruning covers — assets pages link but none inlines, includes, and
  // anything else the per-file apply cannot delete because it no longer
  // exists. Their published copies leave the live tree with them. Declared
  // sources are exempt: a declared-but-missing root fails its chapter row
  // loudly, and its standing page serves until the fix lands.
  const deletedKeys = []
  if (sourceRevision && Array.isArray(changedFiles) && changedFiles.length > 0) {
    const git = await (await sourceLifecycleStore(name)).gitRepository()
    const present = new Set((await git.readManifest(sourceRevision)).map(entry => normalizedBookSource(entry.path)))
    for (const raw of changedFiles) {
      const key = normalizedBookSource(raw)
      if (!key || present.has(key) || declared.has(key)) continue
      deletedKeys.push(key)
    }
  }
  if (pruned.length === 0 && deletedKeys.length === 0) return { pages: live.length, pruned: 0 }
  await writeLiveQmdManifests(name, liveOutput, kept, declaredSources)
  // Bytes leave after the manifests: the rewrite reads the standing
  // manifest, whose entries validate against standing bytes — deleting
  // first fails the read on the pages just removed, and failing the rewrite
  // after deleting strands entries that name missing bytes.
  for (const page of pruned) removeLivePageOutputs(liveOutput, page)
  let deleted = 0
  for (const key of deletedKeys) {
    if (removeLivePublishedCopies(liveOutput, key)) deleted += 1
  }
  return { pages: kept.length, pruned: pruned.length, deleted }
}

// Delete one unplaced file's live published copies: the book-tree and bare
// forms plus the app/static mirrors. Returns whether anything stood.
function removeLivePublishedCopies(liveOutput, rel) {
  if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) return false
  const targets = [`_book/${rel}`, rel, `app/book/${rel}`, `static/book/${rel}`]
  let removed = false
  for (const target of targets) {
    const full = join(liveOutput, target)
    if (relative(liveOutput, full).startsWith('..')) continue
    if (!existsSync(full)) continue
    rmSync(full, { force: true })
    removed = true
    if (target.endsWith('.html')) {
      rmSync(join(dirname(full), `${basename(full, '.html')}_files`), { recursive: true, force: true })
    }
  }
  return removed
}

// Source files the course index is generated from: the schedule source and
// its generator drive the schedule, and the book declarations decide which
// chapters exist to link. Anything else — a chapter edit most often —
// leaves the index bytes identical, so the hook skips the builder rather
// than reprovisioning it per revision.
const COURSE_INDEX_INPUTS = new Set(['index.qmd', 'bin/generate-index.py', '_quarto.yml', '_quarto.yaml', '_quarto_book.yml'])

// The builder's coverage verdict, matched on its own words: the index-only
// render raises naming the scheduled material absent from the site when a
// linked chapter has no page. Anything else out of the builder is a real
// failure. The match takes the last absolute-path occurrence: the traceback
// echoes the raise source line first (`{target}`, `{ACTIVE_SITE / href}`),
// and only the final exception line carries values. It fails closed: a
// reworded builder surfaces loud instead of skipping quiet.
const BUILDER_ABSENT_MATERIAL = /scheduled material is absent from this build: (.+?) \(expected (\/[^)]+)\)/g

// This build's New York date, `YYYY-MM-DD`: the same cutoff the canonical
// generator computes as schedule_today and returns as `through`. Session
// links flip on this date, so the hook compares it against the date the
// standing index was built for.
function courseIndexToday() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
}

// The nearest indexed ancestor and the nearest refusal past it, through the
// existing per-revision phase records — newest first with an early exit, so
// the common case reads the parent. The marker bounds the input diff; the
// refusal restates without reprovisioning while its gap stands and heals
// the run its pages land. No new state: one flag on the existing build
// phase result, read through the existing lifecycles list.
async function findIndexedMarker(lifecycle, git, name, revision) {
  let lifecycles
  try {
    lifecycles = lifecycle.listRevisionLifecycles(name)
  } catch (error) {
    throw new Error(`[qmd] ${name}: cannot list revision lifecycles for the index hook: ${error?.message || error}`)
  }
  let marker = null
  let refusal = null
  for (const entry of [...lifecycles].reverse()) {
    const flag = entry?.build?.result?.indexed
    if (marker && (entry?.acceptSeq ?? 0) <= (marker.acceptSeq ?? 0)) break
    if (flag !== true && flag !== false) continue
    let ancestor = false
    try {
      ancestor = await git.isAncestor(entry.sourceRevision, revision)
    } catch (error) {
      throw new Error(`[qmd] ${name}: cannot check ancestry for the index hook: ${error?.message || error}`)
    }
    if (!ancestor) continue
    if (flag === true) {
      if (!marker) marker = entry
    } else if (!refusal) {
      refusal = entry
    }
    if (marker && refusal) break
  }
  return { marker, refusal }
}

// Publish one staged asset tree file by file, each through a temp rename:
// the live tree never shows a half-written stylesheet, and everything
// outside these directories — chapter bytes included — is untouched. The
// scoped analog of the release assembly's atomic whole-site swap.
function copyDirAtomic(fromDir, toDir) {
  const stack = ['.']
  while (stack.length > 0) {
    const rel = stack.pop()
    const from = rel === '.' ? fromDir : join(fromDir, rel)
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      const entryRel = rel === '.' ? entry.name : `${rel}/${entry.name}`
      if (entry.isDirectory()) {
        stack.push(entryRel)
        continue
      }
      if (!entry.isFile()) continue
      const dest = join(toDir, entryRel)
      mkdirSync(dirname(dest), { recursive: true })
      const staging = `${dest}.tlda-asset`
      cpSync(join(fromDir, entryRel), staging)
      renameSync(staging, dest)
    }
  }
}

export function linkCourseIndexOutputs(courseDir, liveOutput, membership, revision) {
  const staging = mkdtempSync(join(dirname(liveOutput), '.tlda-index-pages-'))
  const absent = new Set()
  try {
    for (const source of [...membership.documents, ...membership.decks]) {
      for (const output of qmdDeclaredOutputFilesForSource(courseDir, source)) {
        const targets = ['_book', 'static/book', 'app/book'].map(prefix => join(liveOutput, prefix, output))
        const standing = targets.find(path => existsSync(path) && !readFileSync(path, 'utf8').includes('tlda-build-failure'))
        let from = standing
        if (!from) {
          absent.add(`book/${output}`)
          const error = `Selected output is missing at link time: book/${output}\nSource: ${source}\nRevision: ${revision}\nObserved: ${new Date().toISOString()}`
          const page = failedChapterPage(staging, source, error, { sourceDir: courseDir, outputFile: output })
          from = join(staging, page.file)
        }
        for (const target of targets) {
          if (target === from) continue
          if (existsSync(target) && !readFileSync(target, 'utf8').includes('tlda-build-failure')) continue
          mkdirSync(dirname(target), { recursive: true })
          const temporary = `${target}.tlda-index-page`
          cpSync(from, temporary)
          renameSync(temporary, target)
        }
      }
    }
    for (const asset of membership.assets || []) {
      const from = [join(courseDir, asset), ...['_book', 'static/book', 'app/book'].map(prefix => join(liveOutput, prefix, asset))]
        .find(path => existsSync(path))
      if (!from) {
        absent.add(`book/${asset}`)
        continue
      }
      for (const prefix of ['static/book', 'app/book']) {
        const target = join(liveOutput, prefix, asset)
        if (existsSync(target)) continue
        mkdirSync(dirname(target), { recursive: true })
        const temporary = `${target}.tlda-index-asset`
        cpSync(from, temporary)
        renameSync(temporary, target)
      }
    }
    return [...absent]
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

// Run the pinned builder's index-only render: without `--book-dir` the
// builder calls its existing render_site, which writes only the static
// landing index from the schedule. The stage carries one symlink to the
// live book pages — the render checks their existence, never their bytes —
// so the minutes-long provisioning runs outside the publication lock and
// only the atomic swap takes it. Mirrors the release assembly's own
// stage-then-swap; the builder refuses exactly as it does there. The stage
// also stages the template's asset directories exactly as the assembly's
// static step copies them, so the swapped index is styled on arrival.
async function runCourseIndexBuilder(generator, courseDir, liveStatic, swap) {
  const stageDir = mkdtempSync(join(dirname(liveStatic), '.tlda-index-'))
  try {
    symlinkSync(join(liveStatic, 'book'), join(stageDir, 'book'))
    return await withCoursePublicationGenerator(generator, async ({ builder, python }) => {
      try {
        await execFileAsync(python, [builder, '--course-dir', courseDir, '--site-dir', stageDir], {
          cwd: dirname(builder),
          env: { ...process.env, PYTHONPATH: join(dirname(builder), 'python') },
          maxBuffer: 16 * 1024 * 1024,
        })
        for (const assetDir of ['css', 'images']) {
          cpSync(join(dirname(builder), 'site-assets', assetDir), join(stageDir, assetDir), { recursive: true })
        }
      } catch (error) {
        const detail = `${error?.stderr || ''}\n${error?.message || error}`
        const matches = [...detail.matchAll(BUILDER_ABSENT_MATERIAL)]
        const match = matches.at(-1)
        if (match) {
          const expected = String(match[2]).replace(/\\/g, '/')
          const stage = stageDir.replace(/\\/g, '/')
          if (!expected.startsWith(`${stage}/`)) {
            return { refused: false, error: `[qmd] course index builder named an absent file outside its stage: ${match[2]}` }
          }
          return { refused: true, absent: [expected.slice(stage.length + 1)] }
        }
        const stderr = String(error?.stderr || '').trim()
        return { refused: false, error: `[qmd] course index builder failed: ${stderr ? stderr.slice(-2000) : (error?.message || error)}` }
      }
      const stagedIndex = join(stageDir, 'index.html')
      if (!existsSync(stagedIndex)) return { refused: false, error: '[qmd] course index builder produced no index.html' }
      await swap(stageDir)
      return { refused: false, absent: [] }
    })
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }
}

/**
 * Refresh the course publication indexes once a revision's rows complete:
 * the static landing index through the pinned builder's index-only render,
 * and the app book index through the assembly's schedule merge. Runs at the
 * revision aggregate — the one point where every required row has published —
 * as a pre-publish validity gate: a revision whose required index cannot be
 * produced does not advance the head, exactly like any other unpublishable
 * revision, while its chapter bytes stay live as published.
 *
 * The static index regenerates when it is absent, when
 * the index inputs changed since the last indexed revision, when the New
 * York cutoff advanced past the indexed date, or when a prior refusal's
 * pages landed. Missing selected outputs receive visible failure pages before
 * linking; those pages remain missing in the result. Ordinary chapter
 * edits match no trigger and skip silently; the index bytes would be
 * identical. Every other outcome is returned, never thrown, for the caller
 * to record and report visibly; only unreadable hook state throws.
 */
export async function refreshCoursePublicationIndexes(name, revision, { courseDir, liveOutput, head, runExclusive }) {
  const generator = coursePublicationGenerator(name)
  if (!generator) return { attempted: false, indexed: null, reason: 'not-a-course' }
  if (typeof runExclusive !== 'function') throw new Error(`[qmd] ${name}: the index hook requires the publication lock runner`)
  const liveStatic = join(liveOutput, 'static')
  const staticIndex = join(liveStatic, 'index.html')
  const lifecycle = await sourceLifecycleStore(name)
  const git = await lifecycle.gitRepository()
  const { marker, refusal } = await findIndexedMarker(lifecycle, git, name, revision)
  const diffBase = marker?.sourceRevision ?? head ?? null
  let inputsChanged = true
  if (diffBase) {
    let diff
    try {
      diff = await git.diffRevisions(diffBase, revision)
    } catch (error) {
      throw new Error(`[qmd] ${name}: cannot diff ${String(diffBase).slice(0, 12)}..${revision.slice(0, 12)} for the index hook: ${error?.message || error}`)
    }
    const touched = [...(diff?.changed || []), ...(diff?.deleted || [])]
    inputsChanged = touched.some(path => COURSE_INDEX_INPUTS.has(String(path).replace(/\\/g, '/')))
  }
  const refusalAbsent = Array.isArray(refusal?.build?.result?.indexAbsent) ? refusal.build.result.indexAbsent : []
  const refusalHealed = refusalAbsent.length > 0 && refusalAbsent.every(rel => {
    const path = join(liveStatic, rel)
    return existsSync(path) && !readFileSync(path, 'utf8').includes('tlda-build-failure')
  })
  const indexAbsent = !existsSync(staticIndex)
  const nativeIndex = join(liveOutput, '_book', 'index.html')
  // Only selected outputs may gain failure pages; future content stays outside
  // this link pass even when its source exists in the captured course tree.
  const membership = await deriveCourseBookSpec(courseDir)
  const missingOutputs = await runExclusive(() => linkCourseIndexOutputs(courseDir, liveOutput, membership, revision))
  const nativeExpected = ['index.qmd', 'index.md'].some(source => [...membership.documents, ...membership.decks].map(normalizedBookSource).includes(normalizedBookSource(source)))
  const indexedAt = marker?.build?.result?.indexedAt ?? null
  const today = courseIndexToday()
  // Corrected inputs always re-evaluate: a standing refusal records a gap
  // against older inputs, so letting it shadow a schedule fix would wedge
  // the head on a repaired project. A date advance re-evaluates the schedule.
  // An index with no recorded date establishes once, then joins the rest.
  let staticVerdict = 'skip'
  if (indexAbsent) {
    staticVerdict = 'attempt'
  } else if (inputsChanged || refusalHealed) {
    staticVerdict = 'attempt'
  } else if (indexedAt === null || indexedAt !== today) {
    staticVerdict = 'attempt'
  }
  let staticRegenerated = false
  let indexed = null
  let absent = missingOutputs
  let error = null
  if (staticVerdict === 'attempt') {
    console.log(`[qmd] ${name}: regenerating the course index for ${revision.slice(0, 12)}`)
    const outcome = await runCourseIndexBuilder(generator, courseDir, liveStatic, async stagedDir => {
      await runExclusive(() => {
        renameSync(join(stagedDir, 'index.html'), staticIndex)
        for (const assetDir of ['css', 'images']) {
          copyDirAtomic(join(stagedDir, assetDir), join(liveStatic, assetDir))
        }
      })
    })
    if (outcome.refused) {
      absent = [...new Set([...missingOutputs, ...outcome.absent])]
      indexed = false
      error = `[qmd] course index withheld: ${absent.join(', ')} not built yet`
    } else if (outcome.error) {
      indexed = false
      error = outcome.error
    } else {
      staticRegenerated = true
      indexed = true
    }
  }
  // The app book index is a pure function of the native index page and the
  // static schedule: recomputed from the native bytes on every trigger, so
  // re-merges cannot accrete and any order converges. No builder involved —
  // two stats decide, and the merge itself is milliseconds. Reads and writes
  // run under the publication lock; the pre-check outside only avoids it.
  let appMerged = false
  const appIndex = join(liveOutput, 'app', 'book', 'index.html')
  const staticExists = staticRegenerated || existsSync(staticIndex)
  const nativeExists = existsSync(nativeIndex)
  const appExists = existsSync(appIndex)
  const nativeNewer = nativeExists && appExists && statSync(nativeIndex).mtimeMs >= statSync(appIndex).mtimeMs
  // A missing native page the membership expects is itself a trigger: the
  // merge cannot evaluate without its source, and skipping silently would
  // report success with no usable app index.
  if (staticExists && (staticRegenerated || !appExists || nativeNewer || (!nativeExists && nativeExpected))) {
    if (!nativeExists) {
      if (nativeExpected) {
        return { attempted: staticVerdict === 'attempt', indexed: false, absent, staticRegenerated, appMerged, error: error || `[qmd] app index withheld: the index document is a member but its native page stands nowhere` }
      }
      if (appExists) console.log(`[qmd] ${name}: app index merge skipped: no native book index stands`)
    } else {
      let spec
      try {
        // Awaited either way: synchronous today, a Promise after the
        // owner's guard repair — rejection keeps the refusal verdict below.
        spec = await deriveCourseAppSpec(courseDir, staticIndex)
      } catch (specError) {
        return { attempted: staticVerdict === 'attempt', indexed: false, absent, staticRegenerated, appMerged, error: error || `[qmd] app index merge refused: ${specError?.message || specError}` }
      }
      const declared = scheduleDeclaredNames(spec)
      const staticHtml = readFileSync(staticIndex, 'utf8')
      const augmented = await runExclusive(() => {
        if (!existsSync(nativeIndex)) return null
        const merged = mergeStaticScheduleLinks(readFileSync(nativeIndex, 'utf8'), staticHtml, href => declared.has(href))
        const staging = `${appIndex}.tlda-merge`
        mkdirSync(dirname(appIndex), { recursive: true })
        writeFileSync(staging, merged.html)
        renameSync(staging, appIndex)
        return merged.augmented
      })
      if (augmented === null) {
        // Selected from an existing native page that left before the locked
        // merge: the required merge failed, with or without a membership
        // expectation — selection, not derivation, is what obligates it.
        return { attempted: staticVerdict === 'attempt', indexed: false, absent, staticRegenerated, appMerged, error: error || `[qmd] app index withheld: the native book index left mid-merge` }
      } else {
        appMerged = true
        console.log(`[qmd] ${name}: app index merged from the native index (${augmented} schedule link(s))`)
      }
    }
  }
  return { attempted: staticVerdict === 'attempt', indexed, absent, staticRegenerated, appMerged, error, ...(indexed === true ? { indexedAt: today } : {}) }
}

export function publishQmdUnitOutputs({ renderedDir, outputDir, root, kind, ok = true, collected = null }) {
  const declared = qmdDeclaredOutputFilesForSource(renderedDir, root)
  // The book tree wins when both forms stand; the bare form covers renders
  // with no `_book/` at all. Never both: copying the beside-source deck
  // over the book-tree deck would let the intermediate win.
  const bookOutputs = []
  for (const candidate of declared) {
    for (const rel of [`_book/${candidate}`, candidate]) {
      if (existsSync(join(renderedDir, rel))) { bookOutputs.push(rel); break }
    }
  }
  const collect = rel => { if (Array.isArray(collected)) collected.push(rel) }
  const copyOne = (fromRel, toRel) => {
    const from = join(renderedDir, fromRel)
    const to = join(outputDir, toRel)
    if (ok === false && existsSync(to)) return
    mkdirSync(dirname(to), { recursive: true })
    cpSync(from, to)
    collect(toRel)
    const filesDir = join(dirname(from), `${basename(from, '.html')}_files`)
    if (existsSync(filesDir)) {
      const toFiles = join(dirname(toRel), `${basename(toRel, '.html')}_files`).replace(/\\/g, '/')
      cpSync(filesDir, join(outputDir, toFiles), { recursive: true })
      collect(toFiles)
    }
  }
  for (const rel of bookOutputs) {
    const bookRel = rel.startsWith('_book/') ? rel.replace(/^_book\//, 'book/') : `book/${rel}`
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
  copyUnitSharedOutputs({ renderedDir, outputDir, bookOutputs, ok, collect })
  return bookOutputs.length
}

// The shared bytes a unit's mirrored pages need beside them: Quarto's
// runtime tree plus every non-page file the unit's own HTML references
// (course scripts, shared images). Without these the app/static mirrors
// serve unstyled pages with broken images — the mirrors above reference
// them relatively, and no other per-chapter copy carries them.
function copyUnitSharedOutputs({ renderedDir, outputDir, bookOutputs, ok, collect }) {
  for (const fromRel of ['_book/site_libs', 'site_libs']) {
    if (!existsSync(join(renderedDir, fromRel))) continue
    for (const toRel of ['app/book/site_libs', 'static/book/site_libs']) {
      if (ok === false && existsSync(join(outputDir, toRel))) continue
      mkdirSync(join(outputDir, toRel), { recursive: true })
      cpSync(join(renderedDir, fromRel), join(outputDir, toRel), { recursive: true })
      collect(toRel)
    }
    break
  }
  const seen = new Set()
  for (const rel of bookOutputs) {
    if (!rel.endsWith('.html')) continue
    let html = null
    try {
      html = readFileSync(join(renderedDir, rel), 'utf8')
    } catch {
      continue
    }
    for (const [, ref] of html.matchAll(/(?:src|href)\s*=\s*"([^"#?]+)(?:[#?][^"]*)?"/gi)) {
      const clean = ref.trim().replace(/\\/g, '/')
      if (!clean || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#|data:)/i.test(clean)) continue
      // Pages are unit outputs, never shared copies: following a prev/next
      // link into another chapter's page would overlay its newer live bytes
      // with this seed's older ones. _files sidecars already rode with
      // their page above.
      if (/\.(html?|pdf)$/i.test(clean)) continue
      if (clean.split('/').some(segment => segment.endsWith('_files'))) continue
      const targetRel = relative(renderedDir, join(renderedDir, dirname(rel), clean)).replace(/\\/g, '/')
      if (!targetRel || targetRel.startsWith('..')) continue
      if (seen.has(targetRel)) continue
      seen.add(targetRel)
      let isFile = false
      try {
        isFile = lstatSync(join(renderedDir, targetRel)).isFile()
      } catch {
        continue
      }
      if (!isFile) continue
      const bookRel = targetRel.startsWith('_book/') ? targetRel.slice('_book/'.length) : targetRel
      for (const toRel of [`app/book/${bookRel}`, `static/book/${bookRel}`]) {
        if (ok === false && existsSync(join(outputDir, toRel))) continue
        mkdirSync(dirname(join(outputDir, toRel)), { recursive: true })
        cpSync(join(renderedDir, targetRel), join(outputDir, toRel))
        collect(toRel)
      }
    }
  }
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
