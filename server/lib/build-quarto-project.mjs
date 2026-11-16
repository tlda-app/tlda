import { parseCell } from '@observablehq/parser'
import { assertNoWalkthrough } from '../../shared/deck-workflow.mjs'
import { execFile } from 'node:child_process'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { deckPageInfo, hasSlidesContainer, parseRevealSlides } from './slides-parser.mjs'
import { assertRootInBuildTree, compileQuartoRoot, runQuartoPreRender } from './build-quarto-root.mjs'
import { cloneTree } from './build-instance.mjs'
import {
  assertCleanHandoutArchive, assertCleanStudentPage, checkCourseMacros, courseBuildsHandouts,
  readHandoutCompanions, stripStudentArtifacts, writeHandoutCompanions,
} from './student-companions.mjs'
import { childFailureDetail, streamChildOutput } from './child-output.mjs'
import { describeArtifactMiss, newBuildId, retainArtifact, retainedArtifact } from './build-artifacts.mjs'
import { scanMarkdownDependencyClosure } from '../../shared/markdown-deps.mjs'
import { createDocumentManifest } from './document-manifest.mjs'
import { readReaderCompanion, READER_COMPANION_FILE } from './reader-companion.mjs'
import { copyReaderInputs } from './reader-inputs.mjs'
import { injectQuartoSourceLines, stampQuartoSourceLines } from './quarto-source-lines.mjs'
import { linkBook } from './book-link.mjs'
import { bookRootsFrom } from '../../shared/quarto-project-config.mjs'
import { qmdDeckRenderRoots, qmdSupplementalRenderRoots } from '../../shared/qmd-deck-roots.mjs'
import { withBookRenderMetadata } from './book-render-metadata.mjs'
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { isMap, isScalar, isSeq, parse as parseYaml, parseDocument } from 'yaml'
import { promisify } from 'node:util'
import { authoredTldaRole } from '../../shared/course-item-role.mjs'

const execFileAsync = promisify(execFile)

/**
 * The quarto adapter's body: compile the selected roots, retain each, link.
 *
 * Three steps in sequence, each owned by its own module, and this is the only
 * place they meet. Skip's model, end to end:
 *
 *   root changed -> compile that root -> retain its artifact
 *                -> relink from retained artifacts -> publish the assembled tree
 *
 * WHAT IT DOES NOT DO, because the thing it replaces did all of it: no queue,
 * no per-document rows, no deck-profile expansion, no chapter manifests, no
 * freeze staged in and out, no dependency graph, no staleness inference, no
 * invalidation of roots it did not compile. Which roots to compile was decided
 * before this is called -- `selectLiveRootsToCompile` intersected the
 * revision's live-root snapshot with its change set -- and this compiles
 * exactly that list.
 *
 * An empty list is an ordinary outcome, not an error: a revision that changed
 * no live root compiles nothing and relinks, so the book still assembles from
 * what is retained. That is *"we just don't rebuild shit because the library
 * has changed"* in the one place it matters.
 */
const MARKABLE_QUARTO_ROOT_RE = /\.(qmd|md)$/i

/**
 * Swap a marked copy of the root into the disposable build tree. Returns the
 * original bytes and marker count, or null when the root marks nothing (the
 * render then proceeds exactly as before). Only markdown-family roots mark;
 * notebooks and other formats pass through untouched.
 */
export function prepareMarkedQuartoRoot(projectDir, root, log = () => {}) {
  if (!MARKABLE_QUARTO_ROOT_RE.test(root)) return null
  let original
  try {
    original = readFileSync(join(projectDir, root), 'utf8')
  } catch (error) {
    log(`[qmd] ${root}: source unreadable, rendering unmarked (${error.message})`)
    return null
  }
  const { text, markers } = injectQuartoSourceLines(original)
  // The files the root includes are marked too, each under its own index, so
  // the editor can follow the reader into them. A chapter that is mostly
  // `{{< include >}}` lines otherwise has no markers in most of its page.
  const files = []
  const ranges = { '': Object.fromEntries(markers.map(marker => [marker.line, marker.endLine])) }
  const included = []
  let count = markers.length
  for (const file of includedQuartoFiles(projectDir, root)) {
    let bytes
    try {
      bytes = readFileSync(join(projectDir, file), 'utf8')
    } catch (error) {
      log(`[qmd] ${root}: included ${file} unreadable, left unmarked (${error.message})`)
      continue
    }
    const marked = injectQuartoSourceLines(bytes, { fileIndex: files.length })
    if (marked.markers.length === 0) continue
    files.push(file)
    ranges[file] = Object.fromEntries(marked.markers.map(marker => [marker.line, marker.endLine]))
    included.push({ file, original: bytes })
    writeFileSync(join(projectDir, file), marked.text)
    count += marked.markers.length
  }
  if (count === 0) return null
  if (markers.length > 0) writeFileSync(join(projectDir, root), text)
  return { original, count, files, included, ranges }
}

const INCLUDE_RE = /^\s*\{\{<\s*include\s+["']?([^"'\s>]+)["']?\s*>\}\}\s*$/

/**
 * The markdown files a root includes, transitively, as project-relative
 * paths. Quarto resolves an include against the including file's directory,
 * or against the project root when the path starts with `/`. A path that
 * leaves the project, or a file already seen, is skipped.
 */
export function includedQuartoFiles(projectDir, root) {
  const base = resolve(projectDir)
  const seen = new Set([relative(base, resolve(base, root))])
  const out = []
  const visit = (file) => {
    let text
    try {
      text = readFileSync(join(base, file), 'utf8')
    } catch {
      return
    }
    for (const line of text.split(/\r?\n/)) {
      const target = INCLUDE_RE.exec(line)?.[1]
      if (!target || !MARKABLE_QUARTO_ROOT_RE.test(target)) continue
      const absolute = target.startsWith('/') ? resolve(base, `.${target}`) : resolve(base, dirname(file), target)
      const rel = relative(base, absolute)
      if (!rel || rel === '..' || rel.startsWith(`..${sep}`)) continue
      const normalized = rel.split(sep).join('/')
      if (seen.has(normalized)) continue
      seen.add(normalized)
      out.push(normalized)
      visit(normalized)
    }
  }
  visit(relative(base, resolve(base, root)).split(sep).join('/'))
  return out
}

/**
 * Restore the original root bytes after the marked render. A failed restore
 * poisons the build tree for the next build, so it throws rather than
 * passing silently.
 */
export function restoreMarkedQuartoRoot(projectDir, root, marked, log = () => {}) {
  if (!marked) return
  writeFileSync(join(projectDir, root), marked.original)
  for (const { file, original } of marked.included || []) writeFileSync(join(projectDir, file), original)
  log(`[qmd] ${root}: restored unmarked source after render${marked.included?.length ? ` (and ${marked.included.length} included file(s))` : ''}`)
}

/**
 * Whether this project is a student hand-in, and therefore renders
 * error-tolerantly. See prepareErrorTolerantQuartoRoot for what that means.
 *
 * Only the classroom submit path names projects this way: every hand-in's
 * content ref is `submission-<assignment>-<student>`, built in
 * `server/routes/classroom.mjs` and read back by exact match in
 * `classroom-store.mjs` (`submissionDocumentOwner`). The prefix is the one
 * render-side signal that survives to the build worker — the project record
 * carries no classroom flag — and matching it is deliberately not "parsing
 * the split": which submission it is stays the store's question.
 */
export function isSubmissionProjectName(name) {
  return String(name ?? '').startsWith('submission-')
}

/**
 * ERROR TOLERANCE FOR SUBMISSION RENDERS.
 *
 * A hand-in is rendered all-or-nothing: knitr's default `error = false` stops
 * at the first failing chunk, quarto exits non-zero, and the page the marking
 * surface wants is never produced. Measured on the real failures, 2026-10-09:
 * one broken chunk blanks the entire page — seven of HW3's eight submissions
 * had no page at all, each dying at a different student-authored defect.
 *
 * `execute: error: true` is the mechanism that makes the page readable: the
 * failing chunk renders its own error in place and the document continues.
 * Measured in quarto 1.9.38: a chunk that fails to parse and a chunk that
 * throws both render an error block, and the following chunks still execute;
 * without it, the same document produces no HTML and exit 1. THE ERROR IS THE
 * POINT — nothing here swallows it: the page shows the broken spot and
 * everything around it, which is exactly what marking needs to see.
 *
 * DELIVERED AS A DIRECTORY-METADATA FILE, NOT AS AN EDIT TO THE ROOT. Quarto
 * merges a `_metadata.yml` standing beside a document into that document's
 * metadata, in project and standalone renders alike (measured both). Writing
 * it into the disposable build instance means the person's bytes are never
 * touched — which also keeps them byte-identical to the submitted revision —
 * and the marked-root pass above is unaffected: it numbers sentinels from the
 * text it reads, and an extra line in the root would shift every number after
 * it.
 *
 * A PRE-EXISTING `_metadata.yml` is MERGED, never replaced: the document's
 * other directory metadata stands, `execute.error` is set on top, and the
 * original bytes are restored afterwards. A file that cannot be read as YAML
 * refuses loudly rather than rendering without tolerance — quarto itself
 * would refuse that file, and rendering on past it would be the silent
 * degradation this feature exists to prevent.
 *
 * SCOPE. Only submission projects take this path (isSubmissionProjectName).
 * An ordinary project's render keeps failing loudly on a content error, which
 * is the signal its authors want and a decision this change does not make.
 */
const TOLERANT_RENDER_METADATA = 'execute:\n  error: true\n'

