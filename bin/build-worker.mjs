#!/usr/bin/env node
// Forked by the server (server/lib/build-dispatch.mjs) to run one build OFF the
// server's event loop. The pipeline's synchronous fs/hashing happens here, in
// this process, so it can't stall fleet chat / the WebSocket / the canvas.
//
// All the build's server-facing side-effects (client broadcasts, project.json
// writes) are shipped back to the parent over IPC, which performs them in the
// server process where the live rooms actually are. See setBuildReporter.

import { finalizeBuildVersion, getBuildReporter, setBuildReporter, setBuildOutputSink } from '../server/lib/build-runner.mjs'
import { getProjectsDir, initProjectStore, readProject, projectDir, sourceLifecycleStore, setProjectPathOverride } from '../server/lib/project-store.mjs'
import { reasonWithStack } from '../server/lib/child-output.mjs'
import { ordinaryRootsToCompile } from '../server/lib/build-quarto-project.mjs'
import { buildFormatOf, quartoDocumentRootPaths } from '../shared/document-roots.mjs'
import { describeArtifactMiss, retainedArtifact } from '../server/lib/build-artifacts.mjs'
import { buildDocument } from '../server/lib/build-document.mjs'
import { buildProjectPartsView } from '../server/lib/project-parts-build.mjs'
import { missingDeclaredMainFile, missingMainFileMessage, shouldBuildOnPush } from '../server/lib/build-decision.mjs'
import { projectRevisionStatus as revisionStatusOf, resolveScopeHeads } from '../server/lib/source-lifecycle.mjs'
import { existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { candidateReadingChange, changedReadings, refreshReadingMaps } from '../server/lib/lean-reading-refresh.mjs'
import { acceptedReadingFiles } from '../server/lib/lean-reading.mjs'
import { cloneTree, materializeBuildInstance } from '../server/lib/build-instance.mjs'
import { assembleBuildTimings, normalizeBuildTimings } from '../server/lib/build-timings.mjs'
import { parseBuildTreeTrailer, parseDocumentRootsTrailer, sameDocumentRoots } from '../shared/build-tree-trailers.mjs'
import { installBuildInstanceCleanup } from '../server/lib/build-instance-cleanup.mjs'
import { retainFailedBuildAux } from '../server/lib/failed-build-aux.mjs'
import { reclaimAfterBuild } from '../server/lib/reclaim-after-build.mjs'
import { otherDocumentsRead } from '../server/lib/other-documents.mjs'
const instanceCleanup = installBuildInstanceCleanup()
const BUILD_HEARTBEAT_MS = Number(process.env.TLDA_BUILD_HEARTBEAT_MS) || 15_000

let nextRpcId = 1
const pendingRpc = new Map()

function sendReport(method, args) {
  process.send?.({ t: 'report', m: method, a: args })
}

// A build must not be able to wait forever on the server. `callParent` used to
// have no deadline at all: it settled only when the parent sent `rpc-result`, and
// the parent sends that from inside a serialized relay chain, so any earlier relay
// that never settled blocked the reply too. `mirrorShadow` is such a relay — it
// awaits the durable daemon sender, which retries rather than timing out.
//
// The result was not a slow build but a permanent one. The worker never exited, so
// the queue's `onExit` never ran, so `_inFlight` kept the project and every later
// dispatch answered `already-building` → `superseded`. On 2026-08-17 that outlived
// killing the worker, restarting the daemon and restarting the server, because the
// process dying does not release a slot whose release is chained behind the same
// stalled relay. Failing loudly here is what lets the queue recover at all.
// Outermost layer of the mirror budget (see the table in unified-server.mjs).
// Must exceed MIRROR_KEY_TIMEOUT_MS, or the worker abandons a mirror the server
// is still legitimately waiting on and the build fails for the wrong reason.
const PARENT_RPC_TIMEOUT_MS = Number(process.env.TLDA_BUILD_RPC_TIMEOUT_MS) || 240000

function callParent(method, args, { timeoutMs = PARENT_RPC_TIMEOUT_MS } = {}) {
  if (!process.send) return Promise.reject(new Error(`build worker IPC unavailable for ${method}`))
  const id = nextRpcId++
  return new Promise((resolve, reject) => {
    // Not unref'd, for the same reason the mirror's deadline is not: if the hung
    // RPC is the only thing outstanding, an unref'd timer never fires and the
    // deadline does nothing. It is cleared on settle either way.
    const timer = setTimeout(() => {
      pendingRpc.delete(id)
      reject(new Error(`build worker RPC ${method} got no answer from the server within ${timeoutMs}ms`))
    }, timeoutMs)
    const settle = fn => value => { clearTimeout(timer); fn(value) }
    pendingRpc.set(id, { resolve: settle(resolve), reject: settle(reject) })
    process.send({ t: 'rpc', id, m: method, a: args })
  })
}

// A build instance stages every externally visible side effect. The parent
// applies them only after it authorizes and publishes this exact revision.
const stagedReports = []
const stageReport = (method, args) => {
  stagedReports.push({ method, args })
  return Promise.resolve(method === 'writeSentinel' ? { skipped: false } : null)
}
setBuildReporter({
  finalizeBuildVersion: (name, details) => stageReport('finalizeBuildVersion', [name, details]),
  broadcastSignal: (room, signal, payload) => stageReport('broadcastSignal', [room, signal, payload]),
  putShape:        (docName, shape)        => stageReport('putShape', [docName, shape]),
  patchShape:      (docName, shapeId, propsPatch) => stageReport('patchShape', [docName, shapeId, propsPatch]),
  writeSentinel:   (docName, propsPatch)   => stageReport('writeSentinel', [docName, propsPatch]),
  emitGlobalEvent: (type, payload)         => stageReport('emitGlobalEvent', [type, payload]),
  updateProject:   (name, patch)           => stageReport('updateProject', [name, patch]),
  emitBuildComplete: (name, payload)       => stageReport('emitBuildComplete', [name, payload]),
  mergeChapterManifest: (name, payload)   => stageReport('mergeChapterManifest', [name, payload]),
  settleQmdManifests: (name, payload)     => stageReport('settleQmdManifests', [name, payload]),
  mirrorShadow:    (name, hash, sourceRevision, acceptSeq) => stageReport('mirrorShadow', [name, hash, sourceRevision, acceptSeq]),
  recordRevisionPhase: (name, sourceRevision, phase, state, result) => stageReport('recordRevisionPhase', [name, sourceRevision, phase, state, result]),
})

// Output goes out IMMEDIATELY -- `sendReport`, not `stageReport`.
//
// Everything above is staged and shipped in one lump when the build publishes,
// which is right for shape writes and project patches: they must not land
// before the build they describe. Output is the opposite. Its entire value is
// arriving while the build runs, and staging it would reproduce exactly the
// silence this exists to end.
//
// `sendReport` has been defined in this file and called from nowhere. The
// receiving side discards `t: 'report'` too, so this wire was severed at both
// ends -- see the handler in build-dispatch.mjs, which now keeps it.
setBuildOutputSink((name, line, skipped) => sendReport('buildOutput', [name, line, skipped]))

/**
 * Whether this revision's changes reach anything the render reads.
 *
 * The two revisions diffed are the project's PUBLISHED HEAD and the revision
 * being built: the head is what is on screen now, the revision is what this
 * build would land, so their difference is exactly the source change in
 * question. A project with no head yet takes `diffRevisions`' `--root` path and
 * reports every file as changed, which renders — correct for a first build.
 *
 * Deletions count as changes. Removing a file the render reads has to render.
 *
 * Errs toward rendering in every uncertain case, including its own failure:
 * an extra render costs time, a missed one silently serves a stale document and
 * reports success.
 */
/**
 * Which live roots this revision may compile.
 *
 * Two inputs, both already bound to the revision: its live-root snapshot, and
 * the files it changed. The answer is the intersection, and the intersection
 * carries no dependency graph, no staleness inference, and no cross-root
 * invalidation — which is Skip's rule: *"shared source/code/configuration does
 * not create a TLDA dependency graph."*
 *
 * KNOWN HOLE, recorded rather than glossed. Exact path equality also ignores a
 * root's OWN include. `chapters/moments-visuals.qmd` is 38KB, was edited
 * 2026-10-02, is included only by `chapters/chapter-random-variables-and-
 * moments.qmd`, and is not itself a declared root — so editing it selects
 * nothing and that chapter keeps an artifact displayed as current. That is not
 * the shared-code exclusion Skip asked for; it is a chapter's own source.
 *
 * I previously wrote here that compiling only on a root's own bytes was "the
 * model's core rule". That was my inference, not his words, and it is withdrawn.
 * The expected behaviour is `sane-book-consultant`'s to settle; this comment
 * will say what was decided once it is.
 *
 * MISSING IS NOT EMPTY, and the difference decides a build. An explicitly
 * recorded empty set means "nothing is live here", and compiling nothing is
 * correct. **No snapshot at all means nobody declared anything**, and that is
 * not an answer — it throws, naming project and revision. Treating the two
 * alike is how a declaration that never arrived reads as a decision, and the
 * opposite default (fall back to every root) is how one edit became 55 rows.
 */
/**
 * Does this project choose among several roots, or does it have just the one?
 *
 * The question matters because `selectLiveRootsToCompile` returns null for a
 * revision carrying no declaration, which is right for a book — a missing or misspelled
 * declaration must not quietly compile nothing and report success — and wrong
 * for an ordinary qmd project, which would then refuse every build for want of
 * a declaration it has no reason to carry. Gating on `format === 'qmd'` alone
 * did exactly that.
 *
 * So the gate is the number of roots, not the format: a project with one
 * declared root has nothing to select from and keeps its existing path, while a
 * project with several must say which are live. A book that loses its
 * declaration still lands in the refusing branch, which is the case the
 * refusal exists for.
 */
/**
 * The roots an ordinary project declares, from the project record.
 *
 * `documentRoots` is the field's real name -- NOT `n`, which does not exist on a
 * project record at all. Reading `n` made this return `[]` for every project and
 * made the count-based discriminator it fed always false, so a book was treated
 * as an ordinary project. book-build-advocate-jr's F27.
 *
 * `mainFile` is the fallback for a project whose record carries no
 * `documentRoots`. A multi-root quarto book's contents come from its
 * revision's `book.chapters` and never from here.
 *
 * This is current project state, so it is used ONLY where there is nothing
 * revision-bound to prefer -- a revision whose config declares no book.
 */
export const SPOTLIGHT_NEVER_INDEX_FILE = '.metadata_never_index'

export function ensureSpotlightNeverIndex(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return false
  try {
    if (!existsSync(dirPath)) return false
    const marker = join(dirPath, SPOTLIGHT_NEVER_INDEX_FILE)
    if (!existsSync(marker)) {
      writeFileSync(marker, '')
    }
    return true
  } catch {
    return false
  }
}

export function markBuildWorkerRootsNeverIndex({
  projectsDir = null,
  liveProject = null,
  instanceRoot = null,
  instanceProject = null,
} = {}) {
  const marked = []
  const instanceParent = instanceRoot ? dirname(instanceRoot) : null
  const candidates = [
    projectsDir,
    projectsDir ? join(projectsDir, 'rsync-instances') : null,
    liveProject,
    instanceParent && basename(instanceParent) === 'rsync-instances' ? instanceParent : null,
    instanceRoot,
    instanceProject,
  ]
  const seen = new Set()
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue
    seen.add(candidate)
    if (ensureSpotlightNeverIndex(candidate)) marked.push(candidate)
  }
  return marked
}

