import {
  appendFileSync,
  cpSync,
  existsSync,
  statSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
// The two recursive whole-tree operations in `publishBuildInstance` are async.
// Everything else here stays sync: `renameSync` is a metadata operation on one
// filesystem and costs nothing, and turning it async would put yields inside
// the swap, which is the one part that must not be interleaved.
import { mkdtemp, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join } from 'node:path'
import { broadcastSignal, putShape, updateShape, emitGlobalEvent } from './sync-rooms.mjs'
import { updateProject, getProjectsDir, listProjects, aggregateBookToc, sourceLifecycleStore, projectDir, deleteProject, readProject } from './project-store.mjs'
import { writeSentinel } from './sentinel.mjs'
import { loadServerConfig } from '../../shared/config.mjs'
import { ForkTransport, createRemoteTransport } from './build-transport.mjs'
import { cloneTree } from './tree-clone.mjs'
import { mergeQmdChapterManifest, refuseStaleDocumentPublish, settleQmdManifests } from './build-qmd.mjs'
import { resolveRevisionLinkTarget } from './revision-tree-materializer.mjs'
import { materializeBuildInstance } from './build-instance.mjs'
import { normalizedBookSource, qmdDeckRenderRoots, quartoBookRoots } from './incremental-qmd-build.mjs'
import { scanMarkdownDependencyClosure } from '../../shared/markdown-deps.mjs'
import { readBuildInfo } from './build-info.mjs'
import { createBuildQueue } from './build-queue.mjs'
import { BuildQueueStore } from './build-queue-store.mjs'
import { listProposalRefs } from './git-proposals.mjs'
import { fileURLToPath } from 'node:url'
import { assemblePreviewCopy, copyBuildOutputToPreview, sendPreviewCopy } from './publish-copy.mjs'
import { parseActorTrailers } from '../../shared/revision-actor-trailers.mjs'
import { parseGuardedSourcePinTrailer } from '../../shared/guarded-source-pin-trailers.mjs'

/**
 * The actor a revision commit recorded about itself, read at publish.
 *
 * Publish-only by design: parsing runs here, after the build, and never in
 * the pre-receive hook or the admission path. A commit with no trailers
 * predates recording and is marked so; a commit that cannot be read is
 * marked unreadable. Either way the publish records an outcome, never a
 * blank — "answerable" means every revision carries either an actor or a
 * marked unknown.
 */
async function readRevisionActor(git, sourceRevision) {
  try {
    const meta = await git.readCommitMeta(sourceRevision)
    const parsed = parseActorTrailers(meta?.message)
    if (parsed.actor) return { actor: parsed.actor, actorDaemon: parsed.daemon, actorUnknown: null }
    return {
      actor: null,
      actorDaemon: parsed.daemon,
      actorUnknown: parsed.unknown || 'predates-recording',
    }
  } catch {
    return { actor: null, actorDaemon: null, actorUnknown: 'trailer-unreadable' }
  }
}

/**
 * Put what just built in front of the preview, on the box that built it.
 *
 * This is the step that makes the loop a loop: Skip edits a page, the build
 * runs where it already runs, and the page is at the preview URL without him
 * typing anything. Everything before this exists so that a copy can be made;
 * this is what makes one without being asked.
 *
 * OPT-IN BY INTENT. A box refreshes a preview because someone named the project
 * whose builds it shows, not because of what the box is called. Neither
 * variable set is the standing behaviour and every other deployment is
 * untouched.
 *
 * NON-FATAL, DELIBERATELY. This runs after the build has published; a copy that
 * fails must not turn a build that succeeded into one that failed. It says what
 * went wrong and the build stands -- the previous copy keeps serving, which is
 * the same answer the swap gives for a transfer that dies halfway.
 */
async function refreshPreviewCopy(name) {
  const project = process.env.TLDA_PREVIEW_PROJECT
  const configDir = process.env.TLDA_PREVIEW_DESTINATION
  const host = process.env.TLDA_PREVIEW_HOST
  const staticDir = process.env.TLDA_STATIC_DIR
  if (!project || !configDir || project !== name || !(host || staticDir)) return
  // From this module rather than from PROJECTS_DIR: `dist` sits beside
  // `server/`, and PROJECTS_DIR is overridden per instance on a box that runs
  // more than one server -- deriving from it would point a second instance at
  // a directory that does not exist.
  const distDir = fileURLToPath(new URL('../../dist', import.meta.url))
  const outputDir = join(projectDir(name), 'output')
  try {
    const record = await readProject(name)
    const document = { name, record: record || { name } }
    // A HOST THAT IS NOT THIS BOX is tried first, so that a deployment which
    // names one never silently falls back to serving the copy itself. The
    // same-box path stays for a deployment that is both.
    if (host) {
      const staging = await mkdtemp(join(tmpdir(), `tlda-preview-${name}-`))
      try {
        const patched = await assemblePreviewCopy({ outputDir, into: staging, distDir, configDir, document })
        const sent = await sendPreviewCopy({
          from: staging,
          url: `${host.replace(/\/$/, '')}/api/preview-copy`,
          secret: process.env.TLDA_PREVIEW_COPY_SECRET || '',
        })
        console.log(`[preview] ${name} sent to ${host} — ${sent.files} changed file(s), root ${sent.rootSha256.slice(0, 12)}, pointed at ${patched.config.store.ws}${patched.config.licenseKey ? '' : ' (unlicensed)'}`)
      } finally {
        await rm(staging, { recursive: true, force: true })
      }
      return
    }
    const result = await copyBuildOutputToPreview({ outputDir, staticDir, distDir, configDir, document })
    console.log(`[preview] ${name} is now at ${result.staticDir}, pointed at ${result.store}${result.licensed ? '' : ' (unlicensed)'}`)
  } catch (error) {
    // Swallowed on purpose, and this is the reason: the build has ALREADY
    // published by the time this runs. Rethrowing would take a build that
    // succeeded and report it as failed, which is a worse lie than a stale
    // preview -- and the previous copy is still serving, unharmed, because the
    // new one is assembled beside it and only a rename puts it in front.
    // What the operator needs is this line, naming the project and the cause.
    // Returned as well as logged, so a caller that announces delivery
    // failures can; the legacy caller ignores it exactly as before.
    console.error(`[preview] ${name} built and published, but the preview copy was not refreshed: ${error.message}`)
    return error?.message || String(error)
  }
}
import { projectRevisionStatus, resolveScopeHeads } from './source-lifecycle.mjs'
import { reportBuildFailure } from './build-runner.mjs'
import { emitBuildComplete } from './webhooks.mjs'

async function patchShape(docName, shapeId, propsPatch) {
  try {
    await updateShape(docName, shapeId, current => ({
      ...current,
      props: { ...(current.props || {}), ...(propsPatch || {}) },
    }))
  } catch (error) {
    if (!/not found/i.test(error?.message || '')) throw error
    await putShape(docName, {
      id: shapeId, typeName: 'shape', type: 'doc-version', x: 0, y: 0,
      rotation: 0, index: 'a0', parentId: 'page:page', isLocked: true,
      opacity: 0, meta: {},
      props: {
        w: 1, h: 1, commitHash: 'unknown', timestamp: Date.now(),
        buildReadyAt: Date.now(), warningsJson: '', errorsJson: '', ...(propsPatch || {}),
      },
    })
  }
}

async function regenerateBookTocs(name) {
  for (const project of await listProjects()) {
    if (project.format === 'book' && Array.isArray(project.members) && project.members.includes(name)) {
      aggregateBookToc(project.name, project.members)
    }
  }
}

const SINKS = { broadcastSignal, putShape, patchShape, writeSentinel, emitGlobalEvent, emitBuildComplete, updateProject, regenerateBookTocs, reportBuildFailure, mergeChapterManifest: mergeQmdChapterManifest, settleQmdManifests }

/**
 * Which RPC arguments name the project and the revision a build is FOR.
 *
 * The relay has always taken these from the worker and acted on them. Under
 * `fork` that was safe by construction -- the worker is the server's own child,
 * started with this job and nothing else -- so nothing compared them to the job,
 * and the compare-and-swap in `publishBuildInstance` checks the worker's
 * revision against the published HEAD, which is a different question.
 *
 * A remote transport turns that into a boundary. The process on the other end is
 * not the server's child; with a persistent workspace it can hold a revision the
 * job never named, and "what the worker says it built" and "what this job is"
 * become two values that can disagree. So they are compared here, once, for
 * every method that carries them.
 *
 * `broadcastSignal` and the shape writes are deliberately absent: their first
 * argument is a ROOM (`doc-<name>`), not a project, and a check written as
 * though it were a project would be a check that cannot do what it says.
 */
const JOB_BOUND_RPC_ARGUMENTS = Object.freeze({
  publishBuildInstance: { name: 0, revision: 1 },
  publishBuildDiagnostics: { name: 0 },
  recordBuildResult: { name: 0, revision: 1 },
  reportBuildFailure: { name: 0, revision: 2 },
})

const VIEWING_PRESENCE_MAX_AGE_MS = 15_000

function isLiveViewingContext(context, now = Date.now()) {
  return context
    && Number.isFinite(context.updatedAt)
    && now - context.updatedAt >= 0
    && now - context.updatedAt <= VIEWING_PRESENCE_MAX_AGE_MS
}

/**
 * Whether a document job is viewed right now: a live viewing context names
 * its project, and — for a document row — names its source among the open
 * sources. Pure over the entries so the scheduling decision is testable
 * without the server. Whole-project rows keep the old rule (the project
 * names it), and a context with no source files still counts for every
 * row of its project: the page is open, so its builds are foreground even
 * when no source anchor resolved, and erring toward foreground never
 * wedges the queue.
 */
export function isViewedFromViewing(viewingEntries, project, document = '') {
  const now = Date.now()
  const key = document ? normalizedBookSource(document) : ''
  for (const [, context] of viewingEntries || []) {
    if (!isLiveViewingContext(context, now) || context.doc !== project) continue
    if (!key) return true
    const sources = context.sourceFiles
    if (!Array.isArray(sources) || sources.length === 0) return true
    if (sources.some(file => normalizedBookSource(file) === key)) return true
  }
  return false
}

let isViewedProvider = null

// Same injection shape as the visible-sources hint above: the server owns
// presence, the dispatcher reads viewed-ness through this.
export function setBuildIsViewedProvider(provider) {
  isViewedProvider = typeof provider === 'function' ? provider : null
}

function assertRpcBelongsToJob(message, job) {
  const bound = JOB_BOUND_RPC_ARGUMENTS[message?.m]
  if (!bound) return
  const args = message.a || []
  // Compared without an `undefined` escape, and that absence is the check.
  // An argument that is simply MISSING arrives as `undefined`, and a guard that
  // skipped `undefined` would let `a: []` walk past it untouched while catching
  // `a: [null]` — because `null !== undefined`. That asymmetry is invisible at
  // the call site, and this file already records the same surprise in the other
  // direction: "IPC is JSON, so an omitted set arrives as `null` rather than
  // `undefined`". An absent name is not this job's name, so it throws.
  //
  // The degenerate case is safe rather than excluded: a job with no
  // `sourceRevision` compares `undefined` to `undefined`, which is equal, so
  // nothing fires.
  const claimedName = args[bound.name]
  if (claimedName !== job.name) {
    throw new Error(`build worker for ${job.name} sent ${message.m} for ${claimedName}; a build may only act on its own project`)
  }
  if (bound.revision === undefined) return
  const claimedRevision = args[bound.revision]
  if (claimedRevision !== job.sourceRevision) {
    throw new Error(`build worker for ${job.name} sent ${message.m} for revision ${claimedRevision}; this build is ${job.sourceRevision}`)
  }
}
const publicationLocks = new Map()

async function notifyPublishedHead(notifyHeadChanged, name, sourceRevision, acceptSeq = null, logError = console.error) {
  try {
    await notifyHeadChanged?.(name, sourceRevision, acceptSeq)
  } catch (error) {
    // Still swallowed for the legacy caller, which ignores the return —
    // but returned, so a caller that announces delivery failures can.
    const message = error?.message || String(error)
    logError(`[build:${name}] published ${sourceRevision}, but notifying the source room failed: ${message}`)
    return message
  }
  return null
}

export function serializedPublication(name, operation) {
  const previous = publicationLocks.get(name) || Promise.resolve()
  const current = previous.then(operation, operation)
  // `.catch` on the TRACKING chain only. The caller still gets `current` and
  // still sees the rejection; without this the bookkeeping copy is a second
  // rejected promise nobody handles, so any publication that throws becomes an
  // unhandled rejection in the server process. Reachable since publishing
  // started refusing an instance that is missing something it cannot replace.
  const tracked = current.finally(() => {
    if (publicationLocks.get(name) === tracked) publicationLocks.delete(name)
  }).catch(() => {})
  publicationLocks.set(name, tracked)
  return current
}

// A replaced item may be a PATH (`.quarto/xref`), not just a top-level name,
// so its slot inside the transaction directory cannot contain the separator —
// `old-.quarto/xref` would silently want a `old-.quarto` directory that nothing
// creates, and `renameSync` would fail mid-swap with items already moved aside.
// Flattening the separator keeps every slot a single entry, which is what the
// transaction directory and `recoverBuildPublications` both assume.
const transactionSlot = item => item.replaceAll('/', '__')

function moveAside(live, transaction, name) {
  const held = join(transaction, `old-${transactionSlot(name)}`)
  if (existsSync(live)) renameSync(live, held)
  return held
}

function restoreAside(live, held) {
  if (!existsSync(held)) return
  if (existsSync(live)) rmSync(live, { recursive: true, force: true })
  renameSync(held, live)
}

// The only files a FAILED build is allowed to move into the live project.
// Named here, once, so the set is the thing you read rather than something you
// reconstruct from a call site: a failed build must never replace a working
// render, so `source`, `output` and `build-cache` are absent by construction
// and cannot be added by editing a caller.
// The items a FULL publication REPLACES wholesale: each is renamed aside and
// swapped for the build instance's copy. Anything living inside one of these
// does not survive a build unless the revision named it. Exported so the
// containment test reads this list rather than a second copy of it that can
// drift.
//
// Full only. A UNIT publication (replaced set without `source`: the worker's
// per-document queue) OVERLAYS `output` instead — its bytes land on the live
// tree and the live-only remainder stands. Wholesale-per-unit was the
// 2026-09-29 outage: every unit swapped the whole book for one document's
// tree, so a failed queue left stubs where chapters stood and deleted whole
// directories that no unit's tree held. Units advance bytes; finals settle
// truth, including deletions.
//
// The `.quarto/*` entries are Quarto's project state, and they are here rather
// than as a whole `.quarto` because that directory is 450 MB in the real course
// and almost all of it is a freeze mirror Quarto rebuilds from the committed
// `_freeze/`. These three are 4.0 MB together and are the parts nothing else
// can reconstruct: `xref/` is the crossref index, `idx/` the per-file target
// index, `cites/` the citation index. Replacing each as a unit is deliberate —
// it prunes entries for documents that no longer exist, which merging would
// accumulate instead.
export const PUBLISH_REPLACED_ITEMS = Object.freeze([
  'source', 'output', 'build-cache', 'build.log', 'latex.log',
  '_freeze', '.quarto/xref', '.quarto/idx', '.quarto/cites',
])

// Which of the replaced items a build instance may legitimately be missing.
// `build-cache` is an optional cache, and a build that produced no `latex.log`
// clears the stale one — which is why the swap in `publishBuildInstance` moves
// every item aside whether or not it was staged.
//
// `source` and `output` are deliberately NOT here, for one reason: swapping
// either for nothing destroys the only copy of something. An absent `source`
// deletes the project's source. An absent `output` blanks the published render
// and takes `relevant-files.json` with it, so the next push reads
// `no-relevant-files-yet`, renders, and puts it all back — which makes it
// intermittent rather than obvious. A build that rendered nothing is a failed
// build, and a failed build must never replace a working render.
//
// The `.quarto/*` entries MUST be here. Only a Quarto project produces them, so
// for every markdown, tex and html project the instance has none — and anything
// outside this set throws rather than publishing. Omitting them would refuse
// the publication of every non-Quarto build in the system, which is a total
// outage wearing the costume of a cache change.
const OPTIONALLY_ABSENT_PUBLISHED_ITEMS = new Set([
  'build-cache', 'build.log', 'latex.log',
  '_freeze', '.quarto/xref', '.quarto/idx', '.quarto/cites',
])

const BUILD_DIAGNOSTIC_FILES = ['build.log', 'latex.log']

// Where a failed instance's freeze can be, and both cases are real. The success
// path moves it beside `output/` just before the publication sweep; a render
// that threw never got there, so it is still inside the render directory.
const FAILED_INSTANCE_FREEZE_LOCATIONS = ['_freeze', join('output', '_freeze')]

/**
 * Carry a failed build's freeze out of its instance, MERGED into whatever the
 * project already has.
 *
 * WHY A FAILED BUILD'S FREEZE IS WORTH KEEPING. Quarto's freeze is the record of
 * executing a document, keyed by the md5 of that document's source. A build that
 * rendered 48 of 73 chapters and then died computed 48 of those records, and
 * they were destroyed with the instance -- so the next build started cold, and
 * so did the one after it. Measured 2026-09-13: a cold render exceeded the
 * fifteen-minute `RENDER_TIMEOUT_MS`, was SIGTERMed at document 48, discarded
 * everything it had executed, and the next attempt began again from nothing.
 * **That is a loop with no exit**, and it is the idempotence failure `AGENTS.md`
 * describes -- run it again and converge is exactly what it could not do.
 *
 * MERGED, NOT REPLACED, and that is the whole correctness of it. A failed build
 * executed a SUBSET; the project may hold records for documents this run never
 * reached. Replacing would throw those away and leave the cache no better than
 * before -- which is the bug, not the fix.
 *
 * It cannot publish a wrong result. Quarto compares the stored hash against the
 * source before thawing, so a record that does not match is re-executed. The
 * worst a carried record can do is be ignored.
 *
 * It is also not an artifact in the sense the rest of this file protects: the
 * freeze sits beside `output/`, nothing serves it over `/docs/` and nothing
 * promotes it. The last good render stays the published one.
 */
export function carryFreezeOutOfFailedInstance(name, instanceProject) {
  if (!instanceProject) return null
  const target = join(projectDir(name), '_freeze')
  for (const location of FAILED_INSTANCE_FREEZE_LOCATIONS) {
    const from = join(instanceProject, location)
    if (!existsSync(from)) continue
    // A DIRECTORY, checked rather than assumed. `cpSync` does not refuse a file
    // here -- it copies it happily and leaves a FILE named `_freeze` in the
    // project, which the next build's staging then treats as the freeze tree.
    // Measured while testing this: the copy returned success and produced a
    // cache that cannot be read, which is worse than the throw I was guarding
    // against because nothing reports it.
    if (!statSync(from).isDirectory()) continue
    // `force: true` overwrites same-named records and leaves the rest, which is
    // the merge. A newer record for a document beats an older one for the same
    // document, and documents this build never touched keep what they had.
    cpSync(from, target, { recursive: true, force: true })
    return location
  }
  return null
}

/**
 * Carry a failed build's diagnostics out of its instance before the instance is
 * destroyed. This is NOT a publication: it takes no head, moves no artifacts,
 * and does not advance any revision — a failed build's render must stay the
 * last good one, which is the whole point of building in an instance.
 *
 * Without this the log dies with the instance, and `extractBuildErrors` reads a
 * live project that has none — so `build/status` says `error` while
 * `tlda project errors` says `Clean.` about the same build.
 */
export function publishBuildDiagnostics(name, instanceProject, failureReason = null) {
  const liveProject = projectDir(name)
  const copied = []
  for (const file of instanceProject ? BUILD_DIAGNOSTIC_FILES : []) {
    const from = join(instanceProject, file)
    if (!existsSync(from)) continue
    // Written, not renamed: the instance is about to be removed wholesale, and
    // a rename out of it would leave the two halves of a failure in different
    // places if the removal then failed.
    cpSync(from, join(liveProject, file))
    copied.push(file)
  }

  // Before the instance is removed, and for the same reason as the logs: it
  // exists nowhere else. Unlike the logs it is not diagnostics -- it is the work
  // this build actually completed, and discarding it is what made repeated
  // builds restart from cold instead of converging.
  //
  // CAUGHT, and the ordering is why. The failure reason is written below, and it
  // is the only account of why this build died. An unguarded copy here -- a full
  // disk, an EACCES, a tree that vanished under it -- would throw past that write
  // and destroy the diagnostic to save a cache. A cache is worth one wasted
  // render; the reason is worth the next person's night.
  let carriedFreeze = null
  try {
    carriedFreeze = carryFreezeOutOfFailedInstance(name, instanceProject)
  } catch (e) {
    // Swallowed deliberately: this is a cache, and the failure reason written
    // below is the only account of why the build died. Rethrowing here would
    // destroy that account to report a lost cache -- one wasted render against
    // the next person having nothing to read. The cache's absence costs a
    // re-execution and says so in the next build's timings.
    console.error(`[build] could not carry the freeze out of ${name}'s failed instance: ${e?.message || e}`)
  }

  // A build can fail BEFORE it has an instance to log into — resolving the
  // source revision, opening the lifecycle store, or materializing the instance
  // itself all run first, and `instanceProject` is still null for every one of
  // them. There was nothing to carry out and so nothing was written anywhere,
  // which is the case that reads as "failed and left no log" with no defect
  // visible in any build the reader can find. The reason is the only account
  // that exists, so it becomes the log. When an instance log does exist, keep
  // it and append the outer failure: that is the only error after an inner
  // build which reached `Build complete` but failed at publication or IPC.
  let wrote = null
  if (failureReason) {
    try {
      const buildLog = join(liveProject, 'build.log')
      if (copied.includes('build.log')) {
        const separator = readFileSync(buildLog, 'utf8').endsWith('\n') ? '' : '\n'
        appendFileSync(buildLog, `${separator}[build] ${failureReason}\n`)
      }
      else writeFileSync(buildLog, `[build] ${failureReason}\n`)
      wrote = 'build.log'
    } catch (e) {
      // Never let recording the reason replace the failure being recorded.
      console.error(`[build] could not write failure log for ${name}: ${e?.message || e}`)
    }
  }
  return { copied, wrote, carriedFreeze }
}

/**
 * @param {string[]} replacedItems — which of `PUBLISH_REPLACED_ITEMS` this
 *   publication swaps. A build that rendered replaces all of them. A build whose
 *   changed files were outside the tree the render reads never produced an
 *   `output/`, so it passes `['source']`: the source and the head advance, and
 *   the last good render stays published.
 *
 *   Seeding the previous render into the instance so this function could copy it
 *   back out was the alternative, and it is worse — a build instance would be
 *   pretending a build happened, which is the one thing this repository is most
 *   careful not to let a word do.
 */
// Apply one incremental item's staged files directly onto the live tree,
// returning the file count. Same-volume renames move; a forked worker's
// instance sits on another volume, so the apply copies and the instance
// owner cleans the staged tree. Symlinks cross verbatim and are never
// dereferenced; anything that is neither file, directory, nor symlink
// throws rather than crossing. With a rollback ledger (the output item),
// live files back up first and created files record for removal; without
// one (cache items), live files simply clear — a partial merge is still a
// valid cache.
function applyIncrementalItem({ liveProject, instanceProject, transaction, item, backups, appliedNew }) {
  const src = join(instanceProject, item)
  const dest = join(liveProject, item)
  const backupRoot = join(transaction, 'old-files', transactionSlot(item))
  let count = 0
  const toExists = path => {
    try {
      lstatSync(path)
      return true
    } catch {
      return false
    }
  }
  const prepare = (to, rel) => {
    if (!backups) {
      rmSync(to, { recursive: true, force: true })
      return
    }
    if (toExists(to)) {
      const backup = join(backupRoot, rel)
      mkdirSync(dirname(backup), { recursive: true })
      renameSync(to, backup)
      backups.push([to, backup])
    } else {
      appliedNew.push(to)
    }
  }
  const placeFile = (from, to, rel) => {
    prepare(to, rel)
    mkdirSync(dirname(to), { recursive: true })
    try {
      renameSync(from, to)
    } catch (error) {
      if (error?.code !== 'EXDEV') throw error
      cpSync(from, to)
    }
    count += 1
  }
  const placeLink = (from, to, rel) => {
    const target = readlinkSync(from)
    prepare(to, rel)
    mkdirSync(dirname(to), { recursive: true })
    symlinkSync(target, to)
    count += 1
  }
  const walk = (fromDir, toDir, relDir) => {
    for (const entry of readdirSync(fromDir, { withFileTypes: true })) {
      const from = join(fromDir, entry.name)
      const to = join(toDir, entry.name)
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        mkdirSync(to, { recursive: true })
        walk(from, to, rel)
        continue
      }
      if (entry.isSymbolicLink()) {
        placeLink(from, to, rel)
        continue
      }
      if (entry.isFile()) {
        placeFile(from, to, rel)
        continue
      }
      throw new Error(`scoped publish refuses to apply non-file ${from}`)
    }
  }
  mkdirSync(dest, { recursive: true })
  walk(src, dest, '')
  return count
}

