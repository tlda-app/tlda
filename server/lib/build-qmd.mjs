/**
 * build-qmd.mjs — thin build-service adapter for the Quarto renderer.
 *
 * The render itself lives in the shared incremental engine
 * (`incremental-qmd-build.mjs`), which takes explicit inputs and keeps no
 * project store, no credentials and no publication path. This module is the
 * tlda coupling the engine must not carry: it resolves the project record and
 * the store's source/output directories, derives the document roots and the
 * source scope, records the build-status patch through the reporter, and
 * delegates the render to `buildIncrementalQmd`.
 *
 * Every other export below is a re-export of the engine's helpers, so the
 * existing importers (adapter registry, tests) keep their import path.
 */

import { execFile } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'

import {
  buildIncrementalQmd,
  copySourceTreeOverSeed,
  normalizedBookSource,
  qmdDeclaredOutputFilesForSource,
  qmdDeckChapterPairs,
  qmdDocumentRootPaths,
  qmdManifest,
  quartoBookRoots,
} from './incremental-qmd-build.mjs'
import { buildCoursePublication, seedCoursePublicationRender } from './course-publication-build.mjs'
import { deriveCourseAppSpec } from './course-app-build.mjs'
import { applyCourseBookRenderSelection, deriveCourseBookSpec } from './course-book-spec.mjs'
import { getBuildReporter, recordBuildVersion } from './build-runner.mjs'
import { readProject, sourceDir as getSourceDir, outputDir as getOutputDir, readClientSourceManifest } from './project-store.mjs'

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
 * Thrown out of the publication render closure when a per-unit publish
 * reports superseded: a newer revision published first, so the queue stops
 * and the end assembly never runs. Caught by `buildQmdDocument`, which
 * returns `{ disposition: 'superseded' }` instead — the worker's final
 * publish then meets the same refusal and exits its quiet done. Never a
 * build failure: the winner's records describe the project.
 */