export function declaredRootOf(project) {
  const clean = value => String(value).replace(/\\/g, '/').replace(/^\.?\/+/, '')
  const stored = Array.isArray(project?.documentRoots) ? project.documentRoots : []
  const paths = stored.map(entry => (typeof entry === 'string' ? entry : entry?.path)).filter(Boolean)
  const roots = paths.length > 0 ? [...new Set(paths.map(clean))] : project?.mainFile ? [clean(project.mainFile)] : []
  return buildFormatOf(project) === 'qmd' ? quartoDocumentRootPaths(roots, project) : roots
}


export function selectLiveRootsToCompile(liveRoots, changedFiles) {
  const row = { liveRoots }
  // NULL, NOT A THROW. A revision with no declaration is an ordinary project --
  // most of them are -- and refusing its build made every non-book qmd project
  // unbuildable. `null` means "does not select among roots", which the adapter
  // answers by building the roots it declares, exactly as before live roots
  // existed. An EMPTY array is the different and meaningful case: a declaration
  // saying nothing is live, which compiles nothing and still links.
  if (!Array.isArray(row?.liveRoots)) return null
  const normalize = value => String(value).replace(/\\/g, '/').replace(/^\.?\/+/, '')
  const changed = new Set((changedFiles || []).map(normalize))
  return row.liveRoots.filter(root => changed.has(normalize(root)))
}