export async function publishBuildInstance(name, sourceRevision, acceptSeq, instanceProject, reports = [], replacedItems = PUBLISH_REPLACED_ITEMS, reportSinks = SINKS) {
  return serializedPublication(name, async () => {
    const lifecycle = await sourceLifecycleStore(name)
    /**
     * Say that this publication did not happen, and why.
     *
     * Every exit from here except the last one used to write nothing. A build
     * could render, publish into its instance, fail the swap, roll back
     * correctly -- and leave no record at all, so the revision's `build` phase
     * stayed `pending` and `projectRevisionStatus` reported the project
     * `building` FOREVER. On 2026-09-20 that was live on the course for four
     * hours; the only way to learn otherwise was to notice that the stored
     * record said success while the derived status said building.
     *
     * The state is one `projectRevisionStatus` already reads, so nothing new is
     * invented and neither value can be mistaken for success. THE REASON IS THE
     * POINT: a record saying only that it failed leaves the next reader where
     * that four hours started.
     *
     * Recording must never mask the original failure, so it cannot throw: the
     * admission is written first because `recordRevisionPhase` refuses a
     * revision it has never seen, and a failure to record is reported beside
     * the thing it was trying to describe rather than in place of it.
     */
    const recordNotPublished = async (state, detail) => {
      try {
        const git = await lifecycle.gitRepository()
        lifecycle.recordRevisionAdmission(name, sourceRevision, acceptSeq, await readRevisionActor(git, sourceRevision))
        lifecycle.recordRevisionPhase(name, sourceRevision, 'build', state, { ok: false, ...detail })
      } catch (recordError) {
        // Swallowed deliberately: this runs on the failure path, and its only
        // job is to describe a failure that has already happened. Rethrowing
        // would REPLACE the real error with one about the bookkeeping, so the
        // caller would be told that recording broke instead of that publishing
        // did -- which is the same class of defect this function exists to fix.
        // Reported beside the original rather than in place of it.
        console.error(`[publish:${name}] ${sourceRevision} ${state} and could not be recorded: ${recordError.message}`)
      }
    }
    const git = await lifecycle.gitRepository()
    const expectedHead = await git.head(name)
    // Guarded source pin, read from the immutable revision before anything is
    // staged. The caller reviewed exactly this base, so a mismatch is a
    // refused publication — a visible failure through the worker's existing
    // `refused` path — never a quiet supersede. A revision publishing its own
    // later outputs (source revision already the head) is not judged against
    // the pin it arrived with. An unreadable revision refuses loudly: it must
    // never pass as unguarded.
    const commitMeta = await git.readCommitMeta(sourceRevision)
    // `readCommitMeta` signals failure as `date: null`; an empty message with
    // a valid date is a legitimate unguarded revision, not an unreadable one.
    if (!commitMeta || commitMeta.date === null) {
      const reason = `cannot read revision ${sourceRevision} to judge its guarded pin`
      await recordNotPublished('build_failed', { refused: true, reason, stage: 'before-swap' })
      return { published: false, refused: true, reason, sourceRevision }
    }
    const parsedPin = parseGuardedSourcePinTrailer(commitMeta.message)
    if (parsedPin.error) {
      const reason = `revision ${sourceRevision} carries ${parsedPin.error}`
      await recordNotPublished('build_failed', { refused: true, reason, stage: 'before-swap' })
      return { published: false, refused: true, reason, sourceRevision }
    }
    const hasGuardedPin = parsedPin.present
    const guardedPin = parsedPin.pin
    if (hasGuardedPin && sourceRevision !== expectedHead) {
      const mismatched = guardedPin === null ? expectedHead !== null : expectedHead !== guardedPin
      if (mismatched) {
        const reason = guardedPin === null
          ? `guarded first-head write expects no accepted head, but the project head is ${expectedHead}`
          : `guarded write pinned accepted head ${guardedPin}, but the project head is ${expectedHead || 'absent'}`
        await recordNotPublished('build_failed', { refused: true, reason, stage: 'before-swap', expectedRevision: guardedPin, head: expectedHead })
        return { published: false, refused: true, reason, sourceRevision }
      }
    }
    if (expectedHead && !await git.isAncestor(expectedHead, sourceRevision)) {
      await recordNotPublished('superseded', {
        reason: 'the project head is not an ancestor of this revision, so this build is behind what the project holds',
        head: expectedHead,
        stage: 'before-swap',
      })
      return { published: false, stale: true, sourceRevision, currentHead: expectedHead }
    }

    const liveProject = projectDir(name)
    // Sourceless chapter publishes carry no head advance, so the head CAS
    // above cannot refuse them — the per-document ancestry check is the
    // sourceless CAS, and it runs inside the serialization, before the
    // transaction exists, so a refusal leaves nothing behind and no
    // interleaving publish can land a newer document revision first.
    if (!replacedItems.includes('source') && replacedItems.includes('output')) {
      const stale = await refuseStaleDocumentPublish(name, sourceRevision, instanceProject, liveProject)
      if (stale) {
        await recordNotPublished('superseded', { reason: stale.reason, liveRevision: stale.liveRevision, stage: 'before-swap' })
        return { published: false, stale: true, sourceRevision, currentHead: expectedHead }
      }
    }
    // `headMoved` lives out here so the recorder below can say which side of
    // the head advance a failure happened on. Everything from the instance
    // check down is inside one try: the FIRST version of this recorder sat only
    // in the inner catch, and a test caught it missing the throw that refuses
    // an instance with nothing to publish -- which is before the transaction
    // exists and so was still leaving no record at all. An exit that writes
    // nothing is the defect; where in the function it exits from is not.
    let headMoved = false
    // The per-file apply's rollback ledger, beside `headMoved` for the same
    // reason: the inner catch reads it, so it must exist even when the
    // staging loop that fills it never ran.
    const scopedApply = new Set()
    const appliedBackups = []
    const appliedNew = []
    try {
    // Checked BEFORE the transaction directory exists, so a refusal leaves
    // nothing behind: `recoverBuildPublications` only cleans up transactions
    // that got as far as writing their marker, and the marker is written below.
    //
    // See OPTIONALLY_ABSENT_PUBLISHED_ITEMS for which absences are normal.
    // Anything outside it stops the publication rather than being swapped for
    // nothing, because the swap further down moves every item aside whether or
    // not it was staged — so an unguarded absence is a silent deletion.
    const staging = []
    for (const item of replacedItems) {
      if (existsSync(join(instanceProject, item))) staging.push(item)
      else if (!OPTIONALLY_ABSENT_PUBLISHED_ITEMS.has(item)) {
        throw new Error(`build instance for ${name} has no ${item} to publish`)
      }
    }
    // A full publication that would remove the tree's end-assembly marker
    // refuses instead of swapping. `output/page-info.json` is written only
    // by terminal assembly (qmd, markdown, slides/html builders); a staged
    // tree without it proves the render never finished, and swapping that
    // over a live tree that has one is how a whole book loses its manifests
    // (2026-09-29: every page gutted in one 11:40Z publish).
    //
    // The comparison is against the LIVE tree, not an absolute requirement:
    // formats whose builders never write the marker (latex, pdf) keep
    // publishing exactly as today, and a first build has no live tree to
    // regress. What refuses is a REGRESSION — live has the marker, staged
    // lacks it. `existsSync` follows links, so a dangling marker counts as
    // absent, which is what it is.
    //
    // Sourceless publishes (chapter rows, scope rows) are exempt: their
    // manifests merge on the live tree under this same lock, so a staged
    // tree without them is the design, not a regression. Only a publish
    // that replaces `source` — a full publish claiming a complete build —
    // answers for the marker.
    if (replacedItems.includes('source')
      && staging.includes('output')
      && existsSync(join(liveProject, 'output', 'page-info.json'))
      && !existsSync(join(instanceProject, 'output', 'page-info.json'))) {
      const reason = 'the staged output has no page-info.json, so this render never reached end assembly; refusing to swap it over a live tree that has one'
      await recordNotPublished('build_failed', { refused: true, reason, stage: 'before-swap' })
      return { published: false, refused: true, reason, sourceRevision }
    }
    const transaction = join(liveProject, `.build-publish-${randomUUID()}`)
    mkdirSync(transaction, { recursive: true })
    // Reflink-first, async fallback. A forked worker's instance is created
    // under `mkdtempSync(tmpdir())` while the live project is on the volume —
    // cross-filesystem, uncloneable — but a remote build's staging sits next
    // to the live tree on the same volume, so the clone holds exactly where
    // the copy is biggest: 936 MB for the largest output tree here.
    // Synchronously that blocked the event loop for the duration (measured at
    // 1,198 ms for a 150 MB tree on a local disk, and a 101-second
    // whole-server stall in production on 2026-08-25T09:41Z), which is why the
    // fallback is the async copy rather than the sync one: when the clone
    // fails, this is exactly the copy it always was.
    //
    // Awaiting here is safe because `serializedPublication` chains publications
    // per project, so no second publication of this project can interleave, and
    // the function already awaits git reads inside the same transaction.
    //
    // The method is logged per publish so a box that never clones says so.
    // A publish that does not replace `source` is incremental: its tree
    // items apply per-file onto the live tree rather than replacing it, so
    // one document's bytes land and the live-only remainder — manifests,
    // other documents — stands. Cloning the whole live tree per chapter
    // would cost every publish the size of the book; same-volume renames
    // cost it the chapter. Output files back up first so an error mid-apply
    // rolls back, while a crash leaves a valid intermediate state (each
    // file old-or-new atomically) for the next publish to converge. Cache
    // items merge without backup — a partial merge is still a valid cache.
    const incremental = !replacedItems.includes('source')
    const methods = []
    for (const item of staging) {
      // Per-file items apply later, inside the guarded swap below — after
      // the at-swap staleness check passes, and inside the try whose catch
      // rolls the apply back. Applying here would write live bytes before
      // the check and outside the rollback, and a stale return would strand
      // them while reporting that the publication did not happen.
      if (incremental && item !== 'build.log') {
        scopedApply.add(item)
        methods.push('apply')
        continue
      }
      const slot = join(transaction, `new-${transactionSlot(item)}`)
      const { method, fallbackReason } = await cloneTree(join(instanceProject, item), slot)
      methods.push(method)
      if (fallbackReason) console.warn(`[build:${name}] publish staged ${item} by copy: ${fallbackReason}`)
    }
    if (methods.length && methods.every(method => method === 'clone')) {
      console.log(`[build:${name}] publish staged ${methods.length} items by clone`)
    }
    writeFileSync(join(transaction, 'publication.json'), JSON.stringify({
      version: 1, project: name, expectedHead, sourceRevision,
    }))

    const old = {}
    try {
      const currentHead = await git.head(name)
      // A guarded head that moved during staging refuses visibly, like
      // before-swap: the pin names the only base this revision may publish
      // onto. The revision's own later outputs (already the head) pass.
      if (hasGuardedPin && sourceRevision !== currentHead) {
        const moved = guardedPin === null ? currentHead !== null : currentHead !== guardedPin
        if (moved) {
          const reason = guardedPin === null
            ? `guarded first-head write expects no accepted head, but the project head is ${currentHead}`
            : `guarded write pinned accepted head ${guardedPin}, but the project head is ${currentHead || 'absent'}`
          await recordNotPublished('build_failed', { refused: true, reason, stage: 'at-swap', expectedRevision: guardedPin, head: currentHead })
          return { published: false, refused: true, reason, sourceRevision }
        }
      }
      if (currentHead !== expectedHead || (currentHead && !await git.isAncestor(currentHead, sourceRevision))) {
        await recordNotPublished('superseded', {
          reason: currentHead === expectedHead
            ? 'the project head is not an ancestor of this revision, so this build is behind what the project holds'
            : 'the project head moved while this publication was preparing',
          head: currentHead,
          expectedHead,
          stage: 'at-swap',
        })
        return { published: false, stale: true, sourceRevision, currentHead }
      }
      // Per-file items land here: the staleness check passed, and this try
      // is the one whose catch rolls the apply back. A stale return above
      // writes nothing, so refused bytes never go live.
      let scopedFiles = 0
      for (const item of staging) {
        if (!scopedApply.has(item)) continue
        const tracked = item === 'output'
        scopedFiles += applyIncrementalItem({
          liveProject, instanceProject, transaction, item,
          backups: tracked ? appliedBackups : null,
          appliedNew: tracked ? appliedNew : null,
        })
      }
      if (scopedFiles) {
        console.log(`[build:${name}] publish applied ${scopedFiles} scoped file(s)`)
      }
      for (const item of replacedItems) {
        // Per-file items already landed above; the swap loop only moves
        // aside and renames the slotted (wholesale) ones.
        if (scopedApply.has(item)) continue
        old[item] = moveAside(join(liveProject, item), transaction, item)
        const staged = join(transaction, `new-${transactionSlot(item)}`)
        if (existsSync(staged)) {
          // A pathed item (`.quarto/xref`) needs its parent to exist in the live
          // project: the whole point is that `.quarto` did NOT survive.
          mkdirSync(dirname(join(liveProject, item)), { recursive: true })
          renameSync(staged, join(liveProject, item))
        }
      }
      // Sourceless publishes move the head no further: a chapter is partial
      // by construction, and the revision aggregates to a full source/head
      // publication once every required document row succeeds. Full
      // publishes advance exactly as before.
      if (!incremental) {
        await git.advanceHead(name, sourceRevision, expectedHead)
        headMoved = true
      }

      // These reports were produced against this immutable instance. Apply
      // them only after the same revision owns both published artifacts and
      // the shared head. Old source-lifecycle/mirror reports are not a second
      // queue or source authority and are deliberately not replayed.
      for (const report of reports) {
        if (['publishBuildInstance', 'recordBuildResult', 'mirrorShadow'].includes(report.method)) continue
        const sink = reportSinks[report.method]
        if (sink) await sink(...(report.args || []))
      }
      lifecycle.recordRevisionAdmission(name, sourceRevision, acceptSeq, await readRevisionActor(git, sourceRevision))
      // The replaced set is the record of what this build produced, so it is
      // also the honest answer to which phase to write: no `output` means
      // nothing rendered, which is `not_required` rather than `built`.
      // `projectRevisionStatus` already reads that state; nothing has been able
      // to produce it since the accept path was rewritten. Sourceless
      // publishes write no whole-revision phase at all: the revision
      // aggregates to built once every required document row succeeds.
      if (!incremental) {
        const rendered = replacedItems.includes('output')
        lifecycle.recordRevisionPhase(name, sourceRevision, 'build', rendered ? 'built' : 'not_required', { ok: true })
      }
      return { published: true, sourceRevision, previousHead: expectedHead }
    } catch (error) {
      if (!headMoved) {
        for (const item of PUBLISH_REPLACED_ITEMS) {
          restoreAside(join(liveProject, item), old[item])
        }
        // Per-file output application rolls back in reverse: restored
        // backups first, then created files removed. Directories the apply
        // created may stand empty — harmless, and the next publish
        // converges. (A crash, as opposed to an error, skips all of this by
        // design: the mixed tree is a valid intermediate state.) Cache
        // merges are not rolled back: a partial merge is still a valid
        // cache, so there is nothing to undo.
        for (let i = appliedBackups.length - 1; i >= 0; i--) {
          const [live, backup] = appliedBackups[i]
          try {
            rmSync(live, { recursive: true, force: true })
            renameSync(backup, live)
          } catch (rollbackError) {
            // Reported, not rethrown: this runs on the error path, and a
            // rollback failure must not replace the original publish error
            // the caller is already handling.
            console.error(`[publish:${name}] scoped rollback of ${live} failed: ${rollbackError.message}`)
          }
        }
        for (const created of appliedNew) {
          try {
            rmSync(created, { recursive: true, force: true })
          } catch (rollbackError) {
            // Reported, not rethrown: same error-path rule as the backup
            // restores above — the original failure stays the failure.
            console.error(`[publish:${name}] scoped rollback of ${created} failed: ${rollbackError.message}`)
          }
        }
      }
      throw error
    } finally {
      // A process crash leaves this directory and its marker. Startup recovery
      // uses the Git ref to choose the only honest side before removing it.
      //
      // Async for the same reason as the copy above, and it is the same size:
      // after a successful swap this directory holds the PREVIOUS render, moved
      // aside by `moveAside`. Deleting a 936 MB tree synchronously blocks the
      // loop exactly as copying one does, so fixing only the copy would have
      // left half the stall in place.
      await rm(transaction, { recursive: true, force: true })
    }
    } catch (error) {
      // `headMoved` is the stage, and it is the one thing a reader needs:
      // false means the swap was undone and the project still serves its
      // previous render, true means the head advanced and the failure came
      // after.
      await recordNotPublished('build_failed', {
        reason: error.message,
        stage: headMoved ? 'after-head-advanced' : 'rolled-back',
        head: headMoved ? sourceRevision : expectedHead,
      })
      throw error
    }
  })
}

