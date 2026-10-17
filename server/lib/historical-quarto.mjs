/**
 * An old version of a Quarto document, rendered on demand.
 *
 * The Quarto counterpart of `ensureShadowDvi`: the compare view asks for a
 * version from the shadow history, and this renders it the way the build
 * renders the current one, then keeps the result under
 * `history/shadow-<hash7>/quarto/` so the next request is a file read.
 *
 * WHAT IS OLD AND WHAT IS CURRENT. A shadow version holds the files the
 * revision versioned: the roots, what they include, the project config. The
 * shared library is not versioned with them (it is a dead link by design), so
 * the render takes it from the current tree: the live source is copied, that
 * version's files are laid over it, and the root is rendered. This is the same
 * tree a build of that revision would have used, with today's library.
 *
 * THE PAGE IS STAMPED like a live build's: source-line markers, included files
 * too, so the compare view can align the two columns by source line and the
 * diff can find the changed blocks.
 */
import { execFile } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { compileQuartoRoot } from './build-quarto-root.mjs'
import {
  generateSharedCode,
  prepareMarkedQuartoRoot,
  restoreMarkedQuartoRoot,
  stageRootOutput,
  stampRenderedQuartoRoot,
} from './build-quarto-project.mjs'
import { projectDir, sourceDir } from './project-store.mjs'
import { shadowRepoDir } from './shadow-repo.mjs'
import { overlayTree } from './tree-clone.mjs'

const execFileAsync = promisify(execFile)
const inFlight = new Map()

/** Where a version's renders live; one tree per version, every root in it. */
export function historicalQuartoDir(name, hash7) {
  return join(projectDir(name), 'history', `shadow-${hash7}`, 'quarto')
}

/** The served page path for a root: what the build stages it as. */
export function historicalQuartoPagePath(root) {
  return String(root).replace(/\.(qmd|md|ipynb)$/i, '.html')
}

/**
 * Whether the asked-for revision actually contains this root.
 *
 * The caller needs this to tell "the document is absent from that version"
 * apart from "some other file with a similar name is present". Answering the
 * second as if it were the first is what served one document's history under
 * another document's alias.
 */
export async function rootInVersion(name, hash7, root) {
  if (!root) return false
  try {
    await execFileAsync('git', ['cat-file', '-e', `${hash7}:${root}`], { cwd: shadowRepoDir(name) })
    return true
  } catch {
    return false
  }
}

/**
 * The root a served page came from at that version: the page path with its
 * source extension, whichever the version holds. Null when none does.
 *
 * STEM-BASED, so it answers only for renderers whose output name follows its
 * source name. A Markdown project's default column is served as `index.html`
 * whatever its source is called, so the alias must be resolved from the live
 * column first; see `historicalDocumentForPage`.
 */
export async function historicalQuartoRootForPage(name, hash7, page) {
  const stem = String(page).replace(/\.html$/i, '')
  for (const ext of ['.qmd', '.md', '.ipynb']) {
    try {
      await execFileAsync('git', ['cat-file', '-e', `${hash7}:${stem}${ext}`], { cwd: shadowRepoDir(name) })
      return `${stem}${ext}`
    } catch {
      // not this extension
    }
  }
  return null
}

export async function applyHistoricalQuartoArchive(archive, tree) {
  const staged = join(dirname(archive), 'version')
  mkdirSync(staged)
  await execFileAsync('tar', ['xf', archive, '-C', staged])
  await overlayTree(staged, tree)
}

export function donePath(name, hash7, root) {
  return join(historicalQuartoDir(name, hash7), '.done', `${String(root).replace(/[^A-Za-z0-9._-]/g, '_')}.json`)
}

/**
 * A finished render's marker, ONLY when the renderer that wrote it is the one
 * being asked for now.
 *
 * The cache is keyed by project, version and root -- not by renderer -- and
 * for good reason: there is one page per version of a root and the serve path
 * reads it by name. But once more than one renderer can write it, a marker
 * left by the other one is a stale page that would be returned forever: a
 * Markdown project whose history was rendered by Quarto before the dispatch
 * existed would keep serving that Quarto page, and the renderer-parity repair
 * would silently do nothing for exactly the versions somebody had looked at.
 *
 * So the marker records its renderer and a mismatch reads as no marker at all,
 * which re-renders and overwrites in place. No second cache and no new key
 * space -- the existing marker answers one more question than it used to.
 *
 * A marker written before history had more than one renderer carries no
 * `renderer` field, and Quarto is what wrote every one of those.
 */