export async function renderRelevance(msg, lifecycle) {
  try {
    const project = await readProject(msg.name)
    const git = await lifecycle.gitRepository()
    const forceRebuild = msg.kind === 'rebuild'
    // Stages 1+2 of the scope-heads rollout: the server sends the authoritative
    // heads in the job, because this box may not have the journal they come
    // from. Absent heads mean a pre-rollout server, and the local journal is
    // read as before — but a blind read must never widen silently: `blind` is
    // true exactly when no last-built revision was found AND this revision has
    // no journal row at all, which the server always writes at admission, so a
    // missing self row proves absence rather than youth. Transitional: once no
    // sender omits the field, the local read below is dead and goes (stage 3).
    const { publishedHead, scopeHead, successfulBuildHead, blind } = resolveScopeHeads(
      msg.scopeHeads ?? null,
      lifecycle.listRevisionLifecycles(msg.name),
      msg.sourceRevision,
      msg.acceptSeq,
    )
    if (blind) {
      console.warn(`[build-worker] ${msg.name}: job carries no scope heads and the local journal holds no row for this revision — scoping from the whole tree, which is correct only for a first build; if this project has built before, its server is pre-rollout`)
    }
    const { changed, deleted } = await git.diffRevisions(publishedHead, msg.sourceRevision)
    const changedFiles = [...changed, ...deleted]
    // SCOPE CARRY. The order set above diffs against the previously ADMITTED
    // revision — this revision's own change, which alone decides tier 0. The
    // scope set diffs against the last revision that actually BUILT: a
    // failed or superseded drain leaves its scope unrendered, and diffing
    // against it would narrow past files nobody rendered, serving them stale
    // under a green build. Skipped phases (superseded, build_failed, and
    // anything still pending) contribute nothing. No built revision at all
    // diffs against null — the whole tree, correctly slow.
    let scopeChangedFiles = changedFiles
    // Nothing ever built means the scope is the whole tree — including when
    // this revision is also the first admitted and both heads are null. The
    // old `scopeHead !== publishedHead` guard skipped the manifest fallback
    // exactly then, leaving a fresh linked book scoped to its tip commit's
    // parent diff: it rendered nothing and failed the output gate with every
    // deck missing (measured 2026-10-01, two independent probes).
    if (forceRebuild || !scopeHead) {
      // NOT diffRevisions' null base — its `--root` lists the tree only for a
      // root commit, and on a non-root head it diffs against the parent,
      // silently dropping files nobody ever rendered. The manifest names every
      // path unconditionally.
      scopeChangedFiles = (await git.readManifest(msg.sourceRevision)).map(entry => entry.path)
      console.log(`[build-worker] ${msg.name}: scope carries ${scopeChangedFiles.length} file(s) ${forceRebuild ? 'for a forced rebuild' : 'from the empty tree (last built)'}, order stays ${changedFiles.length} own change(s)`)
    } else if (scopeHead !== publishedHead) {
      const scopeDiff = await git.diffRevisions(scopeHead, msg.sourceRevision)
      scopeChangedFiles = [...scopeDiff.changed, ...scopeDiff.deleted]
      console.log(`[build-worker] ${msg.name}: scope carries ${scopeChangedFiles.length} file(s) from ${scopeHead.slice(0, 12)} (last built), order stays ${changedFiles.length} own change(s)`)
    }
    const decision = shouldBuildOnPush(project, msg.name, {
      // A superseded or failed predecessor may contain the render's changes.
      // The own-change set still controls ordering, never render relevance.
      changedFiles: scopeChangedFiles,
      anyChanged: scopeChangedFiles.length > 0,
    })
    // A library-only change rendering nothing was `d224dabc0`, which is on
    // main and deployed. It is not here, and the advocate's reading of why is
    // right: it gated on `format === 'qmd'` and on the literal `shared/` path
    // prefix, where Skip stated the rule as membership — "shared code is in
    // nobody's live root set" — and his spec's non-goal is invalidating other
    // roots because shared code changed, for any project. A format branch over
    // a path convention is current behaviour turned into the rule, and its
    // predicate lived in the deleted engine. Live roots replace it.
    // Gated on the REASON, not on `decision.build`. `shouldBuildOnPush` answers
    // several questions and only this one is settled here; keying on the boolean
    // would silently adopt any suppression the function grows later, and two of
    // the verdicts it already returns must not suppress a render.
    const outsideTree = decision.build === false && decision.reason === 'outside-tree'
    const inspectReading = outsideTree && !forceRebuild && buildFormatOf(project) === 'svg' && scopeChangedFiles.some(candidateReadingChange)
    const ordinaryRoots = declaredRootOf(project)
    // Item-local config, extensions and shared inputs may occur only in the
    // named build tree. Equal source closures alone cannot suppress a render.
    // Compare the actual build inputs to the last successful render, not a
    // later source-only publication. Missing historical trailers or old wire
    // fields provide no equality proof and keep rendering.
    const roots = Array.isArray(msg.liveRoots) ? msg.liveRoots : ordinaryRoots
    let sameBuildTree = false
    if (!forceRebuild && successfulBuildHead && msg.buildTree && scopeChangedFiles.length === 0) {
      const previous = parseBuildTreeTrailer((await git.readCommitMeta(successfulBuildHead)).message)
      if (previous) {
        const diff = await git.diffRevisions(previous, msg.buildTree)
        sameBuildTree = diff.changed.length === 0 && diff.deleted.length === 0
      }
    }
    // DECLARED ROOTS ARE A BUILD INPUT. A relink can change them (a new main
    // file, a root dropped) while every changed file lies outside what the last
    // render read -- fine-balance's relink deleted only the PDF root it dropped
    // and decided `outside-tree`, rendering nothing for the new main file. The
    // revision records the roots it was formed for; differing from the roots of
    // the revision the last successful render was built from means render. A
    // revision without the trailer (its writer predates it) proves nothing and
    // keeps the existing decision; a previous render's revision without it,
    // against one that has it, cannot show the roots are the same, so renders.
    let rootsChanged = null
    if (!forceRebuild && successfulBuildHead && (outsideTree || (sameBuildTree && scopeChangedFiles.length === 0))) {
      try {
        const current = parseDocumentRootsTrailer((await git.readCommitMeta(msg.sourceRevision)).message)
        if (current) {
          const previous = parseDocumentRootsTrailer((await git.readCommitMeta(successfulBuildHead)).message)
          if (!previous || !sameDocumentRoots(previous, current)) {
            rootsChanged = `declared document roots ${previous ? `changed from ${previous.join(', ')}` : 'not recorded on the last successful render'} to ${current.join(', ')}`
          }
        }
      } catch (error) {
        rootsChanged = `document roots could not be compared (${error.message})`
      }
      if (rootsChanged) console.log(`[build-worker] ${msg.name}: ${msg.sourceRevision.slice(0, 12)} renders: ${rootsChanged}`)
    }
    const unchangedBuiltSource = !rootsChanged && sameBuildTree
      && scopeChangedFiles.length === 0
      && existsSync(join(projectDir(msg.name), 'output'))
      && (buildFormatOf(project) !== 'qmd' || roots.every(root => !!retainedArtifact(msg.name, root, msg.branch || 'main')))
    return {
      inspectReading, successfulBuildHead,
      skip: (unchangedBuiltSource || (outsideTree && !rootsChanged)) && !forceRebuild,
      reason: forceRebuild ? 'forced-rebuild' : unchangedBuiltSource ? 'unchanged since the successful build' : rootsChanged || decision.reason,
      changedFiles,
      scopeChangedFiles,
      // The last revision that actually built, which the scope set diffs
      // against: the instance reads its document bytes to tell a prose-only
      // change from a code change. Null on a first build or forced rebuild, in
      // which case everything clears.
      scopeHead: scopeHead ?? null,
      // The roots this build may compile: the revision's own live-root
      // snapshot, intersected with what changed. Skip's model, 02:49: "TLDA
      // builds the root that changed. Nothing else."
      //
      // The snapshot is read off THIS revision's lifecycle row, not from
      // current project state, so a declaration edited after admission cannot
      // reach back and change what this revision compiles. `null` means the
      // revision carries no snapshot, which is NOT "every root" — see
      // `selectLiveRootsToCompile`.
      // Only computed for a project that actually selects among many roots. An
      // ordinary single-root project never reaches this and keeps its existing
      // path — latex resolves its own root from `project.mainFile`, and a qmd
      // talk or worksheet with one root has nothing to select from.
      // THE SNAPSHOT'S PRESENCE IS THE DISCRIMINATOR -- not the format, and not a
      // count of roots. A count from the project record was wrong in both
      // directions: a one-root book that explicitly declares nothing live would
      // be treated as ordinary and rebuilt, and a stale or missing list would
      // send a multi-root revision into "build every declared root", a full book
      // build, silently. A revision either carries a live-root declaration or it
      // does not, and once recorded that fact is immutable.
      // FROM THE JOB, not from the journal. `operations.json` is a server-side
      // sidecar never synced to an executor workspace, so reading it here found
      // no row for any revision and a 43-root book refused its own build --
      // measured on the real surface. The server resolves the snapshot and sends
      // it, as it already does for `scopeHeads`.
      //
      // AND THE SCOPE SET, NOT THE ORDER SET. `changedFiles` diffs against the
      // last ADMITTED revision -- this revision's own change, which decides
      // priority. `scopeChangedFiles` diffs against the last revision that
      // actually BUILT, and the comment above says why that is the set that
      // decides what to render: a failed or superseded drain leaves its scope
      // unrendered, so diffing against the admitted head "would narrow past
      // files nobody rendered, serving them stale under a green build".
      //
      // Measured on the real surface: a retry of a failed accepted revision has
      // an EMPTY own-change set, because the revision is already the admitted
      // head. Selecting from it chose no live roots, so a book that had built
      // nothing compiled nothing, linked 0 of 43 roots, and reported success.
      // Selecting from the scope set compiles exactly the live roots whose bytes
      // nobody has rendered yet -- two here, leaving 41 placeholders.
      //
      // This generalizes the forced-rebuild branch rather than removing it: a
      // forced rebuild sets the scope set to the whole manifest, so it still
      // compiles every live root.
      liveRootsToCompile: selectLiveRootsToCompile(msg.liveRoots, scopeChangedFiles),
      // THE COMPLETE SNAPSHOT, beside the changed subset. `liveRootsToCompile`
      // above is what to COMPILE -- the snapshot intersected with the change
      // set. The adapter must never LINK from that subset: a revision that
      // changed one root still links every declared root from its retained
      // artifact, and linking from the subset dropped the unchanged ones. A
      // built, retained solutions page went unlinked and unserved for exactly
      // that reason (HW5, 2026-10-09). `null` when the revision carries no
      // declaration, which keeps the legacy path untouched.
      liveRoots: Array.isArray(msg.liveRoots) ? msg.liveRoots : null,
      // Which roots the project declares. Supplied ONLY for a project that does
      // not select among roots, because its root is `project.mainFile` and a
      // talk or worksheet has no `book.chapters` for the adapter to read -- left
      // to resolve itself, it found no roots, compiled nothing and reported
      // success. A book gets `null` on purpose: its contents must come from its
      // OWN revision's config, so a later declaration edit cannot change what a
      // past revision's book contained.
      // The project's ordinary roots, used only when the revision's config
      // declares no book. It is what makes a standalone worksheet build the file
      // it actually declares.
      ordinaryRoots,
    }
  } catch (e) {
    throw new Error(`[build-worker] ${msg.name}: could not identify the changed source; refusing a whole-project fallback: ${e.message}`)
  }
}

