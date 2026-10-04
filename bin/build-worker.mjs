#!/usr/bin/env node
// Forked by the server (server/lib/build-dispatch.mjs) to run one build OFF the
// server's event loop. The pipeline's synchronous fs/hashing happens here, in
// this process, so it can't stall fleet chat / the WebSocket / the canvas.
//
// All the build's server-facing side-effects (client broadcasts, project.json
// writes) are shipped back to the parent over IPC, which performs them in the
// server process where the live rooms actually are. See setBuildReporter.

import { getBuildReporter, setBuildReporter, setBuildOutputSink } from '../server/lib/build-runner.mjs'
import { initProjectStore, readProject, projectDir, sourceLifecycleStore, setProjectPathOverride } from '../server/lib/project-store.mjs'
import { buildDocument } from '../server/lib/build-document.mjs'
import { buildProjectPartsView } from '../server/lib/project-parts-build.mjs'
import { missingDeclaredMainFile, missingMainFileMessage, shouldBuildOnPush } from '../server/lib/build-decision.mjs'
import { projectRevisionStatus as revisionStatusOf, resolveScopeHeads } from '../server/lib/source-lifecycle.mjs'
import { declaredFormatNames, filesUnder, requiredExtensionPaths } from '../server/lib/build-requirements.mjs'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { materializeBuildInstance } from '../server/lib/build-instance.mjs'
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
  regenerateBookTocs: (name) => stageReport('regenerateBookTocs', [name]),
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
 * `mainFile` is the fallback, and a BOOK has none: `createProject` stores it
 * only when the project is not a book. That is why a book's contents come from
 * its revision's `book.chapters` and never from here.
 *
 * This is current project state, so it is used ONLY where there is nothing
 * revision-bound to prefer -- a revision whose config declares no book.
 */
export function declaredRootOf(project) {
  const clean = value => String(value).replace(/\\/g, '/').replace(/^\.?\/+/, '')
  const stored = Array.isArray(project?.documentRoots) ? project.documentRoots : []
  const paths = stored.map(entry => (typeof entry === 'string' ? entry : entry?.path)).filter(Boolean)
  if (paths.length > 0) return [...new Set(paths.map(clean))]
  return project?.mainFile ? [clean(project.mainFile)] : []
}


/**
 * The requirement files a projection's build needs from its owner's revision.
 *
 * `[]` for a project that is not a projection: an owner's revision already carries
 * everything, so there is nothing to carry and nothing to resolve.
 *
 * NEAREST FORMAT DECLARATION WINS, read from the owner's revision because that is the
 * one place every input exists at a version. Measured on Skip's course:
 * `_quarto.yml` declares `format: live-html` project-wide and
 * `homework/_metadata.yml` overrides it to `html`, so every chapter needs the live
 * extension and no homework does — which is exactly why `homework-bootstrap` built
 * clean without it while `chapter-standard-deviation` could not.
 *
 * Narrow on purpose. Carrying every extension would be simpler and would hide a
 * resolution bug behind a success; if this resolves nothing for a document that needs
 * something, the build fails loudly with Quarto's own message.
 */