export function prepareErrorTolerantQuartoRoot(projectDir, root, log = () => {}) {
  const relative = join(dirname(root), '_metadata.yml')
  const path = join(projectDir, relative)
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : null
  let text = TOLERANT_RENDER_METADATA
  if (existing !== null) {
    const doc = parseDocument(existing)
    if (doc.errors.length > 0) {
      throw new Error(
        `[qmd] ${root}: ${relative} beside the root cannot be read as YAML (${doc.errors[0].message}),`
        + ' so a tolerant render cannot be prepared over it.',
      )
    }
    doc.setIn(['execute', 'error'], true)
    text = String(doc)
  }
  writeFileSync(path, text)
  log(`[qmd] ${root}: rendering error-tolerantly (${relative} carries execute.error)`)
  return { path, existing }
}

/**
 * Put the directory metadata back the way the render found it: the original
 * bytes when one was merged over, and nothing at all when this build created
 * it. A failed removal throws — a leftover would leak into whatever reads the
 * instance next, and a swallowed cleanup error is the defect this repository
 * forbids (see materializeBuildInstance for the same rule).
 */
export function restoreErrorTolerantQuartoRoot(tolerant) {
  if (!tolerant) return
  if (tolerant.existing !== null) writeFileSync(tolerant.path, tolerant.existing)
  else rmSync(tolerant.path, { force: true })
}

/**
 * Transfer sentinels from the rendered page onto blocks and strip them.
 * Warns loudly (but never fails the build) when quarto dropped the
 * sentinels, since silent marker loss would silently decouple the editor.
 */
export function stampRenderedQuartoRoot(outputPath, root, injected, log = () => {}, files = [], ranges = {}) {
  const { html, stamped, unstamped } = stampQuartoSourceLines(readFileSync(outputPath, 'utf8'), { files, ranges })
  if (stamped > 0 || unstamped > 0) writeFileSync(outputPath, html)
  if (injected > 0 && stamped === 0) {
    log(`[qmd] ${root}: WARNING: injected ${injected} source-line markers but the render carried none; editor coupling stays decoupled for this page`)
  } else {
    log(`[qmd] ${root}: stamped ${stamped} source lines${unstamped > 0 ? ` (${unstamped} unmatched)` : ''}`)
  }
  return { stamped, unstamped }
}

/**
 * Which of an ordinary project's roots a revision has to compile.
 *
 * Every declared root, unless the change cannot have touched some of them: when
 * every changed file is a Quarto/Markdown document, a root none of them is in the
 * closure of (includes, assets, `source()`) renders exactly as last time, and
 * its retained artifact is linked instead. Measured 2026-10-11: opening a
 * markdown chip from chat adds the .md to the project, and that re-rendered the
 * practice final, R chunks and all, for minutes -- for a file no chapter uses.
 *
 * Deliberately narrow. Any other kind of change (data an R chunk reads, a
 * stylesheet, `_quarto.yml`, an extension) may reach a root the closure walk
 * does not see, so it compiles everything, as before. So does a root with no
 * retained artifact on this branch, and an unknown change set.
 */
const DOCUMENT_RE = /\.(?:md|markdown|qmd|rmd)$/i
export function ordinaryRootsToCompile(declared, projectDir, changedFiles, hasRetained, onRootDecision = null) {
  const normalize = file => String(file).replace(/\\/g, '/').replace(/^\.?\/+/, '')
  const reportRoot = (root, retained, closureChangeIntersection) => {
    if (!onRootDecision) return
    onRootDecision({
      root,
      exists: existsSync(join(projectDir, normalize(root))),
      retained,
      closureChangeIntersection,
    })
  }
  const reportUnscannedRoots = (reason) => {
    if (!onRootDecision) return
    for (const root of declared) {
      reportRoot(root, !!hasRetained(root), { scanned: false, reason })
    }
  }

  if (!Array.isArray(changedFiles)) {
    reportUnscannedRoots('change-set-unavailable')
    return declared
  }
  const changed = changedFiles.map(normalize)
  if (changed.length === 0 || !changed.every(file => DOCUMENT_RE.test(file))) {
    reportUnscannedRoots(changed.length === 0 ? 'empty-change-set' : 'non-document-change')
    return declared
  }
  const changedSet = new Set(changed)
  return declared.filter((root) => {
    const normalizedRoot = normalize(root)
    if (changedSet.has(normalizedRoot)) {
      reportRoot(root, !!hasRetained(root), { scanned: false, reason: 'changed-root' })
      return true
    }
    const retained = !!hasRetained(root)
    if (!retained) {
      reportRoot(root, retained, { scanned: false, reason: 'no-retained-artifact' })
      return true
    }
    const closure = scanMarkdownDependencyClosure(root, projectDir, { includeNavigationLinks: false })
    const intersection = closure.files.filter(file => changedSet.has(file))
    reportRoot(root, retained, { scanned: true, files: intersection })
    return intersection.length > 0
  })
}

// Put `derivedRoot` where `masterRoot` stands in a book's chapter list, or at
// its end when the master is not listed. Walks the same entries
// `bookRootsFrom` reads: chapter strings, and `part` / `chapters` maps.
function substituteBookChapter(document, masterRoot, derivedRoot) {
  const clean = value => String(value).replace(/\\/g, '/').replace(/^\.?\/+/, '')
  let replaced = false
  const visit = node => {
    if (isSeq(node)) {
      for (const item of node.items) {
        if (isScalar(item) && clean(item.value) === masterRoot) { item.value = derivedRoot; replaced = true }
        else visit(item)
      }
    } else if (isMap(node)) visit(node.get('chapters', true))
  }
  const chapters = document.getIn(['book', 'chapters'], true)
  visit(chapters)
  if (!replaced && isSeq(chapters)) chapters.add(document.createNode(derivedRoot))
}

function readEditableQuartoConfigDocument(projectDir) {
  let fallback = null
  for (const name of QUARTO_CONFIG_NAMES) {
    const configPath = join(projectDir, name)
    if (!existsSync(configPath)) continue
    const original = readFileSync(configPath, 'utf8')
    const document = parseDocument(original)
    if (document.errors.length) {
      throw new Error(`${configPath}: ${document.errors.map(error => error.message).join('; ')}`)
    }
    const parsed = document.toJSON()
    if (isEligibleQuartoConfig(parsed)) return { configPath, original, document }
    if (fallback === null && parsed && typeof parsed === 'object') {
      fallback = { configPath, original, document }
    }
  }
  return fallback
}

export async function withProjectPreRenderDisabled(projectDir, render, derivedRoot = null, masterRoot = null) {
  const found = readEditableQuartoConfigDocument(projectDir)
  if (!found) return render()
  const { configPath, original, document } = found
  if (!derivedRoot && !document.hasIn(['project', 'pre-render'])) return render()
  document.setIn(['project', 'pre-render'], [])
  // Quarto treats a file outside project.render as a standalone document,
  // losing the project's extensions, filters and format settings. A generated
  // handout belongs to the same project as its master for this render only.
  if (derivedRoot) document.setIn(['project', 'render'], [derivedRoot])
  // A book resolves its format's extensions (live-html's `live`) only for a
  // file in its chapter list, and `project.render` alone does not make one.
  // The generated handout takes its master's place there for this render, so
  // it keeps the master's position and numbering. The handout is not in the
  // revision's own chapter list, which the app reads as members.
  if (derivedRoot && masterRoot && document.hasIn(['book', 'chapters'])) substituteBookChapter(document, masterRoot, derivedRoot)
  writeFileSync(configPath, document.toString())
  try {
    return await render()
  } finally {
    writeFileSync(configPath, original)
  }
}