export class QmdBuildSuperseded extends Error {
  constructor() {
    super('a newer revision published first; the render queue stopped')
    this.name = 'QmdBuildSuperseded'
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


/**
 * Whether a completed queue unit is the document the viewer has open:
 * normalized-source membership in the visible hint, the same comparison the
 * engine's ordering tier uses. Membership, not the tier winner — the visible
 * document is usually also in the triggering change set, which outranks the
 * hint for ordering but must not hide the match here.
 */
export function isEarlyPublishUnit(unit, visibleSources) {
  if (!unit || typeof unit.root !== 'string') return false
  const key = normalizedBookSource(unit.root)
  return (visibleSources || []).some(source => normalizedBookSource(source) === key)
}

/**
 * The intermediate page manifest for an early visible publication: this
 * build's fresh entries for completed units merged over the standing
 * manifest, in standing order.
 *
 * Baseline order is kept unconditionally — the served `toc.json` numbers by
 * position and stays the seeded one until end assembly, so a reorder here
 * would send the contents to the wrong document. Fresh entries for sources
 * that have not completed (the engine's placeholders for unrendered units)
 * never merge. `mapFile` translates a fresh entry's built-tree file to its
 * served path: the course root prefixes `app/` onto the `_book/` → `book/`
 * move the end assembly performs, the native tree is the identity.
 *
 * Refuses rather than substitutes: no baseline (a first build has nothing
 * standing to merge with), a completed source with no standing entry (an
 * added page cannot place without shifting positions), a completed source
 * with no fresh entry (refusing to drop the standing page), a changed page
 * count for a completed source (variants cannot splice silently), a
 * non-contiguous or file-less entry (a splice that cannot land in place).
 * Every refusal names the source. The caller falls back to end-assembly
 * publication for the build — loudly, never silently.
 */
export function mergeQmdEarlyPageInfo({ baselinePages, freshPages, completedRoots, mapFile }) {
  if (!Array.isArray(baselinePages)) {
    return { refused: true, reason: 'no standing page manifest to merge over (first build or unseeded output)' }
  }
  const completed = new Set([...(completedRoots || [])].map(normalizedBookSource))
  const freshBySource = new Map()
  for (const page of freshPages || []) {
    const key = normalizedBookSource(page?.source?.file)
    if (!key) continue
    if (!freshBySource.has(key)) freshBySource.set(key, [])
    freshBySource.get(key).push(page)
  }
  const baselineRuns = new Map()
  ;(baselinePages || []).forEach((page, index) => {
    const key = normalizedBookSource(page?.source?.file)
    if (!key) return
    if (!baselineRuns.has(key)) baselineRuns.set(key, { pages: [], indices: [] })
    const run = baselineRuns.get(key)
    run.pages.push(page)
    run.indices.push(index)
  })
  for (const key of completed) {
    const baseline = baselineRuns.get(key)
    if (!baseline) return { refused: true, reason: `completed source ${key} has no standing entry — an added page cannot place without shifting positions` }
    const fresh = freshBySource.get(key) || []
    if (fresh.length === 0) return { refused: true, reason: `completed source ${key} has no fresh entry — refusing to drop the standing page` }
    if (fresh.length !== baseline.pages.length) {
      return { refused: true, reason: `completed source ${key} changed page count (${baseline.pages.length} standing, ${fresh.length} fresh) — refusing to splice variants silently` }
    }
    if (fresh.some(page => typeof page?.file !== 'string' || !page.file)) {
      return { refused: true, reason: `completed source ${key} has a fresh entry with no file — refusing to place it` }
    }
    const [first, last] = [baseline.indices[0], baseline.indices[baseline.indices.length - 1]]
    if (last - first + 1 !== baseline.indices.length) {
      return { refused: true, reason: `completed source ${key} has non-contiguous standing entries — refusing a splice that moves other pages` }
    }
  }
  const map = typeof mapFile === 'function' ? mapFile : (file) => file
  const pages = []
  const placed = new Set()
  for (const page of baselinePages) {
    const key = normalizedBookSource(page?.source?.file)
    if (!key || !completed.has(key)) {
      pages.push(page)
      continue
    }
    if (placed.has(key)) continue
    placed.add(key)
    for (const fresh of freshBySource.get(key)) {
      pages.push({ ...fresh, file: map(fresh.file) })
    }
  }
  return { pages }
}

export async function buildQmdDocument(name, addLog = console.log, { changedFiles = [], sourceLinks = null, visibleSources = [], scopeChangedFiles = null, onUnitStart = null, onUnitPublish = null, sourceRevision = null, acceptSeq = null } = {}) {
  const reporter = getBuildReporter()
  const srcDir = getSourceDir(name)
  const outDir = getOutputDir(name)

  const project = await readProject(name)
  const mainFiles = qmdDocumentRootPaths(project)
  const manifestScopeFiles = (await readClientSourceManifest(name))
    .filter((rel) => existsSync(join(srcDir, rel)))
  // The book's declared membership is the truthful scope when the client
  // manifest is empty: a project whose rows were never populated (or whose
  // submit path bypassed the watcher) still declares its chapters in
  // `_quarto.yml` plus its deck pairs, and those are the files the render
  // actually read. Manifest membership wins when present; the declared tree
  // is the fallback, never a fabrication in the finalizer.
  let sourceScopeFiles = manifestScopeFiles
  if (sourceScopeFiles.length === 0) {
    const declared = new Set([
      ...quartoBookRoots(srcDir),
      ...qmdDeckChapterPairs(srcDir, () => {}).flatMap(({ deck, chapter }) => chapter ? [deck, chapter] : [deck]),
      ...mainFiles,
    ])
    sourceScopeFiles = [...declared].filter((rel) => existsSync(join(srcDir, rel))).sort()
  }

  // Early visible publication: when the viewed unit completes, its fresh page
  // entries merge over this standing manifest and one mid-queue version
  // advances the open viewer; the per-unit publish already carries the bytes.
  // Snapshotted before the engine runs — the native path rewrites the
  // instance manifest after every unit, so a later read would see the
  // engine's placeholders instead of the last complete render.
  const early = { done: false, disabled: false, baselinePages: null, completedRoots: new Set() }
  try {
    const parsed = JSON.parse(readFileSync(join(outDir, 'page-info.json'), 'utf8'))
    if (Array.isArray(parsed)) early.baselinePages = parsed
  } catch {
    early.baselinePages = null
  }
  const maybeEarlyPublish = async ({ unit, freshDir, course }) => {
    // Worker builds only: the mid-queue version stages its sentinel write
    // for the worker's per-unit publish to carry, and only the worker passes
    // both a per-unit publish and the revision it publishes. Anything else —
    // standalone runs, probes, tests — sees exactly today's behavior.
    if (!onUnitPublish || sourceRevision == null || acceptSeq == null) return
    if (early.done || early.disabled) return
    if (!unit || unit.ok !== true || typeof unit.root !== 'string') return
    early.completedRoots.add(normalizedBookSource(unit.root))
    if (!isEarlyPublishUnit(unit, visibleSources)) return
    // The last unit needs no early publication: end assembly versions and
    // publishes the complete tree immediately after it.
    if (typeof unit.index === 'number' && typeof unit.total === 'number' && unit.index >= unit.total - 1) return
    const disable = (reason) => {
      early.disabled = true
      addLog(`[qmd] ${name}: early visible publication refused for this build: ${reason}`)
    }
    let freshPages
    try {
      const parsed = JSON.parse(readFileSync(join(freshDir, 'page-info.json'), 'utf8'))
      if (!Array.isArray(parsed)) return disable('the fresh page manifest is not a page list')
      freshPages = parsed
    } catch (error) {
      return disable(`the fresh page manifest is unreadable (${error.message})`)
    }
    // The course root manifest records app/ paths; the built entries name
    // _book/ paths. Same translation the end assembly applies when it moves
    // the app book and prefixes the root manifest — see moveAppBook and the
    // root page-info write in this file.
    const merged = mergeQmdEarlyPageInfo({
      baselinePages: early.baselinePages,
      freshPages,
      completedRoots: early.completedRoots,
      mapFile: course ? ((file) => `app/${String(file).replace(/^_book\//, 'book/')}`) : ((file) => file),
    })
    if (merged.refused) return disable(merged.reason)
    writeFileSync(join(outDir, 'page-info.json'), `${JSON.stringify(merged.pages, null, 2)}\n`)
    addLog(`[qmd] ${name}: visible unit ${unit.root} published its page manifest early (${merged.pages.length} pages)`)
    // The sentinel advance the open viewer reloads on.
    const recorded = await recordBuildVersion({ name, ctx: { addLog }, sourceRevision, acceptSeq })
    // `unchanged` and `volatile-only` are viewer-convergent — the served
    // version already holds these bytes. `no-scope` recorded nothing, so
    // there is nothing published early; refuse and let end assembly own it.
    if (recorded.committed === false && recorded.status === 'no-scope') {
      return disable('no version was recorded for the early publication')
    }
    unit.earlyPublished = true
    early.done = true
  }

  const publicationGenerator = coursePublicationGenerator(name)
  if (publicationGenerator) {
    const indexFile = project.mainFile || 'index.qmd'
    const membership = await deriveCourseBookSpec(srcDir)
    const spec = membership.index ? membership : deriveCourseAppSpec(srcDir, indexFile)
    return withCoursePublicationGenerator(publicationGenerator, async ({ builder, python }) => {
      let result
      // The queue reports each unit below; the roots that failed decide the
      // recorded status. A drained queue with failures is `partial`, never
      // `success` — a build that published stubs over every chapter and
      // reported green is how a downed book stayed invisible on 2026-09-29.
      const failedUnits = []
      const renderSourceDir = mkdtempSync(join(tmpdir(), 'tlda-course-source-'))
      try {
        copySourceTreeOverSeed(srcDir, renderSourceDir)
        if (quartoBookRoots(srcDir).length) applyCourseBookRenderSelection(renderSourceDir, membership)
        result = await buildCoursePublication({
          courseDir: srcDir,
          indexFile,
          outputDir: outDir,
          appSpec: spec,
          seedRender: renderedDir => seedCoursePublicationRender(outDir, renderedDir),
          render: async (renderedDir, { seeded } = {}) => {
            const rendered = await buildIncrementalQmd({
              sourceDir: renderSourceDir,
              outputDir: renderedDir,
              changedFiles,
              sourceLinks,
              seededPriorOutput: seeded ?? null,
              mainFiles: [...membership.documents, ...membership.decks],
              name,
              log: addLog,
              projectMeta: project,
              sourceScopeFiles,
              onProjectUpdate: null,
              visibleSources,
              scopeChangedFiles,
              onUnitStart,
              onUnitComplete: async (unit) => {
                if (unit && unit.ok === false && typeof unit.root === 'string') failedUnits.push(unit.root)
                publishQmdUnitOutputs({ renderedDir, outputDir: outDir, root: unit.root, kind: unit.kind, ok: unit.ok })
                if (unit) unit.earlyPublished = false
                await maybeEarlyPublish({ unit, freshDir: renderedDir, course: true })
                if (!onUnitPublish) return true
                return onUnitPublish(unit)
              },
            })
            // The queue stopped itself: a newer revision published first.
            // Throw past the end assembly, which must not run for a revision
            // nobody publishes; the catch below returns the disposition.
            if (rendered?.disposition === 'superseded') throw new QmdBuildSuperseded()
            return rendered
          },
        assembleStatic: async ({ renderedDir, outputDir }) => {
          await execFileAsync(python, [
            builder,
            '--course-dir', srcDir,
            '--book-dir', join(renderedDir, '_book'),
            '--site-dir', outputDir,
            ...(sourceRevision !== null ? ['--source-revision', sourceRevision] : []),
          ], {
            cwd: dirname(builder),
            env: { ...process.env, PYTHONPATH: join(dirname(builder), 'python') },
            maxBuffer: 16 * 1024 * 1024,
          })
        },
        })
      } catch (error) {
        if (error instanceof QmdBuildSuperseded) return { disposition: 'superseded' }
        throw error
      } finally {
        rmSync(renderSourceDir, { recursive: true, force: true })
      }
      const pages = result.app.pages.map(page => ({ ...page, file: `app/${page.file}` }))
      writeFileSync(join(outDir, 'page-info.json'), `${JSON.stringify(pages, null, 2)}\n`)
      writeFileSync(join(outDir, 'toc.json'), readFileSync(join(outDir, 'app', 'toc.json')))
      writeFileSync(join(outDir, 'relevant-files.json'), `${JSON.stringify({ generated_at: new Date().toISOString(), files: sourceScopeFiles }, null, 2)}\n`)
      await reporter.updateProject(name, {
        buildStatus: failedUnits.length > 0 ? 'partial' : 'success',
        pages: pages.length,
        renderedFormat: 'html',
        lastBuild: new Date().toISOString(),
      })
      addLog(`[qmd] ${name}: published one course render as static/ and app/ (${membership.documents.length} documents, ${membership.decks.length} decks; static links ${result.links?.linked ?? 0} identical files to app/, keeps ${result.links?.kept ?? 0})`)
      return { manifest: qmdManifest(project, pages, 'html'), regenerateBookTocs: true, earlyPublished: early.done }
    })
  }

  const result = await buildIncrementalQmd({
    sourceDir: srcDir,
    outputDir: outDir,
    changedFiles,
    sourceLinks,
    mainFiles,
    name,
    log: addLog,
    projectMeta: project,
    sourceScopeFiles,
    onProjectUpdate: (patch) => reporter.updateProject(name, patch),
    visibleSources,
    scopeChangedFiles,
    onUnitStart,
    // The engine writes straight into the instance output here, so a unit
    // needs no assembly — publishing is the whole per-unit step, and a
    // superseded queue returns its disposition for the boundary to honor.
    // The wrapper only adds the early visible publication before the publish.
    onUnitComplete: onUnitPublish
      ? async (unit) => {
        if (unit) unit.earlyPublished = false
        await maybeEarlyPublish({ unit, freshDir: outDir, course: false })
        return onUnitPublish(unit)
      }
      : null,
  })
  if (result?.manifest) result.earlyPublished = early.done
  return result
}

export {
  buildIncrementalQmd,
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
