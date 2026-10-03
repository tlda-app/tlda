import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getProjectsDir } from './project-store.mjs'

/**
 * Retained artifacts: one immutable compiled result per root per build.
 *
 * Skip's model: *"Compiled artifacts are persistent and retained outside the
 * normal source tree… Artifacts should be associated with the source
 * state/build that produced them."* And the property the design rests on:
 * *"If a merged source state already has a compiled artifact, receiving that
 * source state does not require recompiling it."*
 *
 * IMMUTABLE PER BUILD, SELECTED SEPARATELY. A build writes
 * `<branch>/<root>/<sourceRevision>/` and never writes it again; a later build
 * of the same root writes a NEW directory beside it. Root plus branch *selects*
 * a retained result; it is not permission to overwrite one. My first version
 * keyed the directory on root and branch alone and replaced it in place, so a
 * workspace holding A1 lost its bytes the moment the producing branch built A2
 * — artifact history overwritten by the next build, which is the opposite of
 * what "retained" means.
 *
 * IDENTITY IS THE ROOT, ITS BRANCH AND THE REVISION THAT PRODUCED IT. NOT A
 * CLOSURE HASH, and that is the trap the whole design turns on: shared code is
 * inside a root's dependency closure, so hashing the closure puts shared code
 * in the key, and one merge of shared code then changes the key of all 35 roots
 * and misses every artifact — a full rebuild after every merge, reached without
 * anyone writing a dependency graph. The library version is recorded BESIDE the
 * artifact as provenance, never in its identity: Skip, *"shared code is in
 * nobody's live root set."*
 *
 * OUTSIDE THE INSTANCE. The worker destroys its build instance in a `finally`,
 * so anything authoritative kept inside it dies with the build. These live
 * under the projects directory, beside the project rather than in its source or
 * its published output.
 */

const slug = value => String(value).replace(/\\/g, '/').replace(/^\.?\/+/, '').replace(/[^A-Za-z0-9._-]+/g, '_')

// A retained build's own identity, distinct from the revision it was built
// from. Two builds of the SAME revision are two builds -- a rebuild after a
// toolchain change, a retry after a failure -- and replacing the first with the
// second destroys an artifact something may have selected. The revision is
// provenance; this is identity.
let buildCounter = 0
export const newBuildId = () => `${Date.now().toString(36)}-${(buildCounter += 1).toString(36)}`

/**
 * `storeRoot` is injectable for one reason: without it this module could not be
 * exercised at all. Its only dependency was `getProjectsDir()`, which requires
 * the whole project store to be initialised, and the first attempt to verify
 * A1-survives-A2 blocked before printing a single result. A property that
 * cannot be run is a property nobody has checked.
 */
export function artifactStoreDir(project, storeRoot = null) {
  return join(storeRoot || getProjectsDir(), '.build-artifacts', slug(project))
}

/** Every retained build of one root on one branch. */
export function rootStoreDir(project, root, branch = 'main', storeRoot = null) {
  return join(artifactStoreDir(project, storeRoot), slug(branch), slug(root))
}

/** One immutable build, by its own build id. */
export function artifactDir(project, root, branch, buildId, storeRoot = null) {
  if (!buildId) throw new Error('artifactDir requires the build id of the retained artifact')
  return join(rootStoreDir(project, root, branch, storeRoot), slug(buildId))
}

const selectionPath = (project, root, branch, storeRoot = null) => join(rootStoreDir(project, root, branch, storeRoot), 'selected.json')

function readProvenance(dir, label) {
  const path = join(dir, 'provenance.json')
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    // Reported, never substituted. An artifact whose provenance cannot be read
    // has no identity, and labelling it from its directory name would invent
    // one — which is the thing provenance exists to prevent. Skip's invariant:
    // *"It should be possible to identify which source/build produced the
    // artifact currently being displayed."*
    throw new Error(`[artifact] ${label}: provenance is unreadable at ${path}: ${error?.message || error}`)
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`[artifact] ${label}: provenance at ${path} is not valid JSON: ${error?.message || error}`)
  }
  if (!parsed?.root || !parsed?.sourceRevision || !parsed?.buildId) {
    throw new Error(`[artifact] ${label}: provenance at ${path} names no root, build id or source revision`)
  }
  return parsed
}

