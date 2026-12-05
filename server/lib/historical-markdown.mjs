/**
 * An old version of a Markdown document, rendered the way the live one is.
 *
 * PARITY IS THE WHOLE POINT OF THIS FILE. A Markdown project's live page is
 * rendered on demand by `renderMarkdownColumnHtml` -- MarkdownIt, KaTeX,
 * `markdown-it-anchor` slugs and the line-anchor plugin -- in the `.html`
 * branch of unified-server's document route. Its HISTORY was rendered by
 * Quarto, because `historical-quarto.mjs` was the only historical renderer
 * there was and its root probe accepts `.md` alongside `.qmd` and `.ipynb`.
 *
 * So the comparison view put two different renderers' output side by side:
 * different DOM, different heading ids, different math markup, different line
 * anchors. A document nobody had edited, compared against its own last
 * version, differs in all of those -- and the word matching reports that as
 * change. The renderer disagreement IS the difference it was reporting.
 *
 * This renders the version's own bytes through the SAME function the live page
 * uses, into the same cache layout the historical Quarto render writes, so the
 * serve path reads, bridges and sends it without knowing or caring which
 * renderer produced the file.
 *
 * WHAT IS OLD AND WHAT IS CURRENT -- the same rule `historical-quarto.mjs`
 * states, deliberately answered the same way so the two cannot drift. The
 * ROOT's bytes come from the version. Everything the root resolves against --
 * the macro chain from the project's main file, the directory its includes are
 * read from -- comes from the current tree, exactly as the live page resolves
 * them. A version is rendered as a build of that revision would have rendered
 * it, with today's library.
 */
import { owningFormat } from '../../shared/document-formats.mjs'
import { defaultTexTarget, firstDeclaredRoot } from '../../shared/document-roots.mjs'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { extractMacros, renderMarkdownColumnHtml } from './build-markdown.mjs'
import { listLazyMarkdownColumns, markdownDocumentColumnForOutputFile, titleFromMarkdown } from './document-columns.mjs'
import { doneRecordFor, donePath, historicalQuartoDir, historicalQuartoPagePath } from './historical-quarto.mjs'
import { outputDir, readProject, sourceDir } from './project-store.mjs'
import { shadowRepoDir } from './shadow-repo.mjs'

const execFileAsync = promisify(execFile)
const inFlight = new Map()

/** A task document carries its kind in frontmatter; the live renderer reads the same marker. */
const TASK_DOC_MARKER = /(^|\n)tlda-kind:\s*task-doc\s*(\n|$)/

/**
 * THE ONE QUESTION BOTH THE DISPATCHER AND THE SERVE PATH ASK: would the live
 * `.html` route render this page through a lazy Markdown column?
 *
 * It is keyed on the PAGE, not the root, so the serve path -- which holds a
 * page and would need git to find its root -- can ask it as cheaply as the
 * renderer can. It is the same two-step the live route runs: the project's
 * listed columns for any format, then the direct output-file lookup for a
 * markdown project.
 *
 * "For any format" is the part that matters. A LaTeX or identity project's
 * Markdown PARTS render through MarkdownIt live, so their history must too;
 * keying on the project's renderer alone would send them to Quarto or to an
 * error. A `.md` merely INCLUDED in a Quarto build is not a column, so it
 * stays with Quarto, which is also what live does.
 *
 * The column is the metadata the renderer needs as well -- the directory its
 * includes resolve against and the source file it believes it is -- read from
 * the CURRENT tree on purpose, because it is the include base, not content.
 *
 * Null for a page the current tree has no column for. A root that existed only
 * in an older version is exactly that case, and the caller falls back to the
 * project's own renderer rather than guessing.
 */
/**
 * The same question keyed on the SOURCE file instead of the output alias, for
 * the API route, which is handed a root rather than a page. Matching on
 * `sourceFile` is what lets a Markdown project's default column report its
 * real alias (`index.html`) rather than the root's stem.
 */
export async function liveMarkdownColumnForRoot(name, project, root, srcDir = sourceDir(name)) {
  const columns = await listLazyMarkdownColumns(name, { project, srcDir })
  return columns.find(column => column.sourceFile === root) || null
}

export async function liveMarkdownColumnForPage(name, project, page, srcDir = sourceDir(name)) {
  const columns = await listLazyMarkdownColumns(name, { project, srcDir, outputFile: page })
  const listed = columns.find(column => column.file === page)
  if (listed) return listed
  if (owningFormat(project) === 'markdown') {
    const direct = await markdownDocumentColumnForOutputFile(name, page, { srcDir })
    if (direct) return direct
  }
  return null
}

/**
 * The macro chain the live page resolves, read from the CURRENT tree.
 *
 * Document → project main → base, which is what `renderMarkdownColumnHtml`
 * expects to be handed; it adds the document's own `$$` preamble and
 * `baseMacros` itself. A `.tex` main file contributes the macros its build
 * extracted; a markdown main file contributes its own, including those its
 * includes define.
 */
function projectMacros(name, project, sourceFile) {
  // The project's shared scope: its TeX paper's macros, else its first note's.
  const mainFile = defaultTexTarget(project)?.mainFile || firstDeclaredRoot(project, 'markdown') || ''
  if (/\.tex$/i.test(mainFile)) {
    const macrosPath = join(outputDir(name), `${basename(mainFile, '.tex')}-macros.json`)
    if (!existsSync(macrosPath)) return {}
    return JSON.parse(readFileSync(macrosPath, 'utf8')).macros || {}
  }
  if (!mainFile || mainFile === sourceFile) return {}
  const mainPath = join(sourceDir(name), mainFile)
  if (!existsSync(mainPath)) return {}
  return extractMacros(readFileSync(mainPath, 'utf8'), { baseDir: dirname(mainPath) })
}

