import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { compileQuartoRoot } from './build-quarto-root.mjs'
import { retainArtifact } from './build-artifacts.mjs'
import { linkBook } from './book-link.mjs'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs'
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
/**
 * The reserved artifact name for the book's shared assets.
 *
 * Measured from the course's own rendered `_book`: 15 top-level entries, of
 * which `site_libs`, `katex-assets`, `shared-assets`, `figs`,
 * `classroom-index.js`, `search.json` and `tlda-manifest.json` belong to the
 * BOOK rather than to any root. A chapter page loads them, so a chapter linked
 * without them renders unstyled and without its figures -- which is why the
 * linker cannot assemble from per-root artifacts alone.
 *
 * They are retained as their own artifact rather than copied at link time,
 * because linking must work with no render in hand: a revision that compiles
 * nothing still relinks, and *"linking must never cause compilation"*.
 */
export const SITE_ASSETS_ROOT = '::site-assets'

/**
 * Stage the book's shared assets: everything the render produced that no
 * declared root owns.
 *
 * A COMPLEMENT, NOT A NAME LIST. The owned set is each declared root's page and
 * its `<stem>_files`; everything else under `_book` is the book's. Enumerating
 * `site_libs`, `katex-assets` and the rest would be current output turned into
 * a rule, and the first new asset directory would be dropped silently -- the
 * failure this whole effort keeps finding. A complement picks up whatever the
 * render makes.
 */
function stageSiteAssets(name, projectDir, declaredRoots, log) {
  const rendered = join(projectDir, '_book')
  if (!existsSync(rendered)) throw new Error(`[qmd] no rendered output at ${rendered} to take the book's shared assets from`)
  const owned = new Set()
  for (const root of declaredRoots) {
    const clean = String(root).replace(/\\/g, '/').replace(/^\.?\/+/, '')
    const stem = basename(clean).replace(/\.qmd$/i, '')
    const dir = dirname(clean) === '.' ? '' : dirname(clean)
    owned.add(dir ? `${dir}/${stem}.html` : `${stem}.html`)
    owned.add(dir ? `${dir}/${stem}_files` : `${stem}_files`)
  }
  const staging = mkdtempSync(join(tmpdir(), 'site-assets-'))
  let copied = 0
  const walk = relative => {
    const absolute = relative ? join(rendered, relative) : rendered
    for (const entry of readdirSync(absolute, { withFileTypes: true })) {
      const next = relative ? `${relative}/${entry.name}` : entry.name
      if (owned.has(next)) continue
      if (entry.isDirectory()) {
        // Descend only where a root owns something inside, so a directory of
        // pure assets copies in one move.
        const hasOwnedInside = [...owned].some(path => path.startsWith(`${next}/`))
        if (hasOwnedInside) { mkdirSync(join(staging, next), { recursive: true }); walk(next); continue }
      }
      cpSync(join(rendered, next), join(staging, next), { recursive: true })
      copied += 1
    }
  }
  walk('')
  log(`[qmd] ${name}: staged ${copied} shared asset entr${copied === 1 ? 'y' : 'ies'} for the book`)
  return staging
}

// Exported for the local staging check only: the complement rule is the part
// most likely to be wrong against real output, and it cannot be exercised
// through a build without a Quarto binary in the shell.
export const __stageSiteAssetsForCheck = (name, projectDir, declaredRoots, log) => stageSiteAssets(name, projectDir, declaredRoots, log)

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
      fromDir: stageRootOutput(projectDir, root, log),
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
export function stageRootOutput(projectDir, root, log = () => {}) {
  const rendered = join(projectDir, '_book')
  const stem = basename(root).replace(/\.qmd$/i, '')
  const relativeDir = dirname(root) === '.' ? '' : dirname(root)
  const page = join(rendered, relativeDir, `${stem}.html`)
  if (!existsSync(page)) {
    throw new Error(
      `[qmd] ${root}: no rendered page at ${page}.`
      + ' This layout is the untraced part of the slice — _book and <stem>.html are the Quarto'
      + ' defaults and the real walk confirms them. Refusing rather than retaining a wider'
      + ' directory, which would give this root an artifact containing its siblings.',
    )
  }
  const staging = mkdtempSync(join(tmpdir(), 'artifact-stage-'))
  const into = relativeDir ? join(staging, relativeDir) : staging
  mkdirSync(into, { recursive: true })
  cpSync(page, join(into, `${stem}.html`))
  const assets = join(rendered, relativeDir, `${stem}_files`)
  if (existsSync(assets)) cpSync(assets, join(into, `${stem}_files`), { recursive: true })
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
  log(`[qmd] ${root}: staged ${stem}.html${existsSync(assets) ? ` + ${stem}_files` : ''} for retention`)
  return staging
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