// Inspect includes only in the accepted build's materialized source. The
// executor seed carries compiler caches, not necessarily any document source;
// scanning it made an included-file edit appear unrelated and skip rendering.
export function ordinarySourceRelevance(msg, relevance, acceptedSource, otherDocumentsRead = () => false) {
  if (!relevance || relevance.skip || msg.kind === 'rebuild' || Array.isArray(msg.liveRoots)
    || relevance.ordinaryRoots.length === 0 || relevance.scopeChangedFiles.length === 0) return
  const { ordinaryRoots, scopeChangedFiles } = relevance
  const rootDecisions = []
  const cacheMisses = []
  const rootsToCompile = ordinaryRootsToCompile(
    ordinaryRoots, acceptedSource, scopeChangedFiles,
    root => !!retainedArtifact(msg.name, root, msg.branch || 'main', {
      onMiss: miss => {
        cacheMisses.push({ root: miss.root, cause: miss.cause, buildId: miss.buildId, sourceRevision: miss.sourceRevision })
        console.log(`[build-worker] ${msg.name}: ${describeArtifactMiss(miss)}; this root has no retained build`)
      },
    }),
    rootDecision => rootDecisions.push(rootDecision),
  )
  console.log(`[build-worker] ${msg.name}: ordinary-root relevance ${JSON.stringify({
    sourceRevision: msg.sourceRevision, sourceDir: acceptedSource, ordinaryRoots,
    scopeChangedFiles, liveRootsIsArray: false, rootDecisions, rootsToCompile, cacheMisses,
  })}`)
  if (rootsToCompile.length === 0) {
    // A TeX document of this project (other-documents.mjs) builds in the same
    // project build, so a change only it reads still renders.
    if (otherDocumentsRead(scopeChangedFiles)) {
      console.log(`[build-worker] ${msg.name}: ${scopeChangedFiles.join(', ')} read by the project's TeX document; rendering`)
      return
    }
    relevance.skip = true
    relevance.reason = `read by no root (${scopeChangedFiles.join(', ')})`
  }
}

