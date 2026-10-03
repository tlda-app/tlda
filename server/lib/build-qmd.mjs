/**
 * build-qmd.mjs — build-service helpers for the Quarto renderer.
 *
 * The render itself lives in the shared engine
 * (`incremental-qmd-build.mjs`), which takes explicit inputs and keeps no
 * project store, no credentials and no publication path. This module holds
 * the tlda coupling the engine must not carry: the per-document adapter
 * entry, the live-manifest merge and settle, and re-exports of the engine's
 * helpers the tests import from here.
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { parse as parseYaml } from 'yaml'

import {
  normalizedBookSource,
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
import { writeDocumentManifest } from './document-manifest.mjs'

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
  })
  // Artifacts no document renders (a regenerated handout zip pages link but
  // none inlines): admission implicated this document for them, so their
  // bytes move here, in-instance, before the prune decides the publish set.
  // Deletions sync as removals in-instance; the scope settle carries them
  // live, since the per-file apply only lands bytes that exist.
  const unplaced = qmdUnplacedChangedFiles(srcDir, scopeChangedFiles ?? changedFiles)
  let syncedUnplaced = []
  if (unplaced.length > 0) {
    const bookDir = outDir
    const referenced = qmdFilesReferencedByDocuments(outDir)
    syncUnplacedChangedFiles(outDir, bookDir, unplaced, referenced, addLog, srcDir)
    syncedUnplaced = unplaced
      .map(rel => relative(outDir, join(bookDir, rel)).replace(/\\/g, '/'))
      .filter(rel => rel && !rel.startsWith('..') && existsSync(join(outDir, rel)))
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
    declaredSources: result.declaredSources,
  })
  retainFreezeOutsideRender(outDir, addLog)
  pruneInstanceOutputToPublished(outDir, [...new Set([...result.publishedPaths, ...syncedUnplaced])], addLog)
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

/**
 * The book's declared Part sources, read from the accepted revision the merge
 * carries.
 *
 * The declaration is the only place a Part's rank exists: the page a Part
 * renders is a page, with real identity, title and navigation, and nothing on
 * it says it is a Part. `book.chapters` says it — `part:` names a `.qmd`
 * source file with its member chapters nested beneath it — and it reaches
 * here from the revision, never from the live source dir: the per-document
 * publish is sourceless ("output plus caches, no source, no head advance"),
 * so a copy whose pages were all published that way has an empty `source/`,
 * and one migrated earlier holds a stale copy. Reading either would rank
 * Parts from a file nobody built.
 *
 * The visit keeps only the `part:` values, matching `quartoBookRoots`' rule
 * for what names a source file; that function flattens the same config into
 * its root list. A revision carrying no config is legitimate no-Part. A
 * revision that cannot be read, or a config that cannot be parsed, throws
 * naming the project, the revision and the file — dropping the declaration
 * silently would serve Parts as chapters with nothing anywhere saying why.
 */
