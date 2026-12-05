import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { execFile, execFileSync } from 'node:child_process'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { parseDocument } from 'yaml'

// The engine that used to hold these is deleted. Both questions survive it: the
// declared book roots are read by the surviving config reader, and the declared
// decks by the module that carried that responsibility out.
import { bookItemProjectName, bookRootsFrom, findQuartoProjectConfigSync, isAnyProjectConfig } from './quarto-project-config.mjs'
import { qmdDeckRenderRoots } from './qmd-deck-roots.mjs'
import { authoredTldaRole, courseItemPlacementErrors, scheduledCourseSources } from './course-item-role.mjs'

const execFileAsync = promisify(execFile)

/** Current member bytes from the existing bindings, never neighbouring stale copies. */
export function boundCourseSources(bindings) {
  const files = {}
  for (const [project, binding] of Object.entries(bindings)) {
    if (!binding?.sourceDir) continue
    for (const entry of binding.documentRoots || []) {
      const source = typeof entry === 'string' ? entry : entry?.path
      if (typeof source !== 'string' || !/\.qmd$/i.test(source) || bookItemProjectName(source) !== project) continue
      if (source.startsWith('/') || source.split(/[\\/]/).includes('..')) throw new Error(`invalid bound course source: ${source}`)
      files[source] = null
      try {
        files[source] = readFileSync(join(binding.sourceDir, source), 'utf8')
      } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
  }
  return files
}

const localGit = (root, args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' })

function courseWorktrees(anyCheckout, git = localGit) {
  const listing = git(anyCheckout, ['worktree', 'list', '--porcelain'])
  const branches = {}
  const dirs = []
  for (const block of listing.split('\n\n')) {
    const lines = block.split('\n')
    const dir = lines.find(line => line.startsWith('worktree '))?.slice('worktree '.length)
    const branch = lines.find(line => line.startsWith('branch refs/heads/'))?.slice('branch refs/heads/'.length)
    if (dir) dirs.push(dir)
    if (dir && branch) branches[branch] = dir
  }
  Object.defineProperty(branches, 'dirs', { value: dirs })
  return branches
}

/**
 * The course checkout: the repository's primary worktree, which holds
 * `_projects/`. Course `main` may be checked out in another worktree.
 */
export function coursePrimaryWorktree(anyCheckout, { git = localGit } = {}) {
  return courseWorktrees(anyCheckout, git).dirs[0] || null
}

/** The worktree that has the course's `main` checked out, or null. */
export function courseMainWorktree(anyCheckout, { git = localGit } = {}) {
  return courseWorktrees(anyCheckout, git).main || null
}

/**
 * The live source of every course member: a bound project's own checkout;
 * else the item's checkout on its own branch `tlda/<project>`; else course
 * `main`. Completing an item merges that branch into main and removes its
 * checkout and binding, so a completed item reads from main at or after the
 * revision it was completed at. A project's checkout is authoritative for its
 * own sources even where it lacks one, so main never substitutes for it.
 */
export function liveCourseSources(bindings, mainDir, { git = localGit, resolvePath = path => path } = {}) {
  const files = boundCourseSources(bindings)
  const paths = {}
  const owners = {}
  for (const [project, binding] of Object.entries(bindings)) {
    for (const entry of binding?.documentRoots || []) {
      const source = typeof entry === 'string' ? entry : entry?.path
      if (Object.hasOwn(files, source) && bookItemProjectName(source) === project) {
        paths[source] = join(binding.sourceDir, source)
        owners[source] = project
      }
    }
  }
  const branches = courseWorktrees(mainDir, git)
  const tracked = git(mainDir, ['ls-files', '-z', '--', '*.qmd'])
  for (const source of tracked.split('\0')) {
    const project = bookItemProjectName(source)
    if (!source || Object.hasOwn(files, source) || Object.hasOwn(bindings, project)) continue
    const dir = resolvePath(branches[`tlda/${project}`] || mainDir)
    files[source] = null
    try {
      files[source] = readFileSync(join(dir, source), 'utf8')
    } catch (error) { if (error.code !== 'ENOENT') throw error }
    paths[source] = join(dir, source)
    owners[source] = project
  }
  return { files, paths, owners }
}

function readIfPresent(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

const gitLines = text => text.split('\0').filter(Boolean)

/**
 * The course's schedule as of `main`, readiness ignored: Map<source, dates>.
 * Empty when the course keeps no `bin/schedule.json`.
 */
export function courseScheduledSources(mainDir, { git = localGit } = {}) {
  const present = gitLines(git(mainDir, ['ls-tree', '-z', '--name-only', 'main', '--', 'bin/schedule.json'])).length > 0
  if (!present) return new Map()
  return scheduledCourseSources(git(mainDir, ['show', 'main:bin/schedule.json']), `bin/schedule.json at main of ${mainDir}`)
}

/**
 * Where each item project's documents actually live, checked against the
 * schedule (`courseItemPlacementErrors`). A project's documents are its
 * declared roots, the `.qmd` files its branch `tlda/<project>` added
 * relative to course main, and `.qmd` files not yet committed in its checkout.
 * The checkout is the bound one, else the worktree on its branch.
 */
export function courseItemPlacement(bindings, mainDir, { git = localGit, resolvePath = path => path } = {}) {
  const scheduled = courseScheduledSources(mainDir, { git })
  const onMain = new Set(gitLines(git(mainDir, ['ls-tree', '-r', '-z', '--name-only', 'main'])))
  const branches = courseWorktrees(mainDir, git)
  const canonical = path => {
    const resolved = resolvePath(path)
    try { return realpathSync(resolved) } catch { return resolve(resolved) }
  }
  const mainWorktree = canonical(branches.main || mainDir)
  const rootWorktree = canonical(mainDir)
  const worktreeDirs = new Set(
    (branches.dirs || Object.values(branches))
      .map(canonical)
      .filter(dir => dir !== mainWorktree && dir !== rootWorktree),
  )
  const isCourseItemBinding = name => (
    name !== 'index'
    && Boolean(bindings[name]?.sourceDir && worktreeDirs.has(canonical(bindings[name].sourceDir)))
  )
  const names = new Set([
    ...Object.keys(bindings).filter(isCourseItemBinding),
    ...Object.keys(branches)
      .filter(branch => branch.startsWith('tlda/'))
      .map(branch => branch.slice('tlda/'.length))
      .filter(name => name !== 'index' && worktreeDirs.has(canonical(branches[`tlda/${name}`]))),
  ])
  const checkoutOf = name => {
    const bound = isCourseItemBinding(name) ? bindings[name].sourceDir : null
    const dir = bound || branches[`tlda/${name}`]
    return dir && worktreeDirs.has(canonical(dir)) ? resolvePath(dir) : null
  }
  const homedCache = new Map()
  const homed = { has: source => {
    if (onMain.has(source)) return true
    if (!homedCache.has(source)) {
      const dir = checkoutOf(bookItemProjectName(source))
      homedCache.set(source, !!dir && existsSync(join(dir, source)))
    }
    return homedCache.get(source)
  } }
  const projects = []
  for (const name of names) {
    const dir = checkoutOf(name)
    const found = new Map()
    const note = (path, origin) => { if (/\.qmd$/i.test(path) && !found.has(path)) found.set(path, origin) }
    for (const entry of (isCourseItemBinding(name) ? bindings[name]?.documentRoots : null) || []) {
      note(typeof entry === 'string' ? entry : entry?.path, 'declared root')
    }
    if (branches[`tlda/${name}`]) {
      for (const path of gitLines(git(mainDir, ['diff', '-z', '--name-only', '--diff-filter=A', `main...tlda/${name}`, '--', '*.qmd']))) {
        note(path, `added on branch tlda/${name}`)
      }
    }
    if (dir && existsSync(dir)) {
      for (const path of gitLines(git(dir, ['ls-files', '-z', '--others', '--exclude-standard', '--', '*.qmd']))) {
        note(path, `uncommitted in ${dir}`)
      }
    }
    projects.push({ name, documents: [...found].map(([path, origin]) => ({
      path, origin, role: dir ? authoredTldaRole(readIfPresent(join(dir, path))) : undefined,
    })) })
  }
  return { scheduled, errors: courseItemPlacementErrors({ scheduled, homed, projects }) }
}

/**
 * Use the course generator's authored schedule and ready rules when present.
 * Courses without that generator retain their declared chapter/deck selection.
 * Current bindings are an input to the generator, never another selector.
 *
 * Membership is by declared source, and a source with several generated
 * outputs is one member with several pages: a master homework's
 * `output-file:` solutions render (e.g. `homework-calibration.qmd` →
 * `homework-calibration-solutions.html`) is a member through its master.
 * Selection below must therefore match pages by their source, never assume
 * one page per source.
 */
export async function deriveCourseBookSpec(courseDir, { sourceBindings = null, sourceFiles = null } = {}) {
  if (sourceBindings !== null && sourceFiles !== null) throw new Error('Course preparation takes source bindings or accepted source bytes, not both')
  const root = resolve(courseDir)
  const generator = join(root, 'bin', 'generate-index.py')
  if (existsSync(generator)) {
    sourceFiles = sourceBindings === null ? sourceFiles : boundCourseSources(sourceBindings)
    if (sourceFiles !== null && (!sourceFiles || typeof sourceFiles !== 'object' || Array.isArray(sourceFiles)
      || Object.entries(sourceFiles).some(([path, text]) => !/\.qmd$/i.test(path) || !(text === null || typeof text === 'string')))) {
      throw new Error('Course preparation requires QMD source paths mapped to text or null')
    }
    if (sourceFiles !== null && sourceFiles['index.qmd'] !== readFileSync(join(root, 'index.qmd'), 'utf8')) {
      const supplied = sourceFiles['index.qmd']
      throw new Error(typeof supplied === 'string'
        ? `Course index ${join(root, 'index.qmd')} (${readFileSync(join(root, 'index.qmd'), 'utf8').length} chars) differs from the accepted index.qmd supplied (${supplied.length} chars); nothing was prepared`
        : `The accepted sources supplied ${supplied === null ? 'no accepted revision for' : 'no'} index.qmd (they hold ${Object.keys(sourceFiles).length} files), so the course index at ${join(root, 'index.qmd')} has nothing to match; nothing was prepared`)
    }
    const running = execFileAsync('python3', [generator, '--book-spec',
      ...(sourceFiles ? ['--source-files-stdin'] : []), join(root, 'index.qmd')], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    })
    if (sourceFiles) running.child.stdin.end(JSON.stringify(sourceFiles))
    const { stdout } = await running
    if (sourceFiles !== null && sourceFiles['index.qmd'] !== readFileSync(join(root, 'index.qmd'), 'utf8')) {
      throw new Error('Course index changed during preparation; nothing was prepared')
    }
    const spec = JSON.parse(stdout)
    if (sourceFiles && typeof spec.indexText !== 'string') {
      throw new Error(`${generator}: bound-source selection returned no prepared indexText; cannot assemble the schedule from the same input`)
    }
    if (sourceFiles && (!Array.isArray(spec.sourceDependencies) || spec.sourceDependencies.some(path => typeof path !== 'string' || !/\.qmd$/i.test(path)))) {
      throw new Error(`${generator}: bound-source selection returned no sourceDependencies; cannot refresh on unready source changes`)
    }
    return spec
  }
  if (sourceBindings !== null || sourceFiles !== null) throw new Error('Bound course selection requires bin/generate-index.py')
  const documents = bookRootsFrom(findQuartoProjectConfigSync(root, { eligible: isAnyProjectConfig, fallback: true })?.parsed)
  if (!documents.includes('index.qmd') && existsSync(join(root, 'index.qmd'))) {
    documents.unshift('index.qmd')
  }
  const decks = qmdDeckRenderRoots(root)
  return { version: 1, documents, decks }
}

export function applyCourseBookRenderSelection(renderSourceDir, membership) {
  const root = resolve(renderSourceDir)
  for (const source of [...membership.documents, ...membership.decks]) {
    if (!existsSync(join(root, source))) throw new Error(`selected course source is absent from render snapshot: ${source}`)
  }
  for (const name of ['_quarto.yml', '_quarto.yaml', '_quarto_book.yml', '_quarto_book.yaml']) {
    const path = join(root, name)
    if (!existsSync(path)) continue
    const config = parseDocument(readFileSync(path, 'utf8'))
    if (config.errors.length) throw new Error(`${name}: ${config.errors.map(error => error.message).join('; ')}`)
    config.setIn(['book', 'chapters'], membership.documents)
    writeFileSync(path, config.toString())
  }
  for (const name of ['_quarto-slides.yml', '_quarto-slides.yaml']) {
    const path = join(root, name)
    if (!existsSync(path)) continue
    const config = parseDocument(readFileSync(path, 'utf8'))
    if (config.errors.length) throw new Error(`${name}: ${config.errors.map(error => error.message).join('; ')}`)
    config.setIn(['project', 'render'], membership.decks)
    writeFileSync(path, config.toString())
  }
  return membership
}

const courseRoot = dir => existsSync(join(dir, '_quarto.yml'))
  && (existsSync(join(dir, 'bin', 'schedule.json')) || existsSync(join(dir, '_projects')))

// The course whose `_projects/` holds `dir`, read from the path and not from
// Git: a repository started inside `_projects/` is its own repository, so
// asking Git for its course finds only itself.
function enclosingCourse(dir) {
  for (let at = dir; resolve(at, '..') !== at; at = resolve(at, '..')) {
    const parent = resolve(at, '..')
    if (basename(parent) === '_projects' && courseRoot(resolve(parent, '..'))) return resolve(parent, '..')
  }
  return null
}

/**
 * Why a project may not be linked from `sourceDir`, or null when it may.
 *
 * A course item lives in one place: `<course checkout>/_projects/<name>` on
 * branch `tlda/<name>`, which `tlda classroom new` creates. The course
 * checkout is the repository's primary worktree, the one that holds
 * `_projects/`; course `main` is usually checked out somewhere else. Linked from
 * anywhere else in a course -- another item's checkout, a copy, a subdirectory,
 * the wrong branch -- it is a second copy nobody can tell from the first, and
 * its edits never reach the course (2026-11-14: homework projects linked from
 * outside `_projects` showed "not what I was working on"). A course is a
 * repository whose primary worktree has `_quarto.yml` and either a schedule
 * (`bin/schedule.json`) or `_projects/`; a plain Quarto repository is not one.
 *
 * Anything under a course's `_projects/` must also be a worktree of the
 * course's repository: a repository started there with `git init` is a
 * standalone copy that cannot merge back.
 *
 * Linked as itself: the course checkout (the book), a source-owner
 * projection, `tlda classroom setup` staging (`.classroom-projects/`) and
 * `scratch-*` notes.
 */
export function courseItemLinkRefusal({ project, sourceDir, sourceOwner = null, git = localGit }) {
  if (sourceOwner || String(project).startsWith('scratch-')) return null
  const canonical = path => { try { return realpathSync(path) } catch { return resolve(path) } }
  const dir = canonical(sourceDir)
  if (dir.split('/').includes('.classroom-projects')) return null
  const enclosing = enclosingCourse(dir)
  if (enclosing) {
    const gitDir = at => { try { return canonical(resolve(at, git(at, ['rev-parse', '--git-common-dir']).trim())) } catch { return null } }
    const own = gitDir(dir)
    const courses = gitDir(enclosing)
    if (own && own !== courses) {
      return `${project} was not linked: ${sourceDir} is under the course at ${join(enclosing, '_projects')} but is its own repository (${own}), `
        + `not a worktree of ${enclosing} (${courses || 'no Git repository'}).`
        + ` Course items are created with: tlda classroom new <deck|chapter|homework> ${project} (from ${enclosing}), which makes branch tlda/${project} from main.`
    }
  }
  let mainWorktree = null
  let branch = null
  try {
    mainWorktree = coursePrimaryWorktree(dir, { git }) || git(dir, ['rev-parse', '--show-toplevel']).trim()
    branch = git(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']).trim() || null
  } catch {
    // Not a Git checkout: a copy of a course is still one when a directory at
    // or above it is a course.
    for (let at = dir; ; at = resolve(at, '..')) {
      if (courseRoot(at)) { mainWorktree = at; break }
      if (resolve(at, '..') === at) break
    }
  }
  if (!mainWorktree || !courseRoot(canonical(mainWorktree))) return null
  const main = canonical(mainWorktree)
  if (dir === main) return null
  const expected = join(main, '_projects', project)
  if (dir === expected && branch === `tlda/${project}`) return null
  return `${project} was not linked: ${sourceDir} is inside the course at ${main}, and a course item is linked only from ${expected} on branch tlda/${project}`
    + ` (this checkout is ${dir === expected ? 'there' : `at ${dir}`}, on ${branch ? `branch ${branch}` : 'no branch'}).`
    + ` For a new item run: tlda classroom new <deck|chapter|homework> ${project}.`
    + ` For an existing one, link its checkout at ${expected} on tlda/${project}.`
}