export async function recoverBuildPublications() {
  for (const project of await listProjects()) {
    const liveProject = projectDir(project.name)
    for (const entry of readdirSync(liveProject, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('.build-publish-')) continue
      const transaction = join(liveProject, entry.name)
      const markerPath = join(transaction, 'publication.json')
      if (!existsSync(markerPath)) continue
      const marker = JSON.parse(readFileSync(markerPath, 'utf8'))
      const git = await (await sourceLifecycleStore(project.name)).gitRepository()
      const head = await git.head(project.name)
      if (head !== marker.sourceRevision) {
        for (const item of PUBLISH_REPLACED_ITEMS) {
          restoreAside(join(liveProject, item), join(transaction, `old-${transactionSlot(item)}`))
        }
      }
      rmSync(transaction, { recursive: true, force: true })
    }
  }
}

/**
 * A streamed build-output line, fanned out to whoever is watching the
 * document. Same `signal:build-progress` the LaTeX path emits and the TOC tab
 * and progress pill already subscribe to — phase stays `compiling` because
 * that is one of the three phases the pill displays, and the detail carries
 * the line (the scope summary, `[12/41] chapter`, `chapter.qmd: rendered in
 * Nms`). Pure room write behind a try/catch: a signal failure must never fail
 * the build it reports on.
 */