/**
 * Retain one build's output, immutably, and select it.
 *
 * Staged and swapped: a retain that fails partway must not leave a half-written
 * artifact under a name something may select. The previous builds of this root
 * are untouched — this adds one.
 */
export function retainArtifact({ project, root, branch = 'main', fromDir, sourceRevision, libraryRevision = null, storeRoot = null, buildId: providedBuildId = null }) {
  if (!project || !root || !fromDir) throw new Error('retainArtifact requires project, root and fromDir')
  if (!sourceRevision) throw new Error(`[artifact] ${root}: retaining requires the source revision that produced it`)
  if (!existsSync(fromDir)) throw new Error(`[artifact] ${root}: nothing to retain at ${fromDir}`)
  if (String(fromDir).startsWith(rootStoreDir(project, root, branch, storeRoot))) {
    throw new Error(`[artifact] ${root}: cannot retain an artifact from inside its own store directory`)
  }
  // The caller may supply the id when the artifact's CONTENT carries it -- a
  // qmd page's asset references are rewritten to include its build id, so the
  // id has to exist before the bytes are staged. Minted here otherwise.
  const buildId = providedBuildId || newBuildId()
  const target = artifactDir(project, root, branch, buildId, storeRoot)
  if (existsSync(target)) throw new Error(`[artifact] ${root}: build id ${buildId} is already retained`)
  const staging = `${target}.incoming`
  mkdirSync(dirname(target), { recursive: true })
  rmSync(staging, { recursive: true, force: true })
  cpSync(fromDir, join(staging, 'output'), { recursive: true })
  writeFileSync(join(staging, 'provenance.json'), `${JSON.stringify({
    project, root, branch, buildId, sourceRevision,
    // Recorded, never part of the identity above. This is what lets a root
    // built against an older library be labelled rather than invalidated.
    libraryRevision,
    retainedAt: new Date().toISOString(),
  }, null, 2)}\n`)
  // Nothing is removed. The target name is new by construction, so a retain
  // adds an artifact and never replaces one -- including a rebuild of the same
  // revision, which is a different build and gets its own identity.
  renameSync(staging, target)
  writeFileSync(selectionPath(project, root, branch, storeRoot), `${JSON.stringify({ buildId, sourceRevision, selectedAt: new Date().toISOString() }, null, 2)}\n`)
  return { root, branch, buildId, sourceRevision, dir: target }
}

/**
 * Transfer a retained artifact BY REFERENCE to another branch.
 *
 * Skip's merge requirement, in his words: *"When source history moves through
 * merges, the corresponding already-built artifacts should remain available to
 * the receiving branch/workspace. This does **not** necessarily mean copying
 * artifact bytes during a merge; artifacts can live in a shared parallel
 * artifact store, with the project state retaining enough identity/provenance to
 * recover the correct artifact."* And: *"when you merge into main, you explicitly
 * only merge artifacts associated with the live shit."*
 *
 * So this writes a SELECTION, not bytes: the receiving branch records which
 * branch holds the artifact and which build it is. Measured before this existed:
 * a root built on `chapter-a` was invisible from `main` — `readArtifact` returned
 * null for a source state that was already compiled, which is exactly the
 * recompile the requirement forbids.
 *
 * It is `explicit` in his sense — a caller names the root and the branches. There
 * is no event at which tlda learns a merge happened: his merges are ordinary git
 * in his own repository, and `tlda project merge` is a replay of tlda's history
 * onto a real branch rather than this. So the operation that invokes this is a
 * surface someone has to choose; this is the primitive it needs.
 */