async function declaredBookPartSources(name, sourceRevision) {
  const wanted = ['_quarto.yml', '_quarto.yaml', '_quarto_book.yml', '_quarto_book.yaml']
  if (!sourceRevision) {
    throw new Error(`[qmd] ${name}: cannot read the book declaration: the merge carries no accepted source revision (${wanted.join(', ')})`)
  }
  const lifecycle = await sourceLifecycleStore(name)
  // Establish that the revision is readable before asking it for paths:
  // `git cat-file --batch` answers "missing" for a path in a valid revision
  // and for every path in a revision that does not exist, so the file read
  // alone cannot tell "no config" from "no revision". `readRevision` can —
  // it lists the revision's tree and answers null when it cannot be read.
  const revision = await lifecycle.readRevision(sourceRevision)
  if (!revision) {
    throw new Error(`[qmd] ${name}: cannot read the book declaration from revision ${sourceRevision}: the revision is unreadable (${wanted.join(', ')})`)
  }
  const files = await lifecycle.readRevisionFiles(sourceRevision, wanted)
  // A path missing from the map is a failed read: the store records `null`
  // for a path the revision does not carry, so absence always has a key.
  const unread = wanted.filter(fileName => !files.has(fileName))
  if (unread.length > 0) {
    throw new Error(`[qmd] ${name}: cannot read the book declaration from revision ${sourceRevision}: the read returned no answer for ${unread.join(', ')}`)
  }
  for (const fileName of wanted) {
    const bytes = files.get(fileName)
    if (bytes == null) continue
    let config
    try {
      config = parseYaml(bytes.toString('utf8'))
    } catch (error) {
      throw new Error(`[qmd] ${name}: cannot parse the book declaration ${fileName} at revision ${sourceRevision}: ${error?.message || error}`)
    }
    if (!(config?.project?.type === 'tlda' || config?.book)) continue
    const parts = new Set()
    const visit = (value, insidePart) => {
      if (typeof value === 'string') {
        if (insidePart && value.toLowerCase().endsWith('.qmd')) parts.add(normalizedBookSource(value))
      } else if (Array.isArray(value)) {
        value.forEach(entry => visit(entry, insidePart))
      } else if (value && typeof value === 'object') {
        if (value.part) visit(value.part, true)
        if (value.chapters) visit(value.chapters, false)
      }
    }
    visit(config?.book?.chapters, false)
    return parts
  }
  return new Set()
}

// The rank belongs to the declaration, not to the row that happens to be
// merging: stamp every page whose source the declaration names as a Part,
// matched by normalized source identity (the `part:` value is the source file
// itself — never a filename shape). The page's own fields — title, file,
// width, navigation — are untouched, so a Part row is the same page it always
// was, at Part rank. Idempotent, and a book without declared Parts is stamped
// not at all.
function stampDeclaredPartLevels(pages, partSources) {
  if (partSources.size === 0) return
  for (const page of pages) {
    const source = normalizedBookSource(page?.source?.file)
    if (source && partSources.has(source)) page.tocLevel = 'part'
  }
}

// Rewrite every live manifest from one merged page list: the page list
// itself, the ToC the viewer panel reads, the tlda manifest, and the
// document manifest the viewer shell reads. Same entries everywhere, so the
// four cannot describe different documents.
async function writeLiveQmdManifests(name, liveOutput, pages) {
  writeFileSync(join(liveOutput, 'page-info.json'), JSON.stringify(pages, null, 2))
  writeTocJson(liveOutput, pages)
  const existing = readTldaManifest(liveOutput)
  const manifestPath = existing?.path
    ?? (pages.some(page => /^_book\//.test(String(page?.file || ''))) ? join(liveOutput, '_book', 'tlda-manifest.json') : null)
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
  stampDeclaredPartLevels(merged, await declaredBookPartSources(name, sourceRevision))
  await writeLiveQmdManifests(name, liveOutput, merged)
  return { pages: merged.length, merged: entries.length }
}

// Delete one pruned entry's live outputs: its page and _files sidecar.
// Contained to the live output tree — a manifest entry must never delete
// outside it.
function removeLivePageOutputs(liveOutput, page) {
  const rel = String(page?.file || '').replace(/\\/g, '/')
  if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) return
  const targets = [rel]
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
  await writeLiveQmdManifests(name, liveOutput, kept)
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
// forms. Returns whether anything stood.
function removeLivePublishedCopies(liveOutput, rel) {
  if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) return false
  const targets = [`_book/${rel}`, rel]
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

export {
  childFailureDetail,
  describeTreeSize,
  logAttributedQuartoOutput,
  measureTree,
  parseQuartoDocMarker,
  qmdDeckPageInfo,
  qmdDeclaredOutputFilesForSource,
  qmdMissingDeclaredOutputFiles,
  qmdRenderedOutputFilesForSource,
  quartoFailingDocFromOutput,
  stripAnsiForLog,
  writeTocJson,
} from './incremental-qmd-build.mjs'
