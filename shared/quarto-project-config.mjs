// Quarto's project-config discovery: the book config behind a document, and the
// `_metadata.yml` chain above it.
//
// WHY IT LIVES HERE. These answer "what configuration does this document render
// against", and two callers need that answer from different layers: extraction in
// `server/lib/qmd-doc-closure.mjs`, and project membership in `daemon/`. The
// daemon cannot import from `server/lib` — `AGENTS.md`: *"The server and machine
// daemon deploy independently"*, with a three-stage procedure for even removing a
// field from their wire — so a build-time coupling is heavier than anything that
// boundary currently carries. `shared/` is the layer both already import from.
//
// MOVED, NOT REWRITTEN. The bodies below are `qmd-doc-closure.mjs`'s, transferred.
// The one unavoidable change is shape rather than behaviour: `metadataChain` was a
// class method that both walked the chain and called `this.addFile` on each
// member. A method cannot move without its class, so the WALK is here and the
// `addFile` stays with the class that owns the file set. Nothing about which files
// are found changed, and that is the property the callers' tests pin.
//
// NOT MERGED WITH `markdown-deps.mjs`, deliberately. That scans a document for
// what it references; this asks Quarto where a document's configuration lives.
// Teaching a markdown scanner about Quarto project layout is the book-specific
// system the spec's §21 says to stop for.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parse as parseYaml } from 'yaml'

// Both spellings, because Quarto accepts either and this course uses a link from
// one onto the other.
export const QUARTO_NAMES = ['_quarto.yml', '_quarto.yaml']
export const BOOK_NAMES = ['_quarto_book.yml', '_quarto_book.yaml']
export const METADATA_NAMES = ['_metadata.yml', '_metadata.yaml']

