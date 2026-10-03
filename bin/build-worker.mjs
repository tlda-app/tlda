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
import { resolveScopeHeads } from '../server/lib/source-lifecycle.mjs'
import { isSharedLibraryPath, normalizedBookSource, qmdDeckRenderRoots, qmdDocumentRootPaths, quartoBookRoots } from '../server/lib/incremental-qmd-build.mjs'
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
async function renderRelevance(msg, lifecycle) {
  try {
    const project = await readProject(msg.name)
    const git = await lifecycle.gitRepository()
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
    if (!scopeHead) {
      // NOT diffRevisions' null base — its `--root` lists the tree only for a
      // root commit, and on a non-root head it diffs against the parent,
      // silently dropping files nobody ever rendered. The manifest names every
      // path unconditionally.
      scopeChangedFiles = (await git.readManifest(msg.sourceRevision)).map(entry => entry.path)
      console.log(`[build-worker] ${msg.name}: scope carries ${scopeChangedFiles.length} file(s) from the empty tree (last built), order stays ${changedFiles.length} own change(s)`)
    } else if (scopeHead !== publishedHead) {
      const scopeDiff = await git.diffRevisions(scopeHead, msg.sourceRevision)
      scopeChangedFiles = [...scopeDiff.changed, ...scopeDiff.deleted]
      console.log(`[build-worker] ${msg.name}: scope carries ${scopeChangedFiles.length} file(s) from ${scopeHead.slice(0, 12)} (last built), order stays ${changedFiles.length} own change(s)`)
    }
    const decision = shouldBuildOnPush(project, msg.name, {
      changedFiles,
      anyChanged: changedFiles.length > 0,
    })
    // A change confined to the shared library renders nothing.
    //
    // Skip's model, 2026-10-03: "TLDA builds the root that changed. Nothing
    // else." A library edit changes no root — "shared code is in nobody's live
    // root set" — so it cannot be a build trigger. The documents that read the
    // library keep their last artifact until their own bytes change, and the
    // library version each was built against is recorded beside it, so a
    // document behind the library is LABELLED rather than rebuilt. On this
    // course one library edit used to implicate 28 documents.
    //
    // Same predicate `qmdIncrementalRenderRoots` uses, which has held this rule
    // under test since the strip while being reachable only from the standalone
    // CLI. The server path never consulted it; that is the omission here.
    //
    // It settles through the EXISTING skip path, so the revision still
    // publishes its source and still becomes the base the next change set is
    // diffed against — Skip, 02:10: "acceptanece has to wait for all documents
    // / otherwise there is no base for anything". Nothing is refused.
    // Gated on the qmd format on purpose. `shared/` is a Quarto-book layout
    // concept; a LaTeX paper may hold a `shared/` directory meaning something
    // else entirely, and the same worker builds those. Ungated, a change under
    // it would silently stop publishing a paper — a behaviour change nobody
    // asked for, on the format that was working.
    const libraryOnly = project?.format === 'qmd'
      && changedFiles.length > 0
      && changedFiles.every(isSharedLibraryPath)
    // Gated on the REASON, not on `decision.build`. `shouldBuildOnPush` answers
    // several questions and only this one is settled here; keying on the boolean
    // would silently adopt any suppression the function grows later, and two of
    // the verdicts it already returns must not suppress a render.
    const outsideTree = decision.build === false && decision.reason === 'outside-tree'
    return {
      skip: libraryOnly || outsideTree,
      reason: libraryOnly
        ? `a shared-library change (${changedFiles.length} file(s) under shared/), which dirties no document`
        : decision.reason,
      changedFiles,
      scopeChangedFiles,
    }
  } catch (e) {
    throw new Error(`[build-worker] ${msg.name}: could not identify the changed source; refusing a whole-project fallback: ${e.message}`)
  }
}