export function relayBuildOutputToRoom(project, line, skipped = 0) {
  const detail = skipped > 0 ? `${line} (+${skipped} lines)` : String(line || '')
  try {
    broadcastSignal(`doc-${project}`, 'signal:build-progress', {
      phase: 'compiling',
      detail: detail.length > 160 ? `${detail.slice(0, 157)}…` : detail,
      timestamp: Date.now(),
    })
  } catch (error) {
    // Best-effort room write: a signal failure must never fail the build it reports on.
    console.error(`[build:${project}] Failed to send build progress signal: ${error.message}`)
  }
}

function describePriorityOutcome(outcome) {
  if (!outcome) return ''
  if (outcome.ok === true) {
    if (outcome.remote) return ` — scheduling ${outcome.remote}`
    const applied = Array.isArray(outcome.applied) ? ` applied [${outcome.applied.join(',')}]` : ''
    return ` — scheduling ${outcome.mechanism || 'change'} ${outcome.mode || ''}${applied}`.trimEnd()
  }
  if (outcome.remote) return ` — scheduling ${outcome.remote}`
  return ` — scheduling change failed (${outcome.reason || JSON.stringify(outcome.failures || []) || 'unknown'}), build runs on at its current class`
}

function logPriorityChanges(changes) {
  for (const change of changes || []) {
    console.log(`[build:${change.name}] ${change.viewed ? 'promoted to viewed' : 'demoted to background'}`
      + ` (${change.previous} → ${change.osPriority})${describePriorityOutcome(change.outcome)}`)
  }
}

export function createDispatcherWithOptions(transport, options = {}) {
  const sinks = { ...SINKS, ...(options.sinks || {}) }
  // Viewed-ness for queue precedence and OS priority: an explicit option in
  // tests, the server-injected presence reader in production.
  const isViewedForJob = options.isViewedForJob
    || (async (project, document) => isViewedProvider?.(project, document) ?? false)
  // What the queue display names as the build's executor: forked workers are
  // local, remote ones carry the executor's short host. The revision is the
  // server's own — the transport refuses a remote build whose executor
  // reports anything else, so by the time a unit runs the two agree.
  const executorInfo = options.executorInfo || { label: 'local', revision: null }
  // A structured queue event, fanned out to whoever is watching the
  // document under its OWN signal key. `signal:build-progress` stays the raw
  // line stream exactly as it was: the TOC tab refetches on every one of
  // those, and queue state at unit frequency must never join that
  // subscription. Signal failures propagate so the build cannot report a
  // queue state it failed to publish.
  const relayBuildQueueToRoom = (project, event) => {
    const pending = queue.inspect().pending
      .filter(row => row.name === project)
      .map(row => ({ revision: row.sourceRevision, acceptSeq: row.acceptSeq }))
    sinks.broadcastSignal(`doc-${project}`, 'signal:build-queue', {
      ...(event && typeof event === 'object' ? event : {}),
      executor: executorInfo,
      pendingJobs: pending.slice(0, 5),
      pendingCount: pending.length,
      timestamp: Date.now(),
    })
  }
  // Stage 2 of the scope-heads rollout: resolve the authoritative relevance
  // heads from this server's own journal and send them in the build job, so an
  // executor worker — whose box never sees this journal — diffs against the
  // right bases instead of scoping every established build from the whole
  // tree. Fail open: a lookup that errored sends the job unchanged and the
  // worker falls back to its local journal read, which is today's behavior
  // everywhere; a head lookup must never break a build.
  //
  // `scopeHeads.publishedHead` is the previously ADMITTED revision (the order
  // base), not the `publishedHead` git head the remote transport already sends
  // for the executor's cache check — last-admitted runs ahead of last-
  // published while a build is in flight, so the two must not be confused.
  const scopedTransport = {
    ...transport,
    start: (job, handlers) => withScopeHeads(job).then(headed => transport.start(headed, handlers)),
  }
  async function withScopeHeads(job) {
    try {
      const lifecycle = await sourceLifecycleStore(job.name)
      const { publishedHead, scopeHead } = resolveScopeHeads(
        null,
        lifecycle.listRevisionLifecycles(job.name),
        job.sourceRevision,
        job.acceptSeq,
      )
      return { ...job, scopeHeads: { publishedHead, scopeHead } }
    } catch (error) {
      console.error(`[build:${job.name}] scope-head lookup failed, sending job without heads: ${error?.message || error}`)
      return job
    }
  }
  let queue
  queue = createBuildQueue({
    transport: scopedTransport,
    getProjectsDir,
    getIsViewed: isViewedForJob,
    store: options.store || new BuildQueueStore(options.storePath || ':memory:'),
    // Admission never waits on the publication chain. A publication op that
    // never settles (hung copy, hung git check, unreaped worker) used to hold
    // this project's lock and silence every later save: admissions chained
    // behind it, the daemon ack never came, buildStatus stayed `building`.
    // Stale-head races from decoupled admission already converge through
    // killNeedingRebase/thinPending, duplicate admits are idempotent
    // (BuildQueueStore.admit), and global queue ordering still holds through
    // transition(). Publications keep serializedPublication directly.
    serializeProject: async (_project, operation) => operation(),
    recordAdmission,
    recordDisposition,
    runAggregate: runPendingAggregates,
    async getCurrentHead(name) {
      return (await (await sourceLifecycleStore(name)).gitRepository()).head(name)
    },
    async isAncestor(ancestor, descendant, name) {
      return (await sourceLifecycleStore(name)).isAncestor(ancestor, descendant)
    },
    random: options.random || Math.random,
    async relayMessage(name, message, job) {
      if (message?.t === 'report') {
        // Build output, streamed while the build runs. Everything else arriving
        // as `t: 'report'` is still discarded here, as it always was — except
        // the structured queue event, which fans out below.
        if (message.m === 'buildOutput') {
          const [project, line, skipped] = message.a || []
          console.log(`[build:${project}] ${line}${skipped ? `  (+${skipped} lines)` : ''}`)
          // The same line, to whoever is watching the document. The Quarto
          // path streams its scope summary and per-document progress here;
          // without this fan-out those lines reach the server log only, and a
          // person with the book open sees nothing until the build lands.
          // Completion already reloads watchers; this covers the middle.
          relayBuildOutputToRoom(project, line, skipped)
        }
        if (message.m === 'buildQueue') {
          const [event] = message.a || []
          const unit = event?.unit
          console.log(`[build:${name}] queue ${event?.stage || 'event'}`
            + (unit?.root ? ` ${unit.root}${unit.index != null && unit.total != null ? ` ${unit.index + 1}/${unit.total}` : ''}` : '')
            + (event?.reason ? ` (${event.reason})` : '')
            + (event?.disposition ? ` ${event.disposition}` : ''))
          relayBuildQueueToRoom(name, event)
        }
        return null
      }
      if (message?.t !== 'rpc') return null
      // Before any of them, so one check covers the methods below rather than
      // each of them carrying its own half of it.
      assertRpcBelongsToJob(message, job)
      if (message.m === 'recordRevisionPhase') return null
      if (message.m === 'recordBuildResult') {
        const [name, sourceRevision, _acceptSeq, state, result] = message.a || []
        // Chapter-path successes write no whole-revision phase: the per-row
        // truth already settled in the queue, and the revision aggregates
        // to built once every required document row succeeds. Failures
        // always record — a failed document blocks its revision — and
        // legacy whole-project results record exactly as before.
        if ((result?.document || result?.scope) && (state === 'built' || state === 'not_required')) return null
        const lifecycle = await sourceLifecycleStore(name)
        return lifecycle.recordRevisionPhase(name, sourceRevision, 'build', state, result)
      }
      if (message.m === 'publishBuildDiagnostics') {
        // Deliberately not routed through `sinks`: this runs on the failure
        // path, and a missing sink there would throw inside the handler for a
        // build that has already failed, losing the log for the second time.
        return publishBuildDiagnostics(...(message.a || []))
      }
      if (message.m === 'publishBuildInstance') {
        // Destructured rather than spread: `sinks` has to stay the last
        // argument, and a spread makes that depend on the worker's arity.
        const [pName, pRevision, pAcceptSeq, pInstance, pReports, pReplaced] = message.a || []
        // IPC is JSON, so an omitted set arrives as `null` rather than
        // `undefined` and would never reach the signature's default.
        const result = await publishBuildInstance(
          pName, pRevision, pAcceptSeq, pInstance, pReports, pReplaced || PUBLISH_REPLACED_ITEMS, sinks)
        // A refused publication is a RESULT, not an error. The publisher
        // already recorded it as superseded, with its reason -- and staleness
        // is not failure: this build rendered fine, a newer revision simply
        // published first. Throwing here used to route the loser into the
        // worker's failure catch, which announced a build failure (card,
        // signals, build_failed clobbering the superseded record) for a
        // build that rendered fine -- while its sentinel write was skipped
        // as stale-seq, leaving a failure notification with nothing behind
        // it. Return the refusal; the worker exits quietly on it. The head
        // did not move, so there is nobody to notify and nothing to refresh.
        if (!result.published) return result
        // Sourceless publishes move neither queue heads nor the head
        // notifier: no head advanced, so nothing downstream of the head may
        // run. The preview copy still refreshes — it mirrors live bytes,
        // which did change, rather than the head, which did not.
        const replaced = pReplaced || PUBLISH_REPLACED_ITEMS
        if (replaced.includes('source')) {
          await queue.publishedHeadChanged(name, job.sourceRevision)
          // `job.acceptSeq`, not the wire's `pAcceptSeq`, for the same reason this
          // line already prefers `job.sourceRevision`: the server's own record is
          // authoritative. A missing or malformed wire value would leave the
          // delivery's warning layer silently unscoped and therefore off.
          await notifyPublishedHead(options.notifyHeadChanged, name, job.sourceRevision, job.acceptSeq)
        }
        await refreshPreviewCopy(name)
        return result
      }
      const sink = sinks[message.m]
      if (!sink) throw new Error(`unknown build worker RPC: ${message.m}`)
      return sink(...(message.a || []))
    },
  }, options)
  return queue
}