/** Posix-normalised, leading `./` removed — the form every caller compares on. */
function normalizeRel(rel) {
  return String(rel).replace(/\\/g, '/').replace(/^\.\//, '')
}

/**
 * The `_metadata.yml` chain above a document, nearest first.
 *
 * Quarto applies metadata from every directory between the document and the
 * project root, so the chain is part of what the document renders against even
 * though nothing in the document references it. That is why a dependency scanner
 * cannot find these and this walk is needed instead.
 *
 * Returns relative paths. The caller decides what to do with them — extraction
 * adds them to its file set, membership admits them to the project.
 */
export function metadataChainFor(root, doc) {
  const chain = []
  let dir = dirname(normalizeRel(doc))
  for (;;) {
    for (const name of METADATA_NAMES) {
      const rel = normalizeRel(dir === '.' ? name : `${dir}/${name}`)
      if (existsSync(join(root, rel))) chain.push(rel)
    }
    if (!dir || dir === '.' || dir === '/') break
    dir = dirname(dir)
  }
  return chain
}

/**
 * A tlda BOOK's config: `project.type: tlda`, or any config carrying a `book` key.
 *
 * This is extraction's question — *"is this a tlda book"* — and it is deliberately
 * strict. Widening it would make extraction accept an ordinary Quarto project as a
 * book and then fail further in, where the error no longer names the cause.
 */
export function isBookConfig(parsed) {
  return parsed?.project?.type === 'tlda' || Boolean(parsed?.book)
}

/**
 * ANY Quarto project config, which is membership's question.
 *
 * Membership runs for every qmd project, not only books, so an ordinary paper
 * whose config has a `project` key and no `book` must still resolve. This mirrors
 * `build-quarto-project.mjs`'s `isEligibleQuartoConfig`, which is the reader the
 * build adapter has always used.
 */
export function isAnyProjectConfig(parsed) {
  return parsed?.project?.type === 'tlda' || parsed?.project?.type === 'book'
    || Boolean(parsed?.book) || Boolean(parsed?.project)
}

/**
 * The project config a document renders under, or null.
 *
 * `_quarto.yml` is a link onto `_quarto_book.yml` in this course, and either name
 * is acceptable — so both lists are searched, in that order.
 *
 * TWO CALLERS ASK TWO DIFFERENT QUESTIONS, and that is why eligibility is a
 * parameter rather than a constant. Extraction asks *"is this a tlda book"* and
 * must keep answering null for anything else. Membership asks *"what config does
 * this project have"* and must answer for an ordinary qmd paper — a `project` key
 * with no `book` — which the strict test reports as absent. Collapsing them into
 * one predicate breaks whichever caller did not win.
 *
 * `fallback` is the other half of `build-quarto-project.mjs`'s behaviour: with
 * nothing eligible, return the first config that was at least an object, so a
 * config with neither `project` nor `book` is still its own answer rather than
 * being reported as missing. Off by default, because extraction depends on null.
 *
 * Returns `{ rel, parsed }`. Async because reading and parsing a config is I/O
 * and this is a shared module: the extraction caller is already async, and the
 * daemon's settle path is too.
 */
export async function findQuartoProjectConfig(root, options = {}) {
  // Async wrapper over the sync core. Kept async because `qmd-doc-closure`'s
  // `build()` awaits it, and because a shared module should not force every future
  // caller to care that the read happens to be synchronous.
  return findQuartoProjectConfigSync(root, options)
}

/**
 * The synchronous core, for callers that are themselves synchronous.
 *
 * `qmdDeckRenderRoots` and `declaredRootsOfRevision` are sync and are called from
 * sync paths, so an async-only reader would force an await up through code that
 * has no other reason to be async. Reading at most four small files is what the
 * build adapter has always done here.
 */
export function findQuartoProjectConfigSync(root, { eligible = isBookConfig, fallback = false } = {}) {
  let firstObject = null
  for (const name of [...QUARTO_NAMES, ...BOOK_NAMES]) {
    const abs = join(root, name)
    if (!existsSync(abs)) continue
    let parsed
    try {
      parsed = parseYaml(readFileSync(abs, 'utf8')) ?? null
    } catch (error) {
      // Thrown rather than skipped: an unparseable config is a broken project,
      // and treating it as absent would report "no book config" for a book whose
      // config is merely malformed — a wrong answer in place of a nameable one.
      throw new Error(`${abs}: unparseable YAML: ${error.message}`, { cause: error })
    }
    // An eligible config wins immediately, so a real primary config beats the book
    // file named after it — and the scan stops, which is what keeps a malformed
    // LATER config from throwing on a project whose config was already found.
    if (eligible(parsed)) return { rel: name, parsed }
    if (fallback && firstObject === null && parsed && typeof parsed === 'object') {
      firstObject = { rel: name, parsed }
    }
  }
  return firstObject
}

/**
 * Project name for a manifest item: its filename without the extension.
 *
 * `chapters/chapter-sampling.qmd` becomes `chapter-sampling`. Names are the
 * addressable thing a person types, so the directory is dropped rather than slugged
 * into them — and a collision between two items with the same basename surfaces as
 * "exists, left alone" rather than silently rebinding the first one.
 *
 * Moved here from `cli/tlda.mjs` so the CLI creator and the book-collection
 * reader compute the same name from the same rule. It computes a CANDIDATE name;
 * it never proves an existing same-name project is bound to that root.
 */
export function bookItemProjectName(item) {
  return String(item).split('/').pop().replace(/\.[^.]+$/, '')
}

/** Title from the item name: hyphens to spaces, words capitalised. */
export function bookItemTitle(item) {
  return bookItemProjectName(item).replace(/[-_]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase())
}

/**
 * The `.qmd` roots a book config declares, in manifest order, deduped.
 *
 * Quarto's book list is `book.chapters`, where an entry is a path, a nested list,
 * or a `{ part, chapters }` object — so this descends into `part` and `chapters`
 * and collects every string ending `.qmd`. Non-qmd entries (an `index.md`, a part
 * title) are not roots and are skipped rather than reported.
 *
 * WHY IT IS HERE rather than in the build adapter: this was
 * `build-quarto-project.mjs`'s `declaredRootsOfRevision`, whose only impurity was
 * reading the config. Taking the parsed config as an argument makes it pure, which
 * is what lets the closure adapter stop importing the BUILD adapter — a dependency
 * that would otherwise have dragged the build system into `shared/` behind it.
 *
 * The manifest is not a dependency graph (SPEC §2). This answers which roots exist
 * and in what order; nothing here implies anything builds.
 */
export function bookRootsFrom(parsed) {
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
  visit(parsed?.book?.chapters)
  return [...new Set(roots)]
}

/**
 * Each declared root's structural level, from the actual config nesting.
 *
 * Mirrors `bookRootsFrom`'s traversal — same descent, same `.qmd` filter, same
 * cleaning, first wins — so the key set is identical by construction. The
 * level is positional, never inferred: a `part:` value is a part, anything
 * under a `chapters:` list is a chapter, at any nesting depth. A root that is
 * somehow both keeps whichever the traversal reaches first. Separate function
 * rather than a changed `bookRootsFrom` return so the builder, creator, and
 * deck-roots callers keep the shape they already read.
 */
export function bookRootLevelsFrom(parsed) {
  const levels = new Map()
  const visit = (value, level) => {
    if (typeof value === 'string' && value.toLowerCase().endsWith('.qmd')) {
      const root = value.replace(/\\/g, '/').replace(/^\.?\/+/, '')
      if (!levels.has(root)) levels.set(root, level)
    } else if (Array.isArray(value)) value.forEach(entry => visit(entry, level))
    else if (value && typeof value === 'object') {
      if (value.part) visit(value.part, 'part')
      if (value.chapters) visit(value.chapters, 'chapter')
    }
  }
  visit(parsed?.book?.chapters, 'chapter')
  return levels
}

// WHERE R RUNS. Quarto executes a document's chunks in that document's own
// directory unless the project declares `project: execute-dir: project`, and a
// course writes its reads that way (`read.csv("../data/x.csv")` from
// `homework/`). An include is pasted into the document that includes it, so its
// chunks run in that document's directory, and a script a chunk `source()`s runs
// there too. So an execution-time read resolves from the rendered document's
// directory (the walk's carried base), or from the project root under
// `execute-dir: project`.
//
// The setting is read from the configuration Quarto merges for this render
// (src/project/project-profile.ts):
// - the active profiles: the profile the build passes for this root
//   (`renderProfile`, from quartoRootProfile in qmd-deck-roots.mjs), which
//   replaces any other selection; else `profile: default:` from
//   `_quarto.yml.local`, else from the project config. No build sets
//   QUARTO_PROFILE and the process environment is not read; Quarto's dotenv
//   selection is not modelled either;
// - each `profile: group:` with no active member activates its first member;
// - profiles merge over the project config first-listed-wins, and
//   `_quarto.yml.local` merges over everything.
// An unreadable config is the build's to report; the walk then reads as
// Quarto's default.
//
// Read by project sync (markdown-deps.mjs) and the extraction closure
// (qmd-doc-closure.mjs) alike. `source(path, chdir = TRUE)` runs the script in
// its own directory; that argument is not modelled, and a sourced script's
// reads resolve where the sourcing chunk runs.
export function executesFromProjectRoot(root, renderProfile = null) {
  try {
    const found = findQuartoProjectConfigSync(root, { fallback: true })
    if (!found) return false
    const readYaml = names => {
      for (const name of names) {
        const file = join(root, name)
        if (existsSync(file)) return parseYaml(readFileSync(file, 'utf8')) ?? {}
      }
      return null
    }
    const local = readYaml(['_quarto.yml.local', '_quarto.yaml.local'])
    const listed = value => (Array.isArray(value) ? value : String(value ?? '').split(','))
      .map(name => String(name).trim()).filter(Boolean)
    const active = renderProfile ? [renderProfile]
      : listed(local?.profile?.default ?? found.parsed?.profile?.default)
    const groups = found.parsed?.profile?.group
    const groupList = Array.isArray(groups) ? (groups.every(Array.isArray) ? groups : [groups]) : []
    for (const group of groupList) {
      const members = listed(group)
      if (members.length && !members.some(name => active.includes(name))) active.push(members[0])
    }
    let executeDir = found.parsed?.project?.['execute-dir']
    for (const name of [...active].reverse()) {
      const value = readYaml([`_quarto-${name}.yml`, `_quarto-${name}.yaml`])?.project?.['execute-dir']
      if (value !== undefined) executeDir = value
    }
    if (local?.project?.['execute-dir'] !== undefined) executeDir = local.project['execute-dir']
    return executeDir === 'project'
  } catch {
    return false
  }
}
