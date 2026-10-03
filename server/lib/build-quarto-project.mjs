import { dirname, join } from 'node:path'
import { compileQuartoRoot } from './build-quarto-root.mjs'
import { retainArtifact } from './build-artifacts.mjs'
import { linkBook } from './book-link.mjs'
import { existsSync, readFileSync } from 'node:fs'
import { parse as parseYaml } from 'yaml'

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
export async function buildQuartoProject(name, log = console.log, {
  projectDir,
  outputDir,
  liveRootsToCompile = [],
  declaredRoots = null,
  branch = 'main',
  sourceRevision = null,
  libraryRevision = null,
  storeRoot = null,
} = {}) {
  if (!projectDir || !outputDir) throw new Error(`[qmd] ${name}: a build requires projectDir and outputDir`)
  if (!sourceRevision) throw new Error(`[qmd] ${name}: a build requires its source revision, which the artifact records`)

  const compiled = []
  for (const root of liveRootsToCompile) {
    const result = await compileQuartoRoot({ projectDir, root, name, log })
    // Retained immediately, per root, before the next one compiles. A later
    // root failing must not cost an earlier one its artifact -- the model's
    // whole premise is that a retained result survives things that happen
    // afterwards.
    const retained = retainArtifact({
      project: name, root, branch, storeRoot, sourceRevision, libraryRevision,
      // THIS ROOT'S OWN OUTPUT, not the project's whole render directory.
      // Retaining `_book` wholesale gave every root an artifact containing
      // every other root's pages, so the linker would assemble each chapter
      // from a tree that also held stale copies of its siblings -- and the last
      // root retained would decide what the others looked like. Found by
      // sane-book-consultant as F19.
      fromDir: rootOutputDir(projectDir, root, log),
    })
    compiled.push({ ...result, buildId: retained.buildId })
    log(`[qmd] retained ${root} as ${retained.buildId} in ${result.ms}ms`)
  }

  // Always relink, even when nothing compiled: the assembled tree is what the
  // publication replaces, so it must be complete every time rather than only
  // when something changed.
  const toc = linkBook({
    project: name, branch, into: outputDir, storeRoot, log,
    declaredRoots: declaredRoots || declaredRootsOfRevision(projectDir),
  })
  return {
    ok: true,
    compiled,
    linked: toc.entries.length,
    unbuilt: toc.entries.filter(entry => !entry.built).map(entry => entry.root),
  }
}

/**
 * Where this ROOT's rendered output is, inside the project's render directory.
 *
 * A root renders to the same relative path under the output directory, so
 * `chapters/a.qmd` becomes `<out>/chapters/a.html` plus whatever it references.
 * The artifact is that root's own files, which is what makes one root's
 * artifact independent of another's.
 *
 * NOT YET TRACED against a real book build, and visible as a guess rather than
 * a silent assumption: `_book` is the Quarto book default, and the per-root
 * layout below is what the walk settles. If the config sends output elsewhere
 * or lays it out differently, this reads the config -- it does not grow a
 * fallback, and it does not retain the whole directory to be safe, because that
 * is the defect it replaces.
 */
function rootOutputDir(projectDir, root, log) {
  const dir = join(projectDir, '_book', dirname(root))
  if (!existsSync(dir)) {
    throw new Error(
      `[qmd] ${root}: rendered output not found at ${dir}.`
      + ' This path is the untraced part of the slice: _book is the Quarto book default and the real'
      + ' walk is what settles the layout. Refusing rather than retaining the whole render directory,'
      + ' which would give every root an artifact containing every other root.',
    )
  }
  log(`[qmd] ${root}: retaining from ${dir}`)
  return dir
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
export function declaredRootsOfRevision(projectDir) {
  for (const name of ['_quarto.yml', '_quarto.yaml']) {
    const path = join(projectDir, name)
    if (!existsSync(path)) continue
    const roots = []
    const visit = value => {
      if (typeof value === 'string' && value.toLowerCase().endsWith('.qmd')) {
        roots.push(value.replace(/\\/g, '/').replace(/^\.?\/+/, ''))
      } else if (Array.isArray(value)) value.forEach(visit)
      else if (value && typeof value === 'object') {
        if (value.part) visit(value.part)
        if (value.chapters) visit(value.chapters)
      }
    }
    try {
      visit(parseYaml(readFileSync(path, 'utf8'))?.book?.chapters)
    } catch (error) {
      throw new Error(`[qmd] ${path} could not be read as this revision's book config: ${error?.message || error}`)
    }
    return [...new Set(roots)]
  }
  return []
}