export function createDispatcher(transport) {
  return createDispatcherWithOptions(transport)
}

let headNotifier = null
let activeDispatcher = null
let admissionOutcomeNotifier = null

export function setBuildHeadNotifier(notifier) {
  headNotifier = typeof notifier === 'function' ? notifier : null
}

export function setAdmissionOutcomeNotifier(notifier) {
  admissionOutcomeNotifier = typeof notifier === 'function' ? notifier : null
}

async function reportAdmissionOutcome(detail) {
  const subject = detail.revision != null ? `proposal ${detail.revision}` : `stage ${detail.stage}`
  if (!detail.error) {
    if (!admissionOutcomeNotifier) return
    try {
      await admissionOutcomeNotifier(detail)
    } catch (clearError) {
      // Best-effort: the outcome succeeded, so later proposals proceed; the
      // stale refusal alarm is named here rather than cleared silently.
      const cleared = detail.revision != null ? `proposal ${detail.revision} admitted` : `stage ${detail.stage} recovered`
      console.error(`[${detail.project}] ${cleared} but its alarm could not clear: ${clearError?.message || clearError}`)
    }
    return
  }
  const verb = detail.revision != null ? 'refused' : 'failed'
  const summary = `[${detail.project}] ${subject} ${verb}: ${detail.error?.message || detail.error}`
  if (!admissionOutcomeNotifier) {
    console.error(summary)
    return
  }
  try {
    await admissionOutcomeNotifier(detail)
  } catch (reportError) {
    // A reporting failure must not erase the refusal it was carrying.
    console.error(`${summary} (failure report also failed: ${reportError?.message || reportError})`)
  }
}

/**
 * The viewing-presence hook for promotion: call after the presence map moves
 * (the server's `viewing` handler). Re-asserts every running build's OS
 * priority against current viewing and logs each flip. Never throws and never
 * delays its caller — a presence storm must not reach the build slots, and a
 * lookup failure keeps current priorities rather than wedging anything.
 */
export async function notifyBuildViewingChanged() {
  if (!activeDispatcher) return []
  try {
    const changes = await activeDispatcher.reprioritizeRunning()
    logPriorityChanges(changes)
    return changes
  } catch (error) {
    console.error(`[build] viewing reprioritization failed: ${error?.message || error}`)
    return []
  }
}

/**
 * Which machine this deployment's builds run on.
 *
 * Absent `buildExecutor` is the normal case and the historical one: the server
 * forks its own worker. Configured, the same build runs on the named machine
 * through a transport that carries the same envelopes — so everything below
 * this line, including the publication and its compare-and-swap, is unchanged
 * and still happens here.
 *
 * Announced rather than silent. A deployment that renders somewhere else is the
 * first thing a reader needs when a build behaves unexpectedly, and it is
 * otherwise invisible in every log the build itself writes.
 */
export function buildTransportFor(config, makeRemote = createRemoteTransport) {
  const executor = config.buildExecutor
  if (!executor?.url) return ForkTransport
  console.log(`[build] builds for this deployment run on ${executor.url}, not on this machine`)

  // The two tokens come from the environment, and under
  // `tokensFromEnvironmentOnly` they come from NOWHERE ELSE.
  //
  // Same shape as `server/lib/auth.mjs` does for TLDA_TOKEN_READ/RW, and for the
  // same reason: `config/deployments/` is tracked and public, so a token written
  // there is a committed credential. `AGENTS.md` forbids it and the deployment
  // file this key lives in says so about itself.
  //
  // The `null` rather than a fallback is the load-bearing part. A hosted box
  // declares that its secrets come from its secret store; letting a config field
  // win there would mean a committed token silently outranking the deployed one,
  // which is the state that reads as configured and behaves as something else.
  const envTokensOnly = !!config.tokensFromEnvironmentOnly
  const token = process.env.TLDA_BUILD_EXECUTOR_TOKEN || (envTokensOnly ? null : executor.token)
  const gitToken = process.env.TLDA_BUILD_EXECUTOR_GIT_TOKEN || (envTokensOnly ? null : executor.git?.token)
  const buildInfo = readBuildInfo(join(dirname(fileURLToPath(import.meta.url)), '..', 'build-info.json'))
  const expectedRevision = buildInfo.ok ? buildInfo.buildInfo.gitSha : null

  // Named, never valued. A config token that is being ignored is worth saying —
  // somebody wrote it expecting it to work — but printing it would put the
  // secret in the log the warning exists to make readable.
  if (envTokensOnly && executor.token) {
    console.warn('[build] buildExecutor.token in server.yaml is ignored under tokensFromEnvironmentOnly; TLDA_BUILD_EXECUTOR_TOKEN is authoritative')
  }
  if (envTokensOnly && executor.git?.token) {
    console.warn('[build] buildExecutor.git.token in server.yaml is ignored under tokensFromEnvironmentOnly; TLDA_BUILD_EXECUTOR_GIT_TOKEN is authoritative')
  }

  return makeRemote({
    executorUrl: executor.url,
    token,
    git: executor.git ? { ...executor.git, token: gitToken } : executor.git,
    stagingRoot: join(getProjectsDir(), '.build-instances'),
    colocated: !!executor.colocated,
    readProject,
    publishedHead: async name => (await (await sourceLifecycleStore(name)).gitRepository()).head(name),
    expectedRevision,
  })
}

export function initBuildDispatcher() {
  if (activeDispatcher) return activeDispatcher
  const config = loadServerConfig()
  const executorUrl = config.buildExecutor?.url || null
  let executorLabel = 'local'
  if (executorUrl) {
    try {
      executorLabel = new URL(executorUrl).hostname || executorUrl
    } catch {
      executorLabel = executorUrl
    }
  }
  const buildInfo = readBuildInfo(join(dirname(fileURLToPath(import.meta.url)), '..', 'build-info.json'))
  activeDispatcher = createDispatcherWithOptions(buildTransportFor(config), {
    maxConcurrency: config.buildMaxConcurrency,
    priority: config.buildPriority,
    stallTimeoutMs: config.buildStallTimeoutMs,
    timeBudgetMs: config.buildTimeBudgetMs,
    storePath: join(getProjectsDir(), '.build-queue.sqlite'),
    notifyHeadChanged: (...args) => headNotifier?.(...args),
    executorInfo: { label: executorLabel, revision: buildInfo.ok ? buildInfo.buildInfo.gitSha : null },
  })
  return activeDispatcher
}

function dispatcher() { return activeDispatcher || initBuildDispatcher() }

async function recordAdmission(job) {
  return (await sourceLifecycleStore(job.name))
    .recordRevisionAdmission(job.name, job.sourceRevision, job.acceptSeq)
}

/**
 * Record a build's outcome on the PROJECT when the worker could not record it
 * itself.
 *
 * The worker's own catch sets the project's status and writes its reason, and
 * for every failure that throws inside the worker that is what happens. A
 * worker that dies without running it — SIGKILL, the OOM killer, its parent
 * going away — leaves the queue row settled correctly by `onExit` and the
 * project untouched: `buildStatus` stays at the `building` that build-runner
 * set when it started, and nothing writes a log. Measured on a live box: a
 * project reading `building` with `logMissing` for six days, whose queue row
 * had long since settled.
 *
 * `settle` has always called this hook and nothing has ever supplied it, so
 * the admission half of the queue's reporting was wired and the disposition
 * half was not.
 *
 * Only `failed`. A row settles to `killed` for `superseded`, `needs-rebase`
 * and `cancelled`, none of which are a build that went wrong, and marking a
 * project broken because a newer revision replaced its build would be a false
 * report. `complete` is already the worker's to record, and re-recording it
 * here would race the success it just wrote.
 *
 * The lifecycle phase below is the load-bearing half. The API overlays
 * `buildStatus` from the source-revision lifecycle, and terminal phases
 * otherwise arrive only via the worker's `recordBuildResult` RPC — which a
 * pre-worker failure (revision mismatch at the transport health check,
 * executor-side pre-boot fetch errors, a worker dead before its own catch)
 * never sends. Without this, the revision sits at `pending` and reads
 * `building` forever despite the failed queue row.
 *
 * A DOCUMENT row's failure records per document, not per project. The queue
 * row already holds this document's terminal state; the lifecycle here reads
 * `partial` — some error pages — with the failed units accumulated across
 * settles, so the revision reflects the set rather than whichever document
 * failed last. The log line appends attributed to its document for the same
 * reason: concurrent documents share one project log, and an overwrite here
 * is what erased sibling failures. Legacy and scope rows keep the
 * whole-project record exactly as before.
 */
