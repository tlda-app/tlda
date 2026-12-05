// The qmd format adapter: what configuration and content does one Quarto document
// need.
//
// WHY IT IS IN shared/. Two consumers ask this question from different layers —
// extraction, through `server/lib/qmd-doc-closure.mjs`, and project membership in
// `daemon/`. The daemon cannot import from `server/lib`, because `AGENTS.md` has
// the server and the daemon deploying independently with a staged procedure for
// even removing a field from their wire. The adapter sitting under `server/lib` was
// the defect; `shared/` is the layer both consumers already import from.
//
// MOVED WHOLE, AND THAT IS THE POINT. An earlier attempt to move the pieces hit
// `collectQuartoRefs`, which is 56 lines with five class collaborators and cannot
// become a function without being rewritten. Moving the CLASS keeps every method a
// method: no walk/accumulate split, no method-to-function conversion. The three
// readers that live in `server/lib` are injected (see the constructor) rather than
// moved, so nothing follows this module across the boundary.
//
// EXTRACTION POLICY IS NOT HERE. `materializeDocClosure` — writing the tree,
// producing a standalone `_quarto.yml`, carrying fonts and `_extensions` — stays
// with the extraction caller. This answers what a document needs; what to DO with
// that answer belongs to whoever asked.
/**
 * qmd-doc-closure.mjs — the transitive closure of one Quarto document (book
 * chapter or deck) for standalone extraction.
 *
 * A chapter is not one file: it renders against its includes, images, sourced
 * scripts, data, the metadata chain above it, the book config, and the
 * theme/filters/extensions/math those configs name. A deck is the same with
 * the slides profile in place of the book config. This module computes that
 * set from a course checkout so `bin/extract-qmd-project.mjs` can materialize
 * it into a fresh one-document project that renders with no reference to the
 * course.
 *
 * Built on the existing scanners, not beside them:
 * - `scanMarkdownDeps` (shared/markdown-deps.mjs) for the per-file reference
 *   scan — the same patterns the build-dependency map and the bundling callers
 *   use. The extraction policy differs from both: navigation links to other
 *   .qmd/.md pages are NOT followed (following one would pull another chapter
 *   into a standalone document), while navigation links to non-markdown files
 *   ARE (a linked zip or csv is content of this page). The module's own comment
 *   draws the build/bundle line; this is the bundle side of it with the
 *   chapter-pulling edge removed.
 * - `qmdChunkSourcedFiles` (qmd-deck-roots.mjs) for `source(...)` edges.
 * - `bookRootsFrom` (shared) / `qmdDeckRenderRoots` to confirm the selected file is a
 *   declared chapter or deck.
 * - `isSourceFilePath`/`isQuartoRenderOutput` (shared/source-manifest.mjs) for
 *   admission: everything beside the document except what a render produced.
 *
 * Chunk data literals (`read.csv("data/x.csv")`, any read in
 * RECOGNISED_READ_FUNCTIONS, shared/markdown-deps.mjs) are followed when the
 * path is a plain string literal. The engine deliberately does not resolve
 * computed paths, and neither does this: a data literal that is missing or
 * absolute is a WARNING, not a failure — R code guards loads with `exists()`,
 * so absence here does not prove absence at render. The build arbitrates. A
 * `source()` literal is code, not data, and a missing one fails.
 *
 * Four rules are load-bearing:
 * - REFERENCED PATHS, RESOLVED BYTES. Each entry maps the path as written
 *   (`homework/custom-callout.lua`, which is a link onto
 *   `solution-callout.lua`) to the bytes behind it. The fresh tree satisfies
 *   every reference lexically and contains no symlinks, so a dangling or
 *   escaping course link fails here — naming the referrer — instead of
 *   arriving as a broken entry.
 * - CONTAINMENT. A reference resolving outside the course root fails rather
 *   than pulling a foreign file in. Same rule as `qmdLinkCanonicalizer`.
 * - MISSING IS FATAL (for markdown and config refs). A reference to a file
 *   that is not there fails with the referrer attached. The extraction that
 *   prompted this module copied a tree with dangling links and rewrote asset
 *   refs to absolute book URLs; both failure modes are refusals here.
 * - LAYOUT PRESERVED. Every file materializes at its course-relative path, so
 *   relative refs (`../class.scss`) keep working with nothing rewritten —
 *   which is what "no cross-project URLs" means mechanically.
 */

import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'

import { scanMarkdownDeps } from './markdown-deps.mjs'
import { READER_PROFILE_FILES, quartoRootProfile, readReaderOptIn } from './qmd-deck-roots.mjs'
import { BOOK_NAMES, METADATA_NAMES, QUARTO_NAMES, bookRootsFrom, executesFromProjectRoot, findQuartoProjectConfig, findQuartoProjectConfigSync, isAnyProjectConfig, metadataChainFor } from './quarto-project-config.mjs'
import { isQuartoRenderOutput, isSourceFilePath } from './source-manifest.mjs'

const QMD_PROFILE_NAMES = ['_quarto-slides.yml', '_quarto-slides.yaml', '_quarto-supplemental.yml', '_quarto-supplemental.yaml']
const MARKDOWN_EXT = /\.(?:md|markdown|qmd)$/i
const FILE_EXT_REF = /\.(?:lua|py|r|sh|bash|js|mjs|css|scss|sass|html|tex|bib|csl|json|yml|yaml)$/i

// Base formats a format extension can be composed with: `format:
// r-wasm/live-revealjs` is extension `r-wasm/live` on base `revealjs`, so the
// directory is `_extensions/r-wasm/live`; bare `live-html` is extension `live`
// on base `html`, found under any org. Tried after the literal directory.
const FORMAT_BASE_SUFFIXES = [
  'revealjs', 'dashboard', 'html', 'pdf', 'docx', 'pptx', 'ipynb', 'gfm',
  'commonmark', 'markdown', 'epub', 'odt', 'rtf', 'tex', 'typst',
]

// Quarto keys whose string values name project files. Deliberately a closed
// list: harvesting every string would sweep in `reference-location: document`
// and `crossref.sec-prefix: Slide`, which are words, not paths.
const PATH_KEYS = new Set([
  'theme', 'css', 'js', 'bibliography', 'csl', 'template',
  'logo', 'cover-image', 'favicon', 'mainfont', 'sansfont', 'monofont',
  'include-in-header', 'include-before-body', 'include-after-body',
  'include-in-footer', 'header-includes-before-body',
  'template-partials', 'format-resources', 'resource-path',
])