// Stage the scope row's settle: the revision's declared documents, change
// set, and book structure, read from this instance's pinned source. The
// settle sink prunes live manifest entries and output files for sources the
// revision deleted, and recomputes the ToC. The carried scope set — diffed
// against the last revision that actually built — is what implicates
// deletions a superseded revision never rendered.
async function stageScopeSettle(msg, relevance, instanceProject) {
  const scopeSrcDir = join(instanceProject, 'source')
  const declaredSources = [...quartoBookRoots(scopeSrcDir), ...qmdDeckRenderRoots(scopeSrcDir)]
  if (declaredSources.length === 0) {
    const project = await readProject(msg.name)
    declaredSources.push(...qmdDocumentRootPaths(project))
  }
  await getBuildReporter().settleQmdManifests(msg.name, {
    sourceRevision: msg.sourceRevision,
    acceptSeq: msg.acceptSeq,
    declaredSources,
    changedFiles: relevance?.scopeChangedFiles ?? relevance?.changedFiles ?? [],
  })
  console.log(`[build-worker] ${msg.name}: scope settles ${declaredSources.length} declared document(s)`)
}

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
  let isScopeRow = false
  let isChapterRow = false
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
      await callParent('reportBuildFailure', [msg.name, e?.message || String(e), msg.sourceRevision, msg.acceptSeq, { documentRoot: msg.documentRoot || '' }])
    } catch (reportError) {
      e.message = `${e?.message || String(e)}; build failure delivery failed: ${reportError?.message || reportError}`
    }
    try {
      await callParent('recordBuildResult', [msg.name, msg.sourceRevision, msg.acceptSeq, 'build_failed', { ok: false, error: e?.message || String(e), document: msg.documentRoot || '', scope: isScopeRow === true }])
    } catch (recordError) {
      e.message = `${e?.message || String(e)}; build disposition persistence failed: ${recordError?.message || recordError}`
    }
    try {
      sendReport('buildQueue', [{ project: msg.name, revision: msg.sourceRevision, acceptSeq: msg.acceptSeq, stage: 'terminal', disposition: 'failed', failedUnits: isChapterRow === true && msg.documentRoot ? [msg.documentRoot] : [] }])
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
    // The queue's work unit is one document. A chapter row (qmd with a
    // document) renders exactly its document; a scope row (qmd without one)
    // settles manifests without rendering; anything else is the legacy
    // whole-project build, unchanged.
    const isQmd = acceptedProject?.format === 'qmd'
    isChapterRow = isQmd && !!msg.documentRoot
    isScopeRow = isQmd && !msg.documentRoot
    const instance = await materializeBuildInstance({
      name: msg.name,
      sourceRevision: msg.sourceRevision,
      lifecycle,
      seedProject: isScopeRow ? null : liveProject,
      seedOutput: isQmd && !isScopeRow,
      materializeLinks: isQmd,
    })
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
      if (isScopeRow) {
        // No render: the scope row settles the revision's manifests (pruning
        // deletions) once its chapters have had their chance. Outside-tree
        // revisions skip even that — nothing rendered changed, so the settle
        // is a no-op and the row completes without publishing anything.
        if (!relevance?.skip) await stageScopeSettle(msg, relevance, instanceProject)
        else console.log(`[build-worker] ${msg.name}: ${msg.sourceRevision.slice(0, 12)} is ${relevance.reason}, scope settles nothing`)
      } else if (relevance?.skip && !isChapterRow) {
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
        const docResult = await buildDocument(project, {
          name: msg.name,
          sourceRevision: msg.sourceRevision,
          acceptSeq: msg.acceptSeq,
          documentRoot: msg.documentRoot || '',
          changedFiles: relevance?.changedFiles,
          scopeChangedFiles: relevance?.scopeChangedFiles ?? null,
          reporter: getBuildReporter(),
          log: console.log,
        })
        // An adapter-reported failure (a chapter whose render failed but
        // staged a standing page or stub): the publish below still runs so
        // the last good output keeps serving, and the row fails after it.
        documentOk = docResult?.ok !== false
        if (!documentOk) documentFailure = { error: docResult?.error ?? null, stubServed: docResult?.stubServed === true }
      }
    }
    // Chapter and scope publishes are sourceless: output bytes and caches
    // overlay the live tree, manifests merge under the publication lock, and
    // the project head does not move — the revision aggregates to a full
    // source/head publication once every required document row succeeds. The
    // legacy whole-project paths publish exactly as before.
    // The sourceless-CAS marker: names this publish's document so the
    // per-document ancestry check can refuse a build a newer revision of
    // the same document already superseded.
    if (isChapterRow) {
      writeFileSync(join(instanceProject, '.tlda-document'), msg.documentRoot)
    }
    const replacedItems = isChapterRow ? ['output', 'build.log', '_freeze']
      : isScopeRow ? []
      : relevance?.skip ? ['source'] : null
    const publication = await callParent('publishBuildInstance', [msg.name, msg.sourceRevision, msg.acceptSeq, instanceProject, stagedReports, replacedItems])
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
      sendReport('buildQueue', [{ project: msg.name, revision: msg.sourceRevision, acceptSeq: msg.acceptSeq, stage: 'terminal', disposition: 'superseded', failedUnits: [] }])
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
        // Entries, not filenames: an `output-file:` variant serves under a
        // name the default mapping would never guess. An unreadable live
        // manifest reads as itself — a fallback filename guess must never
        // silently upgrade to a claim that last-good serves.
        const key = normalizedBookSource(msg.documentRoot)
        let pages = null
        let manifestError = null
        try {
          pages = JSON.parse(readFileSync(join(liveProject, 'output', 'page-info.json'), 'utf8'))
        } catch (error) {
          manifestError = error?.code === 'ENOENT' ? null : (error?.message || String(error))
        }
        if (manifestError) {
          served = `could not read the live manifest to tell what serves (${manifestError})`
        } else {
          const standing = Array.isArray(pages) && pages.some(page =>
            normalizedBookSource(page?.source?.file) === key && page?.file && existsSync(join(liveProject, 'output', page.file)))
          served = standing ? 'the last good output keeps serving' : 'nothing published yet'
        }
      }
      await failBuild(new Error(`[qmd] ${msg.documentRoot || 'document'} failed to render: ${detail}; ${served}`))
      return
    }
    // The result carries the row's document identity so the server's
    // disposition path can tell a chapter completion (aggregate-owned whole
    // phase) from a legacy whole-project completion (direct whole phase).
    const documentId = { document: msg.documentRoot || '', scope: isScopeRow }
    const completion = (isScopeRow || relevance?.skip)
      ? { state: 'not_required', result: { ok: true, ...documentId } }
      : { state: 'built', result: { ok: true, ...documentId } }
    await callParent('recordBuildResult', [msg.name, msg.sourceRevision, msg.acceptSeq, completion.state, completion.result])
    // No terminal event for a source-only publish: no unit ran, so there is
    // no queue activity to report and Last result keeps its previous drain.
    if (!relevance?.skip && !isScopeRow) {
      sendReport('buildQueue', [{ project: msg.name, revision: msg.sourceRevision, acceptSeq: msg.acceptSeq, stage: 'terminal', disposition: completion.state, failedUnits: [] }])
    }
    process.send?.({ t: 'done', ok: true })
    setImmediate(() => process.exit(0))
  } catch (e) {
    await failBuild(e)
  } finally {
    if (heartbeat) clearInterval(heartbeat)
    if (instanceRoot) {
      setProjectPathOverride(msg.name, null)
      try {
        rmSync(instanceRoot, { recursive: true, force: true })
      } catch (cleanupError) {
        // Cleanup failure must not replace the build's already-recorded disposition.
        console.error(`[build-worker] failed to remove private instance ${instanceRoot}: ${cleanupError?.message || cleanupError}`)
      }
    }
  }
})

// If the parent goes away, don't linger.
process.on('disconnect', () => process.exit(0))