const CLASSROOM_HANDOUT_PRE_RENDER_RE = /(?:^|\s|["'=/\\])bin\/(?:build-handouts|make-handout)\.py(?:\s|["']|$)/
const GENERATE_SHARED_CODE_PRE_RENDER_RE = /(?:^|\s|["'=/\\])bin\/generate-shared-code\.py(?:\s|["']|$)/
const CHECK_MACROS_PRE_RENDER_RE = /(?:^|\s|["'=/\\])bin\/check-macros-defined\.mjs(?:\s|["']|$)/
const GENERATE_INDEX_PRE_RENDER_RE = /(?:^|\s|["'=/\\])bin\/generate-index\.py(?:\s|["']|$)/

export function filterAuthoringPreRenderEntries(entries, root) {
  const normalizedRoot = String(root || '').replace(/\\/g, '/').replace(/^\.?\/+/, '')
  return [entries ?? []].flat().filter(Boolean).filter((entry) => {
    const text = String(entry)
    if (CLASSROOM_HANDOUT_PRE_RENDER_RE.test(text)) return false
    if (GENERATE_SHARED_CODE_PRE_RENDER_RE.test(text)) return false
    if (CHECK_MACROS_PRE_RENDER_RE.test(text) && /(?:^|\s)--book(?:\s|$)/.test(text)) return false
    if (normalizedRoot !== 'index.qmd' && GENERATE_INDEX_PRE_RENDER_RE.test(text)) return false
    return true
  })
}

export async function withFilteredProjectPreRender(projectDir, root, render) {
  const found = readEditableQuartoConfigDocument(projectDir)
  if (!found || !found.document.hasIn(['project', 'pre-render'])) return render()
  const { configPath, original, document } = found
  const current = [document.toJSON()?.project?.['pre-render'] ?? []].flat().filter(Boolean)
  const filtered = filterAuthoringPreRenderEntries(current, root)
  if (filtered.length === current.length) return render()
  document.setIn(['project', 'pre-render'], filtered)
  writeFileSync(configPath, document.toString())
  try {
    return await render()
  } finally {
    writeFileSync(configPath, original)
  }
}

export async function buildQuartoProject(name, log = console.log, {
  projectDir,
  outputDir,
  changedFiles = null,
  liveRootsToCompile = null,
  liveRoots = null,
  declaredRoots = null,
  ordinaryRoots = null,
  branch = 'main',
  sourceRevision = null,
  libraryRevision = null,
  storeRoot = null,
  project = null,
  readBookRenderMetadata = null,
} = {}) {
  if (!projectDir || !outputDir) throw new Error(`[qmd] ${name}: a build requires projectDir and outputDir`)
  if (!sourceRevision) throw new Error(`[qmd] ${name}: a build requires its source revision, which the artifact records`)
  // Required, not defaulted: the manifest describes this project's format axes,
  // and inventing them would describe a different document from the one built.
  if (!project) throw new Error(`[qmd] ${name}: a build requires the project record, which carries the manifest's format axes`)

  // `null` -- a project that does not select among roots -- builds every root it
  // declares, which for a single-root talk or worksheet is its one root and is
  // exactly the ordinary path. `[]` is a live-root project where nothing live
  // changed: it compiles nothing and relinks, which is the whole point of the
  // model. Treating those two as the same thing is what made an ordinary qmd
  // project compile nothing and call it a success.
  // THE DECLARED ROOTS, UNIFORMLY. A build renders what its project declares, and nothing
  // about the tree it was given decides that.
  //
  // This asked whether the build tree's `_quarto.yml` declared a book and, if so, took roots
  // from `book.chapters` instead of the project record — "a book's contents come from its own
  // config and NEVER from the project record". That held while a project whose tree contained
  // a book config WAS the book.
  //
  // Under a worktree per manifest item it is wrong for every item: each item's tree carries
  // the same `_quarto.yml`, because a chapter cannot render without it, so every item read as
  // the whole book. Measured — `chapter-standard-deviation` rendered the book under its own
  // project name.
  //
  // `ordinaryRoots` is the project record's roots, which the worker already supplies from
  // `declaredRootOf`. So this is a deletion, and what remains is the rule every other format
  // already follows.
  // THE DECLARED SET, AND WHERE THE REVISION SPEAKS IT IS THE SNAPSHOT. A
  // revision carrying `tlda.liveRoots` declares its roots in its own bytes.
  // That complete list is what this build LINKS -- every declared root, from
  // its retained artifact -- while `liveRootsToCompile` above is only what it
  // COMPILES (the changed subset). Linking from the compile subset dropped
  // every unchanged root: a built, retained solutions page went unlinked and
  // unserved for exactly this (HW5, 2026-10-09: "1 retained root(s) not
  // declared here" while the render phase had compiled and retained both).
  // Absent a snapshot nothing changes: the passed declared/ordinary roots
  // stand exactly as before, which is the legacy contract.
  const declared = liveRoots !== null ? liveRoots : (declaredRoots || (ordinaryRoots || []))
  const readerRoots = declared.filter(root => wantsReaderCompanion(projectDir, root))
  if (readerRoots.length && declared.length !== 1) {
    throw new Error(`[qmd] ${name}: a reader companion requires exactly one declared deck root`)
  }
  // A ROOT WHOSE COMPILED BYTES ARE GONE HAS NO RETAINED BUILD, so it compiles
  // — which is already what `ordinaryRootsToCompile` does with a `false` here
  // (its `no-retained-artifact` branch). Reading the store with `readArtifact`
  // raised instead, and the raise was not confined to the root that lost its
  // bytes: this predicate runs for EVERY declared root, so one missing cache
  // entry stopped the build of every other chapter in the project. Measured on
  // a temp store: chapter A's bytes removed, and deciding what to compile for
  // an unrelated edit to chapter B threw chapter A's error.
  const cacheMisses = []
  const toCompile = liveRootsToCompile !== null
    ? liveRootsToCompile
    : ordinaryRootsToCompile(declared, projectDir, changedFiles, root => !!retainedArtifact(name, root, branch, {
      storeRoot,
      onMiss: (miss) => {
        cacheMisses.push(miss)
        log(`[qmd] ${name}: ${describeArtifactMiss(miss)}; recompiling this root`)
      },
    }))
  if (liveRootsToCompile === null && toCompile.length < declared.length) {
    log(`[qmd] ${name}: ${declared.length - toCompile.length} of ${declared.length} root(s) untouched by this change (${(changedFiles || []).join(', ')}); linking their retained build`)
  }
  // Said once, in the build's own log, because a build that quietly refills a
  // cache reads afterwards as a build that rendered more than it needed to.
  if (cacheMisses.length > 0) {
    log(`[qmd] ${name}: ${cacheMisses.length} root(s) recompiling because their compiled output is gone: ${
      cacheMisses.map(miss => `${miss.root} (${miss.cause}, build ${miss.buildId})`).join('; ')}`)
  }
  // An ordinary project that declares no root has nothing this adapter could
  // build, and saying so is the point: resolving to an empty list and returning
  // `ok: true` is how a build reports success for work it never did.
  if (liveRootsToCompile === null && declared.length === 0) {
    throw new Error(
      `[qmd] ${name}: no document root to build. The project declares no document root, so there`
      + ' is nothing to render.',
    )
  }

  // Quarto indexes the whole native book even for a one-root render. Absent
  // independently linked siblings supply metadata only, from exact accepted
  // revisions read by the server; they never enter the compile or declared set.
  const protectedRoots = [...new Set([...declared, ...toCompile])]
  const deckRoots = qmdDeckRenderRoots(projectDir, log)
  const supplementalRoots = qmdSupplementalRenderRoots(projectDir)
  const quartoConfig = readQuartoConfig(projectDir)
  // Generate WebR shared code once upfront before any root renders or
  // `copyReaderInputs` snapshots the build tree (decks also support
  // `deckRSession` / slide R console / `{webr}`). `withFilteredProjectPreRender`
  // removes the duplicate `bin/generate-shared-code.py` invocation from
  // `project.pre-render` alongside course-wide / Classroom hooks while leaving
  // any user-defined `project.pre-render` entries intact.
  if (toCompile.length > 0 || readerRoots.length > 0) {
    await generateSharedCode(projectDir, name, log)
  }
  const profileRoots = [...deckRoots, ...supplementalRoots]
  const nativeBookRender = ['book', 'tlda'].includes(quartoConfig?.project?.type)
    && toCompile.some(root => !profileRoots.includes(root))
  const missingMembers = nativeBookRender ? declaredRootsOfRevision(projectDir)
    .filter(root => !protectedRoots.includes(root) && !existsSync(join(projectDir, root))) : []
  if (missingMembers.length && !readBookRenderMetadata) {
    throw new Error(`[qmd] ${name}: native book metadata reader unavailable for absent member(s): ${missingMembers.join(', ')}`)
  }
  const bookMetadata = missingMembers.length ? await readBookRenderMetadata(missingMembers) : []
  if (bookMetadata.length !== missingMembers.length || missingMembers.some(path => !bookMetadata.some(input => input.path === path))) {
    throw new Error(`[qmd] ${name}: native book metadata response does not match the absent members`)
  }
  const referencedSources = bookMetadata.map(({ project, path, sourceRevision }) => ({ project, path, sourceRevision }))
  for (const input of referencedSources) log(`[qmd] native book metadata: ${input.project} ${input.path} at ${input.sourceRevision}`)
  const renderRoot = options => withBookRenderMetadata(options.projectDir, [...protectedRoots, options.root],
    profileRoots.includes(options.root) ? [] : bookMetadata, () => compileQuartoRoot(options))

  const compiled = []
  const rootFailures = []
  // A submission renders error-tolerantly — one broken chunk must not blank
  // the whole page. See prepareErrorTolerantQuartoRoot for the mechanism and
  // why it is scoped to submissions.
  const errorTolerant = isSubmissionProjectName(name)
  for (const root of toCompile) {
    let readerSource = null
    let handoutTree = null
    let sourceRestored = true
    try {
      if (readerRoots.includes(root)) {
        readerSource = mkdtempSync(join(tmpdir(), 'tlda-reader-'))
        // Snapshot the approved build inputs before the primary render can
        // create or move any format-specific outputs. Shared generated inputs
        // have already been produced above; caches and output trees are omitted.
        copyReaderInputs(projectDir, readerSource)
      }
      // A homework master builds its student page here too: the classroom
      // preview serves what testing builds and never builds, so a testing
      // artifact without the student page leaves nothing to preview before
      // posting. The master renders as `<stem>-solutions.html` so
      // `inferVariant` marks it `variant: 'solutions'` and student withholding
      // stands.
      const isHomeworkMaster = /^homework\/[^/]+\.qmd$/i.test(root)
        && !/\.(?:handout|solutions)\.qmd$/i.test(root)
      const stem = root.replace(/\.qmd$/i, '')
      const preRendered = isHomeworkMaster && !supplementalRoots.includes(root)
      // Before marking, on the source as written: the macro check reads it,
      // and the student download is built from it. The pre-render below runs
      // again on the marked master for the handout page, which needs the
      // markers; its download would carry them, so this one is kept instead.
      await checkCourseMacros(projectDir, root)
      let companions = []
      if (preRendered) {
        assertRootInBuildTree(projectDir, root)
        await runQuartoPreRender({ projectDir, root, config: readQuartoConfig(projectDir), name, log })
        companions = readHandoutCompanions(projectDir, root)
      }
      sourceRestored = false
      const tolerant = errorTolerant ? prepareErrorTolerantQuartoRoot(projectDir, root, log) : null
      const marked = prepareMarkedQuartoRoot(projectDir, root, log)
      let results
      try {
        const runMasterRender = () => renderRoot({
          projectDir, root, name, log,
          ...(isHomeworkMaster ? {
            outputFile: `${basename(stem)}-solutions.html`,
            withholdSolutions: false,
          } : {}),
        })
        if (!isHomeworkMaster) {
          results = [supplementalRoots.includes(root)
            ? await withProjectPreRenderDisabled(projectDir, runMasterRender)
            : await withFilteredProjectPreRender(projectDir, root, runMasterRender)]
        } else {
          // The handout is generated from the master by the project's
          // pre-render, from the MARKED master, so it carries the same
          // source-line markers. Run that once here, then render master and
          // handout at the same time in two trees: each is a full knitr run,
          // and one after the other doubled every homework build. The handout's
          // tree is an APFS clone of this one taken before either render
          // writes, so neither render sees the other's intermediates, and its
          // pages are staged from where it rendered them.
          const handoutRoot = `${stem}.handout.qmd`
          assertRootInBuildTree(projectDir, root)
          if (preRendered) {
            await runQuartoPreRender({ projectDir, root, config: readQuartoConfig(projectDir), name, log })
          }
          if (!existsSync(join(projectDir, handoutRoot))) {
            throw new Error(`[qmd] ${root}: pre-render did not generate ${handoutRoot}`)
          }
          handoutTree = mkdtempSync(join(tmpdir(), 'tlda-handout-'))
          const handoutDir = join(handoutTree, 'tree')
          await cloneTree(projectDir, handoutDir)
          // Settled together: a failure in one must not restore the marked
          // root or remove the handout tree while the other still renders.
          const settled = await Promise.allSettled([
            withProjectPreRenderDisabled(projectDir, runMasterRender),
            withProjectPreRenderDisabled(handoutDir, () =>
              renderRoot({ projectDir: handoutDir, root: handoutRoot, name, log }), handoutRoot, root),
          ])
          const failed = settled.find(outcome => outcome.status === 'rejected')
          if (failed) throw failed.reason
          const [masterResult, templateResult] = settled.map(outcome => outcome.value)
          // The handout and its download are what students get. Teaching
          // notes are stripped the course's way; a solution, a note or a
          // source-line marker left in either is a leak whatever put it
          // there, so the build refuses rather than retaining it.
          writeHandoutCompanions(projectDir, companions)
          await stripStudentArtifacts(projectDir, [templateResult.outputPath, ...companions.map(c => join(projectDir, c.path))], root)
          companions = readHandoutCompanions(projectDir, root)
          assertCleanStudentPage(readFileSync(templateResult.outputPath, 'utf8'), handoutRoot)
          const download = companions.find(companion => companion.path.endsWith('.zip'))
          if (preRendered && courseBuildsHandouts(projectDir) && !download?.bytes.length) {
            throw new Error(`[qmd] ${root}: the course builds a student download for every homework, and ${dirname(root)}/handouts/${basename(stem)}-handout.zip was not produced`)
          }
          for (const companion of companions) if (companion.path.endsWith('.zip')) assertCleanHandoutArchive(companion.bytes, companion.path)
          results = [masterResult, templateResult]
        }
      } finally {
        try {
          restoreMarkedQuartoRoot(projectDir, root, marked, log)
        } finally {
          restoreErrorTolerantQuartoRoot(tolerant)
        }
        sourceRestored = true
      }
      for (const output of results) {
        if (marked) stampRenderedQuartoRoot(output.outputPath, root, marked.count, log, marked.files, marked.ranges)
      }
      // Retained immediately, per root, before the next one compiles. A later
      // root failing must not cost an earlier one its artifact -- the model's
      // whole premise is that a retained result survives things that happen
      // afterwards.
      // The build id is minted BEFORE staging, because the page's asset
      // references are rewritten to carry it: the artifact's identity is part of
      // its content, so it cannot be assigned afterwards.
      const buildId = newBuildId()
      const retainStartedAt = Date.now()
      // THE STAGING TREE IS OURS TO REMOVE. `retainArtifact` COPIES out of it
      // (`build-artifacts.mjs:120`), so once retention returns nothing needs it
      // and nothing else owns it. Passed inline, as it was, no caller held the
      // path and so nobody could delete it: one dead tree per retained root,
      // kept forever. Measured on the render box 2026-10-07 -- 190 of them in
      // fourteen hours, 4G, on a disk at 100% where every render then fails on
      // ENOSPC. `stageRootOutput` already cleans its own refusal path; `finally`
      // closes the other two, success and a throwing retention.
      const staged = stageRootOutputs(projectDir, root, results.map(result => result.outputPath), log, buildId)
      // The downloads travel with the page, at the path it is served beside.
      writeHandoutCompanions(staged, companions)
      for (const companion of companions) log(`[qmd] ${root}: staged ${companion.path} (${companion.bytes.length} bytes)`)
      let retained
      try {
        if (readerRoots.includes(root)) {
          // Validate the primary with the existing deck boundary, not a format
          // flag. The companion stays inside _assets, outside its page list.
          const primary = linkedDeck({ outputDir: staged, pages: [{ file: primaryPageIn(staged) }], declaredRoots: [root] })
          if (!primary) throw new Error(`[qmd] ${root}: reader companion requires a rendered native deck`)
          await stageReaderCompanion({ readerSource, root, name, staged, buildId, sourceRevision, log })
        }
        retained = await retainArtifact({
          project: name, root, branch, storeRoot, sourceRevision, libraryRevision, buildId,
          referencedSources,
          tldaRole: readQuartoRootRole(projectDir, root) || null,
          // THIS ROOT'S OWN OUTPUT, not the project's whole render directory.
          // Retaining `_book` wholesale gave every root an artifact containing
          // every other root's pages, so the linker would assemble each chapter
          // from a tree that also held stale copies of its siblings -- and the last
          // root retained would decide what the others looked like. Found by
          // sane-book-consultant as F19.
          fromDir: staged,
        })
      } finally {
        rmSync(staged, { recursive: true, force: true })
      }
      // STAGING AND RETENTION ARE TIMED SEPARATELY FROM THE RENDER, because the
      // two want different fixes and `result.ms` is the render alone. Staging
      // copies this root's page and its `_files` directory and rewrites the
      // page's asset references; retention copies that into the store. On a
      // chapter whose assets are large, those copies are not free, and nothing
      // recorded them -- so a build's total could exceed its render with no way
      // to say where the difference went. Skip's bar is `edit -> screen in 10
      // seconds or less`, and a total with no decomposition cannot be worked on.
      const retainMs = Date.now() - retainStartedAt
      const renderMsForRoot = results.reduce((total, result) => total + (result.ms || 0), 0)
      compiled.push({ root, ms: renderMsForRoot, buildId: retained.buildId, retainMs })
      log(`[qmd] retained ${root} as ${retained.buildId}: render ${renderMsForRoot}ms over ${results.length} output(s), stage+retain ${retainMs}ms`)
    } catch (error) {
      // A damaged shared build tree cannot safely render another root. An
      // ordinary render/staging failure leaves that root's previous artifact
      // selected, and must not prevent its siblings from rendering or linking.
      if (!sourceRestored) throw error
      const message = error?.message || String(error)
      rootFailures.push({ root, error: message })
      log(`[qmd] ${root}: failed; continuing with sibling roots: ${message}`)
      for (const stream of [error?.stdout, error?.stderr]) if (stream) log(stream)
    } finally {
      if (readerSource) rmSync(readerSource, { recursive: true, force: true })
      if (handoutTree) rmSync(handoutTree, { recursive: true, force: true })
    }
  }

  // Always relink, even when nothing compiled: the assembled tree is what the
  // publication replaces, so it must be complete every time rather than only
  // when something changed.
  const linkStartedAt = Date.now()
  const sourceRoles = Object.fromEntries(
    declared.map(root => [root, readQuartoRootRole(projectDir, root)]).filter(([, role]) => Boolean(role)),
  )
  const toc = linkBook({
    project: name, branch, into: outputDir, storeRoot, log, declaredRoots: declared,
    // The part/chapter classification, from this revision's own config.
    // Read from the config directly, rather than gated on whether this project "is a book".
    //
    // `book-link.mjs:54` builds `levelFor` from these and then iterates `declaredRoots`, so an
    // entry supplies the LEVEL of a root it was given and never the set or the order. That is
    // what separates this read from the build-root read that was deleted: the build asked "does
    // a tree declare a book, so am I the book", which is false for every item, while the linker
    // asks "what level is this root", which the config answers for whatever roots it is handed.
    //
    // So an item linking one root gets that root's level when the config names it and nothing
    // otherwise. No item is handed the book's root set — that defect was in the set.
    declaredEntries: declaredEntriesOfRevision(projectDir),
    sourceRoles,
  })
  // THE PHASE SPLIT, on one line, in the same shape as the instance timing the
  // worker already prints. Linking is the phase Skip's model says must stay
  // cheap -- *"Linking is cheap and should remain stupid"* -- so its cost is
  // stated beside the renders rather than inferred from a total. A link that
  // grows with the book is the failure this makes visible; it copies every
  // retained root's bytes every time, which is correct and is also the part
  // that scales with the chapter count rather than with the edit.
  const renderMs = compiled.reduce((total, entry) => total + (entry.ms || 0), 0)
  const retainTotalMs = compiled.reduce((total, entry) => total + (entry.retainMs || 0), 0)
  const linkMs = Date.now() - linkStartedAt
  log(
    `[qmd] ${name}: phases -- render ${renderMs}ms over ${compiled.length} root(s),`
    + ` stage+retain ${retainTotalMs}ms, link ${linkMs}ms over ${toc.entries.length} declared root(s)`,
  )

  // THE MANIFEST IS NOT OPTIONAL. `buildDocument` throws "returned no manifest"
  // for any adapter that omits it, so without this every qmd build failed after
  // a successful render -- found in final review by sane-book-consultant, and
  // invisible to my own end-to-end probe because that called this adapter
  // DIRECTLY and never crossed `buildDocument`. Fourth time in this effort a
  // check validated a function while the path around it was broken.
  //
  // Built from what was actually linked, using the project record the context
  // now carries. The other adapters still call `readProject(name)` themselves,
  // which is the re-read this removed here rather than copied.
  //
  // A DECK IS WHAT IT RENDERED, not what the project record says it is. A .qmd
  // rendered under the slides profile arrives here as one reveal.js page, and
  // until this branch existed it left as an `html-pages` manifest over it --
  // the app showed one giant page with no slide boxes and nothing to annotate
  // against (measured on chapter-normal-approximation-slides: 1041x325919, 21
  // slides unreachable). The record cannot settle it -- a deck misregistered
  // once stores `documentFormat: 'html'`, which is exactly what this read
  // before -- so the linked bytes are the authority, read by the same parser
  // the slides builder uses.
  const deck = linkedDeck({ outputDir, pages: toc.pages, declaredRoots: toc.entries.filter(entry => entry.built).map(entry => entry.root) })
  const companionFile = READER_COMPANION_FILE
  if (readerRoots.length) {
    const companion = readReaderCompanion(outputDir)
    if (!deck || !companion || companion.sourceRevision !== deck.pages[0].build.sourceRevision
        || companion.buildId !== deck.pages[0].build.buildId || companion.root !== readerRoots[0]
        || !existsSync(join(outputDir, companion.file))) {
      throw new Error(`[qmd] ${name}: reader companion does not match the retained primary deck`)
    }
    log(`[qmd] ${name}: reader companion ${companion.href} (source ${companion.sourceRevision}, build ${companion.buildId})`)
  }
  let manifest
  let renderedFormat = null
  if (deck) {
    // The linker wrote the html shape of page-info.json a moment ago; rewrite
    // it with the deck's slide address space and keep the toc.json it extracted.
    writeFileSync(join(outputDir, 'page-info.json'), `${JSON.stringify(deck.pages, null, 2)}\n`)
    manifest = createDocumentManifest(
      { ...project, documentFormat: 'slides', renderedFormat: 'slides' },
      deck.pages,
      {
        sourceMapping: 'none',
        view: deck.view,
        assets: readerRoots.length ? [companionFile] : [],
      },
    )
    renderedFormat = 'slides'
    log(`[qmd] ${name}: linked output is a reveal deck of ${deck.pages[0].slides.length} slides`)
  } else {
    manifest = createDocumentManifest(project, toc.pages, {
      // A book's pages are rendered HTML with no source mapping back to the qmd:
      // the page is one root's render, and the mapping the app would need is not
      // something this path establishes. Claiming `page-source` would advertise a
      // capability that does not work.
      sourceMapping: 'none',
      view: {
        kind: 'html-pages',
        capabilities: { presentation: false, sourceMapping: false, searchableText: true },
      },
    })
  }

  return {
    manifest,
    ok: rootFailures.length === 0,
    ...(rootFailures.length ? {
      rootFailures,
      publishedRoots: compiled.map(entry => entry.root),
      error: rootFailures.map(failure => `${failure.root}: ${failure.error}`).join('\n'),
      buildStatus: compiled.length ? 'partial' : 'failed',
    } : {}),
    compiled,
    linked: toc.entries.length,
    unbuilt: toc.entries.filter(entry => !entry.built).map(entry => entry.root),
    timings: {
      renderMs,
      stageRetainMs: retainTotalMs,
      linkMs,
    },
    // The finalizer persists this onto the record: the builder recording which
    // of quarto's two outputs it produced. Only decks return it -- a chapter
    // build leaves any stored value untouched, and every other adapter omits it.
    ...(renderedFormat ? { renderedFormat } : {}),
  }
}

// The opt-in belongs to the authored root, so edits, undo and historical
// builds carry it with the same immutable source as the deck itself.
function wantsReaderCompanion(projectDir, root) {
  if (!MARKABLE_QUARTO_ROOT_RE.test(root) || !existsSync(join(projectDir, root))) return false
  const text = readFileSync(join(projectDir, root), 'utf8')
  const front = text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!front) return false
  const value = parseYaml(front[1])?.tlda?.reader
  if (value !== undefined && typeof value !== 'boolean') {
    throw new Error(`[qmd] ${root}: tlda.reader must be true or false`)
  }
  return value === true
}

export function readQuartoRootRole(projectDir, root) {
  if (!MARKABLE_QUARTO_ROOT_RE.test(root) || !existsSync(join(projectDir, root))) return undefined
  return authoredTldaRole(readFileSync(join(projectDir, root), 'utf8'))
}

function primaryPageIn(staged) {
  const pages = []
  const visit = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory() && entry.name !== '_assets' && !entry.name.endsWith('_files')) visit(path)
      else if (entry.isFile() && /\.html?$/i.test(entry.name)) pages.push(relative(staged, path).split(sep).join('/'))
    }
  }
  visit(staged)
  if (pages.length !== 1) throw new Error('[qmd] reader companion requires exactly one primary HTML output')
  return pages[0]
}

async function stageReaderCompanion({ readerSource, root, name, staged, buildId, sourceRevision, log }) {
  // Reader and slides may use the same <stem>_files names; Quarto can move
  // those trees between formats. Render in a disposable copy of this build's
  // inputs and stage both outputs before selecting either as a new artifact.
  let readerStage
  try {
    const result = await withProjectPreRenderDisabled(
      readerSource,
      () => compileQuartoRoot({ projectDir: readerSource, root, name, log, reader: true }),
    )
    if (hasSlidesContainer(readFileSync(result.outputPath, 'utf8'))) {
      throw new Error(`[qmd] ${root}: reader profile returned slides instead of a reading page`)
    }
    readerStage = stageRootOutput(readerSource, root, result.outputPath, log, buildId)
    const page = primaryPageIn(readerStage)
    const prefix = `_assets/${buildId}/reader`
    const file = `${prefix}/${page}`
    cpSync(readerStage, join(staged, prefix), { recursive: true })
    writeFileSync(join(staged, READER_COMPANION_FILE), `${JSON.stringify({
      kind: 'reader', root, sourceRevision, buildId, file,
      href: `/docs/${encodeURIComponent(name)}/${file.split('/').map(encodeURIComponent).join('/')}`,
    }, null, 2)}\n`)
  } catch (error) {
    const failure = new Error(`[qmd] ${root}: reader companion failed; no new deck/reader pair retained: ${error.message}`, { cause: error })
    failure.stdout = error.stdout
    failure.stderr = error.stderr
    throw failure
  } finally {
    if (readerStage) rmSync(readerStage, { recursive: true, force: true })
  }
}

/**
 * The linked output as a deck, or null when it is not one.
 *
 * THREE GUARDS, and each one excludes a real non-deck: exactly one declared
 * root (a book is never a deck, even when only one of its chapters built);
 * exactly one linked page (a multi-page output keeps the html view even if one
 * page parses); and the page's HTML parses to a non-empty slide address space
 * under the slides builder's own parser. A deck the parser cannot read stays
 * html -- today's behavior, the safe fallback, not a new error.
 *
 * The deck entry keeps the linker's `source` and `build` provenance: the
 * version stamp reads the build from the page list, and dropping it would
 * reintroduce the wrong-revision label that provenance exists to prevent. It
 * does not keep `tocLevel`: a deck is not a chapter or a part, and the slides
 * builder emits neither.
 */
export function linkedDeck({ outputDir, pages, declaredRoots }) {
  if (!outputDir || !Array.isArray(pages) || pages.length < 1) return null
  if (!Array.isArray(declaredRoots) || declaredRoots.length < 1 || pages.length < declaredRoots.length) return null
  const [page, ...companionPages] = pages
  const html = readFileSync(join(outputDir, page.file), 'utf8')
  // Before the parser, which warns on HTML without a slides container -- every
  // chapter build would log that warn. The parser stays the authority; this
  // only skips calling it when its precondition is absent.
  if (!hasSlidesContainer(html)) return null
  if (parseRevealSlides(html).slides.length === 0) return null
  const deck = deckPageInfo(html, page.file)
  return {
    pages: [
      { ...deck, ...(companionPages.length > 0 ? { variant: 'slides' } : {}), source: page.source, build: page.build },
      ...companionPages,
    ],
    view: {
      kind: 'slides',
      capabilities: { presentation: true, sourceMapping: false, searchableText: true },
    },
  }
}

export function projectPreRenderGeneratesSharedCode(config) {
  const entries = [config?.project?.['pre-render'] ?? []].flat().filter(Boolean)
  return entries.some(entry => GENERATE_SHARED_CODE_PRE_RENDER_RE.test(String(entry)))
}

export async function generateSharedCode(projectDir, name, log) {
  const script = join(projectDir, 'bin/generate-shared-code.py')
  if (!existsSync(script)) return

  log(`[qmd] ${name}: generate shared code at ${new Date().toISOString()}`)
  const running = execFileAsync('python3', ['bin/generate-shared-code.py'], {
    cwd: projectDir,
    maxBuffer: 32 * 1024 * 1024,
  })
  const detach = streamChildOutput(running.child, name)
  try {
    await running
  } catch (error) {
    throw new Error(
      `[qmd] ${name}: bin/generate-shared-code.py ${childFailureDetail(error)}`,
      { cause: error },
    )
  } finally {
    detach()
  }
  log(`[qmd] ${name}: generated shared code at ${new Date().toISOString()}`)
}

/**
 * The project's Quarto config, by the app's own eligibility rule.
 *
 * FOUR CANDIDATE NAMES, AND THE FIRST THAT IS ACTUALLY A CONFIG WINS. In this
 * course `_quarto.yml` is a git symlink (mode 120000) onto `_quarto_book.yml`,
 * and a symlink's blob bytes are its target PATH -- so a reader that takes
 * whatever `_quarto.yml` holds parses the string `_quarto_book.yml`, finds no
 * `book`, and concludes the project declares nothing. agent-icck measured
 * exactly that on an accepted revision in `45bfcad9d`, where the merge stamped
 * zero Part rows while `_quarto_book.yml` carried four `part:` declarations.
 *
 * The eligibility test is what carries the symlink case: a pointer string is not
 * a project file and not a book, so the name one over is read. Same rule and
 * same order as `qmd-doc-closure.findBookConfig`, which is the app's own
 * resolver -- not a second one invented beside it.
 */
const QUARTO_CONFIG_NAMES = ['_quarto.yml', '_quarto.yaml', '_quarto_book.yml', '_quarto_book.yaml']

export function isEligibleQuartoConfig(parsed) {
  return parsed?.project?.type === 'tlda' || parsed?.project?.type === 'book' || Boolean(parsed?.book)
    || Boolean(parsed?.project)
}

function readQuartoConfig(projectDir) {
  let firstParsed = null
  for (const name of QUARTO_CONFIG_NAMES) {
    const path = join(projectDir, name)
    if (!existsSync(path)) continue
    let parsed
    try {
      parsed = parseYaml(readFileSync(path, 'utf8'))
    } catch (error) {
      throw new Error(`[qmd] ${path} is not readable as YAML: ${error?.message || error}`)
    }
    // A pointer string, a number, or null is not a config: keep looking. An
    // eligible one wins immediately, so a real primary config beats the book
    // file named after it.
    if (isEligibleQuartoConfig(parsed)) return parsed
    if (firstParsed === null && parsed && typeof parsed === 'object') firstParsed = parsed
  }
  // Nothing eligible: return the first thing that was at least an object, so a
  // config with neither `project` nor `book` is still its own answer rather than
  // being reported as absent.
  return firstParsed
}

/**
 * The shared asset trees a rendered page references, and the page rewritten to
 * find them under this build's own identity.
 *
 * THE CONSTRAINT THIS EXISTS FOR: a root built earlier must keep the assets it
 * was built WITH. Measured on the course's real chapter, every shared reference
 * is a `../`-relative path baked into the HTML -- 20 into `../site_libs/*`
 * across 8 subtrees, plus `../katex-assets/dist/` -- so two roots built against
 * different asset versions want the SAME path to resolve to DIFFERENT bytes.
 * One book-wide bundle cannot do that and was rejected. Scoping each build's
 * assets under its own immutable artifact id can, which is what this does.
 *
 * AN ASSET REFERENCE IS NOT A NAVIGATION LINK, and the difference is resolved
 * rather than guessed: a reference is followed only if it resolves to a file
 * that exists in the render and is not an `.html` page. So `../chapters/
 * other.html` stays exactly as it is -- it is a link to a sibling chapter, and
 * rewriting it would break the book's navigation -- while `../site_libs/x.css`
 * is an asset this build owns. HTML is not banned as a class; being a page is
 * what excludes it.
 *
 * THE WHOLE TREE TRAVELS, not the single referenced file, and that is a
 * deliberate cost. A stylesheet references fonts and images that scanning the
 * HTML cannot see, so copying only what the page names would leave a build
 * missing dependencies it cannot discover. The containing top-level tree is the
 * smallest unit that is self-contained.
 */
function scopedAssetPrefix(buildId) {
  return `_assets/${buildId}`
}

function rewriteSharedAssetReferences({ rendered, pageRelative, buildId, log }) {
  const html = readFileSync(join(rendered, pageRelative), 'utf8')
  const pageDir = dirname(pageRelative) === '.' ? '' : dirname(pageRelative)
  const trees = new Set()
  let rewritten = html
  let rewrites = 0

  for (const match of html.matchAll(/(src|href)="([^"]+)"/g)) {
    const reference = match[2]
    if (/^(https?:|data:|mailto:|#|\/\/|\/)/i.test(reference)) continue
    const [path] = reference.split(/[?#]/)
    if (!path) continue
    // Resolve against the page's own directory, inside the render.
    const target = posixNormalize(pageDir ? `${pageDir}/${path}` : path)
    if (!target || target.startsWith('..')) continue
    if (/\.html?$/i.test(target)) continue           // a page: navigation, left alone
    if (!existsSync(join(rendered, target))) continue  // nothing produced it
    const tree = target.split('/')[0]
    const pageTop = pageDir ? pageDir.split('/')[0] : null
    // A reference inside the page's own directory -- its `<stem>_files` figures
    // -- is already root-scoped and travels untouched.
    if (pageTop && tree === pageTop) continue
    trees.add(tree)
    const scoped = reference.replace(tree, `${scopedAssetPrefix(buildId)}/${tree}`)
    rewritten = rewritten.split(`${match[1]}="${reference}"`).join(`${match[1]}="${scoped}"`)
    rewrites += 1
  }
  log(`[qmd] ${pageRelative}: ${rewrites} reference(s) scoped to ${buildId} across ${trees.size} shared tree(s)`)
  return { html: rewritten, trees: [...trees] }
}

/**
 * Scope the asset references the attribute rewriter CANNOT SEE.
 *
 * `rewriteSharedAssetReferences` matches `src="…"` and `href="…"`. The live-code
 * runtime's shared R image is referenced by neither: it is a string literal
 * inside a BASE64-ENCODED `ojs-module-contents` script, so the attribute
 * rewriter cannot reach it even in principle. Measured on the deployed page --
 * 49 console errors, all 26 live code blocks dead:
 *
 *   Error: Can't locate the shared WebR image. Tried:
 *     …/docs/walk-book/chapters/site_libs/quarto-contrib/live-runtime/qtm285-shared.data.gz
 *     …/docs/walk-book/site_libs/…
 *     …/docs/site_libs/…
 *
 * That is the template's own lookup: it holds a relative path and walks UP from
 * `document.baseURI` trying each level. Per-build scoping puts the file in a
 * SIBLING of the page's directory, and an upward walk can never reach a sibling,
 * so no `_assets/<buildId>/` path is ever tried. I caused that by scoping the
 * assets; the template worked against Quarto's ordinary flat layout.
 *
 * THE FIX IS THE PREFIX, NOT THE WALK. The walk does reach the directory that
 * CONTAINS `_assets/` -- that is its second step for a page one level down. So a
 * literal rewritten from `site_libs/…` to `_assets/<buildId>/site_libs/…` is
 * found on that step, with the template's logic untouched. Scoping stays intact,
 * which is what the ruling requires: no unscoped copy is created, and one
 * build's page cannot reach another build's image.
 *
 * Conservative on purpose, and the same rule the attribute rewriter uses: a
 * literal is rewritten only when the file it names EXISTS in this render's
 * output. A path that nothing produced is left exactly as it was.
 */
function rewriteOjsModuleAssetReferences({ html, rendered, pageRelative, buildId, log }) {
  let rewritten = html
  let cells = 0
  let rewrites = 0
  const unreadable = []
  const trees = new Set()

  // ONE POSITIONAL PASS. The version before this re-encoded with
  // `rewritten.split(encoded).join(newEncoded)` -- a GLOBAL substring replace of
  // the base64 blob across the whole page, which is the same imprecision that
  // was rejected twice inside the program. A replacer function edits exactly the
  // script element the pattern matched, and nothing else, with no position
  // bookkeeping of mine to get wrong as the string changes length.
  rewritten = html.replace(/<script type="ojs-module-contents">([A-Za-z0-9+/=\s]+)<\/script>/g, (whole, encoded) => {
    let payload = null
    try {
      payload = JSON.parse(Buffer.from(encoded.replace(/\s+/g, ''), 'base64').toString('utf8'))
    } catch {
      // Not decodable, or not the JSON this understands: returned exactly as it
      // arrived. A cell this cannot read is a cell it must not rewrite.
      return whole
    }

    // ONLY THE PROGRAM FIELDS. `contents[].source` holds the cell source; every
    // other string in the payload is something else -- a name, a mode, a label --
    // and an earlier visitor walked all of them, which would have scoped a path
    // appearing in any.
    if (!Array.isArray(payload?.contents)) return whole
    let changed = false
    const updated = {
      ...payload,
      contents: payload.contents.map((entry, entryIndex) => {
        if (!entry || typeof entry.source !== 'string') return entry
        const result = rewriteCellLiterals(entry.source, {
          rendered, buildId, trees, onRewrite: () => { rewrites += 1 },
        })
        if (!result.parsed) {
          // REFUSED, NOT LOGGED. This cell mentions a shared asset tree and
          // could not be read, so its reference will not be scoped and its
          // resource will 404 at that path -- the live blocks die exactly as
          // they do today. A log line would let that ship looking successful,
          // which is the failure this project has already paid for: a build
          // reporting success while dropping an edit.
          //
          // Everything the reader needs is here, because this process is the
          // only place that holds it: which page, which cell, and what the
          // parser said.
          unreadable.push({ index: entryIndex, reason: result.reason })
        }
        if (result.source === entry.source) return entry
        changed = true
        return { ...entry, source: result.source }
      }),
    }
    if (!changed) return whole
    cells += 1
    // Re-encoded from the parsed structure, so escaping is the serializer's job
    // rather than mine. An earlier text pass reasoned about `\"` itself and got
    // it wrong -- 0 rewrites on the real page, because the source inside the JSON
    // is escaped.
    return `<script type="ojs-module-contents">${Buffer.from(JSON.stringify(updated), 'utf8').toString('base64')}</script>`
  })

  if (rewrites > 0) {
    log(`[qmd] ${pageRelative}: ${rewrites} ojs literal(s) scoped to ${buildId} across ${cells} cell(s)`
      + `, requiring ${[...trees].join(', ')}`)
  }
  if (unreadable.length > 0) {
    throw new Error(
      `[qmd] ${pageRelative}: ${unreadable.length} ojs cell(s) reference a shared asset tree and could not be parsed,`
      + ' so their references cannot be scoped and the resources would not resolve at the scoped path.'
      + ` Build id ${buildId}. ${unreadable.map(cell => `contents[${cell.index}]: ${cell.reason}`).join('; ')}`,
    )
  }
  return { html: rewritten, trees: [...trees], cells, rewrites }
}

/**
 * Rewrite asset paths that appear as string literals in one OJS cell.
 *
 * PARSED BY THE OBSERVABLE PARSER, which is the only thing that reads this
 * content. The emitted cells are OJS, not JavaScript: `viewof x = {…}` and a
 * bare `name = {…}` are Observable syntax, and their bodies carry a top-level
 * `return`, so a JS parser rejects them -- measured with espree, which parsed 26
 * of 53 cells and REJECTED the one holding this reference. Two of my earlier
 * versions scanned text instead, and each review round made the scanner bigger
 * until it was a tokenizer with a regex-or-division heuristic. This replaces all
 * of that.
 *
 * The node offsets land directly on the original source -- `source.slice(node.start,
 * node.end)` is the quoted literal -- so there is no offset translation to get
 * wrong, which is what a parse-after-rewrapping approach would have required.
 *
 * A cell the parser cannot read is LEFT UNTOUCHED AND COUNTED, never guessed at.
 * `parseCell` reads one cell definition, and 20 of the 53 emitted sources hold
 * two (`viewof _webr_editor_26 = {…}` then `_webr_value_26 = …`), so those are
 * skipped. The caller reports the count, because a reference inside a skipped
 * cell would not be scoped and that must be visible rather than silent.
 */
function rewriteCellLiterals(source, { rendered, buildId, trees, onRewrite }) {
  if (!source.includes('site_libs/')) return { source, parsed: true }
  let ast = null
  try {
    ast = parseCell(source)
  } catch (error) {
    // The parser's own message travels with the refusal. The reader who needs it
    // is the one wondering why their code blocks are dead, and this process is
    // the only one that holds the reason.
    return { source, parsed: false, reason: error?.message || String(error) }
  }

  // Collect first, rewrite last, back to front: editing by offset while walking
  // would invalidate every later offset.
  const edits = []
  walkLiterals(ast, node => {
    // A quoted string is a `Literal` carrying `.value`. A BACKTICK STRING IS A
    // `TemplateLiteral` WITH NO `.value` AT ALL -- its text lives in `quasis` --
    // so a walker that only reads `.value` silently skips it. Only the
    // no-substitution case is handled: a template with expressions is built at
    // runtime and its pieces are not a path.
    const value = node.type === 'TemplateLiteral'
      ? (node.expressions.length === 0 && node.quasis.length === 1 ? node.quasis[0].value.cooked : null)
      : node.value
    if (typeof value !== 'string') return
    const scoped = scopedLiteralValue(value, { rendered, buildId, trees, onRewrite })
    if (scoped === value) return
    // The parser's own span, delimiters included, rebuilt with the delimiter the
    // source used so a single-quoted or backtick literal stays as it was.
    const quote = source[node.start]
    edits.push({ start: node.start, end: node.end, text: `${quote}${scoped}${quote}` })
  })
  if (edits.length === 0) return { source, parsed: true }
  let out = source
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end)
  }
  return { source: out, parsed: true }
}

/** Every string-literal node in a parsed cell. */
function walkLiterals(node, visit) {
  if (!node || typeof node !== 'object') return
  if (node.type === 'Literal' || node.type === 'TemplateLiteral') visit(node)
  for (const key of Object.keys(node)) {
    const value = node[key]
    if (Array.isArray(value)) value.forEach(entry => walkLiterals(entry, visit))
    else if (value && typeof value === 'object' && value.type) walkLiterals(value, visit)
  }
}

/** A literal's value, scoped when it is wholly a path this render produced. */
function scopedLiteralValue(value, { rendered, buildId, trees, onRewrite }) {
  // WHOLLY, not partially: the literal must BE the path. That is what makes this
  // a reference rather than a substring, and it is why a prefix of a longer path
  // can no longer be rewritten on its own.
  if (!/^site_libs\/[A-Za-z0-9._/-]+$/.test(value)) return value
  if (!existsSync(join(rendered, value))) return value
  // The tree this reference needs, so staging copies it. An ojs-only reference
  // would otherwise be scoped to a path whose tree was never retained, since the
  // attribute pass discovers trees from `src`/`href` alone.
  trees.add(value.split('/')[0])
  onRewrite()
  return `${scopedAssetPrefix(buildId)}/${value}`
}

/** Normalize a posix-ish relative path, resolving `.` and `..` segments. */
function posixNormalize(path) {
  const out = []
  for (const part of String(path).replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue
    if (part === '..') { if (out.length === 0) return '..'; out.pop(); continue }
    out.push(part)
  }
  return out.join('/')
}

/**
 * Stage exactly this root's rendered files, and nothing else.
 *
 * A DIRECTORY IS NOT A ROOT. Two roots in the same folder render into the same
 * folder: `chapters/a.qmd` and `chapters/b.qmd` both land under
 * `_book/chapters`. My first version retained `_book` wholesale, my second
 * retained `_book/<dirname>` — both gave every root an artifact containing its
 * siblings' pages, so the linker would assemble each chapter from a tree
 * holding stale copies of the others. Found twice by sane-book-consultant,
 * because I narrowed the directory instead of identifying the files.
 *
 * So this collects the root's own page and its own per-document assets
 * directory, under their relative paths, and the artifact is that. It REFUSES
 * when the page is not where it expects rather than retaining a wider
 * directory, because the wider directory is the defect.
 *
 * UNTRACED, AND SAID SO: `_book`, `<stem>.html` and Quarto's `<stem>_files`
 * are the documented defaults, and the real walk is what confirms this
 * project's layout. Site-level shared assets — the css and js every page
 * loads — are NOT handled here and are an open question for the walk: they
 * belong to the book rather than to any root, so whether the linker supplies
 * them once or each artifact carries a copy is a decision the first rendered
 * book settles, not one to guess now.
 */

/**
 * Copy a tree materializing symlinks as the content they point at.
 *
 * Staged asset trees must carry bytes, never links: the stock recursive copy
 * preserves contained links while rewriting relative targets absolute against
 * the render (measured on Node v22 and v26 for the flags this seam uses),
 * which bakes instance-absolute links into the immutable artifact; the
 * instance is gone long before any later copy follows them. Every entry here
 * resolves to content instead, so a staged tree holds no links at all.
 *
 * Every node dispatches through one path: links resolve via stat (a missing
 * target or a link loop throws naming the path — staging runs while the
 * instance is live, so either is a genuine defect, not a timing artifact),
 * directories push their realpath and walk, files copy with modes kept.
 * A directory cycle through links (a link reaching one of its own ancestors,
 * where every resolution succeeds and a naive walk repeats forever) is
 * refused the first time a descent revisits a stacked ancestor; the stack
 * (not a global set) so a target reached twice by different paths still
 * copies twice.
 */
function copyTreeMaterialized(from, to, ancestors) {
  let st
  try {
    st = statSync(from)
  } catch (error) {
    throw new Error(`[qmd] cannot stage ${from}: ${error?.message || error}`)
  }
  if (!st.isDirectory()) {
    if (!st.isFile()) throw new Error(`[qmd] refusing to stage non-file ${from}`)
    mkdirSync(dirname(to), { recursive: true })
    copyFileSync(from, to)
    chmodSync(to, st.mode)
    return
  }
  const self = realpathSync(from)
  if (ancestors.includes(self)) {
    throw new Error(`[qmd] refusing directory cycle at ${from} (resolves to ancestor ${self})`)
  }
  const stack = [...ancestors, self]
  mkdirSync(to, { recursive: true })
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    copyTreeMaterialized(join(from, entry.name), join(to, entry.name), stack)
  }
}

export function stageRootOutput(projectDir, root, outputPath, log = () => {}, buildId = null) {
  if (typeof outputPath !== 'string' || !outputPath) {
    throw new Error(`[qmd] ${root}: the renderer did not provide its output path`)
  }
  const page = resolve(outputPath)
  // Refuse before allocating a staging tree, including old retained renders.
  assertNoWalkthrough(readFileSync(page, 'utf8'))
  const outputDirectory = dirname(page)
  const rootDirectory = dirname(resolve(projectDir, root))
  const rootRelativeDirectory = relative(resolve(projectDir), rootDirectory)
  if (rootRelativeDirectory === '..' || rootRelativeDirectory.startsWith(`..${sep}`)) {
    throw new Error(
      `[qmd] ${root}: Quarto reported output ${page}, but the requested root directory`
      + ` ${rootDirectory} is outside project ${resolve(projectDir)}`,
    )
  }
  const depth = rootRelativeDirectory ? rootRelativeDirectory.split(sep).length : 0
  const rendered = resolve(outputDirectory, ...Array.from({ length: depth }, () => '..'))
  if (resolve(rendered, rootRelativeDirectory || '.') !== outputDirectory) {
    throw new Error(
      `[qmd] ${root}: Quarto reported output ${page}, whose parent ${outputDirectory}`
      + ` cannot be mapped to the requested root directory ${rootRelativeDirectory || '.'}`,
    )
  }
  const sourcePageRelative = relative(rendered, page)
  if (sourcePageRelative === '..' || sourcePageRelative.startsWith(`..${sep}`)) {
    throw new Error(
      `[qmd] ${root}: Quarto reported output ${page}, which is outside inferred render root ${rendered}`,
    )
  }
  const pageRelative = sourcePageRelative.replace(/\\/g, '/')
  const staging = mkdtempSync(join(tmpdir(), 'artifact-stage-'))
  const stagedPage = join(staging, pageRelative)
  mkdirSync(dirname(stagedPage), { recursive: true })
  if (buildId) {
    // The page is written with its shared references scoped to this build, and
    // each referenced tree is copied in under that scope. So the artifact is
    // self-contained: whatever a later build does to the shared trees, this
    // page keeps pointing at the bytes it was built with.
    const { html: withScopedAttributes, trees } = rewriteSharedAssetReferences({
      rendered, pageRelative, buildId, log,
    })
    // The second pass reaches what the first cannot: asset paths held as string
    // literals inside base64 ojs cells. Same page, same build id, same
    // file-must-exist rule; chained on the value rather than re-reading.
    const { html, trees: ojsTrees } = rewriteOjsModuleAssetReferences({
      html: withScopedAttributes, rendered, pageRelative, buildId, log,
    })
    writeFileSync(stagedPage, html)
    // UNION. A tree reached only from an ojs cell must be staged too, or its
    // rewritten path points at bytes nobody copied.
    for (const tree of new Set([...trees, ...ojsTrees])) {
      copyTreeMaterialized(join(rendered, tree), join(staging, scopedAssetPrefix(buildId), tree), [])
    }
  } else {
    // No build id: the page travels unmodified. Used only by the local staging
    // check, which exercises the root-scoping rule on its own.
    cpSync(page, stagedPage)
  }
  const outputStem = basename(page).replace(/\.html?$/i, '')
  const stagedHtml = readFileSync(stagedPage, 'utf8')
  // Only companion trees the page refers to. A render tree carries earlier
  // builds' output, so a `<stem>_files` this page never names can be another
  // page's stale figures: the handout renders into `<stem>.handout_files`
  // beside an old `<stem>_files`, which then collided with the master's fresh
  // one when the two were merged (homework-06 on testing, 2026-11-14). The
  // page's own `<stem>_files` counts when named anywhere in it, scripts
  // included.
  const supportDirectories = new Set(stagedHtml.includes(`${outputStem}_files/`) ? [`${outputStem}_files`] : [])
  // Quarto may name its companion tree after the source, even when output-file
  // names the HTML differently (the generated .handout.qmd path does this).
  // Follow only the page's actual adjacent *_files references, never its whole
  // parent directory, which also contains other roots' rendered pages.
  for (const match of stagedHtml.matchAll(/(?:data-src|src|href)="(?:\.\/)?([^/"?#]+_files)\//g)) {
    supportDirectories.add(match[1])
  }
  const stagedCompanions = []
  for (const support of supportDirectories) {
    const assets = join(dirname(page), support)
    if (!existsSync(assets)) continue
    const supportRelative = join(dirname(pageRelative), support)
    copyTreeMaterialized(assets, join(staging, supportRelative), [])
    stagedCompanions.push(supportRelative)
  }
  // Student photos and other adjacent resources need not live in *_files.
  // Carry referenced existing files individually; copying their parent would
  // also retain unrelated sibling pages. Shared trees were scoped above.
  for (const match of stagedHtml.matchAll(/(?:src|href)="([^"]+)"/g)) {
    const [reference] = match[1].split(/[?#]/)
    if (!reference || /^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(reference) || /\.html?$/i.test(reference)) continue
    const target = resolve(outputDirectory, reference)
    const local = relative(outputDirectory, target)
    if (!local || local === '..' || local.startsWith(`..${sep}`) || !existsSync(target) || !statSync(target).isFile()) continue
    const destination = resolve(dirname(stagedPage), local)
    if (!existsSync(destination)) copyTreeMaterialized(target, destination, [])
  }
  // REFUSE A PAGE WHOSE OWN FIGURES ARE ABSENT. A warm render can return saved
  // markup referencing figures nothing rewrote; retaining that page records
  // broken plots as immutable. The shared passes above leave own-directory
  // references untouched by design, so a reference resolving under this page's
  // own <stem>_files must name a staged file. Read from the staged page's
  // actual references -- no name is constructed here. SCOPE LIMIT, STATED:
  // only this page's adjacent companion directories are checked; a figure path
  // outside it is not covered by this refusal and is not claimed to be.
  const stagedFigures = [...supportDirectories].map(support => join(dirname(stagedPage), support) + sep)
  const missingOwn = []
  for (const match of stagedHtml.matchAll(/(src|href)="([^"]+)"/g)) {
    const [path] = match[2].split(/[?#]/)
    if (!path || /^(https?:|data:|mailto:|#|\/\/)/i.test(path)) continue
    if (/\.html?$/i.test(path)) continue
    const target = resolve(dirname(stagedPage), path)
    if (!stagedFigures.some(prefix => target.startsWith(prefix))) continue
    if (!existsSync(target)) missingOwn.push(path)
  }
  if (missingOwn.length) {
    // CLEAN THE ALLOCATED STAGING TREE. It is ours alone -- the caller
    // retains from it on success and nothing else removes it -- so a
    // refusal that leaks it fills tmp with one dead tree per failed build.
    rmSync(staging, { recursive: true, force: true })
    throw new Error(
      `[qmd] ${root}: staged ${pageRelative} references ${missingOwn.length} missing own figure(s): `
      + missingOwn.join(', '),
    )
  }
  // NO toc.json IS COPIED, and that is deliberate. `_book/<dir>/toc.json` is
  // one file per DIRECTORY, so every root in a folder would copy the same file
  // and the linker would then read it as that root's own headings -- the last
  // cross-root item in the artifact, after the page and the assets were already
  // scoped. Found by book-build-advocate-jr as F22.
  //
  // Where a root's own headings come from is a renderer-contract question the
  // first real render settles, not one to guess: the linker already handles an
  // absent `toc.json` by naming the absence on the row and in the report, so
  // until then a chapter links with its sections reported missing rather than
  // with a sibling's sections presented as its own. A wrong table of contents
  // is worse than a named incomplete one.
  log(`[qmd] ${root}: staged ${pageRelative}${stagedCompanions.map(path => ` + ${path}`).join('')} for retention`)
  return staging
}

/** Stage several HTML outputs under one source root's retained artifact. */
export function stageRootOutputs(projectDir, root, outputPaths, log = () => {}, buildId = null) {
  if (!Array.isArray(outputPaths) || outputPaths.length === 0) {
    throw new Error(`[qmd] ${root}: the renderer did not provide any output paths`)
  }
  if (outputPaths.length === 1) {
    return stageRootOutput(projectDir, root, outputPaths[0], log, buildId)
  }
  const staging = mkdtempSync(join(tmpdir(), 'artifact-stage-many-'))
  try {
    for (const outputPath of outputPaths) {
      const one = stageRootOutput(projectDir, root, outputPath, log, buildId)
      try { mergeStagedTree(one, staging) }
      finally { rmSync(one, { recursive: true, force: true }) }
    }
    return staging
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    throw error
  }
}

function mergeStagedTree(from, to) {
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name)
    const destination = join(to, entry.name)
    if (entry.isDirectory()) {
      if (existsSync(destination) && !statSync(destination).isDirectory()) {
        throw new Error(`[qmd] multi-output artifact path collides: ${destination}`)
      }
      mkdirSync(destination, { recursive: true })
      mergeStagedTree(source, destination)
    } else if (existsSync(destination)) {
      if (!statSync(destination).isFile() || !readFileSync(source).equals(readFileSync(destination))) {
        throw new Error(`[qmd] multi-output artifact files differ at shared path: ${destination}`)
      }
    } else {
      mkdirSync(dirname(destination), { recursive: true })
      copyFileSync(source, destination)
    }
  }
}

/**
 * The roots this book declares, read from THIS revision's own config.
 *
 * Revision-bound on purpose: the config is in the build instance, so it is the
 * declaration as the revision carries it. Reading current project state would
 * let a later edit change which chapters a past revision's book contains.
 *
 * This is the book's contents — what the TOC lists — and is a different
 * question from which roots are live. A dead root is declared and linked from
 * its retained artifact; it is simply not compiled.
 */
/**
 * The book's declared entries, in order, with each one's level.
 *
 * A PART IS A ROOT WITH A LEVEL, not a different kind of thing. In this course
 * all four parts are `.qmd` files -- `- part: part1-one-sample.qmd` with
 * `chapters:` nested under it -- so a part renders a page exactly as a chapter
 * does. What distinguishes it is its classification, and that classification has
 * to survive into the served TOC and the page manifest: `extractHtmlToc` reads
 * `tocLevel === 'part'` to reset chapter numbering, and dropping it renumbers
 * every chapter in the book.
 *
 * agent-icck's `45bfcad9d` establishes this as required behaviour alongside the
 * symlink read. Flattening parts into a plain root list, which is what this
 * returned before, loses it.
 */
export function declaredEntriesOfRevision(projectDir) {
  const entries = []
  const seen = new Set()
  const clean = value => String(value).replace(/\\/g, '/').replace(/^\.?\/+/, '')
  const add = (path, level) => {
    const normalized = clean(path)
    if (seen.has(normalized)) return
    seen.add(normalized)
    entries.push({ path: normalized, level })
  }
  const visit = (value, level) => {
    if (typeof value === 'string' && value.toLowerCase().endsWith('.qmd')) add(value, level)
    else if (Array.isArray(value)) value.forEach(item => visit(item, level))
    else if (value && typeof value === 'object') {
      // The part's own source first, then its chapters, so declaration order is
      // the order the book reads in -- which is what page numbers key on.
      if (value.part) visit(value.part, 'part')
      if (value.chapters) visit(value.chapters, undefined)
    }
  }
  visit(readQuartoConfig(projectDir)?.book?.chapters, undefined)
  return entries
}

export function declaredRootsOfRevision(projectDir) {
  // The walk lives in `shared/quarto-project-config.mjs` so the closure adapter can
  // ask the same question without importing this module. `readQuartoConfig` stays
  // here and stays synchronous: this function's callers are sync, and the shared
  // walk takes the parsed config rather than reading it.
  return bookRootsFrom(readQuartoConfig(projectDir))
}
