// markdown-deps.mjs — the SHARED markdown dependency detector.
//
// "Uploading a markdown file should upload its includes." A markdown file is not
// a single file — it is the transitive closure of local Markdown links and local
// assets rooted at the project's main file. This is
// the one place that answers "what does this markdown file include," used by:
//   - chat file-share (mcp-server): upload the deps, rewrite refs to served URLs
//   - the markdown doc push (cli/tlda.mjs): send main + deps to the server
//   - the fleet daemon watcher (bin/fleet-daemon.mjs): watch/bundle just the deps,
//     not the whole sourceDir
//
// Pure (content + base dir in → refs out), so it runs wherever it's needed —
// crucially on the AGENT's machine for the daemon, where server build output
// (relevant-files.json) doesn't exist. Mirror of the server's own ref-scan in
// build-markdown.mjs (which keep in sync if these patterns change).
import path from 'path'
import os from 'os'
import fs from 'fs'
import { readFile, realpath, stat } from 'fs/promises'
import { MARKDOWN_DEPENDENCY_EXTENSIONS } from './source-manifest.mjs'
import { findQuartoProjectConfigSync } from './quarto-project-config.mjs'
import YAML from 'yaml'

const MD_IMAGE_RE = /!\[[^\]]*\]\(([^)]+)\)/g
const MD_LINK_RE = /(?<!!)\[[^\]]*\]\(([^)]+)\)/g
const HTML_IMG_RE = /<img\s[^>]*\bsrc=["']([^"']+)["']/g
const HTML_LINK_RE = /<a\s[^>]*\bhref=["']([^"']+)["']/g
const QUARTO_INCLUDE_RE = /\{\{<\s*include\s+([^\s>]+)\s*>\}\}/g

// THE WALKER RULE, Skip's, 2026-10-02: "all reads have to be literal using a
// function in this list, which is maintained in the repo" (chat#8885540,
// proposed), "go ahead and add those sure" (chat#8885641, approving the list),
// "rule is literals after all" (chat#8885715). And why it is needed at all:
// "no qmd is not raw markdown / it has special include syntax / it has R, which
// ahs its own syntax / hence the walker rule."
//
// LITERAL ONLY, and that is the rule rather than a limitation: a computed path
// is not followed, because following one would mean inferring what the code
// does. A missing literal is reported by the caller as missing; an unfollowed
// computed read is silent by design.
//
// THE LIST IS MAINTAINED HERE, in one place. The extraction closure
// (`shared/qmd-doc-closure.mjs`) reads chunk literals through this scanner too,
// so there is no second copy to diverge.
//
// Measured against the real course before seeding it: `read.csv` 238 uses,
// `source` 30, `readLines` 5, `file.path` 3. `file.path` is deliberately absent —
// it constructs a path rather than reading one, and Skip said "maybe file.path
// can go".
export const RECOGNISED_READ_FUNCTIONS = [
  'read.csv', 'read.csv2', 'read.table', 'read.delim',
  'read_csv', 'read_csv2', 'read_tsv', 'read_delim',
  'readRDS', 'readLines', 'load', 'fread', 'source',
]

const READ_CALL_RE = new RegExp(
  `\\b(${RECOGNISED_READ_FUNCTIONS.map(fn => fn.replace(/\./g, '\\.')).join('|')})\\s*\\(\\s*(['"])([^'"]+)\\2`,
  'g',
)

/**
 * Fenced code blocks, which is where the R lives.
 *
 * `withoutInlineCode` masks backtick runs so prose scanning does not read code —
 * which is correct for prose and is exactly why literal reads were invisible to
 * this scanner. So the code is scanned separately rather than by unmasking it:
 * the two passes want different patterns and must not see each other's.
 */