async function projectionRequirements(project, ownLifecycle) {
  const owner = project?.sourceOwner
  if (!owner) return []
  const ownerLifecycle = await sourceLifecycleStore(owner)
  const status = revisionStatusOf(ownerLifecycle.listRevisionLifecycles(owner))
  // BOTH OF THESE REFUSE RATHER THAN RETURNING NOTHING, and the distinction is the whole
  // defect. A projection that carries nothing renders and then fails inside Quarto with
  // a message about an extension, which says nothing about the owner lookup that
  // actually failed. These two emptinesses are not "this document needs nothing" —
  // a projection HAS an owner by construction, and an owner that has accepted a
  // revision lists files in it.
  //
  // This is a deliberate behaviour change with a blast radius: a projection whose owner
  // lookup fails now fails its build loudly instead of rendering without requirements.
  // That is the trade AGENTS.md names — a loud failure beats a silent substitution — and
  // it is why the diagnostic line below is unconditional.
  if (!status?.sourceRevision) {
    throw new Error(
      `${project.name || 'projection'}: owner ${owner} has no accepted source revision, so the`
      + ' requirements its documents declare cannot be resolved. Without them the render'
      + ' would proceed and fail inside Quarto on a missing extension instead.',
    )
  }
  const ownerRevision = await ownerLifecycle.readRevision(status.sourceRevision)
  const ownerPaths = (ownerRevision?.files || []).map(entry => entry.path)
  if (!ownerPaths.length) {
    throw new Error(
      `${project.name || 'projection'}: owner ${owner} revision ${status.sourceRevision} read back`
      + ' with no files. An accepted revision lists what it carries, so this is a failed read'
      + ' rather than an empty revision — note that readRevisionFiles and readRevision'
      + ' return empty on error (source-lifecycle.mjs:167) rather than reporting it.',
    )
  }

  const roots = declaredRootOf(project)
  // The document, its `_metadata.yml` chain nearest-first, then the project config —
  // the order Quarto resolves them in.
  const configNames = ['_quarto.yml', '_quarto.yaml', '_quarto_book.yml', '_quarto_book.yaml']
  const wanted = new Set()
  const readConfigs = []
  const declaredFormats = new Set()
  for (const root of roots) {
    const chain = []
    let dir = root.includes('/') ? root.slice(0, root.lastIndexOf('/')) : ''
    for (;;) {
      for (const name of ['_metadata.yml', '_metadata.yaml']) chain.push(dir ? `${dir}/${name}` : name)
      if (!dir) break
      dir = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : ''
    }
    const ordered = [root, ...chain, ...configNames].filter(path => ownerPaths.includes(path))
    readConfigs.push(...ordered)
    const blobs = await ownerLifecycle.readRevisionFiles(status.sourceRevision, ordered)
    const sources = ordered.map(path => blobs.get(path)?.toString('utf8') ?? null)
    // AN UNREADABLE SOURCE IS NOT AN EMPTY DECLARATION, and nothing below could tell
    // them apart. `readRevisionFiles` swallows every failure into an empty Map
    // (`source-lifecycle.mjs:167`), so a wrong revision, an unreachable repository and a
    // document that declares no format all arrive here as "no formats declared" — which
    // resolves to no requirements and renders until Quarto fails on the missing
    // extension. That is the silent substitution this project forbids, reached through a
    // dependency rather than written here, and it is what made 77357/77361/77363 fail
    // with the original error under a runtime that carried the fix.
    //
    // `ordered` holds only paths the owner's revision LISTS, so every one of them must
    // be readable. None readable means the read failed, not that the author declared
    // nothing.
    if (ordered.length && sources.every(text => text === null)) {
      throw new Error(
        `${project.name || 'projection'}: owner ${owner} revision ${status.sourceRevision}`
        + ` lists ${ordered.length} configuration file(s) for ${root} and none could be read`
        + ` (${ordered.join(', ')}). The build cannot tell which extensions this document`
        + ' declares, so it would render without them and fail on a missing extension.',
      )
    }
    const formats = declaredFormatNames(sources)
    for (const name of formats) declaredFormats.add(name)
    for (const dir of requiredExtensionPaths(ownerPaths, formats)) wanted.add(dir)
  }

  const paths = filesUnder(ownerPaths, [...wanted])
  // ONE LINE NAMING EVERY INPUT, EMITTED WHETHER OR NOT ANYTHING IS CARRIED.
  //
  // Three candidate causes for carrying nothing are all invisible from outside the
  // process — what `declaredRootOf` returned, whether the owner had an accepted
  // revision, and which configuration files matched — and each produces the same
  // outcome as a document that genuinely needs no extension. The reader who needs this
  // line is the one holding a Quarto error about a missing extension, so it carries the
  // state rather than telling anyone where to look.
  //
  // Not conditional on failure: a carry that worked must be distinguishable from a
  // resolution that found nothing, and only this line can do that.
  console.log(
    `[requirements] ${project.name || 'projection'} owner=${owner} revision=${status.sourceRevision}`
    + ` roots=${JSON.stringify(roots)} ownerFiles=${ownerPaths.length}`
    + ` configsRead=${JSON.stringify(readConfigs)} formats=${JSON.stringify([...declaredFormats])}`
    + ` extensionDirs=${JSON.stringify([...wanted])} carrying=${paths.length}`,
  )
  if (!paths.length) return []
  const blobs = await ownerLifecycle.readRevisionFiles(status.sourceRevision, paths)
  const carried = []
  for (const path of paths) {
    const bytes = blobs.get(path)
    // A requirement the owner's revision cannot supply is reported, not skipped: the
    // render would fail on it later with a message about Quarto rather than about us.
    if (!bytes) throw new Error(`${project.name || 'projection'}: owner ${owner} revision ${status.sourceRevision} is missing required ${path}`)
    carried.push({ path, bytes })
  }
  return carried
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

async function renderRelevance(msg, lifecycle) {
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
    const { publishedHead, scopeHead, blind } = resolveScopeHeads(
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
      changedFiles,
      anyChanged: changedFiles.length > 0,
    })
    // A library-only change rendering nothing was `a22ef2c0c`, which is on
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
    return {
      skip: outsideTree && !forceRebuild,
      reason: forceRebuild ? 'forced-rebuild' : decision.reason,
      changedFiles,
      scopeChangedFiles,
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
      ordinaryRoots: declaredRootOf(project),
    }
  } catch (e) {
    throw new Error(`[build-worker] ${msg.name}: could not identify the changed source; refusing a whole-project fallback: ${e.message}`)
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
  let instanceRoot = null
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
  // Fail the ROW: diagnostics, failure report, failed disposition, failed
  // exit. Shared by the throw path and the adapter-reported-failure path —
  // the latter publishes first (a stub or standing page keeps serving) and
  // then fails here, so the failure reaches the durable row and blocks the
  // revision's aggregate instead of settling complete.
  const failBuild = async e => {
    // Diagnostics first, before `finally` removes the instance: the log is
    // the only account of why this failed, and it exists nowhere but
    // inside the instance. Unconditional, and that is the point:
    // `instanceProject` is still null for failures before materialization,
    // and the reason is passed so there is always something to write when
    // there was nothing to carry out.
    try {
      const reason = e?.message || String(e)
      const stack = e?.remoteStack || e?.stack
      const diagnostic = stack ? `${reason}\n${stack}` : reason
      await callParent('publishBuildDiagnostics', [msg.name, instanceProject, diagnostic])
    } catch (diagError) {
      // Never let saving the explanation replace the failure being explained.
      console.error(`[build-worker] could not preserve diagnostics for ${msg.name}: ${diagError?.message || diagError}`)
    }
    try {
      await callParent('reportBuildFailure', [msg.name, e?.message || String(e), msg.sourceRevision, msg.acceptSeq, {}])
    } catch (reportError) {
      e.message = `${e?.message || String(e)}; build failure delivery failed: ${reportError?.message || reportError}`
    }
    try {
      await callParent('recordBuildResult', [msg.name, msg.sourceRevision, msg.acceptSeq, 'build_failed', { ok: false, error: e?.message || String(e) }])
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
    const isQmd = acceptedProject?.format === 'qmd'
    const beforeMaterializeAt = Date.now()
    // Declared here because the buildDocument call is in a nested block and the
    // span line reads them.
    let beforeBuildDocumentAt = null
    let afterBuildDocumentAt = null
    // WHAT A PROJECTION'S BUILD NEEDS THAT ITS REVISION DOES NOT CARRY.
    //
    // The owner's revision holds every tracked file, `_extensions` included, so the
    // book renders a chapter declaring `format: live-html`. A projection's revision
    // holds only its closure members, and `_extensions` is deliberately not one —
    // Skip's `.closure` excludes it because `quarto add` writes it and nobody authors
    // it. So the same chapter renders in the book and fails as a projection with
    // `Unable to read the extension 'live'`.
    //
    // Carried, not admitted: making it a member would version `quarto add` output as
    // authored content, which is what the exclusion prevents. The instance already
    // carries non-members — knitr caches, the prior output — and this is that category.
    //
    // From the OWNER'S REVISION rather than the checkout, so a build depends on a
    // version and not on disk state.
    const requirements = await projectionRequirements(acceptedProject, lifecycle)
    const instance = await materializeBuildInstance({
      name: msg.name,
      sourceRevision: msg.sourceRevision,
      lifecycle,
      seedProject: liveProject,
      seedOutput: isQmd,
      materializeLinks: isQmd,
      requirements,
    })
    const materializedAt = Date.now()
    instanceRoot = instance.root
    instanceProject = instance.project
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
        + `source ${t.writeSourceMs}ms`
        + `, ${t.sourceFiles} files / ${Math.round(t.sourceBytes / 1024)}KB`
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
      // which picks the adapter from the project's three axes and owns the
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
      if (relevance?.skip) {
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
          acceptSeq: msg.acceptSeq,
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
          branch: msg.branch || 'main',
          reporter: getBuildReporter(),
          log: console.log,
        })
        afterBuildDocumentAt = Date.now()
        // An adapter-reported failure (a chapter whose render failed but
        // staged a standing page or stub): the publish below still runs so
        // the last good output keeps serving, and the row fails after it.
        documentOk = docResult?.ok !== false
        if (!documentOk) documentFailure = { error: docResult?.error ?? null, stubServed: docResult?.stubServed === true }
      }
    }
    // A full project build replaces the whole published set. The unit-overlay
    // and scope-row variants went with the document coordinate.
    const replacedItems = relevance?.skip ? ['source'] : null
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
      if (documentFailure?.stubServed) {
        served = 'serving a placeholder until a build succeeds'
      } else {
        served = existsSync(join(liveProject, 'output', 'page-info.json'))
          ? 'the last good output keeps serving'
          : 'nothing published yet'
      }
      await failBuild(new Error(`[qmd] ${msg.name} failed to render: ${detail}; ${served}`))
      return
    }
    // The result carries the row's document identity so the server's
    // disposition path can tell a chapter completion (aggregate-owned whole
    // phase) from a legacy whole-project completion (direct whole phase).
    const completion = relevance?.skip
      ? { state: 'not_required', result: { ok: true } }
      : { state: 'built', result: { ok: true } }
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
    if (instanceRoot) {
      setProjectPathOverride(msg.name, null)
      // Synchronous, over the whole instance, after `done` is sent.
      const cleanupStartedAt = Date.now()
      try {
        rmSync(instanceRoot, { recursive: true, force: true })
        console.log(`[build-worker] ${msg.name}: removed the private instance in ${Date.now() - cleanupStartedAt}ms`)
      } catch (cleanupError) {
        // Cleanup failure must not replace the build's already-recorded disposition.
        console.error(`[build-worker] failed to remove private instance ${instanceRoot}: ${cleanupError?.message || cleanupError}`)
      }
    }
  }
})

// If the parent goes away, don't linger.
process.on('disconnect', () => process.exit(0))