// Module scope, after imports are evaluated. The gap to job receipt is the wait
// for work; fork and import happen before this and are unmeasured.
const moduleLoadedAt = Date.now()
process.on('message', async (msg) => {
  if (msg?.t === 'rpc-result') {
    const pending = pendingRpc.get(msg.id)
    if (!pending) return
    pendingRpc.delete(msg.id)
    if (msg.ok) pending.resolve(msg.result)
    else {
      const error = new Error(msg.error || 'worker RPC failed')
      error.remoteStack = msg.errorStack || null
      pending.reject(error)
    }
    return
  }
  if (msg?.t !== 'build') return
  const jobReceivedAt = Date.now()
  // Optional diagnostic for the executor's startup timing. No acknowledgment
  // is awaited and older parents may ignore this message.
  process.send?.({ t: 'build-received', receivedAt: new Date(jobReceivedAt).toISOString(), receivedClock: process.hrtime.bigint().toString() })
  const heartbeat = BUILD_HEARTBEAT_MS > 0
    ? setInterval(() => process.send?.({ t: 'heartbeat' }), BUILD_HEARTBEAT_MS)
    : null
  heartbeat?.unref?.()
  // Declared out here so the catch can reach it: the log that explains a
  // failure lives in the instance, and the instance is removed in `finally`.
  let instanceProject = null
  // The row's document identity, likewise: the catch reports it, and a
  // failure before the project record loads must still report something.
  // The adapter's own verdict, distinct from thrown failures: false when a
  // chapter render failed but staged a servable stub, in which case the
  // publish below runs and the row fails after it. The detail rides beside
  // it so the failure names the render error and what actually serves.
  let documentOk = true
  let documentFailure = null
  let currentTimings = assembleBuildTimings({ job: msg })
  // Fail the ROW: diagnostics, failure report, failed disposition, failed
  // exit. Shared by the throw path and the adapter-reported-failure path —
  // the latter publishes first (a stub or standing page keeps serving) and
  // then fails here, so the failure reaches the durable row and blocks the
  // revision's aggregate instead of settling complete.
  const failBuild = async e => {
    const failedTimings = normalizeBuildTimings({
      ...currentTimings,
      completedAt: currentTimings?.completedAt ?? new Date().toISOString(),
    })
    // Diagnostics first, before `finally` removes the instance: the log is
    // the only account of why this failed, and it exists nowhere but
    // inside the instance. Unconditional, and that is the point:
    // `instanceProject` is still null for failures before materialization,
    // and the reason is passed so there is always something to write when
    // there was nothing to carry out.
    // The publication's acknowledgment rides the done envelope so settle can
    // tell this attempt's landed diagnostics from a stale prior log: text
    // matching cannot — an identical failure with a failed publication looks
    // the same. Minimal payload: whether bytes landed, nothing else.
    // The .aux files the failing pass read, before `finally` removes them
    // with the instance. Bounded; see failed-build-aux.mjs.
    try {
      retainFailedBuildAux({ projectsDir: msg.projectsDir, project: msg.name, revision: msg.sourceRevision, instanceProject })
    } catch (retainError) {
      // Evidence for a later reader, never the failure itself: keeping it
      // must not replace the build failure this path reports below.
      console.error(`[build-worker] ${msg.name}: could not keep the failed build's .aux files: ${retainError?.message || retainError}`)
    }
    let diagnostics = null
    try {
      const reason = e?.message || String(e)
      const stack = e?.remoteStack || e?.stack
      const diagnostic = reasonWithStack(reason, stack)
      const published = await callParent('publishBuildDiagnostics', [msg.name, instanceProject, diagnostic])
      diagnostics = { wrote: published?.wrote ?? null }
    } catch (diagError) {
      // Never let saving the explanation replace the failure being explained.
      console.error(`[build-worker] could not preserve diagnostics for ${msg.name}: ${diagError?.message || diagError}`)
    }
    try {
      await callParent('reportBuildFailure', [msg.name, e?.message || String(e), msg.sourceRevision, msg.acceptSeq, {
        ...(documentFailure?.rootFailures ? { rootFailures: documentFailure.rootFailures, publishedRoots: documentFailure.publishedRoots } : {}),
        timings: failedTimings,
      }])
    } catch (reportError) {
      e.message = `${e?.message || String(e)}; build failure delivery failed: ${reportError?.message || reportError}`
    }
    try {
      await callParent('recordBuildResult', [msg.name, msg.sourceRevision, msg.acceptSeq, 'build_failed', {
        ok: false,
        error: e?.message || String(e),
        timings: failedTimings,
      }])
    } catch (recordError) {
      e.message = `${e?.message || String(e)}; build disposition persistence failed: ${recordError?.message || recordError}`
    }
    try {
      sendReport('buildQueue', [{ project: msg.name, revision: msg.sourceRevision, acceptSeq: msg.acceptSeq, stage: 'terminal', disposition: 'failed' }])
    } catch {
      // Best-effort like every report: the failure records above are the
      // disposition, and a display event must never replace them.
    }
    process.send?.({
      t: 'done', ok: false,
      error: e?.message || String(e),
      errorStack: e?.remoteStack || e?.stack || null,
      diagnostics,
    })
    setImmediate(() => process.exit(1))
  }
  try {
    // This process has its own project-store module instance — point it at the
    // same projects dir the server uses, or path resolution (sourceDir/outputDir)
    // would be null.
    if (msg.projectsDir) await initProjectStore(msg.projectsDir)
    if (!msg.sourceRevision) throw new Error(`build worker for ${msg.name} requires an immutable source revision`)
    const lifecycle = await sourceLifecycleStore(msg.name)
    const liveProject = projectDir(msg.name)
    markBuildWorkerRootsNeverIndex({
      projectsDir: getProjectsDir(),
      liveProject,
    })
    const acceptedProject = await readProject(msg.name)
    // BEFORE `setProjectPathOverride` below, and that ordering is the whole
    // reason this sits up here rather than beside the render it governs:
    // `shouldBuildOnPush` reads `relevant-files.json` out of `outputDir(name)`,
    // and once the override points at the instance that resolves to the
    // instance's freshly-created empty `output/`. The verdict would then be
    // `no-relevant-files-yet` on every build forever — a filter that always
    // says yes, which is indistinguishable from the filter not being wired in.
    const relevance = msg.kind === 'parts' ? null : await renderRelevance(msg, lifecycle)
    // One row is one full project build. The document coordinate is gone from
    // the queue, so there is no chapter row and no scope row to distinguish.
    const isQmd = buildFormatOf(acceptedProject) === 'qmd'
    const beforeMaterializeAt = Date.now()
    // Declared here because the buildDocument call is in a nested block and the
    // span line reads them.
    let reusedPaper = false
    let beforeBuildDocumentAt = null
    let afterBuildDocumentAt = null
    const instance = await materializeBuildInstance({
      onAllocated: instanceRoot => {
        instanceCleanup.track(instanceRoot)
        markBuildWorkerRootsNeverIndex({ instanceRoot })
      },
      name: msg.name,
      sourceRevision: msg.sourceRevision,
      // The tree to assemble, when the revision named one. `sourceRevision` stays the
      // identity: provenance, versioning and scope all keep reading it.
      buildTree: msg.buildTree || null,
      lifecycle,
      seedProject: liveProject,
      // A skipped render publishes source alone, so there is no output to seed.
      seedOutput: isQmd && !relevance?.skip,
      materializeLinks: isQmd,
    })
    const materializedAt = Date.now()
    instanceProject = instance.project
    markBuildWorkerRootsNeverIndex({ instanceProject })
    currentTimings = assembleBuildTimings({
      job: msg,
      instanceTimings: instance.timings,
    })
    const readings = relevance?.inspectReading
      ? await changedReadings(acceptedProject, msg, await lifecycle.gitRepository(), relevance, instance) : null
    if (readings) {
      relevance.skip = false
      relevance.reason = 'reading-changed'
      const priorOutput = join(liveProject, 'output')
      if (existsSync(priorOutput)) {
        rmdirSync(instance.output)
        await cloneTree(priorOutput, instance.output)
      }
    }
    if (isQmd) ordinarySourceRelevance(msg, relevance, join(instanceProject, 'source'),
      changed => otherDocumentsRead(acceptedProject, changed, join(liveProject, 'output')))
    // Say what the silent half of the build just spent. Without this the gap
    // between "revision accepted" and the first Quarto line is unexplained
    // minutes, and a build doing invisible work is indistinguishable from one
    // that has stalled. Printed even when fast, so the number is a baseline
    // rather than an alarm.
    if (instance.timings) {
      const t = instance.timings
      console.log(
        `[build-worker] ${msg.name}: instance ready in ${t.totalMs}ms `
        + `(seed-output ${t.seedOutputMs}ms, caches ${t.seedCachesMs}ms, `
        + `source ${t.sourceMs}ms, companions ${t.companionMs}ms`
        + `, ${t.sourceFiles} files / ${Math.round(t.sourceBytes / 1024)}KB`
        + (t.knitrCacheKept?.length ? `, knitr-cache-kept [${t.knitrCacheKept.join(', ')}]` : '')
        + (t.materializedLinks ? ', links materialized' : '')
        + ')',
      )
    }
    setProjectPathOverride(msg.name, instanceProject)
    if (msg.kind === 'parts') {
      await buildProjectPartsView(msg.name)
    } else {
      const project = await readProject(msg.name)

      // Before any format is chosen and before anything renders. A project that
      // declares a main file which is not there has no document to build, and
      // every builder below would otherwise go looking for something else to
      // render: `buildSlidesDocument` takes the first .html it finds, runBuild derives a
      // texBase from a path that does not exist. That is how a Quarto talk
      // declaring `main.tex` built "successfully" for four days.
      const missingMain = missingDeclaredMainFile(project, msg.name)
      if (missingMain) {
        const message = missingMainFileMessage(msg.name, missingMain)
        // build.log before the throw, and synchronously: it is the only copy of
        // this. `t: 'done', ok: false` is not relayed to any sink, and the
        // report below is fire-and-forget IPC racing process.exit. The file is
        // what `tlda project status` prints.
        //
        // NOTE: `projectDir` here is the INSTANCE, because the path override is
        // set above — so this write did not survive the worker at all until the
        // catch below started carrying diagnostics out. The comment used to say
        // it outlived the worker; it did not, and the file died with the
        // instance along with every other failed build's log.
        writeFileSync(join(projectDir(msg.name), 'build.log'), `[build] ${message}\n`)
        await callParent('updateProject', [msg.name, { buildStatus: 'error', pages: 0 }])
        throw new Error(message)
      }

      // THE DISPATCH IS GONE. Every format now goes through `buildDocument()`,
      // which picks the adapter from the project's root formats and owns the
      // completion tail. What used to be here was a map from `project.format`
      // to a builder, plus a fall-through to `runBuild` for everything else.
      //
      // What did NOT move, and must not: everything AROUND this call. The
      // relevance skip below, `replacedItems`, the `not_required` disposition,
      // the missing-main check above, and the three failure tails in the catch
      // all landed on `main` after the RC branch and are absent from it.
      // Swapping this block out carelessly is how all of them get deleted
      // without anyone noticing, because each fails by simply not happening.
      // `bin/cutover-contract-controls.mjs` exists to catch exactly that and
      // counts each one against the real worker.
      //
      // Versioning moved INTO the boundary rather than being dropped: it used
      // to be this branch's `finalizeBuildVersion` for non-LaTeX formats, while
      // LaTeX reached it inside `runBuild`. `buildDocument` versions the
      // adapters that do not version themselves, and skips the two LaTeX ones
      // that do -- so it stays exactly one version per build either way.
      if (readings) {
        reusedPaper = await refreshReadingMaps(project, msg, await lifecycle.gitRepository(), instanceProject, relevance.successfulBuildHead, readings)
        if (!reusedPaper) {
          // A cold executor or an older map cannot authenticate retained geometry.
          rmSync(join(instanceProject, 'output'), { recursive: true, force: true })
          mkdirSync(join(instanceProject, 'output'))
        }
      }
      if (reusedPaper) {
        writeFileSync(join(instanceProject, 'output', 'build.stamp'), String(msg.acceptSeq))
        await finalizeBuildVersion({ name: msg.name, projDir: instanceProject, sourceRevision: msg.sourceRevision,
          acceptSeq: msg.acceptSeq, expectedPages: project.pages, emitSuccessCard: false, forceEmpty: true })
      } else if (relevance?.skip) {
        // Nothing this revision changed is read by the render, so the render is
        // skipped and the revision still lands: `['source']` below advances the
        // source and the head while the last good render stays published.
        // Skipping the ADMISSION instead would strand the push — the head only
        // ever moves inside publishBuildInstance.
        // Chapter rows never take this branch: admission scoped them from the
        // carried scope set, and the revision-level relevance here diffs a
        // narrower base — skipping on it would drop carried scope a
        // superseded revision never rendered.
        console.log(`[build-worker] ${msg.name}: ${msg.sourceRevision.slice(0, 12)} is ${relevance.reason}, publishing source without rendering`)
      } else {
        beforeBuildDocumentAt = Date.now()
        const docResult = await buildDocument(project, {
          name: msg.name,
          sourceRevision: msg.sourceRevision,
          readingInput: msg.buildTree,
          readAcceptedReadings: async paths => acceptedReadingFiles((await lifecycle.gitRepository()).gitDir, msg.sourceRevision, paths, msg.buildTree),
          acceptSeq: msg.acceptSeq,
          readBookRenderMetadata: paths => callParent('readLinkedBookRenderMetadata', [msg.name, msg.sourceRevision, paths]),
          changedFiles: relevance?.changedFiles,
          scopeChangedFiles: relevance?.scopeChangedFiles ?? null,
          // The instance's own paths, so a format that needs to know where the
          // tree is does not re-derive them from the project store under an
          // override. The quarto adapter renders in `source` and assembles into
          // `output`, which is the item publication replaces.
          projectDir: join(instanceProject, 'source'),
          outputDir: join(instanceProject, 'output'),
          // Which roots this build may compile, already decided: the revision's
          // live-root snapshot intersected with its change set. `null` for every
          // format that does not select among roots.
          liveRootsToCompile: relevance?.liveRootsToCompile ?? null,
          // Dropped here until sane-book-consultant found it: `renderRelevance`
          // computed it and the adapter consumed it, but nothing carried it
          // across this hop, so an ordinary project arrived with no roots and
          // refused its own build. Every field the relevance step produces has
          // to be passed, and `.scratch/check-relevance-wiring.mjs` now fails
          // when one is not.
          ordinaryRoots: relevance?.ordinaryRoots ?? null,
          // The revision's COMPLETE live-root declaration, distinct from the
          // compile subset above: the adapter links every declared root from
          // its retained artifact, and only compiles the changed ones.
          liveRoots: relevance?.liveRoots ?? null,
          branch: msg.branch || 'main',
          timings: currentTimings,
          reporter: getBuildReporter(),
          log: console.log,
        })
        afterBuildDocumentAt = Date.now()
        if (docResult?.timings) currentTimings = docResult.timings
        // An adapter-reported failure (a chapter whose render failed but
        // staged a standing page or stub): the publish below still runs so
        // the last good output keeps serving, and the row fails after it.
        documentOk = docResult?.ok !== false
        if (!documentOk) documentFailure = {
          error: docResult?.error ?? null, stubServed: docResult?.stubServed === true,
          rootFailures: docResult?.rootFailures, publishedRoots: docResult?.publishedRoots,
        }
      }
    }
    // A full project build replaces the whole published set. The unit-overlay
    // and scope-row variants went with the document coordinate.
    const replacedItems = relevance?.skip ? ['source'] : reusedPaper ? ['source', 'output'] : null
    // Printed before the publish RPC, so that call is the boundary.
    console.log(
      `[build-worker] ${msg.name}: spans --`
      + ` receipt→materialize ${beforeMaterializeAt - jobReceivedAt}ms,`
      + ` materialize ${materializedAt - beforeMaterializeAt}ms,`
      + ` materialize→buildDocument ${beforeBuildDocumentAt === null ? 'n/a' : `${beforeBuildDocumentAt - materializedAt}ms`},`
      + ` buildDocument ${beforeBuildDocumentAt === null || afterBuildDocumentAt === null ? 'n/a' : `${afterBuildDocumentAt - beforeBuildDocumentAt}ms`},`
      + ` buildDocument→publish ${afterBuildDocumentAt === null ? 'n/a' : `${Date.now() - afterBuildDocumentAt}ms`}`,
    )
    const publication = await callParent('publishBuildInstance', [msg.name, msg.sourceRevision, msg.acceptSeq, instanceProject, stagedReports, replacedItems])
    const publicationReturnedAt = Date.now()
    if (publication?.timings) currentTimings = publication.timings
    // Refused is failed, not superseded: the tree this build produced was
    // judged unpublishable (a thin final over a manifested live tree), so
    // throwing takes the catch below — diagnostics out, nothing published,
    // `build_failed` recorded — instead of the quiet superseded exit.
    if (publication.refused) throw new Error(`publish refused: ${publication.reason || 'the staged tree failed the publish boundary'}`)
    if (!publication.published) {
      // Superseded, not failed: a newer revision published first, and the
      // refusal is already recorded as superseded, with its reason. No
      // disposition (a 'built' would clobber it, a 'build_failed' would
      // announce a failure for a build that rendered fine), no failure
      // report, no card -- a quiet done. The winner's records describe the
      // project; the staged reports were already dropped with the refusal.
      console.log(`[build-worker] ${msg.name}: ${msg.sourceRevision.slice(0, 12)} superseded, not publishing`)
      sendReport('buildQueue', [{ project: msg.name, revision: msg.sourceRevision, acceptSeq: msg.acceptSeq, stage: 'terminal', disposition: 'superseded' }])
      process.send?.({ t: 'done', ok: true })
      setImmediate(() => process.exit(0))
      return
    }
    if (!documentOk) {
      // The failure itself must reach the durable row and block the
      // revision's aggregate, not settle complete behind a partial project
      // patch. The message names the render error and what actually serves:
      // a stub when the engine staged its placeholder, the last good render
      // when the live tree holds one, and nothing when nothing was ever
      // published. Read-only against live: the publish above already ran.
      const detail = documentFailure?.error || 'unknown render failure'
      let served = null
      if (documentFailure?.rootFailures) {
        const roots = documentFailure.publishedRoots || []
        served = roots.length ? `published successful roots: ${roots.join(', ')}; failed roots retain their previous output if available`
          : 'failed roots retain their previous output if available'
      } else if (documentFailure?.stubServed) {
        served = 'serving a placeholder until a build succeeds'
      } else {
        served = existsSync(join(liveProject, 'output', 'page-info.json'))
          ? 'the last good output keeps serving'
          : 'nothing published yet'
      }
      await failBuild(new Error(documentFailure?.rootFailures
        ? `${detail}; ${served}`
        : `[qmd] ${msg.name} failed to render: ${detail}; ${served}`))
      return
    }
    // The result carries the row's document identity so the server's
    // disposition path can tell a chapter completion (aggregate-owned whole
    // phase) from a legacy whole-project completion (direct whole phase).
    const completedTimings = normalizeBuildTimings({
      ...currentTimings,
      completedAt: currentTimings?.completedAt ?? new Date().toISOString(),
    })
    const completion = relevance?.skip
      ? { state: 'not_required', result: { ok: true, timings: completedTimings } }
      : { state: 'built', result: { ok: true, timings: completedTimings } }
    const beforeRecordAt = Date.now()
    await callParent('recordBuildResult', [msg.name, msg.sourceRevision, msg.acceptSeq, completion.state, completion.result])
    console.log(
      `[build-worker] ${msg.name}: tail -- publication→record ${beforeRecordAt - publicationReturnedAt}ms,`
      + ` recordBuildResult ${Date.now() - beforeRecordAt}ms`,
    )
    // No terminal event for a source-only publish: no unit ran, so there is
    // no queue activity to report and Last result keeps its previous drain.
    if (!relevance?.skip) {
      sendReport('buildQueue', [{ project: msg.name, revision: msg.sourceRevision, acceptSeq: msg.acceptSeq, stage: 'terminal', disposition: completion.state }])
    }
    // Published and recorded, so nothing below can delay the page. Detached:
    // the queue frees this slot when the worker exits, not when it finishes.
    if (completion.state === 'built') reclaimAfterBuild({ project: msg.name, storeRoot: getProjectsDir() })
    // `done` is sent here; the cleanup in `finally` still runs after it.
    console.log(
      `[build-worker] ${msg.name}: ${Date.now() - jobReceivedAt}ms from job receipt to done,`
      + ` after ${jobReceivedAt - moduleLoadedAt}ms idle between module evaluation and job receipt`,
    )
    process.send?.({ t: 'done', ok: true })
    setImmediate(() => process.exit(0))
  } catch (e) {
    await failBuild(e)
  } finally {
    if (heartbeat) clearInterval(heartbeat)
    setProjectPathOverride(msg.name, null)
    instanceCleanup.remove()
  }
})
