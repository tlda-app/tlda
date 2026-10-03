import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { materializeAcceptedRevision } from './revision-tree-materializer.mjs'

// Timing is reported because this phase is HALF the wall clock of a build and
// it logs nothing. Measured 2026-09-12 on a chapter edit: 93s from save to
// served, of which ~48s elapsed between the revision being accepted and Quarto
// starting, with not one line written in between. A build that takes a minute
// doing invisible work reads as a stall, and the cost is invisible to whoever
// is deciding whether the pipeline needs attention.
//
// Each phase is timed separately because they scale on different things: the
// output seed and the source write scale with the SIZE OF THE PROJECT, not the
// size of the edit, which is the property that has to be attacked rather than
// merely measured.
const since = start => Math.round(Number(process.hrtime.bigint() - start) / 1e6)

export async function materializeBuildInstance({ name, sourceRevision, lifecycle, seedProject = null, seedOutput = false, temporaryRoot = tmpdir(), materializeLinks = false }) {
  if (!name || !sourceRevision || !lifecycle) throw new Error('name, sourceRevision, and lifecycle are required')
  const revision = await lifecycle.readRevision(sourceRevision)
  if (!revision) throw new Error(`build instance cannot read submitted revision ${sourceRevision}`)
  const instanceRoot = mkdtempSync(join(temporaryRoot, 'tlda-build-instance-'))
  // THE CREATOR OWNS WHAT IT ALLOCATED UNTIL IT HANDS IT BACK.
  //
  // Everything below can fail -- `cpSync` seeding an output or a cache, the
  // awaits that materialize the revision, and the explicit throw for a revision
  // missing a file. Nothing removed `instanceRoot` on any of those paths, so each
  // failure left a full private instance behind for good.
  //
  // On a full disk the pattern feeds itself: ENOSPC fails the seed copy, the
  // half-copied instance stays, the disk is fuller, and the next build is
  // likelier to fail the same way.
  //
  // WHAT IS ESTABLISHED, AND WHAT IS NOT. Measured by imac-push-to-deploy: a
  // large accumulation of undeleted private instances, and one surviving
  // instance beside one failed revision whose cause is this window. NOT
  // established: that this window produced most of them -- a worker killed
  // between allocation and either handler leaves an instance too, and nothing
  // in process can cover that. So this closes a window; it does not account for
  // the backlog, and the earlier version of this comment claimed it did.
  //
  // RETHROWN, NEVER SWALLOWED. The caller must still see exactly the failure it
  // would have seen; this adds cleanup, not tolerance, and a build that cannot
  // materialize its source must still refuse rather than proceed on a partial
  // tree.
  try {
    return await materializeInto({
      instanceRoot, name, sourceRevision, revision, lifecycle, seedProject, seedOutput, materializeLinks,
    })
  } catch (error) {
    // Only what THIS call created. `instanceRoot` came from `mkdtempSync` a few
    // lines up, so it cannot be a pre-existing instance or anything shared.
    try {
      rmSync(instanceRoot, { recursive: true, force: true })
    } catch (cleanupError) {
      // A CLEANUP THAT FAILS IS THE DEFECT ITSELF, SO IT CANNOT BE SILENT. The
      // first version swallowed this with a comment claiming "the throw below is
      // the report" -- but the throw below reports the MATERIALIZATION error,
      // not this one, so a failed removal left the orphan on disk and said
      // nothing. That is the swallowed error this project forbids, written into
      // a commit whose own message argued cleanup must not become tolerance.
      //
      // The report carries the orphan's PATH, because the reader who needs this
      // message is the one wondering where the disk went, and the process that
      // holds that answer is this one.
      throw new Error(
        `${error.message} — and its private build instance could not be removed:`
        + ` ${cleanupError?.message || cleanupError}. It remains at ${instanceRoot}`
        + ' and will not be cleaned up by anything else.',
        { cause: error },
      )
    }
    throw error
  }
}

