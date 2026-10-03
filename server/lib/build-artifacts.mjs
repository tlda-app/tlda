import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getProjectsDir } from './project-store.mjs'

/**
 * The retained artifact of one root: its compiled output, and what produced it.
 *
 * Skip's model, 02:49: *"Compiled artifacts are persistent and retained outside
 * the normal source tree… Artifacts should be associated with the source
 * state/build that produced them."* And the property the whole design rests on:
 * *"If a merged source state already has a compiled artifact, receiving that
 * source state does not require recompiling it."*
 *
 * OUTSIDE THE INSTANCE, AND THAT IS NOT A STYLE CHOICE. The build instance is
 * `rmSync(instanceRoot, { recursive: true, force: true })` in the worker's
 * `finally`, so anything authoritative kept inside it is destroyed with the
 * build. These live under the projects directory, beside the project rather
 * than in its source or its published output.
 *
 * IDENTITY IS THE ROOT AND ITS PRODUCING BRANCH. NOT A CLOSURE HASH, and this
 * is the trap the whole design turns on: shared code is inside a root's
 * dependency closure, so hashing the closure puts shared code in the key, and
 * then one merge of shared code changes the key of all 35 roots and every
 * artifact misses. That is a full rebuild after every merge, arrived at without
 * anyone writing a dependency graph. The library version is recorded BESIDE the
 * artifact as provenance, never in its identity — Skip, 02:51: *"shared code is
 * in nobody's live root set."*
 *
 * Two jobs, kept apart: the key decides whether an artifact can be reused; the
 * provenance says what it was built against, so a root built against an older
 * library is LABELLED rather than rebuilt. Collapse them and you lose one.
 */

const slug = value => String(value).replace(/\\/g, '/').replace(/^\.?\/+/, '').replace(/[^A-Za-z0-9._-]+/g, '_')

export function artifactStoreDir(project) {
  return join(getProjectsDir(), '.build-artifacts', slug(project))
}

export function artifactDir(project, root, branch = 'main') {
  return join(artifactStoreDir(project), slug(branch), slug(root))
}

/**
 * Retain one root's compiled output, with its provenance.
 *
 * Immutable per build: the provenance names the source revision that produced
 * it, and a later build of the same root on the same branch replaces the
 * artifact wholesale rather than merging into it. Replacement is not history
 * rewriting — the artifact is the current compiled result for that root on that
 * branch, and the revision that produced it is recorded with it.
 */
export function retainArtifact({ project, root, branch = 'main', fromDir, sourceRevision, libraryRevision = null }) {
  if (!project || !root || !fromDir) throw new Error('retainArtifact requires project, root and fromDir')
  if (!existsSync(fromDir)) throw new Error(`[artifact] ${root}: nothing to retain at ${fromDir}`)
  if (String(fromDir).startsWith(artifactDir(project, root, branch))) {
    throw new Error(`[artifact] ${root}: cannot retain an artifact from inside its own store directory`)
  }
  const target = artifactDir(project, root, branch)
  // STAGED, THEN SWAPPED, and this is not ceremony. Writing into `target`
  // directly means clearing it first, and then a retain that fails partway has
  // destroyed the previous good artifact and produced nothing — a failed build
  // taking out a working result, which is the rule `publishBuildInstance`
  // exists to hold. Found by my own check, which passed the store's own output
  // back in as `fromDir` and watched the source vanish before the copy.
  const staging = `${target}.incoming`
  mkdirSync(dirname(target), { recursive: true })
  rmSync(staging, { recursive: true, force: true })
  cpSync(fromDir, join(staging, 'output'), { recursive: true })
  writeFileSync(join(staging, 'provenance.json'), `${JSON.stringify({
    project, root, branch, sourceRevision,
    // Recorded, never part of the identity above. This is what lets a root
    // built against an older library be labelled instead of invalidated.
    libraryRevision,
    retainedAt: new Date().toISOString(),
  }, null, 2)}\n`)
  const previous = `${target}.previous`
  rmSync(previous, { recursive: true, force: true })
  if (existsSync(target)) renameSync(target, previous)
  try {
    renameSync(staging, target)
  } catch (error) {
    // Put the previous artifact back rather than leaving the root with none.
    if (existsSync(previous) && !existsSync(target)) renameSync(previous, target)
    throw error
  }
  rmSync(previous, { recursive: true, force: true })
  return { root, branch, dir: target }
}

export function readArtifact(project, root, branch = 'main') {
  const dir = artifactDir(project, root, branch)
  const output = join(dir, 'output')
  if (!existsSync(output)) return null
  let provenance = null
  try {
    provenance = JSON.parse(readFileSync(join(dir, 'provenance.json'), 'utf8'))
  } catch {
    // An artifact whose provenance cannot be read is still an artifact; it is
    // the label that is missing, not the output. Reported as null rather than
    // failing the read, so a linker can still assemble and say what it does
    // not know.
  }
  return { root, branch, dir, output, provenance }
}

/** Every retained root on one branch, for the linker to assemble. */
export function listArtifacts(project, branch = 'main') {
  const dir = join(artifactStoreDir(project), slug(branch))
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .map(entry => ({ entry, output: join(dir, entry, 'output') }))
    .filter(candidate => existsSync(candidate.output))
    .map(candidate => {
      let provenance = null
      try {
        provenance = JSON.parse(readFileSync(join(dir, candidate.entry, 'provenance.json'), 'utf8'))
      } catch {
        // See readArtifact: a missing label is not a missing artifact.
      }
      return { root: provenance?.root ?? candidate.entry, dir: join(dir, candidate.entry), output: candidate.output, provenance }
    })
}
