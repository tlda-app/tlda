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
  normalizedBookSource,
  qmdDeclaredOutputFilesForSource,
  qmdDeckChapterPairs,
  qmdDocumentRootPaths,
  qmdManifest,
  quartoBookRoots,
} from './incremental-qmd-build.mjs'
import { buildCoursePublication, seedCoursePublicationRender } from './course-publication-build.mjs'
import { builtFileToAppFile, deriveCourseAppSpec, selectCourseAppPages } from './course-app-build.mjs'
import { deriveCourseBookSpec } from './course-book-spec.mjs'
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

export async function buildQmdDocument(name, addLog = console.log, { changedFiles = [], sourceLinks = null, visibleSources = [], scopeChangedFiles = null, onUnitStart = null, onUnitPublish = null } = {}) {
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

  const publicationGenerator = coursePublicationGenerator(name)
  if (publicationGenerator) {
    const indexFile = project.mainFile || 'index.qmd'
    const spec = deriveCourseAppSpec(srcDir, indexFile)
    const membership = deriveCourseBookSpec(srcDir)
    return withCoursePublicationGenerator(publicationGenerator, async ({ builder, python }) => {
      let result
      // The queue reports each unit below; the roots that failed decide the
      // recorded status. A drained queue with failures is `partial`, never
      // `success` — a build that published stubs over every chapter and
      // reported green is how a downed book stayed invisible on 2026-09-29.
      const failedUnits = []
      try {
        result = await buildCoursePublication({
          courseDir: srcDir,
          indexFile,
          outputDir: outDir,
          appSpec: spec,
          seedRender: renderedDir => seedCoursePublicationRender(outDir, renderedDir),
          render: async (renderedDir, { seeded } = {}) => {
            const rendered = await buildIncrementalQmd({
              sourceDir: srcDir,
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
      return { manifest: qmdManifest(project, pages, 'html'), regenerateBookTocs: true }
    })
  }

  return buildIncrementalQmd({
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
    onUnitComplete: onUnitPublish
      ? async (unit) => onUnitPublish(unit)
      : null,
  })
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