async function materializeInto({ instanceRoot, name, sourceRevision, revision, lifecycle, seedProject, seedOutput, materializeLinks }) {
  const project = join(instanceRoot, name)
  const source = join(project, 'source')
  mkdirSync(source, { recursive: true })
  const output = join(project, 'output')
  const priorOutput = seedProject ? join(seedProject, 'output') : null

  let mark = process.hrtime.bigint()
  if (seedOutput && priorOutput && existsSync(priorOutput)) cpSync(priorOutput, output, { recursive: true })
  else mkdirSync(output, { recursive: true })
  const seedOutputMs = since(mark)

  mark = process.hrtime.bigint()
  // The `.quarto/*` entries carry Quarto's project state across builds. Without
  // them Quarto rebuilds its crossref and target indexes from nothing every
  // time, and — because the instance is destroyed afterwards — no index ever
  // survives for anything else to read.
  //
  // Three subdirectories rather than `.quarto` itself: that directory measures
  // 450 MB on the real course, and all but 4.0 MB of it is a freeze mirror
  // Quarto repopulates from the committed `_freeze/`. Carrying the mirror would
  // cost 450 MB per project per build to move something already on disk twice.
  //
  // An entry may therefore be a PATH. Nothing creates `.quarto` here and
  // nothing needs to: `cpSync` with `recursive` makes the intermediate
  // directories itself. That was checked rather than assumed — a defensive
  // `mkdirSync` stood here until removing it changed no test and a direct
  // check confirmed the copy creates its own parents. `renameSync` on the
  // publish side does NOT, which is why the equivalent line survives there.
  //
  // `_freeze` is the same shape and the bigger prize: Quarto's executed chunk
  // output, keyed on the source md5. Without it every build re-runs R from
  // scratch. It lives BESIDE `output/` rather than in it — see
  // `stageFreezeIntoRender` in build-qmd.mjs for why — so it is a sibling here
  // too, and never becomes part of the published or promoted tree.
  for (const privateCache of ['build-cache', '.biber-par-cache', '_freeze', '.quarto/xref', '.quarto/idx', '.quarto/cites']) {
    const seed = seedProject ? join(seedProject, privateCache) : null
    if (seed && existsSync(seed)) cpSync(seed, join(project, privateCache), { recursive: true })
  }
  const seedCachesMs = since(mark)

  mark = process.hrtime.bigint()
  let fileCount = 0
  let byteCount = 0
  if (materializeLinks) {
    // qmd projects take this branch, so it is the one a chapter build uses —
    // reporting no size here would leave the case that prompted the work as the
    // one case the instrument says nothing about.
    const written = await materializeAcceptedRevision({ revision, lifecycle, destination: source })
    fileCount = written.files
    byteCount = written.bytes
  } else {
    // Batched for the same reason the link branch is: one subprocess per file
    // measured ~8.5ms on testing, so the cost was the project's file count and
    // not the edit. This branch serves non-qmd projects and had the identical
    // defect; fixing only the branch that was measured would leave it here.
    const blobs = await lifecycle.readRevisionFiles(
      sourceRevision,
      (revision.files || []).map(entry => entry.path),
    )
    for (const entry of revision.files || []) {
      const bytes = blobs.get(entry.path) ?? null
      if (!bytes) throw new Error(`submitted revision is missing ${entry.path}`)
      const destination = join(source, entry.path)
      mkdirSync(dirname(destination), { recursive: true })
      if (entry.mode === '120000') symlinkSync(bytes.toString('utf8'), destination)
      else writeFileSync(destination, bytes)
      fileCount += 1
      byteCount += bytes.length
    }
  }
  const writeSourceMs = since(mark)

  return {
    root: instanceRoot,
    project,
    source,
    output,
    // Counts as well as milliseconds: a slow phase and a large phase want
    // different fixes, and "13 seconds" alone cannot tell you which this is.
    timings: {
      seedOutputMs,
      seedCachesMs,
      writeSourceMs,
      totalMs: seedOutputMs + seedCachesMs + writeSourceMs,
      sourceFiles: fileCount,
      sourceBytes: byteCount,
      materializedLinks: materializeLinks,
    },
  }
}
