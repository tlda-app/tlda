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
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'

import {
  qmdDeclaredOutputFilesForSource,
} from './incremental-qmd-build.mjs'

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
