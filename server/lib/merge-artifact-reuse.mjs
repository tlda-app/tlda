// Which selected roots already have a compiled artifact, so an ordinary Git
// merge does not recompile what the merged-from branch already built.
//
// Skip's model: *"If a merged source state already has a compiled artifact,
// receiving that source state does not require recompiling it."* The transfer
// primitive is `referenceArtifactOnBranch`, which writes a selection pointing at
// another branch's bytes rather than copying them. This module decides WHICH
// artifact that selection should name, which is the part that was missing.
//
// It is reached from the ordinary changed-live-root path. There is no merge
// command and no merge event: a merge arrives as an ordinary new revision, so
// this asks a question about revisions rather than about merges.
import { readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { artifactStoreDir, listRootArtifacts } from './build-artifacts.mjs'

/**
 * Branches whose artifact store holds anything for this project.
 *
 * The store's branch level is a SLUG of a branch name, so these are directory
 * names and not authoritative. Each artifact's own `provenance.branch` carries
 * the unslugged holder, and that is what a transfer must name — a directory a
 * referenced artifact was merely SELECTED on is not where its bytes live.
 */
export function branchSlugsWithArtifacts(project, storeRoot = null) {
  const dir = artifactStoreDir(project, storeRoot)
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
}

/**
 * Every retained artifact for one root, across every branch slug, each carrying
 * the branch its provenance names rather than the directory it was found under.
 */
export function retainedAcrossBranches(project, root, storeRoot = null) {
  const held = []
  for (const slug of branchSlugsWithArtifacts(project, storeRoot)) {
    for (const entry of listRootArtifacts(project, root, slug, storeRoot)) {
      // `provenance.branch` is the holder. Reading the slug instead would report a
      // referenced artifact as held where it is only selected.
      const holder = entry.provenance?.branch
      if (!holder) continue
      held.push({ ...entry, holder, foundUnderSlug: slug })
    }
  }
  return held
}

/**
 * Decide, for one root at one incoming revision, whether a retained artifact
 * already describes that root's source.
 *
 * Eligibility is two conditions and no more:
 *
 *   1. THE ROOT'S OWN BYTES ARE IDENTICAL between the artifact's producing
 *      revision and the incoming one. Git's answer to "is this file the same",
 *      asked through the lifecycle rather than a content heuristic, so nothing
 *      here becomes a new authority on what "changed" means.
 *   2. THE PRODUCING REVISION IS CONTAINED IN THE INCOMING ONE. A matching blob
 *      reached by unrelated history is not the work this revision received.
 *
 * LIBRARY STATE IS DELIBERATELY NOT A CONDITION. Two artifacts with identical
 * root bytes may have been built against different shared code, and the model
 * accepts that: *"shared source/code/configuration does not create a TLDA
 * dependency graph"*, *"Branches may contain different versions of shared code…
 * That is acceptable"*, and the non-goal *"invalidate other roots because shared
 * code changed"*. Requiring a match would reintroduce exactly that invalidation.
 * What the model requires instead is that the page says which build produced it,
 * which the linker already carries per page.
 *
 * NO PARENT NARROWING, and the reason is that condition 1 makes it unnecessary
 * rather than that it was hard. Candidates that survive have root source
 * byte-identical to the incoming revision's, so every one of them renders the
 * same root from the same bytes; there is no "more contributing" among equals.
 * Where several survive they differ only in provenance the model accepts, so
 * choosing between them would be a product decision — hence the refusal below.
 *
 * Returns one of:
 *   { reuse: { buildId, fromBranch, sourceRevision } }  transfer by reference
 *   { compile: 'no retained artifact describes this source' }  the ordinary case
 *   { ambiguous: [...] }  several eligible and indistinguishable — REFUSE
 */
export async function reusableArtifactFor({ project, root, revision, lifecycle, storeRoot = null }) {
  if (!project || !root || !revision || !lifecycle) {
    throw new Error('reusableArtifactFor requires project, root, revision and lifecycle')
  }
  const incoming = await rootBytes(lifecycle, revision, root)
  // A root the incoming revision does not contain cannot be satisfied by any
  // artifact: there is nothing for the artifact to describe.
  if (incoming === null) return { compile: `${root} is not present in ${revision}` }

  const eligible = []
  for (const held of retainedAcrossBranches(project, root, storeRoot)) {
    const produced = held.provenance?.sourceRevision
    if (!produced) continue
    if (produced === revision) {
      // Produced AT the incoming revision. Trivially eligible, and excluded by an
      // ancestry test that requires a strict ancestor — so it is admitted here
      // rather than filtered out for not preceding itself.
      eligible.push(held)
      continue
    }
    const before = await rootBytes(lifecycle, produced, root)
    if (before === null || !before.equals(incoming)) continue
    if (!await lifecycle.isAncestor(produced, revision)) continue
    eligible.push(held)
  }

  if (eligible.length === 0) return { compile: 'no retained artifact describes this source' }
  if (eligible.length === 1) {
    const [only] = eligible
    return {
      reuse: {
        buildId: only.buildId,
        fromBranch: only.holder,
        sourceRevision: only.provenance.sourceRevision,
      },
    }
  }
  // SEVERAL, AND REFUSING IS THE RULE. Picking the newest by `retainedAt` would be
  // choosing on wall-clock, which says nothing about which build describes this
  // source — they all do. Compiling instead is not neutral either: it substitutes
  // freshly compiled output, against whatever the library is now, for the retained
  // artifact that was asked for. So this reports and lets the caller decide.
  return {
    ambiguous: eligible.map(entry => ({
      buildId: entry.buildId,
      fromBranch: entry.holder,
      sourceRevision: entry.provenance.sourceRevision,
    })),
  }
}

/** One root's bytes at one revision, or null when the revision lacks it. */
async function rootBytes(lifecycle, revision, root) {
  const blobs = await lifecycle.readRevisionFiles(revision, [root])
  return blobs?.get(root) ?? null
}