export function doneRecordFor(name, hash7, root, renderer) {
  const path = donePath(name, hash7, root)
  if (!existsSync(path)) return null
  let record
  try {
    record = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    // CORRUPT METADATA IS NOT A CACHE MISS. A marker that cannot be read
    // cannot say which page it stands for, and rendering over it would
    // silently decide that for it. Refused with its path, the same way a
    // retained artifact refuses an unreadable provenance.
    throw new Error(`[shadow] ${name}@${hash7}: render marker at ${path} is not valid JSON: ${error?.message || error}`)
  }
  if (!record?.page) return null
  // The marker must name the root it was asked about. Two roots can share one
  // output alias -- a Markdown project's default column and a stray
  // `index.qmd` both land on `index.html` -- so a marker that names a
  // different document is not this document's render, whatever renderer
  // wrote it.
  if (record.root && record.root !== root) return null
  return (record.renderer || 'quarto') === renderer ? record : null
}

/**
 * Render `root` as it was at shadow version `hash7`, once. Returns the cache
 * directory and the page path inside it. Throws with the render's own failure
 * when the version does not render; a version that does not contain the root
 * says so rather than rendering something else.
 */
export async function ensureHistoricalQuartoPage(name, hash7, root, log = console.log) {
  if (!/^[0-9a-f]{7,40}$/i.test(String(hash7))) throw new Error(`version must be a commit hash; got ${JSON.stringify(hash7)}`)
  const dir = historicalQuartoDir(name, hash7)
  const cached = doneRecordFor(name, hash7, root, 'quarto')
  if (cached) {
    // THE MARKER IS NOT THE BYTES, and this is the whole of the cache rule on
    // this surface: a rendered version is a CACHE of something the shadow
    // history can produce again, so its bytes going missing has to cause a
    // re-render rather than a confident answer about a page that is not there.
    // Trusting the marker alone returned 200 from the compare route with a URL
    // that 404s at the browser -- the failure surfacing one hop away from the
    // thing that knew, and as a broken page rather than as a miss.
    if (existsSync(join(dir, cached.page))) return { dir, page: cached.page }
    log(`[shadow] ${name}@${hash7}: ${root} was rendered to ${cached.page} but those bytes are gone from ${dir}; rendering it again`)
    rmSync(donePath(name, hash7, root), { force: true })
  }
  const key = `${name}:${hash7}:${root}`
  if (!inFlight.has(key)) {
    inFlight.set(key, render(name, hash7, root, log).finally(() => inFlight.delete(key)))
  }
  return inFlight.get(key)
}

async function render(name, hash7, root, log) {
  const repo = shadowRepoDir(name)
  if (!existsSync(join(repo, '.git'))) throw new Error(`${name} has no version history to render from`)
  try {
    await execFileAsync('git', ['cat-file', '-e', `${hash7}:${root}`], { cwd: repo })
  } catch {
    throw new Error(`${root} is not in version ${hash7} of ${name}`)
  }
  const live = sourceDir(name)
  if (!existsSync(live)) throw new Error(`${name} has no source tree at ${live} to render version ${hash7} against`)

  const instance = mkdtempSync(join(tmpdir(), `tlda-shadow-quarto-${hash7}-`))
  const tree = join(instance, 'source')
  try {
    // Copy today's source with links intact, then stage the archive before
    // overlaying it. A historical symlink can replace its copied alias
    // directory while leaving the current shared target in place.
    cpSync(live, tree, { recursive: true, verbatimSymlinks: true })
    rmSync(join(tree, '_book'), { recursive: true, force: true })
    const archive = join(instance, 'version.tar')
    await execFileAsync('git', ['archive', '--format=tar', '-o', archive, hash7], { cwd: repo, maxBuffer: 64 * 1024 * 1024 })
    await applyHistoricalQuartoArchive(archive, tree)

    await generateSharedCode(tree, name, log)
    const marked = prepareMarkedQuartoRoot(tree, root, log)
    let result
    try {
      result = await compileQuartoRoot({ projectDir: tree, root, name: `${name}@${hash7}`, log })
    } finally {
      restoreMarkedQuartoRoot(tree, root, marked, log)
    }
    if (marked) stampRenderedQuartoRoot(result.outputPath, root, marked.count, log, marked.files, marked.ranges)
    const staged = stageRootOutput(tree, root, result.outputPath, log, `shadow-${hash7}`)
    try {
      const dir = historicalQuartoDir(name, hash7)
      mkdirSync(dir, { recursive: true })
      cpSync(staged, dir, { recursive: true })
      const page = historicalQuartoPagePath(root)
      if (!existsSync(join(dir, page))) {
        throw new Error(`rendering ${root} at ${hash7} produced no page at ${page}`)
      }
      const done = donePath(name, hash7, root)
      mkdirSync(join(dir, '.done'), { recursive: true })
      writeFileSync(`${done}.partial`, `${JSON.stringify({ root, page, renderer: 'quarto', renderedAt: new Date().toISOString() })}\n`)
      renameSync(`${done}.partial`, done)
      log(`[shadow] ${name}@${hash7}: rendered ${root} in ${result.ms}ms`)
      return { dir, page }
    } finally {
      rmSync(staged, { recursive: true, force: true })
    }
  } finally {
    rmSync(instance, { recursive: true, force: true })
  }
}
