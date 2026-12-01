import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { outputDir } from './project-store.mjs'
import { otherTexRootPaths } from './document-columns.mjs'

/**
 * A project is a set of peer documents, and each builds with its own format's
 * adapter inside the one project build (Skip, 2026-12-01: "yes thank you each
 * document"; "i thought we didnt have main documents"). The project record's
 * format names the adapter for the roots of that format; this module builds
 * the roots of the other formats beside them -- today TeX roots, a TeX paper
 * beside a deck -- through the same compile phase a LaTeX project's own build
 * runs, and one completion for the whole build. Markdown and Lean roots need
 * no build: they are served from source.
 *
 * Their outputs are texBase-prefixed files in the project's output, where the
 * live page renderer looks. The record format's adapter may clear the output (a Quarto
 * link does), so the previous outputs are set aside before it runs and put
 * back when nothing the document reads has changed; otherwise it recompiles.
 */

function texFilesOf(dir, texBases) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(file => texBases.some(base => file.startsWith(`${base}.`) || file.startsWith(`${base}-`)))
}

/** Before the record format's adapter runs: set the other documents' previous outputs aside. */
export function stashOtherDocumentOutputs(name, project) {
  const roots = otherTexRootPaths(project)
  const previous = (Array.isArray(project?.otherTexTargets) ? project.otherTexTargets : []).filter(target => target?.texBase)
  if (!roots.length && !previous.length) return null
  const out = outputDir(name)
  const files = texFilesOf(out, previous.map(target => target.texBase))
  let dir = null
  if (files.length) {
    dir = mkdtempSync(join(tmpdir(), `tlda-other-documents-${name}-`))
    for (const file of files) copyFileSync(join(out, file), join(dir, file))
  }
  return { roots, previous, dir, files }
}

function relevantFiles(dir, texBase) {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, `${texBase}-relevant-files.json`), 'utf8'))
    return Array.isArray(parsed?.files) ? parsed.files : null
  } catch { return null }
}

// Unchanged when the build knows what changed, every root was built last time
// with its dependency list set aside, and no changed file is one it reads.
function unchanged(stash, changedFiles) {
  if (!Array.isArray(changedFiles) || !stash.dir) return false
  const previousRoots = stash.previous.map(target => target.mainFile)
  if (previousRoots.length !== stash.roots.length || stash.roots.some(root => !previousRoots.includes(root))) return false
  const changed = new Set(changedFiles)
  for (const target of stash.previous) {
    if (changed.has(target.mainFile)) return false
    const files = relevantFiles(stash.dir, target.texBase)
    if (!files || files.some(file => changed.has(file))) return false
  }
  return true
}

/**
 * After the record format's adapter: compile (or carry forward) the other
 * documents and fold their outcome into the build's one result. A failure
 * leaves every other document published and the build `partial`, naming it.
 */
export async function buildOtherDocuments(name, stash, result, { sourceRevision = null, acceptSeq = null, changedFiles = null, log = console.log, compile } = {}) {
  if (!stash) return result
  const out = outputDir(name)
  try {
    if (!stash.roots.length) return { ...result, otherTexTargets: [] }
    mkdirSync(out, { recursive: true })
    if (unchanged(stash, changedFiles)) {
      for (const file of stash.files) {
        if (!existsSync(join(out, file))) copyFileSync(join(stash.dir, file), join(out, file))
      }
      log(`[documents] ${stash.roots.join(', ')}: unchanged, previous build carried forward`)
      writeFileSync(join(out, 'build.stamp'), String(acceptSeq ?? 0))
      return { ...result, otherTexTargets: stash.previous }
    }
    try {
      const targets = await compile(name, { roots: stash.roots, sourceRevision, acceptSeq, log })
      // Superseded by a newer published build: keep what is published.
      if (!targets) return { ...result, otherTexTargets: stash.previous }
      // The live page renderer reads a DVI as stale while source.stamp is
      // newer than build.stamp, and only a LaTeX project's build writes it.
      writeFileSync(join(out, 'build.stamp'), String(acceptSeq ?? 0))
      log(`[documents] ${targets.map(t => `${t.mainFile} (${t.pages} pages)`).join(', ')}: built`)
      return { ...result, otherTexTargets: targets }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log(`[documents] ${stash.roots.join(', ')}: build failed: ${message}`)
      // A failed compile may have published part of a target; the previous
      // build's files go back so what is served is one whole build.
      for (const file of stash.files) copyFileSync(join(stash.dir, file), join(out, file))
      const failures = stash.roots.map(root => ({ root, error: message }))
      const rootFailures = [...(result.rootFailures || []), ...failures]
      return {
        ...result,
        ok: false,
        buildStatus: result.ok === false ? result.buildStatus : 'partial',
        rootFailures,
        error: rootFailures.map(failure => `${failure.root}: ${failure.error}`).join('\n'),
        // The previous build of the failed document stays served.
        otherTexTargets: stash.previous.filter(target => stash.roots.includes(target.mainFile)),
      }
    }
  } finally {
    if (stash.dir) rmSync(stash.dir, { recursive: true, force: true })
  }
}

/**
 * Whether a change is read by one of the other documents, so a project build
 * the record format's roots would skip still runs. Unknown -- a root without a recorded
 * previous build, or no dependency list for it -- reads as yes.
 */
export function otherDocumentsRead(project, changedFiles, liveOutputDir) {
  const roots = otherTexRootPaths(project)
  if (!roots.length || !Array.isArray(changedFiles) || changedFiles.length === 0) return false
  const previous = (Array.isArray(project?.otherTexTargets) ? project.otherTexTargets : []).filter(target => target?.texBase)
  const changed = new Set(changedFiles)
  for (const root of roots) {
    if (changed.has(root)) return true
    const target = previous.find(candidate => candidate.mainFile === root)
    if (!target) return true
    const files = relevantFiles(liveOutputDir, target.texBase)
    if (!files || files.some(file => changed.has(file))) return true
  }
  return false
}