export function referenceArtifactOnBranch({ project, root, fromBranch, toBranch, buildId = null, storeRoot = null }) {
  if (!project || !root || !fromBranch || !toBranch) {
    throw new Error('referenceArtifactOnBranch requires project, root, fromBranch and toBranch')
  }
  if (fromBranch === toBranch) throw new Error(`[artifact] ${root}: cannot reference ${fromBranch} from itself`)
  // Resolve against the SOURCE branch, so a transfer of something that is not
  // there fails here rather than leaving a selection pointing at nothing.
  const held = readArtifact(project, root, fromBranch, { buildId, storeRoot })
  if (!held) {
    throw new Error(
      `[artifact] ${root}: nothing retained on ${fromBranch}${buildId ? ` as ${buildId}` : ''},`
      + ' so there is no artifact to make available to ' + toBranch,
    )
  }
  mkdirSync(rootStoreDir(project, root, toBranch, storeRoot), { recursive: true })
  writeFileSync(selectionPath(project, root, toBranch, storeRoot), `${JSON.stringify({
    buildId: held.buildId,
    sourceRevision: held.provenance.sourceRevision,
    // The branch whose store holds the bytes. Absent means this branch's own.
    fromBranch,
    selectedAt: new Date().toISOString(),
  }, null, 2)}\n`)
  return { root, branch: toBranch, buildId: held.buildId, fromBranch }
}

/**
 * The selected retained build of one root, or a named one.
 *
 * `null` only when nothing is retained for that root. A retained artifact whose
 * provenance is unreadable throws rather than returning a guess.
 */
export function readArtifact(project, root, branch = 'main', { buildId = null, storeRoot = null } = {}) {
  let id = buildId
  // Which branch's store holds the bytes. The branch asked for, unless its
  // selection says the artifact lives on another one.
  let heldOn = branch
  if (!id) {
    const path = selectionPath(project, root, branch, storeRoot)
    // ONLY genuine absence is ordinary. A selection file that exists and cannot
    // be read, or is malformed, or names a build whose output is gone, is a
    // broken retained selection — reported with its path. Returning null for
    // those read as "never built", which is how a corrupt store would quietly
    // become a full rebuild.
    if (!existsSync(path)) return null
    let text
    try {
      text = readFileSync(path, 'utf8')
    } catch (error) {
      throw new Error(`[artifact] ${root}: selection at ${path} is unreadable: ${error?.message || error}`)
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new Error(`[artifact] ${root}: selection at ${path} is not valid JSON: ${error?.message || error}`)
    }
    id = parsed?.buildId || null
    if (!id) throw new Error(`[artifact] ${root}: selection at ${path} names no build id`)
    // A SELECTION MAY POINT AT ANOTHER BRANCH'S BYTES. That is how a merged
    // source state keeps the artifact it already has without copying it --
    // `referenceArtifactOnBranch` writes `fromBranch`, and the lookup follows it.
    // Absent means this branch's own store, which is every selection a build
    // writes.
    if (typeof parsed?.fromBranch === 'string' && parsed.fromBranch) {
      heldOn = parsed.fromBranch
    }
  }
  const dir = artifactDir(project, root, heldOn, id, storeRoot)
  const output = join(dir, 'output')
  if (!existsSync(output)) {
    throw new Error(`[artifact] ${root}: selected build ${id} has no output at ${output}`)
  }
  return {
    root, branch, buildId: id, dir, output,
    // Where the bytes actually are, which differs from `branch` for a referenced
    // artifact. Reported rather than hidden: a reader that needs to know whether
    // this branch built it or inherited it can ask.
    heldOn,
    provenance: readProvenance(dir, `${root}@${id}`),
  }
}

/** Every retained build of one root. */
export function listRootArtifacts(project, root, branch = 'main', storeRoot = null) {
  const dir = rootStoreDir(project, root, branch, storeRoot)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter(entry => existsSync(join(dir, entry, 'output')))
    .map(entry => ({
      root, branch, buildId: entry, dir: join(dir, entry),
      output: join(dir, entry, 'output'),
      provenance: readProvenance(join(dir, entry), `${root}@${entry}`),
    }))
}

/** The selected artifact of every retained root on one branch, for the linker. */
export function listArtifacts(project, branch = 'main', storeRoot = null) {
  const dir = join(artifactStoreDir(project, storeRoot), slug(branch))
  if (!existsSync(dir)) return []
  const selected = []
  for (const entry of readdirSync(dir)) {
    const held = readArtifact(project, entry, branch, { storeRoot })
    // Keyed by the slug on disk, so the provenance's own `root` is the
    // authoritative name — a directory name is a slug, not a path.
    if (held) selected.push({ ...held, root: held.provenance.root })
  }
  return selected
}