// Book-config keys carried into a standalone chapter's _quarto.yml. Everything
// else stays behind: `project` (replaced with type default), `book` (the
// chapter list is meaningless standalone), `pre-render` (course assembly, not
// render input), `resources` (publication copies, not render input).
const CHAPTER_QUARTO_KEYS = ['filters', 'format', 'knitr', 'webr', 'execute']

// What a script named by `pre-render`/`post-render` loads, by plain string
// literal only -- the same policy as the chunk scan above. The build renders from
// a synced copy, so a module the hook imports must travel with the hook; a path
// the script computes (`join(ROOT, 'katex-assets', ...)`) is beyond a static scan
// and is not guessed at.
// - JavaScript: relative `import`/`export ... from`, `import()`, `require()`;
//   resolved against the script's directory, as node resolves them. A file the
//   script reads by `new URL('x', import.meta.url)` (alone or inside
//   `fileURLToPath`), node's module-relative resource idiom and the counterpart
//   of Python's `with_name`, resolves against the script's directory too.
// - Python: `Path(__file__).with_name('x')` against the script's directory, and a
//   top-level `import x` / `from x import` that names a sibling `x.py` (python puts
//   the script's directory on `sys.path`; anything else is stdlib or installed).
// - R: `source("x.R")`, resolved against the project root, which is the working
//   directory quarto runs a project script in.
const JS_SCRIPT_EXT = /\.(?:mjs|cjs|js|ts|mts|cts)$/i
const JS_SCRIPT_IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(['"])(\.{1,2}\/[^'"\n]+)\1/g
const JS_SCRIPT_RESOURCE = /\bnew\s+URL\s*\(\s*(['"])([^'"\n]+)\1\s*,\s*import\.meta\.url\s*\)/g
const PY_SCRIPT_WITH_NAME = /\.with_name\(\s*(['"])([^'"\n/\\]+)\1\s*\)/g
const PY_SCRIPT_MODULE = /^[ \t]*(?:from[ \t]+([A-Za-z_]\w*)[ \t.]|import[ \t]+([A-Za-z_]\w*(?:[ \t]*,[ \t]*[A-Za-z_]\w*)*))/gm
const R_SCRIPT_SOURCE = /(?:^|[^\w.])source\s*\(\s*(['"])([^'"\n]+)\1/g

// The course path a reference finally names, following its symlinks as far as
// they exist: `shared/x.qmd` linked to `gen/x.qmd` names `gen/x.qmd`, whether
// or not that file has been generated yet. Null when it leaves the course.
function linkTargetPath(root, rel) {
  let parts = normalizeRel(rel).split('/').filter(Boolean)
  const done = []
  for (let hops = 0; parts.length && hops < 64; hops++) {
    const next = [...done, parts[0]]
    let stats = null
    try { stats = lstatSync(join(root, ...next)) } catch { break }
    if (!stats.isSymbolicLink()) { done.push(parts.shift()); continue }
    const target = readlinkSync(join(root, ...next))
    const joined = normalizeRel(target.startsWith('/') ? relative(root, target) : join(...done, target))
    if (!joined || joined.startsWith('../') || joined === '..') return null
    parts = [...joined.split('/').filter(Boolean), ...parts.slice(1)]
    done.length = 0
  }
  return normalizeRel([...done, ...parts].join('/'))
}

// Of `rels` (course-relative), those the course's git ignores, or null when
// git cannot say: not a git checkout, git unavailable, or a repository that
// tracks nothing under the course (a dotfiles repository in a home directory
// that ignores `*` is not the course's git). A monorepo that tracks the
// course's files is. The caller's git environment is not inherited.
function gitIgnoredPaths(root, rels) {
  if (!rels.length) return new Set()
  const env = { ...process.env }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[key]
  const git = args => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 })
  const tracked = git(['ls-files', '-z', '--', '.'])
  if (tracked.error || tracked.status !== 0 || !tracked.stdout) return null
  // check-ignore prints each ignored path exactly as it was given.
  const byArgument = new Map(rels.map(rel => [join(root, rel), rel]))
  const result = git(['check-ignore', '--', ...byArgument.keys()])
  if (result.error || (result.status !== 0 && result.status !== 1)) return null
  return new Set(result.stdout.split('\n').filter(line => byArgument.has(line)).map(line => byArgument.get(line)))
}

export class DocClosureError extends Error {
  constructor(message) {
    super(message)
    this.name = 'DocClosureError'
  }
}

function toPosix(rel) {
  return String(rel || '').replace(/\\/g, '/')
}

function normalizeRel(rel) {
  return toPosix(rel).replace(/^\.?\/+/, '').replace(/\/+$/, '')
}

function isExternalRef(ref) {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref)
}

function looksLikePath(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed || trimmed.includes('\n')) return false
  if (isExternalRef(trimmed)) return false
  return trimmed.includes('/') || trimmed.includes('\\')
    || trimmed.startsWith('.') || FILE_EXT_REF.test(trimmed)
}

function shouldSkipTreeEntry(name) {
  if (name === '.git' || name === 'node_modules' || name === '_freeze') return true
  return name.startsWith('.')
}

/**
 * The admission test for one closure candidate: the same rule the qmd link
 * path pushes by (everything except render output), plus the extraction-only
 * skips — dotfiles (AppleDouble `._*.qmd` stubs are committed in this course
 * and match deck globs) and `_freeze` (a fresh project renders cold; the
 * course freeze is keyed to the whole book).
 */
function admitFile(rel, doc) {
  const normalized = normalizeRel(rel)
  if (!normalized || normalized.startsWith('../')) return false
  if (basename(normalized).startsWith('.')) return false
  if (normalized === '_freeze' || normalized.startsWith('_freeze/')) return false
  return isSourceFilePath(normalized, { format: 'qmd', mainFile: doc })
}

function readYamlFile(abs) {
  try {
    return parseYaml(readFileSync(abs, 'utf8')) ?? null
  } catch (error) {
    throw new DocClosureError(`${abs}: unparseable YAML: ${error.message}`)
  }
}

function frontMatterOf(content) {
  const match = String(content || '').match(/^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match) return null
  try {
    return parseYaml(match[1]) ?? null
  } catch (error) {
    throw new DocClosureError(`document front matter is unparseable YAML: ${error.message}`)
  }
}

export class DocClosureBuilder {
  /**
   * `deps` carries the three readers this adapter cannot import.
   *
   * They live in `server/lib` — `course-book-spec.mjs` and `qmd-deck-roots.mjs` —
   * and this module is reachable from the daemon, which cannot import from there.
   * Injecting them is what let the class move WITHOUT its methods changing shape.
   *
   * Checked here, loudly. A missing reader would otherwise surface as a
   * `TypeError` deep in the walk, naming a property rather than the contract.
   */
  constructor(courseDir, docRel, deps, options = {}) {
    for (const name of ['deriveCourseBookSpec', 'qmdDeckRenderRoots', 'qmdChunkSourcedFiles']) {
      if (typeof deps?.[name] !== 'function') {
        throw new DocClosureError(
          `DocClosureBuilder requires deps.${name}; got ${deps?.[name] === undefined ? 'undefined' : typeof deps[name]}. `
          + 'Construct through server/lib/qmd-doc-closure.mjs, which supplies all three.')
      }
    }
    this.deps = deps
    // EXTRACTION REFUSES AN INCOMPLETE CLOSURE; MEMBERSHIP MUST NOT. Extraction is
    // materializing a tree that has to build, so a reference resolving to nothing is
    // fatal. Membership answers "what belongs to this project", where a link to a
    // render output — `index.qmd` -> `homework/homework-calibration.html` — is
    // ordinary and the file is legitimately absent from source. Same walk, opposite
    // disposition, so the disposition is the caller's. Default refuses, so extraction
    // is unchanged by this existing.
    this.requireComplete = options.requireComplete !== false
    this.root = resolve(courseDir)
    this.rootReal = realpathSync(this.root)
    this.doc = normalizeRel(docRel)
    // Fresh-tree relative path -> absolute course path of the bytes behind it.
    this.sources = new Map()
    this.missing = []
    this.outside = []
    this.warnings = []
    this.formatRefs = new Map()
    this.scannedScripts = new Set()
    this.shortFormatRefs = new Map()
    this.filterRefs = new Map()
  }

  fail(message) {
    throw new DocClosureError(message)
  }

  /**
   * Resolve a reference written in `fromRel`. Returns `{ refPath, realAbs }` —
   * the lexical fresh-tree path and the absolute path of the bytes — or null
   * for external refs. Unresolvable and escaping refs are recorded for the
   * loud failure in build().
   */
  // `baseDir` is the directory a relative ref is read against: the referring
  // file's own by default; inside an include, the including document's.
  resolve(fromRel, rawRef, baseDir = dirname(fromRel)) {
    const ref = String(rawRef || '').split(/[#?]/)[0].trim().replace(/^<|>$/g, '')
    if (!ref || isExternalRef(ref)) return null
    // Quarto reads a reference beginning with `/` against the PROJECT ROOT, not
    // the including file's directory. Joining it to the directory instead is how
    // `shared/shared-code.qmd`'s `{{< include /shared/shared-style.qmd >}}`
    // became `chapters/shared/shared/shared-style.qmd` and failed every closure
    // in the course. `normalizeRel` already strips the leading slash.
    const refPath = ref.startsWith('/')
      ? normalizeRel(ref)
      : normalizeRel(join(baseDir, ref))
    if (!refPath || refPath.startsWith('../')) {
      this.outside.push({ from: fromRel, ref: String(rawRef), real: `(lexical escape: ${refPath || ref})` })
      return null
    }
    let realAbs
    try {
      realAbs = realpathSync(join(this.root, refPath))
    } catch {
      this.missing.push({ from: fromRel, ref: String(rawRef), path: refPath })
      return null
    }
    const realRel = toPosix(relative(this.rootReal, realAbs))
    if (!realRel || realRel.startsWith('..')) {
      this.outside.push({ from: fromRel, ref: String(rawRef), real: realAbs })
      return null
    }
    return { refPath, realAbs }
  }

  addFile(refPath, realAbs) {
    const normalized = normalizeRel(refPath)
    if (!admitFile(normalized, this.doc)) return
    let stat
    try {
      stat = statSync(realAbs)
    } catch {
      return
    }
    if (!stat.isFile()) return
    if (!this.sources.has(normalized)) this.sources.set(normalized, realAbs)
  }

  addTree(refPath, realAbs) {
    const normalized = normalizeRel(refPath)
    const seen = new Set()
    const walk = (dirReal, dirFresh) => {
      if (seen.has(dirReal)) return
      seen.add(dirReal)
      for (const entry of readdirSync(dirReal, { withFileTypes: true })) {
        if (shouldSkipTreeEntry(entry.name)) continue
        const entryReal = join(dirReal, entry.name)
        const entryFresh = normalizeRel(`${dirFresh}/${entry.name}`)
        let stat
        try {
          stat = statSync(entryReal)
        } catch {
          continue
        }
        if (stat.isDirectory()) {
          if (entry.name.endsWith('_files') || entry.name.endsWith('_cache')) continue
          if (entry.name === '_site' || entry.name === '_book' || entry.name.startsWith('_book-') || entry.name === '.quarto') continue
          walk(entryReal, entryFresh)
        } else if (stat.isFile()) {
          if (admitFile(entryFresh, this.doc) && !this.sources.has(entryFresh)) {
            this.sources.set(entryFresh, entryReal)
          }
        }
      }
    }
    walk(realAbs, normalized)
  }

  addTreeOrFile(fromRel, ref, resolved) {
    let stat
    try {
      stat = statSync(resolved.realAbs)
    } catch {
      this.missing.push({ from: fromRel, ref: String(ref), path: resolved.refPath })
      return
    }
    if (stat.isDirectory()) {
      this.addTree(resolved.refPath, resolved.realAbs)
      return
    }
    // A file inside an extension pulls the whole extension directory: the
    // filter resolves sibling resources (drawable.lua injects drawable.js and
    // drawable.css) against its extension root, so the file alone renders
    // broken. The nearest _extension.yml upward marks the root.
    const extRoot = this.extensionRootFor(resolved.refPath, resolved.realAbs)
    if (extRoot) this.addTree(extRoot.refPath, extRoot.realAbs)
    else this.addFile(resolved.refPath, resolved.realAbs)
  }

  extensionRootFor(refPath, realAbs) {
    const parts = normalizeRel(refPath).split('/')
    const scopeIndex = parts.lastIndexOf('_extensions')
    if (scopeIndex < 0) return null
    let dir = dirname(realAbs)
    for (;;) {
      if (existsSync(join(dir, '_extension.yml'))) {
        // Fresh path keeps the referenced prefix: ascend the same number of
        // levels from the file as the real tree ascended to the ext root.
        const levels = toPosix(relative(dir, dirname(realAbs))).split('/').filter(part => part && part !== '.').length
        const fresh = parts.slice(0, parts.length - 1 - levels).join('/')
        return { refPath: fresh, realAbs: dir }
      }
      const parent = dirname(dir)
      if (parent === dir) return null
      const rel = toPosix(relative(this.rootReal, parent))
      if (rel.startsWith('..') || !rel.split('/').includes('_extensions')) return null
      dir = parent
    }
  }

  // QUARTO DOES NOT REBASE INSIDE AN INCLUDE (measured; see markdown-deps.mjs):
  // an included file's text is pasted into the including document, so its
  // relative refs, and the chunks R runs, resolve from the including
  // document's directory. Each queue entry carries that base; an include
  // inherits it, the seed document starts from its own directory. R runs
  // there too, or at the project root under execute-dir: project
  // (executesFromProjectRoot, shared with project sync). A file is walked once
  // per (file, base): from two bases it names different files.
  contentWalk() {
    const visited = new Set()
    const runsFromRoot = executesFromProjectRoot(this.root, quartoRootProfile(this.root, this.doc))
    const queue = [{ rel: this.doc, base: dirname(normalizeRel(this.doc)) }]
    while (queue.length > 0) {
      const entry = queue.shift()
      const current = normalizeRel(entry.rel)
      const base = entry.base
      const runDir = runsFromRoot ? '.' : base
      if (!current || visited.has(`${current}\0${base}`)) continue
      visited.add(`${current}\0${base}`)
      const currentAbs = join(this.root, current)
      if (!existsSync(currentAbs) || !statSync(currentAbs).isFile()) {
        this.missing.push({ from: '(seed)', ref: current, path: current })
        continue
      }
      this.addFile(current, realpathSync(currentAbs))
      const content = readFileSync(currentAbs, 'utf8')
      const baseDir = dirname(currentAbs)
      const narrow = scanMarkdownDeps(content, baseDir, { includeNavigationLinks: false })
      const wide = scanMarkdownDeps(content, baseDir, { includeNavigationLinks: true })
      const narrowRefs = new Set(narrow.map(dep => dep.ref))
      for (const dep of narrow) {
        // A chunk's literal data read (scanMarkdownDeps' RECOGNISED_READ_FUNCTIONS,
        // the one list) follows the chunk-data rule: a missing file warns. A
        // sourced script is code and stays a content reference, fatal when missing.
        if (dep.kind === 'exec' && dep.readFunction !== 'source') this.followChunkDataRef(current, dep.ref, runDir)
        else this.followContentRef(current, dep.ref, queue, true, dep.kind === 'exec' ? runDir : base, dep.kind)
      }
      for (const dep of wide) {
        if (narrowRefs.has(dep.ref)) continue
        // A navigation link: followed only when its target is not another
        // markdown page. `[text](chapter.qmd)` names a page that renders on its
        // own; `[data](run.zip)` names bytes this page needs.
        const bare = String(dep.ref || '').split(/[#?]/)[0].trim().replace(/^<|>$/g, '')
        if (MARKDOWN_EXT.test(bare)) continue
        this.followContentRef(current, dep.ref, queue, false, base, dep.kind)
      }
      // Root-relative, resolved from the directory R runs in (inline
      // `r source(...)` included, which the fenced scan above does not see).
      for (const sourced of this.deps.qmdChunkSourcedFiles(current, this.root, runDir)) {
        const refPath = normalizeRel(sourced)
        if (!refPath || refPath.startsWith('../')) continue
        let realAbs
        try {
          realAbs = realpathSync(join(this.root, refPath))
        } catch {
          this.missing.push({ from: current, ref: `source(${sourced})`, path: refPath })
          continue
        }
        const realRel = toPosix(relative(this.rootReal, realAbs))
        if (!realRel || realRel.startsWith('..')) {
          this.outside.push({ from: current, ref: `source(${sourced})`, real: realAbs })
          continue
        }
        if (!existsSync(realAbs) || !statSync(realAbs).isFile()) {
          this.missing.push({ from: current, ref: `source(${sourced})`, path: refPath })
          continue
        }
        this.addFile(refPath, realAbs)
      }
    }
  }

  followContentRef(from, ref, queue, markdownOk, base = dirname(from), kind = 'ref') {
    const bare = String(ref || '').split(/[#?]/)[0].trim().replace(/^<|>$/g, '')
    if (!bare || isExternalRef(bare)) return
    // An image or other resource inside an include that exists only beside the
    // include, not where Quarto reads it, renders as a broken resource rather
    // than failing the build: carry the file beside the include and warn. A
    // nested include or a sourced script that resolves nowhere fails the
    // render, so it still refuses below.
    // A link to a page the build has not rendered yet (an absent .html whose
    // .qmd sibling is in the course) names render output, not source: nothing
    // to carry, and not a missing file. A committed .html is carried as any
    // file is, and a path leaving the course is resolve()'s to refuse.
    const written = bare.startsWith('/') ? normalizeRel(bare) : normalizeRel(join(base, bare))
    if (/\.html?$/i.test(written) && written && !written.startsWith('../') && written !== '..'
      && !existsSync(join(this.root, written))
      && existsSync(join(this.root, written.replace(/\.html?$/i, '.qmd')))) {
      this.warnings.push(`${from}: ${bare} is the rendered page of ${written.replace(/\.html?$/i, '.qmd')}, render output not present; not carried`)
      return
    }
    const ownDir = dirname(from)
    if (base !== ownDir && !bare.startsWith('/') && kind !== 'include' && kind !== 'exec' && !MARKDOWN_EXT.test(bare)
      && !existsSync(join(this.root, normalizeRel(join(base, bare))))
      && existsSync(join(this.root, normalizeRel(join(ownDir, bare))))) {
      this.warnings.push(`${from}: ${bare} is not where Quarto reads it (${normalizeRel(join(base, bare))}); carried from beside the include (${normalizeRel(join(ownDir, bare))})`)
      base = ownDir
    }
    const resolved = this.resolve(from, bare, base)
    if (!resolved) return
    if (!existsSync(resolved.realAbs)) {
      this.missing.push({ from, ref: String(ref), path: resolved.refPath })
      return
    }
    if (statSync(resolved.realAbs).isDirectory()) return
    if (MARKDOWN_EXT.test(resolved.refPath)) {
      // An include keeps the including document's base; anything else is read
      // from its own directory.
      if (markdownOk) queue.push({ rel: resolved.refPath, base: kind === 'include' ? base : dirname(resolved.refPath) })
      return
    }
    this.addFile(resolved.refPath, resolved.realAbs)
  }

  followChunkDataRef(from, rawRef, base = dirname(from)) {
    const ref = String(rawRef || '').trim()
    if (!ref || isExternalRef(ref)) return
    if (ref.startsWith('/') || ref.startsWith('~')) {
      this.warnings.push(`${from}: chunk data path is absolute, not closurized: ${ref}`)
      return
    }
    const refPath = normalizeRel(join(base, ref))
    if (!refPath || refPath.startsWith('../')) {
      this.warnings.push(`${from}: chunk data path escapes the course root: ${ref}`)
      return
    }
    let realAbs
    try {
      realAbs = realpathSync(join(this.root, refPath))
    } catch {
      this.warnings.push(`${from}: chunk data file is missing (the render guards some loads; the build arbitrates): ${ref}`)
      return
    }
    const realRel = toPosix(relative(this.rootReal, realAbs))
    if (!realRel || realRel.startsWith('..')) {
      this.warnings.push(`${from}: chunk data path escapes the course root: ${ref}`)
      return
    }
    if (existsSync(realAbs) && statSync(realAbs).isFile()) this.addFile(refPath, realAbs)
  }

  /**
   * Add what a project script loads, transitively (see JS_SCRIPT_IMPORT and
   * neighbours). A missing import or `source()` target is recorded like any
   * missing reference, so membership watches for its creation. A reference
   * leaving the project is a warning, not the containment failure a config
   * reference gets: a script reaching outside is the script's business at run
   * time, and refusing would take the whole project's membership down with it.
   */
  followScriptRefs(scriptRel, scriptAbs) {
    const rel = normalizeRel(scriptRel)
    if (this.scannedScripts.has(rel)) return
    this.scannedScripts.add(rel)
    let content
    try {
      if (!statSync(scriptAbs).isFile()) return
      content = readFileSync(scriptAbs, 'utf8')
    } catch {
      return
    }
    const follow = (ref, refPath, required) => {
      if (!refPath || refPath.startsWith('../')) {
        this.warnings.push(`${rel}: script reference leaves the project, not followed: ${ref}`)
        return
      }
      const abs = join(this.root, refPath)
      if (!required && !existsSync(abs)) return
      const resolved = this.resolve(rel, `/${refPath}`)
      if (!resolved) return
      this.addTreeOrFile(rel, ref, resolved)
      this.followScriptRefs(resolved.refPath, resolved.realAbs)
    }
    const fromScriptDir = ref => normalizeRel(join(dirname(rel), ref))
    if (JS_SCRIPT_EXT.test(rel)) {
      for (const match of content.matchAll(JS_SCRIPT_IMPORT)) {
        let refPath = fromScriptDir(match[2])
        // CommonJS and TypeScript resolve an extensionless specifier by trying
        // extensions; the first that exists is the file loaded.
        if (!/\.[^/]+$/.test(refPath) && !existsSync(join(this.root, refPath))) {
          refPath = ['.mjs', '.js', '.cjs', '.ts', '/index.js', '/index.mjs']
            .map(ext => `${refPath}${ext}`)
            .find(candidate => existsSync(join(this.root, candidate))) || refPath
        }
        follow(match[2], refPath, true)
      }
      for (const match of content.matchAll(JS_SCRIPT_RESOURCE)) {
        const ref = match[2].split(/[#?]/)[0].trim()
        if (!ref || isExternalRef(ref) || ref.startsWith('/')) continue
        follow(match[2], fromScriptDir(ref), true)
      }
    } else if (/\.py$/i.test(rel)) {
      for (const match of content.matchAll(PY_SCRIPT_WITH_NAME)) follow(match[2], fromScriptDir(match[2]), true)
      for (const match of content.matchAll(PY_SCRIPT_MODULE)) {
        const modules = match[1] ? [match[1]] : match[2].split(',').map(name => name.trim())
        for (const name of modules) follow(`${name}.py`, fromScriptDir(`${name}.py`), false)
      }
    } else if (/\.r$/i.test(rel)) {
      for (const match of content.matchAll(R_SCRIPT_SOURCE)) {
        const ref = match[2].trim()
        if (isExternalRef(ref) || ref.startsWith('/') || ref.startsWith('~')) {
          this.warnings.push(`${rel}: script source() path is absolute or remote, not followed: ${ref}`)
          continue
        }
        follow(ref, normalizeRel(ref), true)
      }
    }
  }

  followScssImports(from, content) {
    for (const match of content.matchAll(/@(?:import|use|forward)\s+(['"])([^'"]+)\1/g)) {
      const ref = match[2].trim()
      if (!ref || isExternalRef(ref) || ref.startsWith('url(')) continue
      let resolved = this.resolve(from, ref)
      if (!resolved && !basename(ref).startsWith('_')) {
        // The scss partial rule: `@use "tokens"` reads `_tokens.scss`.
        const dir = dirname(ref)
        const partial = (dir === '.' ? '' : `${dir}/`) + `_${basename(ref)}`
        const withExt = /\.(scss|sass|css)$/i.test(partial) ? partial : `${partial}.scss`
        // Drop the miss the first attempt recorded: the partial is the real
        // candidate, not a second miss.
        this.missing.pop()
        resolved = this.resolve(from, withExt)
      }
      if (!resolved) continue
      if (existsSync(resolved.realAbs) && statSync(resolved.realAbs).isFile()) {
        this.addFile(resolved.refPath, resolved.realAbs)
      }
    }
  }

  metadataChain() {
    // The WALK moved to `shared/quarto-project-config.mjs` so the daemon can ask
    // the same question; the `addFile` stays here because the file set is this
    // class's. Same chain, same order.
    const chain = metadataChainFor(this.root, this.doc)
    for (const rel of chain) this.addFile(rel, realpathSync(join(this.root, rel)))
    return chain
  }

  extensionScopeDirs(fromRel) {
    // Quarto searches `_extensions` upward from the input file.
    const scopes = []
    let dir = dirname(fromRel)
    for (;;) {
      scopes.push(dir === '.' ? '_extensions' : `${dir}/_extensions`)
      if (!dir || dir === '.' || dir === '/') break
      dir = dirname(dir)
    }
    return scopes
  }

  findExtensionDir(short) {
    // Both layouts: `_extensions/<name>` (image-toggle, tlda) and
    // `_extensions/<org>/<name>` (r-wasm/live, davidahirshberg/svgzoom).
    for (const scope of this.extensionScopeDirs(this.doc)) {
      const scopeAbs = join(this.root, scope)
      if (!existsSync(scopeAbs) || !statSync(scopeAbs).isDirectory()) continue
      const direct = normalizeRel(`${scope}/${short}`)
      if (existsSync(join(this.root, direct)) && statSync(join(this.root, direct)).isDirectory()) {
        return { refPath: direct, realAbs: realpathSync(join(this.root, direct)) }
      }
      for (const org of readdirSync(scopeAbs)) {
        if (shouldSkipTreeEntry(org)) continue
        const refPath = normalizeRel(`${scope}/${org}/${short}`)
        const abs = join(this.root, refPath)
        if (existsSync(abs) && statSync(abs).isDirectory()) {
          return { refPath, realAbs: realpathSync(abs) }
        }
      }
    }
    return null
  }

  resolveFormatExtensions() {
    // Resolved once per format name from the DOCUMENT's scope chain: quarto
    // looks extensions up from the input document, not from the yaml file that
    // names them, and the profile and metadata name the same one.
    const scopes = this.extensionScopeDirs(this.doc)
    for (const [name, from] of this.formatRefs) {
      const match = String(name).match(/^([^/]+)\/(.+)$/)
      if (!match) continue
      const [, org, rest] = match
      const candidates = [rest]
      for (const base of FORMAT_BASE_SUFFIXES) {
        if (rest.endsWith(`-${base}`) && rest.length > base.length + 1) {
          candidates.push(rest.slice(0, -(base.length + 1)))
        }
      }
      let found = null
      for (const scope of scopes) {
        for (const candidate of candidates) {
          for (const refPath of [normalizeRel(`${scope}/${org}/${candidate}`), normalizeRel(`${scope}/${candidate}`)]) {
            const abs = join(this.root, refPath)
            if (existsSync(abs) && statSync(abs).isDirectory()) {
              found = { refPath, realAbs: realpathSync(abs) }
              break
            }
          }
          if (found) break
        }
        if (found) break
      }
      if (!found) {
        this.missing.push({ from, ref: `format ${name}`, path: `_extensions/${org}/${rest}` })
        continue
      }
      this.addTree(found.refPath, found.realAbs)
    }
    for (const [short, from] of this.shortFormatRefs) {
      const found = this.findExtensionDir(short)
      if (!found) {
        this.missing.push({ from, ref: `format ${short}-<base>`, path: `_extensions/*/*/${short}` })
        continue
      }
      this.addTree(found.refPath, found.realAbs)
    }
  }

  resolveShortFilters() {
    for (const [short, from] of this.filterRefs) {
      const found = this.findExtensionDir(short)
      if (!found) {
        this.missing.push({ from, ref: `filter ${short}`, path: `_extensions/*/*/${short}` })
        continue
      }
      this.addTree(found.refPath, found.realAbs)
    }
  }

  noteFormatName(fromRel, name) {
    const format = String(name || '').trim()
    if (!format) return
    if (format.includes('/')) {
      if (!this.formatRefs.has(format)) this.formatRefs.set(format, fromRel)
      return
    }
    // Bare `<ext>-<base>`: an unpinned extension format. Plain builtins (`html`,
    // `revealjs`, `pdf`) carry no dash-base and are quarto's own business.
    const dash = format.lastIndexOf('-')
    if (dash > 0 && FORMAT_BASE_SUFFIXES.includes(format.slice(dash + 1))) {
      const short = format.slice(0, dash)
      if (!this.shortFormatRefs.has(short)) this.shortFormatRefs.set(short, fromRel)
    }
  }

  collectQuartoRefs(fromRel, node, keyPath = []) {
    if (Array.isArray(node)) {
      const parentKey = keyPath[keyPath.length - 1]
      for (const item of node) {
        if (parentKey === 'filters' && typeof item === 'string') {
          const trimmed = item.trim()
          if (!trimmed || isExternalRef(trimmed)) continue
          if (looksLikePath(trimmed)) {
            const resolved = this.resolve(fromRel, trimmed)
            if (resolved) this.addTreeOrFile(fromRel, `filter ${trimmed}`, resolved)
          } else if (!this.filterRefs.has(trimmed)) {
            this.filterRefs.set(trimmed, fromRel)
          }
          continue
        }
        if (typeof item === 'string' && PATH_KEYS.has(parentKey) && looksLikePath(item)) {
          const resolved = this.resolve(fromRel, item)
          if (resolved) this.addTreeOrFile(fromRel, item, resolved)
          continue
        }
        this.collectQuartoRefs(fromRel, item, keyPath)
      }
      return
    }
    if (node && typeof node === 'object') {
      for (const [key, value] of Object.entries(node)) {
        const next = [...keyPath, key]
        if (key === 'pre-render' || key === 'post-render') {
          for (const command of Array.isArray(value) ? value : [value]) {
            // Literal file arguments only. Never execute a command to discover
            // its inputs, or interpret shell substitutions as project paths.
            if (typeof command !== 'string') continue
            const words = command.match(/"[^"\n]*"|'[^'\n]*'|[^\s]+/g) || []
            for (const word of words) {
              const file = word.replace(/^(['"])(.*)\1$/, '$2')
              if (file.startsWith('-') || file.startsWith('/') || /[$`|;&<>]/.test(file) || !FILE_EXT_REF.test(file)) continue
              const resolved = this.resolve(fromRel, file)
              if (resolved) {
                this.addTreeOrFile(fromRel, file, resolved)
                this.followScriptRefs(resolved.refPath, resolved.realAbs)
              }
            }
          }
          continue
        }
        if (key === 'format' && value && typeof value === 'object' && !Array.isArray(value)) {
          for (const formatName of Object.keys(value)) this.noteFormatName(fromRel, formatName)
        }
        if (key === 'format' && typeof value === 'string') this.noteFormatName(fromRel, value)
        if (PATH_KEYS.has(key)) {
          if (typeof value === 'string' && looksLikePath(value)) {
            const resolved = this.resolve(fromRel, value)
            if (resolved) this.addTreeOrFile(fromRel, value, resolved)
          } else if (value && typeof value === 'object' && !Array.isArray(value) && typeof value.file === 'string' && looksLikePath(value.file)) {
            const resolved = this.resolve(fromRel, value.file)
            if (resolved) this.addTreeOrFile(fromRel, value.file, resolved)
          } else {
            this.collectQuartoRefs(fromRel, value, next)
          }
          continue
        }
        // `url:` under math config names a local directory (katex dist) or a
        // remote CDN. Remote stays out; local joins as a tree.
        if (key === 'url' && typeof value === 'string' && !isExternalRef(value.trim()) && looksLikePath(value)) {
          const resolved = this.resolve(fromRel, value)
          if (resolved) this.addTreeOrFile(fromRel, value, resolved)
          continue
        }
        this.collectQuartoRefs(fromRel, value, next)
      }
    }
  }

  async findBookConfig() {
    // Moved to `shared/quarto-project-config.mjs`; the daemon needs the same
    // answer and cannot import from here. Async now because the shared version
    // reads the file asynchronously -- `build()` already awaits, so this is the
    // only caller affected.
    return findQuartoProjectConfig(this.root)
  }

  async build() {
    const docAbs = join(this.root, this.doc)
    if (!existsSync(docAbs) || !statSync(docAbs).isFile()) {
      this.fail(`document not found: ${this.doc}`)
    }
    if (!/\.qmd$/i.test(this.doc)) this.fail(`not a .qmd document: ${this.doc}`)

    // The book's declared roots, read through `shared/` rather than through the
    // BUILD adapter. Importing `build-quarto-project.mjs` for this one call is what
    // would drag the build system behind this module if it ever moved to `shared/`.
    // `isAnyProjectConfig` with the fallback matches what the build adapter's own
    // reader accepts, so the root list is the same one it computes.
    const bookConfig = await findQuartoProjectConfig(this.root, {
      eligible: isAnyProjectConfig,
      fallback: true,
    })
    const chapters = bookRootsFrom(bookConfig?.parsed)
    const decks = this.deps.qmdDeckRenderRoots(this.root, () => {})
    let isChapter = chapters.includes(this.doc)
    let isDeck = decks.includes(this.doc)
    if (!isChapter && !isDeck) {
      const membership = await this.deps.deriveCourseBookSpec(this.root)
      isChapter = membership.documents.includes(this.doc)
      isDeck = membership.decks.includes(this.doc)
    }
    if (isChapter && isDeck) this.fail(`${this.doc} is both a declared chapter and a declared deck; name one kind`)
    if (!isChapter && !isDeck) {
      this.fail(`${this.doc} is neither a declared book chapter nor a declared deck`)
    }
    const kind = isDeck ? 'deck' : 'chapter'

    let quartoYml
    let chapterConfig = null
    let projectMetadata = null
    if (kind === 'deck') {
      let profile = null
      for (const name of QMD_PROFILE_NAMES) {
        if (existsSync(join(this.root, name))) {
          profile = name
          break
        }
      }
      if (!profile) this.fail(`no deck profile (${QMD_PROFILE_NAMES.join(' or ')}) in ${this.root}`)
      // Named, not added: the profile materializes AS _quarto.yml.
      quartoYml = { mode: 'verbatim', rel: profile, abs: realpathSync(join(this.root, profile)) }
      const parsed = readYamlFile(join(this.root, profile))
      if (parsed) this.collectQuartoRefs(profile, parsed)
    } else {
      const book = await this.findBookConfig()
      if (!book) this.fail(`no book config (_quarto.yml/_quarto_book.yml with project type tlda) in ${this.root}`)
      // Only the render inputs are scanned AND carried: the book list, the
      // pre-render assembly, and publication resources stay with the course.
      // `render` scopes the standalone project to its document: without it
      // every copied dependency QMD becomes a render target (measured
      // 2026-10-01: 49-50 units at 6-12s each on a chapter extract).
      const carried = { project: { type: 'default', render: [this.doc] } }
      chapterConfig = carried
      projectMetadata = book.parsed
      for (const key of CHAPTER_QUARTO_KEYS) {
        if (book.parsed[key] !== undefined) carried[key] = book.parsed[key]
      }
      for (const key of ['tlda-classroom-server', 'tlda-classroom-assignment']) {
        if (book.parsed[key] !== undefined) carried[key] = book.parsed[key]
      }
      if (book.parsed.filters !== undefined) this.collectQuartoRefs(book.rel, { filters: book.parsed.filters })
      if (book.parsed.format !== undefined) this.collectQuartoRefs(book.rel, { format: book.parsed.format })
      quartoYml = {
        mode: 'generated',
        rel: book.rel,
        text: `# Standalone project file for ${this.doc}, generated by extract-qmd-project\n`
          + `# from ${book.rel} (${CHAPTER_QUARTO_KEYS.filter(key => book.parsed[key] !== undefined).join(', ')} carried; render scoped to the doc; book list and course assembly left behind).\n`,
      }
    }

    this.contentWalk()

    const metadataFiles = this.metadataChain()
    const documentMetadata = { ...projectMetadata }
    const metadataValues = []
    for (const rel of metadataFiles) {
      const parsed = readYamlFile(join(this.root, rel))
      if (parsed) this.collectQuartoRefs(rel, parsed)
      metadataValues.push(parsed)
    }
    for (const parsed of metadataValues.reverse()) {
      Object.assign(documentMetadata, parsed)
    }
    const frontMatter = frontMatterOf(readFileSync(docAbs, 'utf8'))
    if (frontMatter) this.collectQuartoRefs(this.doc, frontMatter)
    Object.assign(documentMetadata, frontMatter)
    const inheritedFormats = chapterConfig?.format
    const liveHtml = inheritedFormats?.['live-html']
    const inputMetadata = [...metadataValues, frontMatter].filter(Boolean)
    const inputFormats = new Set(inputMetadata.flatMap(metadata => {
      if (metadata.format === undefined) return []
      if (typeof metadata.format === 'string') return [metadata.format]
      if (metadata.format && typeof metadata.format === 'object' && !Array.isArray(metadata.format)) {
        return Object.keys(metadata.format)
      }
      return [null]
    }))
    const mathHeaderKeys = ['html-math-method', 'include-in-header', 'header-includes']
    const hasMathHeader = metadata => metadata && mathHeaderKeys.some(key => Object.hasOwn(metadata, key))
    const explicitMathHeader = [projectMetadata, ...inputMetadata].some(metadata =>
      hasMathHeader(metadata) || hasMathHeader(metadata?.format?.html))
    if (liveHtml && Object.keys(inheritedFormats).length === 1
      && inputFormats.size === 1 && inputFormats.has('html')
      && Object.hasOwn(liveHtml, 'html-math-method') && Object.hasOwn(liveHtml, 'include-in-header')
      && !explicitMathHeader) {
      chapterConfig.format = {
        ...inheritedFormats,
        html: {
          'html-math-method': structuredClone(liveHtml['html-math-method']),
          'include-in-header': structuredClone(liveHtml['include-in-header']),
        },
      }
    }
    const docName = basename(this.doc)
    const classroomServer = String(documentMetadata['tlda-classroom-server'] ?? '').replace(/\/+$/, '')
    const classroomAssignment = String(documentMetadata['tlda-classroom-assignment'] ?? '')
    if (chapterConfig && this.sources.has('homework/handout-download.lua')
      && dirname(this.doc).endsWith('homework')
      && !docName.startsWith('_') && docName !== 'shared-code.qmd'
      && !(classroomServer && classroomAssignment)) {
      const stem = docName.replace(/\.qmd$/, '').replace(/\.handout$/, '')
      // The archive is generated by the course's handout build. Absent, it is
      // render output not yet produced, not a missing source: warn, carry nothing.
      const archiveRel = normalizeRel(join(dirname(this.doc), `handouts/${stem}-handout.zip`))
      const archive = existsSync(join(this.root, archiveRel)) ? this.resolve(this.doc, `handouts/${stem}-handout.zip`) : null
      if (!archive) this.warnings.push(`${this.doc}: handout archive ${archiveRel} is generated by the handout build and absent; not carried`)
      if (archive) {
        this.addFile(archive.refPath, archive.realAbs)
        if (!this.sources.has(archive.refPath)) this.fail(`${this.doc}: handout archive is not an admitted file: ${archive.refPath}`)
        chapterConfig.project.resources = [archive.refPath]
      }
    }
    if (chapterConfig) quartoYml.text += stringifyYaml(chapterConfig)
    this.resolveFormatExtensions()
    this.resolveShortFilters()
    // Styles arrive via metadata, after the content walk — and a stylesheet
    // can import another, so this runs to a fixpoint.
    const scannedScss = new Set()
    for (;;) {
      const pending = [...this.sources.keys()].filter(rel => /\.s[ac]ss$/i.test(rel) && !scannedScss.has(rel))
      if (pending.length === 0) break
      for (const rel of pending) {
        scannedScss.add(rel)
        this.followScssImports(rel, readFileSync(join(this.root, rel), 'utf8'))
      }
    }

    if (this.outside.length > 0) {
      const lines = this.outside.map(entry => `  ${entry.from} → ${entry.ref} escapes to ${entry.real}`)
      this.fail(`closure escapes the course root:\n${lines.join('\n')}`)
    }
    // A missing reference whose final target the course's git ignores is
    // generated output (a pre-render step writes it) not yet produced in this
    // checkout: warned, not carried. Outside a git checkout nothing is known
    // to be generated, and missing stays missing.
    if (this.missing.length > 0) {
      const targets = this.missing.map(entry => entry.path ? linkTargetPath(this.root, entry.path) : null)
      const ignored = gitIgnoredPaths(this.root, [...new Set(targets.filter(Boolean))])
      if (ignored?.size) {
        this.missing = this.missing.filter((entry, i) => {
          if (!targets[i] || !ignored.has(targets[i])) return true
          this.warnings.push(`${entry.from}: ${entry.ref} names ${targets[i]}, which the course's git ignores (generated output, absent in this checkout); not carried, and the extracted project will not regenerate it`)
          return false
        })
      }
    }
    if (this.missing.length > 0 && this.requireComplete) {
      const seen = new Set()
      const lines = []
      for (const entry of this.missing) {
        const key = `${entry.from} → ${entry.ref}`
        if (seen.has(key)) continue
        seen.add(key)
        lines.push(`  ${key} (${entry.path || 'unresolvable'})`)
      }
      this.fail(`incomplete closure — ${this.missing.length} reference(s) resolve to nothing:\n${lines.join('\n')}`)
    }

    const files = [...this.sources.keys()]
      .map(normalizeRel)
      .filter(rel => admitFile(rel, this.doc) || metadataFiles.includes(rel))
      .sort()
    const sources = {}
    for (const rel of files) sources[rel] = this.sources.get(rel)
    return { kind, doc: this.doc, courseDir: this.root, quartoYml, metadataFiles, files, sources, missing: this.missing, warnings: this.warnings }
  }
}

export function computeDocClosure(courseDir, docRel, deps, options = {}) {
  return new DocClosureBuilder(courseDir, docRel, deps, options).build()
}

/** Authored configuration inputs for the existing full build-tree capture. */
export function scanQuartoConfigInputs(projectDir, root, deps) {
  const closure = new DocClosureBuilder(projectDir, root, deps, { requireComplete: false })
  const config = findQuartoProjectConfigSync(projectDir, { eligible: isAnyProjectConfig, fallback: true })
  const configs = new Set(metadataChainFor(projectDir, root))
  if (config) configs.add(config.rel)
  for (const profile of QMD_PROFILE_NAMES) {
    if (!existsSync(join(projectDir, profile))) continue
    const parsed = readYamlFile(join(projectDir, profile))
    if (parsed?.project?.render?.includes(root) || (profile.startsWith('_quarto-slides.') && deps.qmdDeckRenderRoots(projectDir).includes(root))) {
      configs.add(profile)
    }
  }
  // A deck with a reader companion is also rendered with the reader profile,
  // so that profile and what it names (a filter's extension) are its inputs.
  // Reported to the caller, which logs it; the capture walk never throws on it.
  const warnings = []
  const readerOptIn = readReaderOptIn(projectDir, root)
  if ('malformed' in readerOptIn) {
    warnings.push(`${root}: tlda.reader must be true or false, got ${JSON.stringify(readerOptIn.malformed)}; its reader profile is not captured until it is`)
  }
  const readerProfile = !('malformed' in readerOptIn) && readerOptIn.wants
    ? READER_PROFILE_FILES.find(file => existsSync(join(projectDir, file))) ?? null
    : null
  const scanConfig = file => {
    const resolved = closure.resolve(root, `/${file}`)
    if (resolved) closure.addFile(resolved.refPath, resolved.realAbs)
    closure.collectQuartoRefs(file, readYamlFile(join(projectDir, file)))
  }
  for (const file of configs) scanConfig(file)
  // The reader profile is scanned last so the references it makes that leave
  // the project are exactly the ones added while scanning it. Those are skipped
  // with a warning rather than refused: refusing here fails the project's
  // watcher and stops it syncing, and the profile only adds inputs for one
  // companion render. Escapes anywhere else still refuse, as before.
  let readerEscapes = []
  if (readerProfile && !configs.has(readerProfile)) {
    const before = closure.outside.length
    scanConfig(readerProfile)
    readerEscapes = closure.outside.splice(before)
  }
  for (const entry of readerEscapes) {
    warnings.push(`${readerProfile}: ${entry.ref} escapes the project (${entry.real}); not captured`)
  }
  if (existsSync(join(projectDir, root))) {
    closure.collectQuartoRefs(root, frontMatterOf(readFileSync(join(projectDir, root), 'utf8')))
  }
  closure.resolveShortFilters()
  if (closure.outside.length) {
    throw new DocClosureError(closure.outside.map(entry => `${entry.from}: ${entry.ref} escapes the project (${entry.real})`).join('\n'))
  }
  return { files: [...closure.sources.keys()], missing: closure.missing, warnings }
}

/**
 * Materialize a computed closure to a fresh project directory: every file at
 * its course-relative path with resolved bytes, plus the standalone
 * `_quarto.yml` (the deck profile verbatim, or the generated chapter config).
 * An existing directory is cleared except `.git`, so a refresh re-runs over
 * the same checkout and keeps its link history.
 */