function fencedCodeBlocks(content) {
  const blocks = []
  const re = /^[ \t]*(`{3,}|~{3,})[^\n]*\n([\s\S]*?)^[ \t]*\1[ \t]*$/gm
  for (const m of content.matchAll(re)) blocks.push(m[2])
  return blocks
}

// True for refs we must NOT treat as local files: remote URLs, data URIs,
// protocol-relative URLs.
function isExternal(ref) {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref)
}

function resolveRef(ref, baseDir) {
  const expanded = ref.replace(/^~\//, os.homedir() + '/')
  if (path.isAbsolute(expanded)) return expanded
  return baseDir ? path.resolve(baseDir, expanded) : null
}

// The same literal grammar applies to chunk bodies and reached R source.
function scanReadDeps(content, baseDir, seen = new Set(), sources = new Set()) {
  const deps = []
  for (const m of content.matchAll(READ_CALL_RE)) {
    const readFunction = m[1]
    const ref = m[3].trim()
    if (!ref || isExternal(ref)) continue
    // An asset reference cannot suppress a later genuine execution edge.
    if (seen.has(ref) && (readFunction !== 'source' || sources.has(ref))) continue
    seen.add(ref)
    if (readFunction === 'source') sources.add(ref)
    deps.push({ ref, kind: 'exec', readFunction, abs: resolveRef(ref, baseDir) })
  }
  return deps
}

function withoutInlineCode(content) {
  return content.split('\n').map(line => {
    const runs = [...line.matchAll(/`+/g)]
    if (runs.length < 2) return line
    // Pair equal-length delimiters without searching the line's remaining
    // runs for every opener. Conversation exports can have thousands of spans
    // on one line.
    const nextRun = new Map()
    const closes = new Array(runs.length)
    for (let i = runs.length - 1; i >= 0; i--) {
      closes[i] = nextRun.get(runs[i][0].length)
      nextRun.set(runs[i][0].length, i)
    }
    const pieces = []
    let copiedThrough = 0
    for (let i = 0; i < runs.length; i++) {
      const open = runs[i]
      let escapeStart = open.index
      while (line[escapeStart - 1] === '\\') escapeStart--
      if ((open.index - escapeStart) % 2 !== 0) continue
      const closeIndex = closes[i]
      if (closeIndex === undefined) continue
      const end = runs[closeIndex].index + runs[closeIndex][0].length
      pieces.push(line.slice(copiedThrough, open.index), ' '.repeat(end - open.index))
      copiedThrough = end
      i = closeIndex
    }
    if (!pieces.length) return line
    pieces.push(line.slice(copiedThrough))
    return pieces.join('')
  }).join('\n')
}