/**
 * Render `root` as it was at shadow version `hash7`, once. Returns the cache
 * directory and the page path inside it, the same shape
 * `ensureHistoricalQuartoPage` returns, so the callers do not branch.
 *
 * `resolveAgentNames` is supplied by the caller because the fleet's display
 * names live in the server's store, not here, and the live renderer resolves a
 * task document's mentions with them. It is a function, not an array, because
 * the live route reads the store only for a task document and a historical
 * render should not query it for every ordinary page either. Without it a task
 * document's mentions render unresolved -- a difference the comparison would
 * then report -- so a caller that can reach the store passes it.
 */
export async function ensureHistoricalMarkdownPage(name, hash7, root, log = console.log, { resolveAgentNames = null, column = null, page = null } = {}) {
  if (!/^[0-9a-f]{7,40}$/i.test(String(hash7))) throw new Error(`version must be a commit hash; got ${JSON.stringify(hash7)}`)
  const dir = historicalQuartoDir(name, hash7)
  // A marker left by the Quarto renderer is not a Markdown render of this
  // version, so it reads as absent and this re-renders over it.
  const cached = doneRecordFor(name, hash7, root, 'markdown')
  if (cached) {
    // The marker is not the bytes, the same rule the Quarto path states: a
    // rendered version is a cache of something the history can produce again,
    // so missing bytes must re-render rather than answer confidently about a
    // page that is not there.
    if (existsSync(join(dir, cached.page))) return { dir, page: cached.page }
    log(`[shadow] ${name}@${hash7}: ${root} was rendered to ${cached.page} but those bytes are gone from ${dir}; rendering it again`)
    rmSync(donePath(name, hash7, root), { force: true })
  }
  const key = `${name}:${hash7}:${root}`
  if (!inFlight.has(key)) {
    inFlight.set(key, render(name, hash7, root, log, resolveAgentNames, column, page).finally(() => inFlight.delete(key)))
  }
  return inFlight.get(key)
}

async function render(name, hash7, root, log, resolveAgentNames, resolvedColumn, resolvedPage) {
  const repo = shadowRepoDir(name)
  if (!existsSync(join(repo, '.git'))) throw new Error(`${name} has no version history to render from`)
  // `git show` rather than a tree checkout: a Markdown page is a pure function
  // of its own bytes plus the current tree it resolves against, so there is
  // nothing to stage. The Quarto path builds a tree because Quarto needs one.
  let source
  try {
    const shown = await execFileAsync('git', ['show', `${hash7}:${root}`], { cwd: repo, maxBuffer: 64 * 1024 * 1024 })
    source = shown.stdout
  } catch (error) {
    // Carry git's own words. "Not in that version" is the ordinary case and
    // the one the compare column shows, but a repository that cannot be read
    // fails here too, and a message that only ever says the ordinary thing
    // sends the reader looking for a file that was never the problem.
    const said = String(error?.stderr || error?.message || error).trim().split('\n')[0]
    throw new Error(`${root} could not be read from version ${hash7} of ${name}: ${said}`)
  }

  const project = await readProject(name)
  if (!project) throw new Error(`${name} is not a project, so version ${hash7} of ${root} cannot be rendered`)
  const srcDir = sourceDir(name)
  const dir = historicalQuartoDir(name, hash7)
  // THE OUTPUT ALIAS IS THE COLUMN'S, NOT THE ROOT'S STEM. A Markdown
  // project's main document is served as `index.html` however its source is
  // named, and the cache has to hold it under the name the serve path will
  // ask for, or the render lands somewhere nothing reads.
  const column = resolvedColumn ?? await liveMarkdownColumnForPage(name, project, historicalQuartoPagePath(root), srcDir)
  const page = resolvedPage || column?.file || historicalQuartoPagePath(root)

  const startedAt = Date.now()
  const isTaskDoc = TASK_DOC_MARKER.test(source)
  const agentNames = isTaskDoc && resolveAgentNames ? await resolveAgentNames() : []
  const html = renderMarkdownColumnHtml({
    source,
    // Derived from the VERSION's bytes by the same rule a column title uses,
    // so a renamed heading reads as the old heading here rather than today's.
    title: titleFromMarkdown(source) || root.replace(/\.(md|markdown)$/i, ''),
    isTaskDoc,
    agentNames,
    projectName: name,
    sourceFile: column?.sourceFile || root,
    sourceRoot: column?.sourceRoot || srcDir,
    mainFile: firstDeclaredRoot(project, 'markdown') || 'index.md',
    macros: projectMacros(name, project, column?.sourceFile || root),
  })

  // Written UNBRIDGED, like the staged Quarto output beside it: the serve path
  // injects the bridge when it sends the file, the same way it does for the
  // live page. Bridging here would bridge it twice.
  const target = join(dir, page)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(`${target}.partial`, html)
  renameSync(`${target}.partial`, target)

  const done = donePath(name, hash7, root)
  mkdirSync(join(dir, '.done'), { recursive: true })
  writeFileSync(`${done}.partial`, `${JSON.stringify({ root, page, renderer: 'markdown', renderedAt: new Date().toISOString() })}\n`)
  renameSync(`${done}.partial`, done)
  log(`[shadow] ${name}@${hash7}: rendered ${root} as markdown in ${Date.now() - startedAt}ms`)
  return { dir, page }
}