async function recordDisposition(job, state, result = null) {
  // A stale refusal is RECORDED but never announced. `superseded` and
  // `needs-rebase` both mean a newer revision replaced this build, so there is
  // no failure to report — but without a terminal build phase the revision keeps
  // the `pending` the admission wrote and reads `building` forever. The phase
  // below is the record; buildStatus, sentinel and log are deliberately
  // untouched (see the killed-guard test: a replaced build is not a broken one).
  // `superseded` is the state because it is the word `projectRevisionStatus`
  // reads; the queue's own reason rides in the result beside it.
  if (state === 'killed' && ['superseded', 'needs-rebase'].includes(result?.reason)) {
    if (job.sourceRevision) {
      try {
        const lifecycle = await sourceLifecycleStore(job.name)
        lifecycle.recordRevisionAdmission(job.name, job.sourceRevision, job.acceptSeq)
        lifecycle.recordRevisionPhase(job.name, job.sourceRevision, 'build', 'superseded', {
          ok: false,
          reason: result.reason === 'needs-rebase'
            ? 'the project head is not an ancestor of this revision, so this build is behind what the project holds'
            : 'a newer revision replaced this build while it was queued',
          ...(result.stage ? { stage: result.stage } : {}),
          ...(result.head ? { head: result.head } : {}),
        })
      } catch (e) {
        // Best-effort bookkeeping: a failed phase write must not fail the
        // disposition itself, which has already settled the queue row.
        console.error(`[build] could not record stale refusal for ${job.name}: ${e?.message || e}`)
      }
    }
    return
  }
  // A completed row may complete its revision: chapter and scope rows publish
  // sourceless, so the revision aggregates to its full source/head
  // publication once every required document row succeeds. Remembered and
  // requested, never awaited: settle runs inside a transition op, and the
  // sweep runs after it — awaiting queue work from in here deadlocks the
  // executor. Legacy whole-project rows advanced their own head already and
  // no-op in the sweep.
  if (state === 'complete') {
    rememberAggregate(job.name, job.sourceRevision, job.acceptSeq)
    dispatcher().requestAggregate(job.name)
    return
  }
  if (state !== 'failed') return
  const reason = result?.error || result?.reason || 'build worker exited without recording a reason'
  const diagnostic = result?.errorStack ? `${reason}\n${result.errorStack}` : reason
  const document = job.documentRoot || ''
  const documentReason = document && !reason.includes(document) ? `${document}: ${reason}` : reason
  // The admission is written first because `recordRevisionPhase` refuses a
  // revision it has never seen; admission normally already exists from the
  // admit path, so this is a no-op that covers only the ordering gap.
  if (job.sourceRevision) {
    try {
      const lifecycle = await sourceLifecycleStore(job.name)
      lifecycle.recordRevisionAdmission(job.name, job.sourceRevision, job.acceptSeq)
      if (document) {
        const current = lifecycle.listRevisionLifecycles(job.name).find(item => item.sourceRevision === job.sourceRevision)
        const failedUnits = [...new Set([...(current?.build?.result?.failedUnits || []), document])]
        lifecycle.recordRevisionPhase(job.name, job.sourceRevision, 'build', 'partial', { ok: false, error: documentReason, failedUnits })
      } else {
        lifecycle.recordRevisionPhase(job.name, job.sourceRevision, 'build', 'build_failed', { ok: false, error: reason })
      }
    } catch (e) {
      // Best effort, same as the records below: this runs from the queue's
      // settle path, where throwing would abandon the rest of the disposition
      // and take `drain()` with it. The log below still gets written without it.
      console.error(`[build] could not record failed lifecycle phase for ${job.name}: ${e?.message || e}`)
    }
  }
  try {
    await updateProject(job.name, { buildStatus: document ? 'partial' : 'error' })
  } catch (e) {
    // Best effort, and deliberately not fatal: this runs from the queue's
    // settle path, where throwing would abandon the rest of the disposition and
    // take `drain()` with it — so a project whose status could not be written
    // would also stop the next build from starting. The log below is the more
    // important of the two records and is still worth writing without it.
    console.error(`[build] could not record failed disposition for ${job.name}: ${e?.message || e}`)
  }
  // No instance: this path runs after the worker is gone and its instance has
  // been removed, so the reason is the only account that exists.
  if (document) {
    // Appended, attributed, never overwritten: this document shares the
    // project log with its siblings, and the overwrite below is what erased
    // their failures on a fail-after-fail.
    try {
      const logPath = join(projectDir(job.name), 'build.log')
      let prefix = ''
      try {
        const existing = readFileSync(logPath, 'utf8')
        if (existing && !existing.endsWith('\n')) prefix = '\n'
      } catch {
        // No log yet: this line starts it.
      }
      const documentDiagnostic = documentReason + (result?.errorStack ? `\n${result.errorStack}` : '')
      appendFileSync(logPath, `${prefix}[build] ${documentDiagnostic}\n`)
    } catch (e) {
      // Never let recording the reason replace the failure being recorded.
      console.error(`[build] could not write failure log for ${job.name}: ${e?.message || e}`)
    }
  } else {
    // This is the same call the worker makes, doing the same thing with the
    // same writer.
    try {
      publishBuildDiagnostics(job.name, null, diagnostic)
    } catch (e) {
      // Never let recording the reason replace the failure being recorded.
      console.error(`[build] could not write failure log for ${job.name}: ${e?.message || e}`)
    }
  }
  // The sentinel is the surface the pill and `tlda project errors` read, and
  // nothing above writes it on this path — lifecycle phase, buildStatus, and
  // the build.log line all land without it. `reportBuildFailure` is already
  // imported (and in SINKS) and writes it via the existing fallback payload.
  //
  // `ignoreStaleLatexLog` is for the general case, not this instance: any
  // start-failure leaves the previous build's latex.log in place, and a stale
  // one masks the build.log line just written above on a fail-after-fail.
  try {
    await reportBuildFailure(job.name, document ? documentReason : reason, job.sourceRevision, job.acceptSeq, { ignoreStaleLatexLog: Date.now(), documentRoot: document })
  } catch (e) {
    console.error(`[build] could not record failure sentinel for ${job.name}: ${e?.message || e}`)
  }
}

/**
 * Revisions awaiting their full source/head publication: chapter and scope
 * rows publish sourceless, so a wholly complete revision still needs its
 * source tree advanced, its whole phase written, and its head moved. Keyed
 * by project, then revision to the highest row acceptSeq seen — the
 * sentinel's stale-seq skip keeps the highest, so the aggregate reports
 * with it.
 */
const pendingAggregates = new Map()

function rememberAggregate(project, revision, acceptSeq) {
  if (!project || !revision) return
  if (!pendingAggregates.has(project)) pendingAggregates.set(project, new Map())
  const revisions = pendingAggregates.get(project)
  const seq = Number.isInteger(acceptSeq) ? acceptSeq : 0
  revisions.set(revision, Math.max(revisions.get(revision) || 0, seq))
}

/**
 * Sweep one project's pending aggregates. Runs as a low executor op — after
 * the completing transition, never inside it — so the follow-up head-change
 * transition enqueues cleanly behind it. Only qmd projects aggregate;
 * anything else drops its entries.
 */
async function runPendingAggregates(project) {
  const revisions = pendingAggregates.get(project)
  if (!revisions || revisions.size === 0) return
  let record = null
  try {
    record = await readProject(project)
  } catch (error) {
    console.error(`[build] could not read ${project} for its revision aggregate: ${error?.message || error}`)
    return
  }
  if (record?.format !== 'qmd') {
    pendingAggregates.delete(project)
    return
  }
  for (const [revision, acceptSeq] of [...revisions]) {
    const outcome = await aggregateRevisionToFullPublish(project, revision, acceptSeq)
    // Only a failed publish stays: incomplete revisions re-add on their own
    // later completions, and everything else resolved terminally.
    if (outcome !== 'failed') revisions.delete(revision)
  }
  if (revisions.size === 0) pendingAggregates.delete(project)
}

/**
 * Aggregate one revision to its full source/head publication: the same
 * source-only full publication a relevance-skipped build runs (the live
 * source tree advances; the chapter-published outputs stand untouched),
 * then the same post-publish sequence as every legacy full publish, so the
 * mirror downstream of the head behaves exactly as before.
 *
 * Returns whether the revision resolved: incomplete rows mean a later
 * completion owns it, a newer or divergent head means a newer revision
 * does (recorded `superseded`, like a lost swap race), and a failed
 * publish stays pending with its failure recorded on the revision — the
 * rows already read complete, so silence here would leave the revision
 * silently headless. The head-change kill enqueues behind this op rather
 * than awaiting inside it; awaiting a transition from inside one deadlocks
 * the executor.
 */
async function aggregateRevisionToFullPublish(project, revision, acceptSeq) {
  try {
    const queue = dispatcher()
    const store = queue?.store
    if (!store || typeof store.listRevision !== 'function') {
      console.error(`[build] cannot aggregate ${project} ${revision}: the queue exposes no revision list`)
      return 'done'
    }
    const rows = store.listRevision(project, revision)
    if (!Array.isArray(rows) || rows.length === 0) return 'done'
    if (rows.some(row => ['pending', 'running'].includes(row.state))) return 'waiting'
    if (!rows.every(row => row.state === 'complete')) return 'done'
    const lifecycle = await sourceLifecycleStore(project)
    const git = await lifecycle.gitRepository()
    const head = await git.head(project)
    if (head === revision) {
      const build = lifecycle.listRevisionLifecycles(project).find(row => row.sourceRevision === revision)?.build
      const builtAt = Date.parse(build?.updatedAt)
      const hasDocuments = rows.some(row => (row.document_root || '') !== '')
      const finalState = build?.state === 'built' || (!hasDocuments && build?.state === 'not_required')
      const afterAllRows = Number.isFinite(builtAt) && rows.every(row => {
        const completedAt = Date.parse(row.updated_at)
        return Number.isFinite(completedAt) && completedAt < builtAt
      })
      if (finalState && build?.result?.ok === true && afterAllRows) return 'done'
    }
    if (head && !(await git.isAncestor(head, revision))) {
      lifecycle.recordRevisionPhase(project, revision, 'build', 'superseded', {
        ok: false,
        reason: 'a newer revision reached the project head first',
        head,
      })
      return 'done'
    }
    const instance = await materializeBuildInstance({
      name: project,
      sourceRevision: revision,
      lifecycle,
      materializeLinks: true,
    })
    try {
      const publication = await publishBuildInstance(project, revision, acceptSeq, instance.project, [], ['source'])
      if (!publication.published) {
        // Refused is a failure, not a supersede: the publish already
        // recorded build_failed for the unreadable, guard-mismatched, or
        // unpublishable tree, and overwriting it with superseded would
        // bless a tree the boundary rejected. Announced like the worker's
        // refused path, and the retry stays pending like any failed
        // publish — nothing about a refusal resolves itself.
        if (publication.refused) {
          const message = `revision ${revision} built but its publication was refused: ${publication.reason || 'the staged tree failed the publish boundary'}`
          console.error(`[build] aggregate of ${project} ${revision} refused: ${publication.reason || message}`)
          try {
            await reportBuildFailure(project, message, revision, acceptSeq)
          } catch (reportError) {
            // Same failure-path rule as below: the report is a second
            // surface for a refusal already logged and phased.
            console.error(`[build] could not report the refused aggregate of ${project} ${revision}: ${reportError?.message || reportError}`)
          }
          return 'failed'
        }
        lifecycle.recordRevisionPhase(project, revision, 'build', 'superseded', {
          ok: false,
          reason: publication.reason || 'a newer revision published first',
          head: publication.currentHead || null,
        })
        return 'done'
      }
      // The source-only publish records `not_required` — nothing rendered
      // in THAT instance. A revision whose chapter rows rendered is `built`;
      // a scope-only revision (an outside-tree push) keeps `not_required`,
      // exactly like the skipped builds that publish took this path for.
      if (rows.some(row => (row.document_root || '') !== '')) {
        lifecycle.recordRevisionPhase(project, revision, 'build', 'built', { ok: true })
      }
      void queue.publishedHeadChanged(project, revision).catch(error => {
        console.error(`[build:${project}] aggregated ${revision} but the head-change kill failed: ${error?.message || error}`)
      })
      // Both helpers swallow by legacy contract and return their failure;
      // the aggregate announces it. A stale preview behind a `built`
      // revision is a delivery failure the user must see, not a log line.
      // Reported, not retried: the head already moved, so a retry would
      // no-op at the head check before ever reaching the preview again.
      const notifyError = await notifyPublishedHead(headNotifier, project, revision, acceptSeq)
      const previewError = await refreshPreviewCopy(project)
      if (notifyError || previewError) {
        const parts = [
          notifyError ? `source-room notification failed (${notifyError})` : null,
          previewError ? `preview copy not refreshed (${previewError})` : null,
        ].filter(Boolean)
        try {
          await reportBuildFailure(project, `revision ${revision} published but ${parts.join(' and ')}`, revision, acceptSeq)
        } catch (reportError) {
          // Same failure-path rule as the publish catch: the report is a
          // second surface for a failure already logged by its helper.
          console.error(`[build] could not report the delivery failure of ${project} ${revision}: ${reportError?.message || reportError}`)
        }
      }
      return 'done'
    } finally {
      await rm(instance.root, { recursive: true, force: true })
    }
  } catch (error) {
    const message = error?.message || String(error)
    console.error(`[build] aggregate of ${project} ${revision} failed: ${message}`)
    try {
      const lifecycle = await sourceLifecycleStore(project)
      lifecycle.recordRevisionPhase(project, revision, 'build', 'build_failed', { ok: false, error: message, aggregate: true })
    } catch (phaseError) {
      // Best-effort bookkeeping on the failure path: the log line above is
      // already the durable account, and a recording failure must not
      // replace the aggregate failure it describes.
      console.error(`[build] could not record the failed aggregate of ${project} ${revision}: ${phaseError?.message || phaseError}`)
    }
    try {
      await reportBuildFailure(project, `revision ${revision} built but its publication failed: ${message}`, revision, acceptSeq)
    } catch (reportError) {
      // Same failure-path rule: the card is a second surface for a failure
      // already logged and phased, never a third failure to throw.
      console.error(`[build] could not report the failed aggregate of ${project} ${revision}: ${reportError?.message || reportError}`)
    }
    return 'failed'
  }
}