// Scan markdown source for locally-referenced dependencies (images today).
// Returns [{ ref, abs }] — `ref` is the path exactly as written (for rewriting
// the rendered body or as the server-side relative push key); `abs` is the
// resolved absolute path (baseDir-relative), or null when it can't be resolved.
// External refs (http/data///) are skipped entirely. Deduped by `ref`, with a
// genuine source() execution edge retained independently of an asset reference.
//
// `includeNavigationLinks` is the build-dependency question, and it defaults
// to the bundling answer. A link `[text](other.qmd)` must be followed when the
// closure decides what to UPLOAD (the bundle has to rewrite it), but it is not
// a build dependency: the linking page renders byte-identically whatever the
// linked page contains. The Quarto freeze-invalidation pass says false for
// exactly that reason — measured on the course, index.qmd links every chapter,
// so link-following marked index stale on every chapter edit and dropped its
// frozen R results for no render. Includes, images and assets are always kept.
export function scanMarkdownDeps(content, baseDir, { includeNavigationLinks = true } = {}) {
  if (!content) return []
  const prose = withoutInlineCode(content)
  const seen = new Set()
  const sources = new Set()
  const deps = []
  const collect = (re, kind = 'ref') => {
    for (const m of prose.matchAll(re)) {
      const raw = m[1].trim()
      const target = raw.startsWith('<') && raw.includes('>')
        ? raw.slice(1, raw.indexOf('>'))
        : raw.split(/\s+["'(]/, 1)[0]
      const ref = target.split(/[#?]/)[0].trim()
      if (!ref || isExternal(ref) || seen.has(ref)) continue
      seen.add(ref)
      deps.push({ ref, kind, abs: resolveRef(ref, baseDir) })
    }
  }
  collect(MD_IMAGE_RE)
  // Navigation, not dependency: `[text](page.qmd)` and `<a href>` never inline
  // content, so a build-dependency closure skips them while every bundling
  // caller keeps following them. Images stay in both modes — an embedded
  // figure is content of the page.
  if (includeNavigationLinks) collect(MD_LINK_RE)
  collect(HTML_IMG_RE)
  if (includeNavigationLinks) collect(HTML_LINK_RE)
  // Tagged, because the closure must treat an include differently from a link:
  // Quarto resolves relative paths inside an INCLUDED file against the top-level
  // document's directory, while a linked document is its own page with its own base.
  collect(QUARTO_INCLUDE_RE, 'include')
  // The chunk pass retains the recognized function as well as its literal path.
  // Tagged `exec`: an execution-time read resolves against the project root,
  // not the document, and the closure needs the kind to tell them apart.
  for (const block of fencedCodeBlocks(content)) {
    deps.push(...scanReadDeps(block, baseDir, seen, sources))
  }
  return deps
}

/**
 * A reference as a path to resolve, or null when it is not one.
 *
 * A LEADING SLASH IS PROJECT-RELATIVE, NOT DISCARDED. Quarto resolves `/shared/x.qmd`
 * from the project root regardless of where it is written — measured with quarto 1.9.38
 * from both a top-level document and an included file, both landing on the root copy —
 * and it rewrites an asset's leading-slash path for the output page's location
 * (`![](/shared/pic.png)` renders as `src="../shared/pic.png"`).
 *
 * This used to return null for those, so the file was neither a member NOR a reported
 * gap: a closure quietly missing every project-relative reference. Nothing in Skip's
 * course used the form yet, so it was a trap rather than live damage — and it is the
 * canonical form, so the trap was about to be stepped in.
 *
 * `~/` stays excluded: that is a home-directory path, not a project one.
 */
function projectRelativeRef(raw) {
  const ref = String(raw || '').split(/[#?]/)[0].trim().replace(/^<|>$/g, '')
  if (!ref || isExternal(ref) || ref.startsWith('~/')) return null
  return ref.replace(/\\/g, '/')
}

function isMarkdownPath(file) {
  return /\.(?:md|markdown|qmd)$/i.test(file)
}

function isRSource(file) {
  return /\.r$/i.test(file)
}

// Do not read through an R asset into an outside or excluded source tree.
function rSourceTarget(realRoot, real, excluded) {
  const rel = path.relative(realRoot, real).replace(/\\/g, '/')
  return rel && rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel) && !excluded(rel) ? rel : null
}

// A referenced asset is a member by reference. The junk test in
// isSourceFilePath exists to exclude unreferenced build outputs, but it runs
// before the format branch, so using it here dropped every PDF figure a
// markdown document includes. The type allowlist still applies.
function isReferencedAsset(targetRel) {
  return MARKDOWN_DEPENDENCY_EXTENSIONS.has(path.extname(targetRel).toLowerCase())
}

// WHERE R RUNS. Quarto executes a document's chunks in that document's own
// directory unless the project declares `project: execute-dir: project`, and a
// course writes its reads that way (`read.csv("../data/x.csv")` from
// `homework/`). An include is pasted into the document that includes it, so its
// chunks run in that document's directory, and a script a chunk `source()`s runs
// there too. So an execution-time read resolves from the rendered document's
// directory (the walk's carried base), or from the project root under
// `execute-dir: project`. The setting is read from the configuration Quarto
// merges: the project config, then each active profile's
// `_quarto-<profile>.yml` over it, in order, the profiles being QUARTO_PROFILE
// when set, else the config's `profile: default:`. (`profile: group:` is not
// modelled.) An unreadable config is the build's to report; the walk then
// reads as Quarto's default.
//
// `source(path, chdir = TRUE)` runs the script in its own directory; that
// argument is not modelled, and a sourced script's reads resolve where the
// sourcing chunk runs.
function executesFromProjectRoot(root, env = process.env) {
  try {
    const found = findQuartoProjectConfigSync(root, { fallback: true })
    if (!found) return false
    let executeDir = found.parsed?.project?.['execute-dir']
    const declared = env.QUARTO_PROFILE ? env.QUARTO_PROFILE : found.parsed?.profile?.default
    const profiles = (Array.isArray(declared) ? declared : String(declared || '').split(','))
      .map(name => String(name).trim()).filter(Boolean)
    for (const name of profiles) {
      for (const ext of ['yml', 'yaml']) {
        const file = path.join(root, `_quarto-${name}.${ext}`)
        if (!fs.existsSync(file)) continue
        const overlay = YAML.parse(fs.readFileSync(file, 'utf8'))
        const value = overlay?.project?.['execute-dir']
        if (value !== undefined) executeDir = value
        break
      }
    }
    return executeDir === 'project'
  } catch {
    return false
  }
}

/**
 * `exclude` — project-relative path prefixes the walk does not follow or report.
 *
 * Skip asked for this rather than a rule inside the walker, 2026-10-04: *"just like
 * have a fucking exclude pattern"*, *"for the walker"*. The case is `_extensions/`:
 * 25 chapters really do `{{< include ../_extensions/r-wasm/live/_knitr.qmd >}}`, so
 * the reference is genuine, but the directory is `quarto add` output — *"extensions
 * are build in the sense that they're like 'requirements specified'"* — and that one
 * include exists for *"some stupid fucking bug in quarto live"*, which he was not
 * sure still exists (*"or maybe there was idk"*).
 *
 * An excluded path is not a missing dependency and is not reported as one: it is
 * material the caller has said is not its concern, so neither the file nor anything
 * it would have pulled in appears. That is the difference between an exclude and a
 * post-filter on the result — the latter leaves whatever the excluded file itself
 * referenced in the closure.
 */
export function scanMarkdownDependencyClosure(mainFile, sourceDir, { includeNavigationLinks = true, exclude = [], diskCapture = false } = {}) {
  const root = path.resolve(sourceDir)
  const excluded = rel => exclude.some(prefix => rel === prefix || rel.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`))
  const main = String(mainFile || '').replace(/\\/g, '/').replace(/^\/+/, '')
  const markdown = new Set()
  const assets = new Set()
  const missing = []
  // QUARTO DOES NOT REBASE INSIDE AN INCLUDE, so neither can this walk. Measured with
  // quarto 1.9.38 on a fixture planting both candidates: a document at
  // `chapters/doc.qmd` including `shared/inner.qmd`, where `inner.qmd` includes
  // `sibling.qmd`, renders `chapters/sibling.qmd` — the TOP-LEVEL document's
  // directory — not `chapters/shared/sibling.qmd`. An image inside the included file
  // resolves the same way and renders clean when the file is at neither location, so
  // the same wrong base produces a silently broken asset rather than an error.
  //
  // Rebasing to each file's own directory therefore admitted a path the render never
  // asks for. On Skip's course that cost a failed build: `shared/shared-code.qmd`
  // includes `shared/shared-style.qmd`, which Quarto reads from `chapters/` and this
  // walk read from `chapters/shared/`, looking for `chapters/shared/shared/…`.
  //
  // A LINKED document is not an include: it is its own page, rendered separately, and
  // its relative refs resolve against itself. So the base travels through includes
  // only, which is why deps carry a kind.
  // A SYMLINK MEMBER NEEDS ITS TARGET, or the materialized tree holds a link pointing
  // at nothing. `revision-tree-materializer` writes a tracked symlink AS A LINK
  // (entry.mode 120000 -> symlink), which is right — copying the bytes would put two
  // files where git has one and leave nobody able to say which is authoritative. But a
  // link whose target is not in the revision dangles, and the render then reports
  // `could not find <the link's own path>`: a file that exists and resolves to nothing.
  //
  // Measured on Skip's course: `homework/ga-turnout.qmd` is a tracked symlink to
  // `../shared/ga-turnout.qmd`. The walk follows it to read content and admits the
  // link, so the closure says `missing: none` truthfully, while the build fails on it.
  // 36 include sites for that file and 30 for `ca-income.qmd`.
  //
  // The target is admitted as an ordinary member. When it resolves into library that is
  // the intended outcome — carried so the render works, and non-triggering because
  // invalidation only compiles a root that is itself in the change set.
  //
  // An EXCLUDED target is not admitted: the project said it is not content, and that
  // statement wins. The resulting dangling link is the build-provisioning gap reported
  // separately for `_extensions`, not something to paper over here.
  const realpath = diskCapture ? fs.realpathSync.native : fs.realpathSync
  const realRoot = (() => { try { return realpath(root) } catch { return root } })()
  const captureFiles = new Set()
  const watchFiles = new Set()
  // A disk capture must carry Git's symlink entries and canonical targets,
  // never `git add dir-link/file` (Git refuses that path). Resolve before
  // reading: lexical containment alone does not contain a directory alias.
  const rememberDiskMember = rel => {
    const paths = diskMemberPaths(rel, realRoot, excluded)
    if (!paths) return null
    for (const file of paths) watchFiles.add(file)
    const abs = path.resolve(root, rel)
    const exists = fs.existsSync(abs) && fs.statSync(abs).isFile()
    if (exists) for (const file of paths) captureFiles.add(file)
    return exists
  }
  const admitLinkTarget = rel => {
    const abs = path.resolve(root, rel)
    let real
    try {
      if (!fs.lstatSync(abs).isSymbolicLink()) return
      real = realpath(abs)
    } catch {
      return
    }
    const targetRel = path.relative(realRoot, real).replace(/\\/g, '/')
    if (!targetRel || targetRel.startsWith('..') || path.isAbsolute(targetRel)) return
    if (targetRel === rel || excluded(targetRel)) return
    if (isMarkdownPath(targetRel)) markdown.add(targetRel)
    else assets.add(targetRel)
  }

  const fromProjectRoot = executesFromProjectRoot(root)
  const warnings = []
  // A file reached from two run directories reads different files from each,
  // so a file is walked once per (file, base), not once.
  const walked = new Set()
  const queue = [{ rel: main, base: path.dirname(main) }]

  while (queue.length > 0) {
    const { rel: current, base: currentBase } = queue.shift()
    const rSource = isRSource(current)
    if (!current || walked.has(`${current}\0${currentBase}`)) continue
    walked.add(`${current}\0${currentBase}`)
    const abs = path.resolve(root, current)
    const rel = path.relative(root, abs).replace(/\\/g, '/')
    if (!rel || rel.startsWith('../') || path.isAbsolute(rel)) continue
    if (excluded(rel)) continue
    const exists = diskCapture ? rememberDiskMember(rel) : fs.existsSync(abs) && fs.statSync(abs).isFile()
    if (exists === null) continue
    if (!exists) {
      missing.push({ from: current, ref: current, path: rel })
      continue
    }
    if (rSource) {
      if (!rSourceTarget(realRoot, realpath(abs), excluded)) continue
      assets.add(rel)
    } else markdown.add(rel)
    admitLinkTarget(rel)
    const content = fs.readFileSync(abs, 'utf8')
    // The carried base, not this file's own directory — see the note above the queue.
    const scanBase = path.resolve(root, currentBase)
    const deps = rSource ? scanReadDeps(content, root) : scanMarkdownDeps(content, scanBase, { includeNavigationLinks })
    for (const dep of deps) {
      const ref = projectRelativeRef(dep.ref)
      if (!ref) continue
      // A leading slash means the project root, whatever the current base is.
      // An execution-time read resolves where R runs (see executesFromProjectRoot):
      // the rendered document's directory, which is the carried base.
      const base = ref.startsWith('/') ? root
        : dep.kind === 'exec' ? (fromProjectRoot ? root : scanBase)
          : scanBase
      const targetAbs = path.resolve(base, ref.startsWith('/') ? `.${ref}` : ref)
      const targetRel = path.relative(root, targetAbs).replace(/\\/g, '/')
      if (!targetRel || targetRel.startsWith('../') || path.isAbsolute(targetRel)) {
        if (dep.kind === 'exec') warnings.push(`${rel}: execution-time read escapes the project root, not followed: ${dep.ref}`)
        continue
      }
      // Before the existence check: an excluded reference is not a missing one.
      if (excluded(targetRel)) continue
      if (diskCapture && !isMarkdownPath(targetRel) && !isReferencedAsset(targetRel)) continue
      const exists = diskCapture ? rememberDiskMember(targetRel) : fs.existsSync(targetAbs) && fs.statSync(targetAbs).isFile()
      if (exists === null) continue
      if (!exists) {
        missing.push({ from: rel, ref: dep.ref, path: targetRel })
        continue
      }
      if (isMarkdownPath(targetRel)) {
        // An include keeps the current base; anything else starts from itself.
        const childBase = dep.kind === 'include' ? currentBase : path.dirname(targetRel)
        queue.push({ rel: targetRel, base: childBase })
      } else if (isReferencedAsset(targetRel)) {
        assets.add(targetRel)
        admitLinkTarget(targetRel)
        // A sourced script runs where the sourcing chunk runs.
        if (dep.readFunction === 'source' && isRSource(targetRel)) queue.push({ rel: targetRel, base: currentBase })
      }
    }
  }

  return {
    mainFile: main,
    markdown: [...markdown].sort(),
    assets: [...assets].sort(),
    files: [...markdown, ...assets].sort(),
    missing,
    warnings,
    ...(diskCapture ? { captureFiles: [...captureFiles].sort(), watchFiles: [...watchFiles].sort() } : {}),
  }
}

export function diskMemberPaths(member, root, excluded = () => false) {
  const allowed = absolute => {
    const rel = path.relative(root, absolute).replace(/\\/g, '/')
    return !rel || (rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel) && !excluded(rel))
  }
  const paths = new Set()
  let current = root
  let pending = member.split('/')
  let links = 0
  // Resolve one physical component at a time. Collapsing `link/..` with
  // path.resolve before following link can select a different file from the
  // kernel. native realpath is also required: the JS implementation can make
  // the same lexical collapse in a symlink's target.
  while (pending.length) {
    const part = pending.shift()
    if (!part || part === '.') continue
    if (part === '..') {
      current = path.dirname(current)
      if (!allowed(current)) return null
      continue
    }
    const next = path.join(current, part)
    if (!allowed(next)) return null
    let entry
    try { entry = fs.lstatSync(next) } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
        // No target bytes exist yet. Watch both the first absent component
        // and the leaf; re-resolve from scratch when either is created.
        const leaf = path.resolve(next, ...pending)
        if (!allowed(leaf)) return null
        paths.add(path.relative(root, next).replace(/\\/g, '/'))
        paths.add(path.relative(root, leaf).replace(/\\/g, '/'))
        return [...paths]
      }
      throw error
    }
    let real
    try { real = fs.realpathSync.native(next) } catch (error) {
      if (error.code === 'ELOOP') return null
      if (!entry.isSymbolicLink() || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) throw error
    }
    if (real && !allowed(real)) return null
    if (entry.isSymbolicLink()) {
      if (++links > 40) return null
      paths.add(path.relative(root, next).replace(/\\/g, '/'))
      let target = fs.readlinkSync(next)
      if (path.isAbsolute(target)) {
        // Preserve target components, especially '..', rather than resolving
        // them lexically. The real root itself is contained, as are its children.
        if (target !== root && !target.startsWith(root + path.sep)) return null
        target = target === root ? '' : target.slice(root.length + 1)
        current = root
      }
      pending = [...target.split('/'), ...pending]
    } else {
      if (pending.length && !entry.isDirectory()) return null
      current = real
    }
  }
  paths.add(path.relative(root, current).replace(/\\/g, '/'))
  return [...paths]
}

async function isFile(path) {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

export async function scanMarkdownDependencyClosureAsync(mainFile, sourceDir, { exclude = [] } = {}) {
  const root = path.resolve(sourceDir)
  const realRoot = await realpath(root).catch(() => root)
  const excluded = rel => exclude.some(prefix => rel === prefix || rel.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`))
  const main = String(mainFile || '').replace(/\\/g, '/').replace(/^\/+/, '')
  const markdown = new Set()
  const assets = new Set()
  const missing = []
  const fromProjectRoot = executesFromProjectRoot(root)
  // Each entry carries the directory its R chunks run in (see
  // executesFromProjectRoot): an include and a sourced script inherit it.
  const queue = [{ rel: main, runDir: path.dirname(main) }]
  const warnings = []
  const walked = new Set() // (file, run directory), as in the sync walk

  while (queue.length > 0) {
    const { rel: current, runDir } = queue.shift()
    const rSource = isRSource(current)
    if (!current || walked.has(`${current}\0${runDir}`)) continue
    walked.add(`${current}\0${runDir}`)
    const abs = path.resolve(root, current)
    const rel = path.relative(root, abs).replace(/\\/g, '/')
    if (!rel || rel.startsWith('../') || path.isAbsolute(rel)) continue
    if (excluded(rel)) continue
    if (!await isFile(abs)) {
      missing.push({ from: current, ref: current, path: rel })
      continue
    }
    if (rSource) {
      const target = rSourceTarget(realRoot, await realpath(abs), excluded)
      if (!target) continue
      assets.add(rel)
      assets.add(target)
    } else markdown.add(rel)
    const content = await readFile(abs, 'utf8')
    const deps = rSource ? scanReadDeps(content, root) : scanMarkdownDeps(content, path.dirname(abs))
    for (const dep of deps) {
      const ref = projectRelativeRef(dep.ref)
      if (!ref) continue
      // Same as the sync walk: an execution-time read resolves where R runs.
      const base = dep.kind === 'exec' ? (fromProjectRoot ? root : path.resolve(root, runDir)) : path.dirname(abs)
      const targetAbs = path.resolve(base, ref)
      const targetRel = path.relative(root, targetAbs).replace(/\\/g, '/')
      if (!targetRel || targetRel.startsWith('../') || path.isAbsolute(targetRel)) {
        if (dep.kind === 'exec') warnings.push(`${rel}: execution-time read escapes the project root, not followed: ${dep.ref}`)
        continue
      }
      if (excluded(targetRel)) continue
      if (!await isFile(targetAbs)) {
        missing.push({ from: rel, ref: dep.ref, path: targetRel })
        continue
      }
      if (isMarkdownPath(targetRel)) {
        // An include runs in the including document; a linked page in its own directory.
        queue.push({ rel: targetRel, runDir: dep.kind === 'include' ? runDir : path.dirname(targetRel) })
      } else if (isReferencedAsset(targetRel)) {
        assets.add(targetRel)
        if (dep.readFunction === 'source' && isRSource(targetRel)) queue.push({ rel: targetRel, runDir })
      }
    }
  }

  return {
    mainFile: main,
    markdown: [...markdown].sort(),
    assets: [...assets].sort(),
    files: [...markdown, ...assets].sort(),
    missing,
    warnings,
  }
}

// Closure files of `roots` that name entries of `candidates` (an ls-tree
// listing). Closure paths are lexical, so a ref through a symlink
// (`figs/x.pdf` for tracked `lectures/figs/x.pdf`) is canonicalized to the
// entry the seed filter actually sees. Unresolvable refs are skipped: the
// qmd seed never failed on them and this does not change that.
export function markdownReferencedSeedPaths(roots, treeDir, candidates) {
  const known = new Set(candidates || [])
  const found = new Set()
  let rootReal
  try {
    rootReal = fs.realpathSync(treeDir)
  } catch {
    return []
  }
  for (const root of roots || []) {
    let closure
    try {
      closure = scanMarkdownDependencyClosure(root, treeDir)
    } catch {
      continue
    }
    for (const file of closure.files) {
      if (known.has(file)) {
        found.add(file)
        continue
      }
      try {
        const real = path.relative(rootReal, fs.realpathSync(path.resolve(treeDir, file))).replace(/\\/g, '/')
        if (real && !real.startsWith('../') && known.has(real)) found.add(real)
      } catch {
        continue
      }
    }
  }
  return [...found].sort()
}

// Rewrite a markdown body's LOCAL dependency refs to uploaded URLs.
//
// Extracted from bundleSharedMarkdownImages (mcp-server/fleet-tools.mjs) so there
// is one implementation rather than two. It is needed in a second place: a
// markdown file shared as an ATTACHMENT is uploaded byte-for-byte, so the copy on
// the server still points at the sender's local paths even though the message
// body it arrived with had them rewritten. Anything later reading the uploaded
// file -- dragging its chip onto the canvas is the case that surfaced this --
// finds refs it cannot resolve, and the server cannot resolve them either: they
// name a file on the SENDER's machine, and /api/file is deliberately confined to
// the upload directory (docs/fleet-chat-artifacts.md §"What /api/file Means").
//
// `upload` is injected rather than imported to keep this module pure and free of
// a dependency on the fleet transport, which is why it can run on the agent's
// machine.
//
// Rewrites only in ref position -- `](ref)` and `<img src="ref">` -- never bare
// occurrences of the path in prose, which are chips and must stay readable.
export async function rewriteMarkdownDepsToUrls(body, baseDir, upload) {
  const deps = scanMarkdownDeps(body, baseDir)
  let out = body
  const missing = []
  let uploaded = 0
  for (const { ref, abs } of deps) {
    if (!abs || !fs.existsSync(abs)) { missing.push(ref); continue }
    let url
    try { ({ url } = await upload(abs)) }
    catch { missing.push(ref); continue }
    if (!url) { missing.push(ref); continue }
    const esc = ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    out = out.replace(new RegExp(`\\]\\(\\s*${esc}(?:[#?][^)]*)?\\s*\\)`, 'g'), `](${url})`)
    out = out.replace(new RegExp(`(<img\\s[^>]*\\bsrc=)(["'])${esc}(?:[#?][^"']*)?\\2`, 'g'), `$1$2${url}$2`)
    uploaded++
  }
  return { body: out, uploaded, missing }
}
