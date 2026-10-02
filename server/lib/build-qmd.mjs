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
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { promisify } from 'node:util'

import {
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
import { filterTocToSelected, selectMembershipPages } from './course-app-build.mjs'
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
export function applySelectedRenderSource(name, srcDir) {
  if (!coursePublicationGenerator(name)) return false
  if (quartoBookRoots(srcDir).length === 0) return false
  applyCourseBookRenderSelection(srcDir, deriveCourseBookSpec(srcDir))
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
  applySelectedRenderSource(name, srcDir)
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
    syncUnplacedChangedFiles(outDir, bookDir, unplaced, referenced, addLog)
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

// Rewrite every live manifest from one merged page list: the page list
// itself, the ToC the viewer panel reads, the tlda manifest the engine's
// seed fallback reads, and the document manifest the viewer shell reads.
// Same entries everywhere, so the four cannot describe different documents.
//
// On publication courses the hook also refreshes the derived index
// artifacts by the assembly's own selection rules: the app/static page
// lists and ToCs plus the root landing redirect. Scoped file writes only —
// the builder's HTML index pages refresh at release assembly, never here —
// so current chapter bytes are never overlaid by a seeded tree.
async function writeLiveQmdManifests(name, liveOutput, pages, declaredSources = []) {
  writeFileSync(join(liveOutput, 'page-info.json'), JSON.stringify(pages, null, 2))
  const toc = writeTocJson(liveOutput, pages)
  if (coursePublicationGenerator(name) != null) {
    const mirrorPages = selectMembershipPages(pages, declaredSources)
    const mirrorToc = filterTocToSelected(toc, pages, mirrorPages)
    for (const dir of ['app', 'static']) {
      mkdirSync(join(liveOutput, dir), { recursive: true })
      writeFileSync(join(liveOutput, dir, 'page-info.json'), `${JSON.stringify(mirrorPages, null, 2)}\n`)
      writeFileSync(join(liveOutput, dir, 'toc.json'), `${JSON.stringify(mirrorToc, null, 2)}\n`)
    }
    const landing = join(liveOutput, 'index.html')
    if (!existsSync(landing) || readFileSync(landing, 'utf8') !== ROOT_REDIRECT) {
      writeFileSync(landing, ROOT_REDIRECT)
    }
  }
  const existing = readTldaManifest(liveOutput)
  const manifestPath = existing?.path
    ?? (pages.some(page => String(page?.file || '').startsWith('_book/')) ? join(liveOutput, '_book', 'tlda-manifest.json') : null)
  if (manifestPath) {
    const bookDir = dirname(manifestPath)
    const manifestPages = pages
      .filter(page => page.format !== 'slides')
      .map(page => ({
        file: relative(bookDir, join(liveOutput, page.file)).replace(/\\/g, '/'),
        title: page.title,
        source: page.source,
      }))
    mkdirSync(bookDir, { recursive: true })
    writeFileSync(manifestPath, `${JSON.stringify({ version: 1, kind: 'tlda', pages: manifestPages }, null, 2)}\n`)
  }
  const project = await readProject(name)
  const renderedFormat = pages.length > 0 && pages.every(page => page.format === 'slides') ? 'slides' : 'html'
  writeDocumentManifest(liveOutput, qmdManifest(project, pages, renderedFormat))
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
  for (const page of pruned) removeLivePageOutputs(liveOutput, page)
  // Unplaced deletions: changed files the revision no longer carries that no
  // entry pruning covers — assets pages link but none inlines, includes, and
  // anything else the per-file apply cannot delete because it no longer
  // exists. Their published copies leave the live tree with them. Declared
  // sources are exempt: a declared-but-missing root fails its chapter row
  // loudly, and its standing page serves until the fix lands.
  let deleted = 0
  if (sourceRevision && Array.isArray(changedFiles) && changedFiles.length > 0) {
    const git = await (await sourceLifecycleStore(name)).gitRepository()
    const present = new Set((await git.readManifest(sourceRevision)).map(entry => normalizedBookSource(entry.path)))
    for (const raw of changedFiles) {
      const key = normalizedBookSource(raw)
      if (!key || present.has(key) || declared.has(key)) continue
      if (removeLivePublishedCopies(liveOutput, key)) deleted += 1
    }
  }
  if (pruned.length === 0 && deleted === 0) return { pages: live.length, pruned: 0 }
  await writeLiveQmdManifests(name, liveOutput, kept, declaredSources)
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