export async function admitProposal(submission, options = {}) {
  const queue = dispatcher()
  // Uncaught by design: a missing record reads null and takes the legacy
  // single-row path, but an unreadable record must fail loudly rather than
  // silently choose a different admission shape — a qmd revision admitted
  // as one empty-coordinate row would settle without rendering a chapter.
  const record = await readProject(submission.project)
  if (record?.format !== 'qmd') {
    return queue.admitBuild(submission.project, submission, options)
  }
  // One row per affected document plus the revision's scope row. The scope
  // row is the caller's representative: daemons ack a single row id, and
  // the scope row is the revision-level one.
  const documents = await chapterDocumentsForRevision(submission.project, submission.revision)
  for (const document of documents) {
    await queue.admitBuild(submission.project, { ...submission, document }, options)
  }
  const scope = await queue.admitBuild(submission.project, { ...submission, document: '' }, options)
  // The chapter policy replaces unfinished same-document work the moment a
  // descendant arrives. Pending ancestors died in each admission's thin;
  // running ancestors cancel here through the existing per-row cancel.
  // Non-qmd projects never reach this loop, so TeX keeps build-then-rebase.
  for (const document of [...documents, '']) {
    await queue.cancelSupersededRunning(submission.project, document, submission.revision)
  }
  // A failed aggregate retries on the next activity, and an admission is
  // activity: sweep the project's pending aggregates behind this one. The
  // sweep no-ops when nothing pends, and a newer revision's own aggregate
  // advances past whatever this one cannot.
  queue.requestAggregate(submission.project)
  return scope
}

// Files a render provably never reads: project meta, not render input. A
// change confined to these implicates nothing — the scope row still completes
// the revision, so an outside-tree push renders nothing, as before.
// Everything else goes through the content search over member dependency
// closures, with the admit-all backstop when nothing matches. This is a
// denylist, not an allowlist: a render that reads a file of an extension no
// registry names must still implicate its chapters, and the search plus the
// backstop converge where a registry would silently underbuild. Compared
// lowercased against the extensionless stem, so README.md and README agree.
const QMD_RENDER_IGNORED_STEMS = new Set([
  'readme', 'license', 'licence', 'licenses', 'contributing', 'contributors',
  'changelog', 'changes', 'authors', 'notice', 'codeowners',
  '.gitignore', '.gitattributes', '.editorconfig', '.ds_store', 'thumbs.db',
])

/**
 * The documents of one revision that need rows: the revision's chapter and
 * deck membership scoped by what changed since the last revision that
 * actually built. Reads the manifest, one batched blob read of the configs
 * and every walkable markdown file, and no full materialization; the
 * selectors run over a touch-tree of real text and placeholders.
 *
 * The touch-tree carries real bytes for the yamls the selectors parse
 * and every markdown-family file the dependency closure can walk into —
 * plus empty placeholders for every other manifest path including assets.
 * Manifest links
 * re-link through the materializer's own resolver rather than writing
 * their target strings as bytes, so every reader sees the linked content
 * exactly as the render materialization does.
 *
 * `members` overrides the derived membership outright when supplied. Without
 * it, membership is the authored declarations plus the main-file fallback.
 * Only members are ever admitted, so withholding is the absence of a
 * member here, not a render rule.
 */
export async function chapterDocumentsForRevision(project, revision, { members: memberOverride = null } = {}) {
  const lifecycle = await sourceLifecycleStore(project)
  const git = await lifecycle.gitRepository()
  const { scopeHead } = resolveScopeHeads(null, lifecycle.listRevisionLifecycles(project), revision, undefined)
  const manifest = await git.readManifest(revision)
  const manifestPaths = manifest.map(entry => entry.path)
  const pathSet = new Set(manifestPaths.map(normalizedBookSource))
  let changed
  if (scopeHead) {
    const diff = await git.diffRevisions(scopeHead, revision)
    changed = [...(diff.changed || []), ...(diff.deleted || [])]
  } else {
    changed = manifestPaths
  }
  const ymlPaths = manifestPaths.filter(path => /^_quarto[^/]*\.ya?ml$/i.test(path.split('/').pop()))
  // Every markdown-family file the dependency closure can walk into: the
  // closure parses each file it reaches for further references, so a
  // placeholder here blinds it past that file and silently drops the
  // members only reachable through it.
  const mdPaths = manifestPaths.filter(path => /\.(qmd|md|markdown|rst|rmd)$/i.test(path))
  const modes = new Map(manifest.map(entry => [entry.path, entry.mode]))
  // Every link's blob is its target string, and the touch-tree below
  // re-links rather than writing it: link targets are bytes-cheap and the
  // selectors must read through them, never parse them.
  const linkPaths = manifestPaths.filter(path => modes.get(path) === '120000')
  const wanted = [...new Set([...ymlPaths, ...mdPaths, ...linkPaths])]
  const blobs = wanted.length ? await lifecycle.readRevisionFiles(revision, wanted) : new Map()
  // `readRevisionFiles` fails open to an empty map; admission may not. Every
  // wanted path came from this revision's manifest, so any miss is a failed
  // read, and deriving membership from a partial tree would silently drop
  // documents. Throw — but as a transport failure, not a refusal: the proposal
  // ref stays on disk, the daemon reconciles the admission once immediately
  // and every later push re-admits all standing refs, startup recovery
  // re-admits them too, and the admission outcome notifier already warns the
  // owner. Nothing is dropped; the same revision is admitted when read whole.
  if (blobs.size < wanted.length) {
    const missing = wanted.filter(path => !blobs.has(path))
    throw new Error(`[build:${project}] could not read ${missing.length} revision file(s) for ${revision.slice(0, 12)} (${missing.slice(0, 5).join(', ')}${missing.length > 5 ? `, +${missing.length - 5} more` : ''}); leaving the proposal for retry`)
  }
  // A wanted link's target carries the bytes its selectors actually read,
  // so file targets of wanted links join the fetch when their own path did
  // not already want them. Directory targets resolve through the symlinked
  // tree instead (their children materialize by their own entries), and
  // dangling targets stay dangling for reads to fail loudly on. One
  // bounded second read; link blobs are target strings, never content
  // worth a third pass.
  const manifestSet = new Set(manifestPaths)
  const targetPaths = []
  for (const path of wanted) {
    if (modes.get(path) !== '120000') continue
    const target = resolveRevisionLinkTarget(path, blobs.get(path))
    if (!blobs.has(target) && manifestSet.has(target)) targetPaths.push(target)
  }
  if (targetPaths.length > 0) {
    const uniqueTargets = [...new Set(targetPaths)]
    const extra = await lifecycle.readRevisionFiles(revision, uniqueTargets)
    for (const [path, bytes] of extra) blobs.set(path, bytes)
    const missingTargets = uniqueTargets.filter(path => !blobs.has(path))
    if (missingTargets.length > 0) {
      throw new Error(`[build:${project}] could not read link target(s) for ${revision.slice(0, 12)} (${missingTargets.slice(0, 5).join(', ')}${missingTargets.length > 5 ? `, +${missingTargets.length - 5} more` : ''}); leaving the proposal for retry`)
    }
  }
  const tmp = mkdtempSync(join(tmpdir(), `qmd-admit-${project}-`))
  try {
    for (const path of manifestPaths) {
      const dest = join(tmp, path)
      mkdirSync(dirname(dest), { recursive: true })
      // Links re-link: a symlink blob's target string is not its document
      // text, and the render materialization follows links — so the
      // selectors and the search read through the same tree the render
      // sees. Dangling links create dangling: reads fail loudly
      // downstream with the path attached, exactly like absent files.
      if (modes.get(path) === '120000') {
        symlinkSync(join(tmp, resolveRevisionLinkTarget(path, blobs.get(path))), dest)
        continue
      }
      // Real bytes for the yamls the selectors parse and every markdown
      // file the dependency closure walks; empty placeholders everywhere
      // else (existence checks only).
      const content = blobs.get(path)
      writeFileSync(dest, content !== undefined && (ymlPaths.includes(path) || mdPaths.includes(path)) ? content : '')
    }
    const selected = memberOverride
    const members = new Set(
      (selected ?? [...quartoBookRoots(tmp), ...qmdDeckRenderRoots(tmp)]).map(normalizedBookSource),
    )
    if (members.size === 0 && selected == null) {
      // Bookless single-document project: the declared main file is the
      // only document, when it is one of this revision's files. Only when
      // neither an override nor the selector spoke — an empty selection is
      // a decision, not a missing declaration. Uncaught like the
      // admission's own format read: unreadable metadata fails loudly
      // rather than silently admitting nothing.
      const record = await readProject(project)
      const main = record?.mainFile
      if (main && main.toLowerCase().endsWith('.qmd') && pathSet.has(normalizedBookSource(main))) {
        members.add(normalizedBookSource(main))
      }
    }
    if (members.size === 0) return []
    // Each member's searchable text is its transitive markdown closure,
    // not its own bytes alone: an asset an include references implicates
    // the including chapter exactly as a direct reference does. The
    // closure walks the touch-tree's real markdown bytes.
    //
    // A member whose text cannot be computed is admitted anyway, with empty
    // search text and a force-admit below. Admission selects which documents
    // to build; it never validates whether they can build — that is the
    // build's to error, with a log and a record, rather than this loop's to
    // refuse with neither. The failure is said out loud here, naming member
    // and dependency, so the substitution is visible where it happens.
    const memberTexts = new Map()
    const unrouted = new Set()
    for (const member of members) {
      try {
        let closure = null
        try {
          closure = scanMarkdownDependencyClosure(member, tmp, { includeNavigationLinks: false })
        } catch (error) {
          throw new Error(`[qmd] cannot scan dependencies of ${member}: ${error?.message || error}`)
        }
        // Missing markdown the walk could not enter leaves this member's
        // search text provably incomplete. Missing assets carry no references
        // and change nothing about the search; the render judges them, as
        // the seed path always has.
        const missingDocs = (closure.missing || []).filter(entry => /\.(md|markdown|qmd)$/i.test(entry?.path || ''))
        if (missingDocs.length > 0) {
          const first = missingDocs[0]
          throw new Error(`[qmd] ${member} includes ${first.path} which is absent from the revision${missingDocs.length > 1 ? ` (${missingDocs.length} missing)` : ''}`)
        }
        const texts = []
        for (const rel of closure.markdown || []) {
          if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
            throw new Error(`[qmd] dependency ${JSON.stringify(rel)} of ${member} escapes the revision tree`)
          }
          try {
            texts.push(readFileSync(join(tmp, rel), 'utf8'))
          } catch (error) {
            if (error?.code === 'ENOENT') throw new Error(`[qmd] dependency ${rel} of ${member} is absent from the revision`)
            throw new Error(`[qmd] cannot read dependency ${rel} of ${member}: ${error?.message || error}`)
          }
        }
        memberTexts.set(member, texts.join('\n'))
      } catch (error) {
        // Deliberate recovery, not a swallow: this is the per-document
        // admission rule. A member whose closure cannot be walked used to
        // throw here and refuse the WHOLE revision, so one missing include
        // meant no document built at all and there was no build, no log and
        // no error page to show for it. Admitting it instead costs its
        // routing text — recorded by `unrouted` below, which is what makes
        // routing admit the member rather than drop it — and the failure
        // reaches the operator named rather than as silence.
        console.error(`[build:${project}] ${revision.slice(0, 12)} admits ${member} without routing text: ${error?.message || error}`)
        unrouted.add(member)
        memberTexts.set(member, '')
      }
    }
    // Unrouted members bypass the change search: with empty text no change
    // implicates them, so routing alone would drop them exactly when they
    // are broken. Overbuild converges; underbuild lies.
    const docs = new Set(mapChangedFilesToDocuments(changed, { members, memberTexts }))
    for (const member of unrouted) docs.add(member)
    return [...docs].sort()
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

function mapChangedFilesToDocuments(changed, { members, memberTexts }) {
  const docs = new Set()
  const admitAll = () => members.forEach(member => docs.add(member))
  for (const raw of changed) {
    if (raw == null || raw === '') continue
    const norm = normalizedBookSource(raw)
    if (members.has(norm)) {
      docs.add(norm)
      continue
    }
    const base = basename(norm)
    if (/^_quarto[^/]*\.ya?ml$/i.test(base) || norm.startsWith('_extensions/') || norm.startsWith('_filters/')) {
      admitAll()
      continue
    }
    const stem = base.slice(0, base.length - extname(base).length)
    if (QMD_RENDER_IGNORED_STEMS.has(stem.toLowerCase())) continue
    const needles = [base.toLowerCase(), norm.toLowerCase(), stem.toLowerCase()].filter(Boolean)
    let hits = 0
    for (const [member, text] of memberTexts) {
      const lower = text.toLowerCase()
      if (needles.some(needle => lower.includes(needle))) {
        docs.add(member)
        hits += 1
      }
    }
    // Referenced nowhere the search can see: render everything rather
    // than risk a silent underbuild. Overbuild converges; underbuild lies.
    if (!hits) admitAll()
  }
  return [...docs].sort()
}

function requireExactRebuildRevision(project, revision) {
  if (typeof revision !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision)) {
    throw Object.assign(new Error(`${project}: a full accepted source revision is required`), { status: 400 })
  }
}

/**
 * Run an already-accepted revision again, when its last build ended failed.
 *
 * NOT A REBUILD API. It re-admits every failed or killed row of one
 * revision the queue already holds terminal rows for, through the single
 * transition `admitBuild` already implements under `retryTerminal` — each
 * row is dropped and re-admitted as pending. Nothing here proposes a
 * revision, writes source, or invents a daemon: the identifiers come from
 * the rows being retried, so a re-run lands on the same branch and kind
 * the original did.
 *
 * WHY IT HAS TO EXIST. A build is keyed on the source revision, so once a
 * revision's build has failed there is no way to run it again — re-submitting
 * identical bytes produces an identical revision and the source transaction
 * treats it as a no-op. Measured 2026-09-19 on the one real hand-in on the box:
 * an instructor re-upload returned 200 with every answer id and enqueued
 * nothing. A submission has no daemon binding either, so `rebuildLinkedProject`
 * cannot reach it. That left stored student work permanently unrenderable after
 * the render bug that broke it had been fixed, and the only workaround was
 * editing the student's file.
 *
 * `complete` is deliberately not retried. A succeeded build is not what this is
 * for, and re-running one would make this the general rebuild API it must not
 * become.
 */
export async function rerunFailedRevision(project, expectedRevision) {
  if (expectedRevision !== undefined) requireExactRebuildRevision(project, expectedRevision)
  const lifecycle = await sourceLifecycleStore(project)
  const { sourceRevision } = projectRevisionStatus(lifecycle.listRevisionLifecycles(project))
  if (!sourceRevision) return { ok: false, reason: 'no-accepted-revision' }
  if (expectedRevision !== undefined && sourceRevision !== expectedRevision) {
    return { ok: false, reason: 'accepted-revision-mismatch', revision: sourceRevision, expectedRevision }
  }

  const queue = dispatcher()
  const rows = typeof queue.store.listRevision === 'function'
    ? queue.store.listRevision(project, sourceRevision)
    : (queue.store.get(project, sourceRevision) ? [queue.store.get(project, sourceRevision)] : [])
  const failed = rows.filter(row => ['failed', 'killed'].includes(row.state))
  if (failed.length === 0) {
    const reason = rows.length === 0 ? 'no-build-record'
      : rows.some(row => ['pending', 'running'].includes(row.state)) ? 'not-terminal'
      : rows.every(row => row.state === 'complete') ? 'complete'
      : rows[0].state
    return { ok: false, reason, revision: sourceRevision }
  }
  // A qmd revision admitted before document rows existed retries as bare
  // empty-coordinate rows; re-running one would settle without rendering a
  // chapter. Drop those terminal rows and expand through normal current
  // admission instead, so the retry renders the revision's current
  // documents under its current membership — never an obsolete full-book
  // scope. Document-addressed rows and every other format keep the
  // per-row path below; TeX behavior is unchanged.
  if ((await readProject(project))?.format === 'qmd'
    && rows.length > 0
    && rows.every(row => !(row.document_root || ''))
    && typeof queue.store.removeTerminalRevision === 'function') {
    const donor = failed.find(row => !(row.document_root || ''))
    queue.store.removeTerminalRevision(project, sourceRevision, '')
    const scope = await admitProposal({
      project,
      revision: sourceRevision,
      daemonId: donor.daemon_id,
      branch: donor.branch,
      kind: donor.kind,
    })
    return {
      ok: true,
      state: scope.state,
      previousState: donor.state,
      revision: sourceRevision,
      expanded: true,
      retried: [{ document: '', id: scope.id, state: scope.state, previousState: donor.state }],
      ...(expectedRevision !== undefined ? { submissionId: scope.id } : {}),
    }
  }
  const retried = []
  for (const row of failed) {
    const admitted = await queue.admitBuild(
      project,
      { revision: sourceRevision, document: row.document_root || '', daemonId: row.daemon_id, branch: row.branch, kind: row.kind },
      { retryTerminal: true },
    )
    retried.push({ document: row.document_root || '', id: admitted.id, state: admitted.state, previousState: row.state })
  }
  // The route reads scalar `state`/`previousState`: the scope row's when it
  // retried, else the first retried row's. The full per-document list rides
  // `retried`. Explicit callers pin the primary attempt id.
  const primary = retried.find(entry => entry.document === '') || retried[0]
  return {
    ok: true, state: primary.state, previousState: primary.previousState, revision: sourceRevision, retried,
    ...(expectedRevision !== undefined ? { submissionId: primary.id } : {}),
  }
}

// The retried attempt by its own id, not the scope row: a document-addressed
// retry returns a chapter id while the scope row keeps its own, so comparing
// against the scope row misreads a live chapter attempt as a replacement.
function findRevisionAttempt(store, project, revision, submissionId) {
  const rows = typeof store.listRevision === 'function'
    ? store.listRevision(project, revision)
    : (store.get(project, revision) ? [store.get(project, revision)] : [])
  return { rows, recorded: rows.find(row => row.id === submissionId) || null }
}

export async function acceptedRevisionBuildStatus(project, revision, submissionId) {
  requireExactRebuildRevision(project, revision)
  if (!Number.isSafeInteger(submissionId) || submissionId < 1) {
    throw Object.assign(new Error(`${project}: submissionId must be a positive integer`), { status: 400 })
  }
  const queue = dispatcher()
  const { rows, recorded } = findRevisionAttempt(queue.store, project, revision, submissionId)
  if (!recorded) {
    throw Object.assign(new Error(`${project}: submission ${submissionId} for ${revision} ${rows.length ? 'was replaced' : 'is absent'}`), { status: 409 })
  }
  const terminal = ['complete', 'failed', 'killed'].includes(recorded.state)
  const status = { project, revision, submissionId, state: recorded.state, terminal }
  if (!terminal) return status
  if (recorded.state !== 'complete') {
    return { ...status, ok: false, error: `${project}: submission ${submissionId} for ${revision} ended ${recorded.state}: ${recorded.terminal_reason || 'no reason recorded'}` }
  }
  const lifecycle = await sourceLifecycleStore(project)
  const build = lifecycle.listRevisionLifecycles(project).find(item => item.sourceRevision === revision)?.build
  const recheck = findRevisionAttempt(queue.store, project, revision, submissionId)
  if (!recheck.recorded) {
    throw Object.assign(new Error(`${project}: submission ${submissionId} for ${revision} was replaced while reading its outcome`), { status: 409 })
  }
  if (!build || !(Date.parse(build.updatedAt) >= Date.parse(recorded.created_at))) {
    // A complete attempt is not the revision's verdict while the revision can
    // still produce one: siblings may be rendering, or the aggregate may owe
    // its record. Only an already-failed revision — every row terminal with a
    // failure among them, which the aggregate leaves unrecorded — ends the
    // wait here. Anything else keeps waiting for the revision outcome.
    const revisionFailed = recheck.rows.every(row => ['complete', 'failed', 'killed'].includes(row.state))
      && recheck.rows.some(row => ['failed', 'killed'].includes(row.state))
    if (!revisionFailed) return { ...status, terminal: false }
    return { ...status, ok: false, error: `${project}: submission ${submissionId} for ${revision} completed without a current recorded build outcome` }
  }
  // A fresh `not_required` is intermediate when document rows exist: the
  // source-only publish writes it before transaction cleanup, and the
  // aggregate still owes `built` after that await — freshness alone is not a
  // verdict (8848366). Scope-only revisions keep it as final below.
  if (build.state === 'not_required' && recheck.rows.some(row => (row.document_root || '') !== '')) {
    return { ...status, terminal: false }
  }
  const ok = build.state === 'built' && build.result?.ok !== false
  return {
    ...status, ok, build,
    ...(!ok ? { error: `${project}: submission ${submissionId} for ${revision} ended ${build.state}: ${JSON.stringify(build.result)}` } : {}),
  }
}
export const killBuild = name => dispatcher().killBuild(name)
export const killAllDispatchedBuilds = () => dispatcher().killAllDispatchedBuilds()
export const isBuilding = name => dispatcher().isBuilding(name)
export const isBuildKindPending = (name, kind) => dispatcher().isBuildKindPending(name, kind)

export async function deleteProjectAndBuildSubmissions(name, queue = dispatcher()) {
  await queue.removeProject(name)
  await deleteProject(name)
}

export async function recoverProposalBuilds() {
  const queue = dispatcher()
  try {
    for (const project of await listProjects()) {
      try {
        const git = await (await sourceLifecycleStore(project.name)).gitRepository()
        for (const proposal of await listProposalRefs(git.gitDir)) {
          try {
            // Through the same expansion live proposals take, so a qmd revision
            // admitted before the restart comes back with its chapter rows rather
            // than a lone scope row that would settle without rendering.
            await admitProposal({ project: project.name, ...proposal })
            await reportAdmissionOutcome({ project: project.name, ref: proposal.ref, revision: proposal.revision, error: null })
          } catch (error) {
            // One invalid immutable ref must not skip its siblings: each
            // refusal stays named for the next recovery and reaches the
            // operator through the refusal report.
            await reportAdmissionOutcome({ project: project.name, ref: proposal.ref, revision: proposal.revision, error })
          }
        }
        // The pending-aggregate map is memory and the restart cleared it, but
        // the durable rows survived: any revision whose rows already read
        // complete still needs its final publication, so re-remember every
        // complete row's revision and sweep. The sweep's own checks (wholly
        // complete, head behind) admit only revisions that genuinely need it.
        for (const row of queue.store.list(null, project.name)) {
          if (row.state === 'complete') rememberAggregate(project.name, row.revision, row.id)
        }
        queue.requestAggregate(project.name)
        // Recovery succeeded for this project: clear any standing recovery
        // alarm. Silent when nothing stands; later projects unaffected.
        await reportAdmissionOutcome({ project: project.name, ref: null, revision: null, stage: 'startup-recovery', error: null })
      } catch (error) {
        // Per-project isolation: one project's recovery failure must not skip
        // later projects, and queue.recover() in the outer finally still runs.
        // The failure still reaches the owner through the existing channel —
        // no single revision owns a project-level failure, so the stage does.
        await reportAdmissionOutcome({ project: project.name, ref: null, revision: null, stage: 'startup-recovery', error })
        console.error(`[build-recovery] project ${project.name} recovery failed: ${error?.message || error}`)
      }
    }
  } finally {
    await queue.recover()
  }
}
