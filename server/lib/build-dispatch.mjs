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
import { reasonWithStack } from './child-output.mjs'
import { boundPreviewIntegrationOptions, refreshPreviewFromIntegration } from './preview-integration.mjs'
import { broadcastSignal, putShape, updateShape, emitGlobalEvent, getOrCreateRoom } from './sync-rooms.mjs'
import { parse as parseYaml } from 'yaml'
import { updateProject, getProjectsDir, listProjects, sourceLifecycleStore, projectDir, deleteProject, readProject, STALE_LATEX_LOG_ERROR_PREFIX } from './project-store.mjs'
import { configuredArtifactStoreRoot, listArtifactCacheMisses } from './build-artifacts.mjs'
import { writeSentinel } from './sentinel.mjs'
import { atomicWrite } from '../../shared/atomic-write.mjs'
import { finalizeBuildVersion } from './build-runner.mjs'
import { currentVersion, ensureShadowRepo } from './shadow-repo.mjs'
import { getServerUrl, loadServerConfig } from '../../shared/config.mjs'
import { ForkTransport, createRemoteTransport } from './build-transport.mjs'
import { cloneTree } from './tree-clone.mjs'
import { resolveRevisionLinkTarget } from './revision-tree-materializer.mjs'
import { materializeBuildInstance } from './build-instance.mjs'
import { scanMarkdownDependencyClosure } from '../../shared/markdown-deps.mjs'
import { readBuildInfo } from './build-info.mjs'
import { createBuildQueue } from './build-queue.mjs'
import { BuildQueueStore } from './build-queue-store.mjs'
import { listProposalRefs, proposalSupersededByAcceptedHead } from './git-proposals.mjs'
import { requireSourceOperation } from '../../shared/teaching-guard.mjs'
import { fileURLToPath } from 'node:url'
import { assemblePreviewCopy, copyBuildOutputToPreview, sendPreviewCopy } from './publish-copy.mjs'
import { parseActorTrailers } from '../../shared/revision-actor-trailers.mjs'
import { parseBuildTreeTrailer } from '../../shared/build-tree-trailers.mjs'
import { parseGuardedSourcePinTrailer } from '../../shared/guarded-source-pin-trailers.mjs'
import { markdownColumnFileForSource } from './document-columns.mjs'
import { readLinkedBookRenderMetadata } from './book-render-metadata.mjs'
import { normalizeIsoTimestamp } from './build-timings.mjs'
import { changedTextRegions } from './changed-text-regions.mjs'
import { emitSourceEditEvent } from './source-edit-event.mjs'

// Lazy Markdown columns follow published source even when the same revision
// also renders a compiled document. Reload only the columns named by the diff.
// The room write reaches connected viewers and survives a later reconnect.
async function refreshPublishedMarkdownColumns(name, git, previousHead, sourceRevision) {
  const { changed, deleted } = await git.diffRevisions(previousHead, sourceRevision)
  const sources = new Set([...changed, ...deleted].filter(path => /\.(md|markdown)$/i.test(path)))
  if (!sources.size) return
  const files = new Set([...sources].map(path => markdownColumnFileForSource(path)))
  const room = await getOrCreateRoom(`doc-${name}`)
  const timestamp = Date.now()
  room.storage.transaction(txn => {
    for (const id of txn.keys()) {
      const shape = txn.get(id)
      if (shape.typeName !== 'shape' || shape.type !== 'html-page'
        || shape.meta?.temporaryMarkdownColumn !== true
        || shape.meta.materializedDoc !== name) continue
      const source = shape.meta.materializedProjectPath || shape.meta.sharedDocPath
      if (source ? !sources.has(source) : !files.has(shape.meta.materializedFile)) continue
      const url = shape.props.url
      // A historical URL can retain the same materialized-file metadata.
      // Only the live, project-relative route may follow the new source.
      if (typeof url !== 'string' || !url.startsWith('/docs/')) continue
      let pathname
      try { pathname = decodeURIComponent(new URL(url, 'https://example.invalid').pathname) } catch { continue }
      if (pathname !== `/docs/${name}/${shape.meta.materializedFile}`) continue
      const hashIndex = url.indexOf('#')
      const fragment = hashIndex < 0 ? '' : url.slice(hashIndex)
      const base = hashIndex < 0 ? url : url.slice(0, hashIndex)
      const queryIndex = base.indexOf('?')
      const path = queryIndex < 0 ? base : base.slice(0, queryIndex)
      const query = queryIndex < 0 ? '' : base.slice(queryIndex + 1)
      const params = new URLSearchParams(query)
      params.set('_tldaReload', String(timestamp))
      txn.set(id, { ...shape, props: { ...shape.props, url: `${path}?${params}${fragment}` } })
    }
  })
}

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
 * The `source-edit` event for one accepted source transaction.
 *
 * Emitted from the queue's single accept point (`admitBuild`), which every
 * source route reaches: a browser save through the source room and a checkout
 * edit from a machine daemon both arrive as a proposal ref and are admitted
 * there. `previous` is the head the transaction was checked against, so the
 * regions are what this revision adds to accepted source. The actor is the
 * revision's own `Tlda-Actor` trailer, the same one its build card names; a
 * revision with no recorded actor has nobody to address and emits nothing.
 */
export async function emitAcceptedSourceEdit({ project, revision, previous }, emit = emitGlobalEvent) {
  const git = await (await sourceLifecycleStore(project)).gitRepository()
  const { actor } = await readRevisionActor(git, revision)
  if (!actor) return null
  // With no accepted head every file is new. `diffRevisions(null, …)` is not
  // that: `diff-tree --root` on a commit that has a parent diffs against the
  // parent, and a room's revision is parented on its build-tree commit.
  const changed = previous
    ? (await git.diffRevisions(previous, revision)).changed
    : (await git.readManifest(revision)).map(entry => entry.path)
  const paths = changed.filter(path => /\.(?:tex|md|qmd)$/.test(path))
  if (paths.length === 0) return null
  const [before, after] = await Promise.all([
    previous ? git.readRevisionFiles(previous, paths) : new Map(),
    git.readRevisionFiles(revision, paths),
  ])
  const acceptedChangedFiles = paths.map(path => ({
    path,
    regions: changedTextRegions(before.get(path)?.toString('utf8') ?? '', after.get(path)?.toString('utf8') ?? ''),
  }))
  return emitSourceEditEvent({
    emit, project, editedBy: actor, sourceRevision: revision,
    result: { ok: true, acceptedChangedFiles },
  })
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
import { buildAsQueued, setBuildSubmissionReader } from './project-revision-status.mjs'
import { planLifecycleReconciliation, summarizeReconciliation } from './lifecycle-reconciliation.mjs'
import { reportBuildFailure } from './build-runner.mjs'
import { emitBuildComplete } from './webhooks.mjs'
import { buildFormatOf } from '../../shared/document-roots.mjs'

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

const SINKS = { broadcastSignal, putShape, patchShape, writeSentinel, emitGlobalEvent, emitBuildComplete, updateProject, reportBuildFailure }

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
  readLinkedBookRenderMetadata: { name: 0, revision: 1 },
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
export function isViewedFromViewing(viewingEntries, project) {
  const now = Date.now()
  for (const [, context] of viewingEntries || []) {
    if (isLiveViewingContext(context, now) && context.doc === project) return true
  }
  return false
}

/**
 * What the viewing presence held for `project` when a build's viewed verdict
 * was taken: how many open connections report anything, how many of them name
 * the project, and how long ago the freshest of those reported. The verdict
 * itself (isViewedFromViewing) answers yes or no; this says why, so a build
 * left in background while someone reads its project shows which half failed:
 * no report naming it, a report older than the lease, or a fresh report the
 * verdict ignored.
 */
export function viewingEvidence(viewingEntries, project, now = Date.now()) {
  let connections = 0
  let naming = 0
  let freshestAgeMs = null
  for (const [, context] of viewingEntries || []) {
    connections += 1
    if (context?.doc !== project) continue
    naming += 1
    if (!Number.isFinite(context.updatedAt)) continue
    const age = now - context.updatedAt
    if (freshestAgeMs === null || age < freshestAgeMs) freshestAgeMs = age
  }
  return { connections, naming, freshestAgeMs }
}

export function describeViewingEvidence(project, evidence) {
  if (!evidence) return 'viewing presence unavailable to the scheduler'
  const { connections, naming, freshestAgeMs } = evidence
  if (naming === 0) return `none of ${connections} open viewing connection(s) name ${project}`
  const age = freshestAgeMs === null ? 'with no report time' : `freshest reported ${(freshestAgeMs / 1000).toFixed(1)}s ago`
  return `${naming} of ${connections} open viewing connection(s) name ${project}, ${age} (lease ${VIEWING_PRESENCE_MAX_AGE_MS / 1000}s)`
}

let viewingEntriesProvider = null

// The live viewing contexts, for the evidence above. Same injection shape as
// the viewed provider below; the server owns presence.
export function setBuildViewingEntriesProvider(provider) {
  viewingEntriesProvider = typeof provider === 'function' ? provider : null
}

function evidenceFor(project) {
  if (!viewingEntriesProvider) return null
  try { return viewingEvidence(viewingEntriesProvider(), project) } catch (error) {
    console.error(`[build] viewing evidence for ${project} could not be read: ${error?.message || error}`)
    return null
  }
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
  if (!held || !existsSync(held)) return
  if (existsSync(live)) rmSync(live, { recursive: true, force: true })
  renameSync(held, live)
}

// `output/_assets/<buildId>/` trees are keyed by build identity, not by path:
// a page built earlier keeps the assets it was built with, so the live tree
// accumulates one entry per build. But the staged tree was seeded when its
// build materialized — before the concurrent publishes that landed while it
// rendered — so a wholesale swap deletes every tree newer than the seed.
// Measured 2026-10-06: overlapping qmd builds (143s renders, ~60s cadence)
// wiped each other's pinned CSS and unstyled every page older than the wipe.
//
// The comparison is against what is on disk at swap time, never against what
// the seed carried: the seed being stale IS the bug.
//
// THE LIVE TREES MOVE; THEY ARE NOT COPIED. The swap moves the live output
// aside, renames this build's own new trees into its `_assets`, and renames
// that whole `_assets` into the staged output, replacing the seed's copies of
// the same immutable trees: one rename, whatever is held. Cloning each held
// tree instead cost 4.3 s at Skip's deck's 309 trees, and deleting the old
// output's copies another 0.5 s, on a deck that held 289 in its busiest day.
// TRANSACTION_ASSETS records the move before it happens, so a rollback or a
// crash puts `_assets` back into the old output before restoring it.
//
// ONLY THE TREES THAT CAN STILL BE ASKED FOR, FOR A DAY. This used to carry
// every live entry the staged tree lacked, and the link phase assembles output
// without superseded trees (book-link.mjs), so nothing was ever dropped:
// measured on testing 22-25 October, Skip's deck carried 305 trees, one clone
// each, and its publish grew about 18 ms per tree, 1.4 s at under 50 and 6.8 s
// at 300.
//
// A live tree the new output does not serve is carried for 24 hours, by the
// server's wall clock, from the first publish that found it unserved, so a tab still open on an old build
// can keep lazy-loading from it; ordinary serving reads only `output/`. A tree
// newer than every build the staged tree names is a concurrent publish and is
// always carried. When those 24 hours start is recorded in RETENTION_FILE,
// carried forward by each publish; a tree with no record starts its clock now,
// so a missing or unreadable record drops nothing. And nothing is dropped
// unless both page-infos name a time-keyed build id on every page.
const RETENTION_FILE = '_assets-retention.json'
const SUPERSEDED_RETENTION_MS = 24 * 60 * 60 * 1000
// Build ids are `<Date.now() base36>-<n>`. A name that parses as base36 but
// reads as a time before any build was made (`build-legacy`) is not one.
const EARLIEST_BUILD_ID_MS = Date.parse('2020-01-01T00:00:00Z')
const buildIdTime = id => {
  const match = /^([0-9a-z]+)-[0-9a-z]+$/.exec(id)
  const time = match ? parseInt(match[1], 36) : NaN
  return Number.isFinite(time) && time >= EARLIEST_BUILD_ID_MS ? time : null
}

// Null unless EVERY page names a build id in the time-keyed form: a page with
// no id, or an id whose age cannot be read, means the tree it loads from
// cannot be told apart from a superseded one, so nothing may be dropped.
function pageBuildIds(output) {
  try {
    const pages = JSON.parse(readFileSync(join(output, 'page-info.json'), 'utf8'))
    if (!Array.isArray(pages) || !pages.length) return null
    const ids = pages.map(page => page?.build?.buildId)
    if (!ids.every(id => typeof id === 'string' && buildIdTime(id) !== null)) return null
    return new Set(ids)
  } catch {
    return null
  }
}

// When each tree was first found unserved, from RETENTION_FILE, keeping only
// well-formed entries: version 1, a finite time no earlier than the tree's own
// build and not in the future by the server's clock. A malformed entry is
// absent, so its tree's clock restarts now and it is carried. The record is
// trusted local metadata, written only by this publish transaction, not
// authenticated provenance: a well-formed entry back-dated by more than a day
// does expire its tree. That is acceptable because only the server writes
// `output/`, and the interval is measured on the server's wall clock.
function supersededSince(output, now) {
  let recorded
  try {
    const record = JSON.parse(readFileSync(join(output, RETENTION_FILE), 'utf8'))
    if (record?.version !== 1 || !record.superseded || typeof record.superseded !== 'object' || Array.isArray(record.superseded)) return {}
    recorded = record.superseded
  } catch {
    return {}
  }
  const trusted = {}
  for (const [entry, at] of Object.entries(recorded)) {
    const built = buildIdTime(entry)
    if (built !== null && Number.isFinite(at) && at >= built && at <= now) trusted[entry] = at
  }
  return trusted
}

// Which live trees go with the new output and which are dropped, and the
// retention record for the staged output. Copies nothing: the swap moves them.
function planLiveAssetTrees(liveOutput, stagedOutput, now = Date.now()) {
  if (!existsSync(stagedOutput)) return { carried: 0, drop: [] }
  const liveAssets = join(liveOutput, '_assets')
  if (!existsSync(liveAssets)) {
    // Nothing to carry; a record the staged tree brought from its seed is stale.
    if (existsSync(join(stagedOutput, RETENTION_FILE))) writeFileSync(join(stagedOutput, RETENTION_FILE), `${JSON.stringify({ version: 1, superseded: {} }, null, 2)}\n`)
    return { carried: 0, drop: [] }
  }
  const judged = pageBuildIds(liveOutput) !== null ? pageBuildIds(stagedOutput) : null
  const newestStaged = judged ? Math.max(...[...judged].map(buildIdTime)) : null
  const since = judged ? supersededSince(liveOutput, now) : {}
  const stillCarried = {}
  const drop = []
  let carried = 0
  for (const entry of readdirSync(liveAssets)) {
    const time = buildIdTime(entry)
    // A tree a staged page names is never superseded, whether or not the
    // staged output holds a directory for it.
    if (judged && time !== null && time <= newestStaged && !judged.has(entry)) {
      const unservedSince = Number.isFinite(since[entry]) ? since[entry] : now
      if (now - unservedSince >= SUPERSEDED_RETENTION_MS) {
        drop.push(entry)
        continue
      }
      stillCarried[entry] = unservedSince
    }
    carried += 1
  }
  // Rewritten on every wholesale publish, judged or not: when provenance is
  // incomplete everything is carried and every clock is cleared, so a stale
  // clock cannot survive into the next publish.
  writeFileSync(join(stagedOutput, RETENTION_FILE), `${JSON.stringify({ version: 1, superseded: stillCarried }, null, 2)}\n`)
  return { carried, drop }
}

// Published atomically before anything moves, so it is either absent (nothing
// moved) or complete: recovery knows `_assets` may have left the old output,
// and which of its trees came from the staged output.
const TRANSACTION_ASSETS = 'assets-moved.json'

// Under the lock, before the swap: which of the staged output's trees the
// live `_assets` lacks. Null when there is no live `_assets` to move.
function markLiveAssetsMove(transaction, liveOutput, stagedOutput) {
  const live = join(liveOutput, '_assets')
  if (!existsSync(live)) return null
  const stagedAssets = join(stagedOutput, '_assets')
  const movedIn = existsSync(stagedAssets) ? readdirSync(stagedAssets).filter(entry => !existsSync(join(live, entry))) : []
  atomicWrite(join(transaction, TRANSACTION_ASSETS), JSON.stringify({ version: 1, movedIn }))
  return movedIn
}

// Inside the swap, with the live output already moved aside to `oldOutput`:
// this build's new trees join the old `_assets`, and that whole `_assets`
// replaces the staged one, whose entries are seed copies of the same trees.
function moveLiveAssetsIntoStaged(transaction, oldOutput, stagedOutput, movedIn) {
  const held = join(oldOutput, '_assets')
  if (!existsSync(held)) return
  const stagedAssets = join(stagedOutput, '_assets')
  for (const entry of movedIn) renameSync(join(stagedAssets, entry), join(held, entry))
  if (existsSync(stagedAssets)) renameSync(stagedAssets, join(transaction, 'seed-assets'))
  renameSync(held, stagedAssets)
}

function isRegularFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function pathEntryExists(path) {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

function latexTargetRenderMaps(project) {
  if (!project || buildFormatOf(project) !== 'svg') return []
  const targets = Array.isArray(project.targets) && project.targets.length > 0
    ? project.targets
    : [{
        texBase: basename(project.mainFile || 'main.tex', '.tex'),
        mainFile: project.mainFile || 'main.tex',
      }]
  const out = []
  for (const t of targets) {
    const mainFile = t?.mainFile
    const texBase = t?.texBase || (mainFile ? basename(mainFile, '.tex') : null)
    if (!mainFile || !texBase) continue
    const dir = dirname(mainFile)
    const prefix = (dir && dir !== '.') ? `${dir}/` : ''
    out.push({
      mainFile,
      synctexRel: `${prefix}${texBase}.synctex.gz`,
      bblRel: `${prefix}${texBase}.bbl`,
    })
  }
  return out
}

// A source-only publication (`replacedItems` has `source` without `output`)
// keeps the live render published when changed files were outside the render's
// input closure. For LaTeX (`svg`) projects, each active target's generated
// `.synctex.gz` and `.bbl` mirrors in `source/` belong to that kept render,
// not to git; copy them into the staged source before the rename so the
// directory generation stays coherent and `old.source` stays untouched if a
// rollback restores it. Non-LaTeX projects (decks, books, markdown, pdf)
// return immediately without touching the filesystem.
function carryLiveRenderMapsIntoStagedSource(project, oldSource, stagedSource, trackedInExpectedHead = null) {
  const maps = latexTargetRenderMaps(project)
  if (maps.length === 0) return
  if (!existsSync(oldSource) || !existsSync(stagedSource)) return
  for (const { mainFile, synctexRel, bblRel } of maps) {
    if (!isRegularFile(join(stagedSource, mainFile))) continue
    for (const relPath of [synctexRel, bblRel]) {
      if (trackedInExpectedHead?.has(relPath)) continue
      const src = join(oldSource, relPath)
      const dest = join(stagedSource, relPath)
      if (!isRegularFile(src) || pathEntryExists(dest)) continue
      cpSync(src, dest)
    }
  }
}

// The reverse, for a rollback or a crash before the head moved: wherever the
// moved `_assets` now is, back into the old output, without this build's
// trees. Nothing to do when the move never happened.
function returnLiveAssets(transaction, liveProject) {
  const marker = join(transaction, TRANSACTION_ASSETS)
  const oldOutput = join(transaction, `old-${transactionSlot('output')}`)
  if (!existsSync(marker) || !existsSync(oldOutput)) return
  // The marker is written atomically, so a malformed one is damage, not a
  // half-write. `_assets` still goes back; this build's trees, unknown,
  // stay in it, where they are carried and later dropped like any tree.
  let movedIn = []
  try {
    const parsed = JSON.parse(readFileSync(marker, 'utf8'))
    if (Array.isArray(parsed?.movedIn)) movedIn = parsed.movedIn.filter(entry => typeof entry === 'string' && entry && !entry.includes('/'))
    else console.error(`[publish] ${marker} names no moved trees; returning _assets with every tree it holds`)
  } catch (error) {
    console.error(`[publish] ${marker} is unreadable (${error.message}); returning _assets with every tree it holds`)
  }
  const oldAssets = join(oldOutput, '_assets')
  // Still in the old output when the crash came mid-move; otherwise in the
  // staged slot, or live once the swap renamed the staged output in.
  const moved = existsSync(oldAssets) ? oldAssets
    : [join(transaction, `new-${transactionSlot('output')}`, '_assets'), join(liveProject, 'output', '_assets')].find(path => existsSync(path))
  if (!moved) return
  mkdirSync(join(transaction, 'returned'), { recursive: true })
  for (const entry of movedIn) {
    if (existsSync(join(moved, entry))) renameSync(join(moved, entry), join(transaction, 'returned', entry))
  }
  if (moved !== oldAssets) renameSync(moved, oldAssets)
}

// Called with the transaction directory as a rollback begins. Tests only:
// it is how a test damages the marker or makes the rollback itself fail.
let rollbackFaultForTest = null
export function setPublicationRollbackFaultForTest(fault) { rollbackFaultForTest = fault }

// Publication transactions running now, by directory: every other
// `.build-publish-*` directory in a project is one a failed restore kept.
const publicationsInFlight = new Set()

/** The kept publication transactions of a project, read from its directory. */
export function keptPublicationTransactions(name) {
  const liveProject = projectDir(name)
  let entries
  try { entries = readdirSync(liveProject, { withFileTypes: true }) } catch { return [] }
  return entries
    .filter(entry => entry.isDirectory() && entry.name.startsWith('.build-publish-') && !publicationsInFlight.has(join(liveProject, entry.name)))
    .map(entry => entry.name)
}

// A rollback or recovery that could not finish keeps its transaction, which
// may hold the only copy of the previous output. The kept directory is the
// record: sync health reports it while it is on disk
// (`keptPublicationTransactions`), and its readers are told to ask again.
async function raiseUnrestoredPublication(name, transaction, error) {
  console.error(`[publish:${name}] CRITICAL publication transaction ${transaction} could not be restored (${error?.message || error}); it is kept on disk and may hold the previous output`)
  emitGlobalEvent('sync-changed', { name })
}

// After the publication succeeded: trees unserved for a day leave the live
// output into the transaction, which is removed with it.
function dropSupersededAssets(liveOutput, transaction, drop) {
  if (!drop.length) return 0
  const dropped = join(transaction, 'dropped-assets')
  mkdirSync(dropped, { recursive: true })
  let count = 0
  for (const entry of drop) {
    const tree = join(liveOutput, '_assets', entry)
    if (!existsSync(tree)) continue
    renameSync(tree, join(dropped, entry))
    count += 1
  }
  return count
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
// Formats whose builders never write `output/page-info.json`: LaTeX (`svg`)
// and PDF. Every other adapter writes it at end assembly.
const MARKERLESS_FORMATS = new Set(['svg', 'pdf'])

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
export function publishBuildDiagnostics(name, instanceProject, failureReason = null, options = {}) {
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

  // Replacing this attempt's diagnostics also replaces their absence. Without
  // this, an early failure's build.log is masked by an older latex.log on every
  // subsequent /build/errors read. An acknowledged worker publication keeps
  // its own log when only the outer failure detail arrives later.
  let staleLatexLogError = null
  if (!copied.includes('latex.log') && !options.alreadyPublished) {
    try {
      rmSync(join(liveProject, 'latex.log'), { force: true })
    } catch (error) {
      staleLatexLogError = error
      console.error(`[build] could not remove retained latex.log for ${name}: ${error.message}`)
    }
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
  if (failureReason || staleLatexLogError) {
    try {
      const buildLog = join(liveProject, 'build.log')
      // Write the original reason and cleanup failure together. The latter is
      // also the read-precedence marker while the stale LaTeX log remains;
      // the next publication replaces this build.log and its marker.
      const block = (failureReason ? `[build] ${failureReason}\n` : '')
        + (staleLatexLogError ? `${STALE_LATEX_LOG_ERROR_PREFIX}${staleLatexLogError.message}\n` : '')
      if (copied.includes('build.log')) {
        const separator = readFileSync(buildLog, 'utf8').endsWith('\n') ? '' : '\n'
        appendFileSync(buildLog, `${separator}${block}`)
        wrote = 'build.log'
      } else if (options.alreadyPublished && logEndsWith(buildLog, block)) {
        // This attempt's worker already published this exact diagnostic; the
        // full log stands and there is nothing to add. The acknowledgment —
        // not the text — authorized this branch; identical text from another
        // attempt arrives without it and takes the overwrite below.
      } else if (options.alreadyPublished && existsSync(buildLog)) {
        // The worker published, but failure detail arrived after its write
        // (a later report or persistence failure grew the message). Append
        // the current account without replacing the carried streams.
        const separator = readFileSync(buildLog, 'utf8').endsWith('\n') ? '' : '\n'
        appendFileSync(buildLog, `${separator}${block}`)
        wrote = 'build.log'
      } else {
        writeFileSync(buildLog, block)
        wrote = 'build.log'
      }
    } catch (e) {
      // Never let recording the reason replace the failure being recorded.
      console.error(`[build] could not write failure log for ${name}: ${e?.message || e}`)
    }
  }
  return { copied, wrote, carriedFreeze }
}

function logEndsWith(path, block) {
  try {
    return readFileSync(path, 'utf8').endsWith(block)
  } catch {
    return false
  }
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
  // Publication is serialized per project, so time here may be spent waiting for
  // the lock rather than doing the work. Reported separately, with the outcome,
  // because a total cannot tell those apart.
  const enteredAt = Date.now()
  const enteredClock = process.hrtime.bigint()
  const offsetsMs = {
    entry: 0, lockAcquired: null, initialRevisionChecksEnd: null,
    transactionCloneStart: null, transactionCloneEnd: null, revisionChecksEnd: null,
    assetPlanStart: null, assetPlanEnd: null, swapStart: null,
    assetMovesStart: null, assetMovesEnd: null, swapEnd: null, headAdvanceStart: null, headAdvanced: null,
    admissionRecorded: null, reportsEnd: null, cleanupStart: null, cleanupEnd: null, return: null,
  }
  const versionSteps = []
  const offset = () => Math.round(Number(process.hrtime.bigint() - enteredClock) / 1e3) / 1e3
  const mark = key => { offsetsMs[key] = offset() }
  let acquiredAt = enteredAt
  const outcomeOf = result => {
    if (!result || typeof result !== 'object') return 'returned'
    if (result.published) return 'published'
    if (result.stale) return 'found the revision superseded'
    if (result.refused) return `refused (${result.reason || 'no reason recorded'})`
    return 'returned without publishing'
  }
  const report = outcome => {
    mark('return')
    console.log(`[build-publication-timing] ${JSON.stringify({
      project: name, sourceRevision, acceptSeq, enteredAt: new Date(enteredAt).toISOString(),
      offsetsMs, versionSteps, outcome,
    })}`)
    const now = Date.now()
    console.log(
      `[publish:${name}] ${sourceRevision.slice(0, 9)}: waited ${acquiredAt - enteredAt}ms for the`
      + ` publication lock, then ${outcome} after ${now - acquiredAt}ms (${now - enteredAt}ms total)`,
    )
  }
  try {
    const result = await serializedPublication(name, async () => {
    acquiredAt = Date.now()
    mark('lockAcquired')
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

    mark('initialRevisionChecksEnd')
    const liveProject = projectDir(name)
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
    // nothing behind. Once staging starts, its transaction is tracked and
    // cleaned up even when a copy fails before the publication marker exists.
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
    //
    // The marker is owed only by a project whose CURRENT format writes it. A
    // project that changed from Markdown to LaTeX still has the Markdown-era
    // marker live, and its complete LaTeX build will never write one, so the
    // comparison would refuse every build of it forever.
    if (replacedItems.includes('source')
      && staging.includes('output')
      && !MARKERLESS_FORMATS.has(buildFormatOf(await readProject(name)))
      && existsSync(join(liveProject, 'output', 'page-info.json'))
      && !existsSync(join(instanceProject, 'output', 'page-info.json'))) {
      const reason = 'the staged output has no page-info.json, so this render never reached end assembly; refusing to swap it over a live tree that has one'
      await recordNotPublished('build_failed', { refused: true, reason, stage: 'before-swap' })
      return { published: false, refused: true, reason, sourceRevision }
    }
    // An old worker has no request, and remains compatible during rollout.
    // New requests name the same project/revision as this publication; the
    // instance path is derived here rather than trusted from another machine.
    for (const request of reports.filter(report => report.method === 'finalizeBuildVersion')) {
      const [requestedName, details] = request.args || []
      if (requestedName !== name || details?.sourceRevision !== sourceRevision
        || (Number.isInteger(details?.acceptSeq) ? details.acceptSeq : 0) !== (Number.isInteger(acceptSeq) ? acceptSeq : 0)) {
        throw new Error(`Version finalization does not belong to ${name} source revision ${sourceRevision}`)
      }
    }
    const transaction = join(liveProject, `.build-publish-${randomUUID()}`)
    mkdirSync(transaction, { recursive: true })
    const old = {}
    let keepTransaction = false
    publicationsInFlight.add(transaction)
    try {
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
    mark('transactionCloneStart')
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
    mark('transactionCloneEnd')
    if (methods.length && methods.every(method => method === 'clone')) {
      console.log(`[build:${name}] publish staged ${methods.length} items by clone`)
    }
    writeFileSync(join(transaction, 'publication.json'), JSON.stringify({
      version: 1, project: name, expectedHead, sourceRevision,
    }))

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
      // A wholesale `output` swap replaces the live tree with one seeded when
      // this build materialized — before the concurrent publishes that landed
      // while it rendered. Their `_assets` trees move into the new output in
      // the swap below, judged here against the live tree as it stands under
      // this lock. Per-file applies never remove, so they need nothing.
      mark('revisionChecksEnd')
      const wholesaleOutput = staging.includes('output') && !scopedApply.has('output')
      mark('assetPlanStart')
      const assetPlan = wholesaleOutput
        ? planLiveAssetTrees(join(liveProject, 'output'), join(transaction, `new-${transactionSlot('output')}`))
        : { carried: 0, drop: [] }
      const movedIn = wholesaleOutput
        ? markLiveAssetsMove(transaction, join(liveProject, 'output'), join(transaction, `new-${transactionSlot('output')}`))
        : null
      mark('assetPlanEnd')
      // Per-file items land here: the staleness check passed, and this try
      // is the one whose catch rolls the apply back. A stale return above
      // writes nothing, so refused bytes never go live.
      mark('swapStart')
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
      const carrySourceMaps = replacedItems.includes('source')
        && !replacedItems.includes('output')
        && !scopedApply.has('source')
      const carryProject = carrySourceMaps ? await readProject(name) : null
      let trackedInExpectedHead = null
      if (carryProject && buildFormatOf(carryProject) === 'svg' && expectedHead) {
        const priorRev = await lifecycle.readRevision(expectedHead)
        if (priorRev?.manifest) trackedInExpectedHead = new Set(priorRev.manifest)
      }
      for (const item of replacedItems) {
        // Per-file items already landed above; the swap loop only moves
        // aside and renames the slotted (wholesale) ones.
        if (scopedApply.has(item)) continue
        old[item] = moveAside(join(liveProject, item), transaction, item)
        const staged = join(transaction, `new-${transactionSlot(item)}`)
        if (item === 'output' && movedIn && existsSync(staged)) {
          mark('assetMovesStart')
          moveLiveAssetsIntoStaged(transaction, old[item], staged, movedIn)
          mark('assetMovesEnd')
        }
        if (item === 'source' && carryProject && buildFormatOf(carryProject) === 'svg' && old.source && existsSync(staged)) {
          carryLiveRenderMapsIntoStagedSource(carryProject, old.source, staged, trackedInExpectedHead)
        }
        if (existsSync(staged)) {
          // A pathed item (`.quarto/xref`) needs its parent to exist in the live
          // project: the whole point is that `.quarto` did NOT survive.
          mkdirSync(dirname(join(liveProject, item)), { recursive: true })
          renameSync(staged, join(liveProject, item))
        }
      }
      mark('swapEnd')
      // Sourceless publishes move the head no further: a chapter is partial
      // by construction, and the revision aggregates to a full source/head
      // publication once every required document row succeeds. Full
      // publishes advance exactly as before.
      if (!incremental) {
        mark('headAdvanceStart')
        await git.advanceHead(name, sourceRevision, expectedHead)
        headMoved = true
        mark('headAdvanced')
      }

      const revisionActor = await readRevisionActor(git, sourceRevision)
      lifecycle.recordRevisionAdmission(name, sourceRevision, acceptSeq, revisionActor)
      mark('admissionRecorded')

      // These reports were produced against this immutable instance. Apply
      // them only after the same revision owns both published artifacts and
      // the shared head. Old source-lifecycle/mirror reports are not a second
      // queue or source authority and are deliberately not replayed.
      let publishedTimings = null
      for (const report of reports) {
        if (['publishBuildInstance', 'recordBuildResult', 'mirrorShadow'].includes(report.method)) continue
        if (report.method === 'finalizeBuildVersion') {
          const details = report.args[1]
          const versionStep = { historyPrepStart: offset(), historyPrepEnd: null, versionerEntry: null, versionerReturn: null, completedAt: null }
          versionSteps.push(versionStep)
          await ensureShadowRepo(name)
          const acceptedHistory = await currentVersion(name)
          if (!acceptedHistory?.hash) throw new Error(`Cannot read accepted history tip for ${name} before recording ${sourceRevision}`)
          versionStep.historyPrepEnd = offset()
          try {
            versionStep.versionerEntry = offset()
            const finalized = await finalizeBuildVersion({
              ...details,
              name,
              revisionActor,
              projDir: instanceProject,
              snapshotSourceDir: join(instanceProject, 'source'),
              expectedHistoryHead: acceptedHistory.hash,
              ctx: { addLog: message => {
                appendFileSync(join(liveProject, 'build.log'), `${message}\n`)
                console.log(`[build:${name}] ${message}`)
              } },
            })
            versionStep.versionerReturn = offset()
            // This timestamp is sampled inside the versioner, before its card
            // tail. Keep the real completion boundary beside the outer spans.
            versionStep.completedAt = finalized?.timings?.completedAt ?? null
            if (finalized?.timings) publishedTimings = finalized.timings
          } catch (error) {
            try {
              lifecycle.recordRevisionPhase(name, sourceRevision, 'version', 'version_failed', { reason: error.message })
            } catch (recordError) {
              console.error(`[build:${name}] Version recording failed (${error.message}); its failure could not be recorded: ${recordError.message}`)
            }
            throw error
          }
          continue
        }
        const sink = reportSinks[report.method]
        if (sink) await sink(...(report.args || []))
      }
      mark('reportsEnd')
      // The replaced set is the record of what this build produced, so it is
      // also the honest answer to which phase to write: no `output` means
      // nothing rendered, which is `not_required` rather than `built`.
      // `projectRevisionStatus` already reads that state; nothing has been able
      // to produce it since the accept path was rewritten. Sourceless
      // publishes write no whole-revision phase at all: the revision
      // aggregates to built once every required document row succeeds.
      if (!incremental) {
        const rendered = replacedItems.includes('output')
        lifecycle.recordRevisionPhase(
          name,
          sourceRevision,
          'build',
          rendered ? 'built' : 'not_required',
          { ok: true, ...(publishedTimings ? { timings: publishedTimings } : {}) },
        )
        try {
          await refreshPublishedMarkdownColumns(name, git, expectedHead, sourceRevision)
        } catch (error) {
          // Source already published. A viewer notification failure cannot
          // honestly turn that successful publication into a build failure.
          console.error(`[publish:${name}] Source ${sourceRevision} published, but live Markdown refresh from ${expectedHead || 'initial source'} failed at ${new Date().toISOString()}: ${error.message}`)
        }
      }
      // Dropped only once nothing can roll the swap back; a crash before this
      // leaves them for the next publish to drop.
      if (wholesaleOutput) {
        const dropped = dropSupersededAssets(join(liveProject, 'output'), transaction, assetPlan.drop)
        if (assetPlan.carried > 0 || dropped > 0) {
          console.log(`[build:${name}] publish kept ${assetPlan.carried} live _assets tree(s) still served, newer than this build or superseded under a day ago, by moving them, and dropped ${dropped} superseded for a day`)
        }
      }
      return {
        published: true,
        sourceRevision,
        previousHead: expectedHead,
        ...(publishedTimings ? { timings: publishedTimings } : {}),
      }
    } catch (error) {
      if (!headMoved) {
        try {
          if (rollbackFaultForTest) await rollbackFaultForTest(transaction)
          returnLiveAssets(transaction, liveProject)
          for (const item of PUBLISH_REPLACED_ITEMS) {
            restoreAside(join(liveProject, item), old[item])
          }
        } catch (restoreError) {
          // The previous output may now exist only in the transaction.
          keepTransaction = true
          await raiseUnrestoredPublication(name, transaction, restoreError)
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
      try {
        mark('cleanupStart')
        if (!keepTransaction) await rm(transaction, { recursive: true, force: true })
      } finally {
        publicationsInFlight.delete(transaction)
        mark('cleanupEnd')
      }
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
    report(outcomeOf(result))
    return result
  } catch (error) {
    report(`threw (${error?.message || error})`)
    throw error
  }
}

export async function recoverBuildPublications() {
  for (const project of await listProjects()) {
    const liveProject = projectDir(project.name)
    for (const entry of readdirSync(liveProject, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('.build-publish-')) continue
      const transaction = join(liveProject, entry.name)
      if (publicationsInFlight.has(transaction)) continue
      const markerPath = join(transaction, 'publication.json')
      try {
        if (!existsSync(markerPath)) {
          // Staging precedes the marker; nothing live moves until it exists.
          // A crash here leaves only disposable new-* copies. An old slot or
          // any unknown entry may hold live bytes whose marker was lost.
          const stagedSlots = new Set(PUBLISH_REPLACED_ITEMS.map(item => `new-${transactionSlot(item)}`))
          const unrecognized = readdirSync(transaction).filter(slot => !stagedSlots.has(slot))
          if (unrecognized.length) throw new Error(`publication marker is absent and the directory holds ${unrecognized.join(', ')}`)
          await rm(transaction, { recursive: true, force: true })
          continue
        }
        const marker = JSON.parse(readFileSync(markerPath, 'utf8'))
        const git = await (await sourceLifecycleStore(project.name)).gitRepository()
        const head = await git.head(project.name)
        if (head !== marker.sourceRevision) {
          returnLiveAssets(transaction, liveProject)
          for (const item of PUBLISH_REPLACED_ITEMS) {
            restoreAside(join(liveProject, item), join(transaction, `old-${transactionSlot(item)}`))
          }
        }
        rmSync(transaction, { recursive: true, force: true })
      } catch (error) {
        // Kept: it may hold the only copy of the previous output.
        await raiseUnrestoredPublication(project.name, transaction, error)
      }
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

// The last not-promoted line per running build, so a tab reporting every few
// seconds logs a build's state once rather than once per report.
const notPromotedLogged = new Map() // build id → evidence key last logged

/**
 * Log every scheduling change, and every background build whose project a
 * viewing connection names but which stayed background. Each line carries the
 * viewing evidence the verdict was taken on. Exported for its test.
 */
export function reportViewingVerdicts({ changes = [], running = [], evidenceFor: evidence = evidenceFor, log = console.log } = {}) {
  for (const change of changes) {
    const why = change.viewed ? '' : `; ${describeViewingEvidence(change.name, evidence(change.name))}`
    log(`[build:${change.name}] ${change.viewed ? 'promoted to viewed' : 'demoted to background'}`
      + ` (${change.previous} → ${change.osPriority})${describePriorityOutcome(change.outcome)}${why}`)
  }
  const live = new Set()
  for (const build of running) {
    live.add(build.id)
    if (build.viewed || !(build.osPriority > 0)) continue
    const found = evidence(build.name)
    if (!found || found.naming === 0) continue
    const fresh = found.freshestAgeMs !== null && found.freshestAgeMs <= VIEWING_PRESENCE_MAX_AGE_MS
    const key = `${found.naming}|${found.connections}|${fresh}`
    if (notPromotedLogged.get(build.id) === key) continue
    notPromotedLogged.set(build.id, key)
    log(`[build:${build.name}] ${build.sourceRevision}: not promoted, stays background (${build.osPriority}); ${describeViewingEvidence(build.name, found)}`)
  }
  for (const id of notPromotedLogged.keys()) if (!live.has(id)) notPromotedLogged.delete(id)
}

// Publication has already installed the HTML before this work is scheduled.
// Refresh reads the current published inputs when it runs; replacing a pending
// entry therefore skips intermediate revisions without pinning stale bytes.
// The integration's own lock still serializes this with its other triggers.
export function createPreviewRefreshScheduler(refresh, logError = console.error) {
  const pending = new Map()
  let running = false
  return (name, revision) => {
    pending.set(name, revision)
    if (running) return
    running = true
    setImmediate(async () => {
      try {
        while (pending.size) {
          const [project, sourceRevision] = pending.entries().next().value
          pending.delete(project)
          try {
            await refresh(project, sourceRevision)
          } catch (error) {
            logError(`[preview-integration] ${project}@${sourceRevision}: refresh failed, build stands: ${error?.message || error}`)
          }
        }
      } finally {
        running = false
      }
    })
  }
}

export function createDispatcherWithOptions(transport, options = {}) {
  const sinks = { ...SINKS, ...(options.sinks || {}) }
  const schedulePreviewRefresh = createPreviewRefreshScheduler(options.refreshPreview || (async name => {
    const outcome = await refreshPreviewFromIntegration(name, {
      distDir: fileURLToPath(new URL('../../dist', import.meta.url)),
      ...(options.previewIntegration || {}),
    })
    if (!outcome?.triggered) console.log(`[preview-integration] ${name}: ${outcome?.reason || 'no refresh'}`)
  }))
  // What the queue display names as the build's executor: forked workers are
  // local, remote ones carry the executor's short host. The revision is the
  // server's own — the transport refuses a remote build whose executor
  // reports anything else, so by the time a unit runs the two agree.
  const executorInfo = options.executorInfo || { label: 'local', revision: null }
  // A structured queue event, fanned out to whoever is watching the
  // document under its OWN signal key. `signal:build-progress` stays the raw
  // line stream; queue and ToC consumers refresh on state changes here.
  // Signal failures propagate so the build cannot report a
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
    start: (job, handlers) => withScopeHeads(job)
      .then(headed => withBuildTree(headed))
      .then(prepared => transport.start(prepared, handlers)),
  }
  /**
   * The commit a build must be assembled from, when its revision names one.
   *
   * READ HERE RATHER THAN STORED. The revision commit is immutable and the trailer is part of
   * it, so reading it when the job is built is deterministic and needs no queue column, no
   * journal field and no admission change — `liveRoots` is stored because it is a snapshot
   * taken at admission that a later read could not reproduce, and this is the opposite: a
   * fact the revision carries forever.
   *
   * ITS OWN STAGE, not folded into `withScopeHeads`, because that function swallows its own
   * failure on purpose — a head lookup falls back to a worker-side read that works. A missing
   * build tree has no fallback: assembling the closure instead would render a different
   * artifact than the submission describes, so this failure must reach the queue's failure
   * path. Two policies must not share one catch, which is a lesson from today.
   */
  async function withBuildTree(job) {
    const lifecycle = await sourceLifecycleStore(job.name)
    const git = await lifecycle.gitRepository()
    const meta = await git.readCommitMeta(job.sourceRevision)
    const buildTree = parseBuildTreeTrailer(meta?.message)
    const sourceSubmittedAt = normalizeIsoTimestamp(meta?.date)
    // A revision with no trailer is passed through unchanged and the assembler refuses it by
    // name. Nothing is decided here: this stage reads what the revision says and does not
    // substitute a tree for one that says nothing.
    return {
      ...job,
      ...(buildTree ? { buildTree } : {}),
      ...(sourceSubmittedAt ? { sourceSubmittedAt } : {}),
    }
  }
  async function withScopeHeads(job) {
    try {
      const lifecycle = await sourceLifecycleStore(job.name)
      const { publishedHead, scopeHead, successfulBuildHead } = resolveScopeHeads(
        null,
        // A build that finished without reporting still counts as built here.
        lifecycle.listRevisionLifecycles(job.name).map(row => ({ ...row, build: buildAsQueued(row) })),
        job.sourceRevision,
        job.acceptSeq,
      )
      // THE LIVE-ROOT SNAPSHOT TRAVELS THE SAME WAY, and for the same reason
      // this function exists: the journal is a server-side sidecar that the
      // executor's box never sees, so a worker-side lookup finds no row and
      // reads as "this revision declares nothing live". Measured on the real
      // surface -- a 43-root book refused its own build because the worker
      // looked in a journal it cannot read. `source-lifecycle.mjs` says this in
      // its header and I added the write path without applying it to the read.
      //
      // `null` when the revision records none, which is a real state (an
      // ordinary project) and distinct from `[]` (nothing live).
      const row = lifecycle.listRevisionLifecycles(job.name)
        .find(entry => entry.sourceRevision === job.sourceRevision)
      const liveRoots = Array.isArray(row?.liveRoots) ? row.liveRoots : null
      return { ...job, scopeHeads: { publishedHead, scopeHead, successfulBuildHead }, liveRoots }
    } catch (error) {
      console.error(`[build:${job.name}] scope-head lookup failed, sending job without heads: ${error?.message || error}`)
      return job
    }
  }
  let queue
  queue = createBuildQueue({
    transport: scopedTransport,
    getProjectsDir,
    // Project-level viewing. `isViewedFromViewing` with no document answers
    // "is any live context looking at this project", which is the granularity
    // the queue now orders at — one row per revision, so one lookup per
    // distinct pending project rather than one per document row.
    getIsViewed: options.isViewedForJob || (async project => isViewedProvider?.(project) ?? false),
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
    checkBeforeAdmit: refuseConflictingLiveRoots,
    recordDisposition: (job, state, result) => recordDisposition(job, state, result, sinks),
    onAccepted: accepted => emitAcceptedSourceEdit(accepted, sinks.emitGlobalEvent),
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
          console.log(`[build:${name}] queue ${event?.stage || 'event'}`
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
      if (message.m === 'readLinkedBookRenderMetadata') {
        return readLinkedBookRenderMetadata(...(message.a || []))
      }
      if (message.m === 'recordRevisionPhase') return null
      if (message.m === 'recordBuildResult') {
        const [name, sourceRevision, _acceptSeq, state, result] = message.a || []
        // Chapter-path successes write no whole-revision phase: the per-row
        // truth already settled in the queue, and the revision aggregates
        // to built once every required document row succeeds. Failures
        // always record — a failed document blocks its revision — and
        // legacy whole-project results record exactly as before.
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
        // Two triggers, and which one fires is decided by TLDA_PREVIEW_INTEGRATION.
        //
        // `refreshPreviewCopy` is keyed on a whole-book build: it returns early
        // unless the project being built IS `TLDA_PREVIEW_PROJECT` (qtm285-book on
        // the iMac role). Under the per-item model — every chapter in its own
        // worktree and project — a whole-book build is not what happens, so that
        // trigger never fires and nothing assembles the course. That is why the
        // only thing that has ever put a page on the site is someone doing it by
        // hand.
        //
        // `refreshPreviewFromIntegration` is keyed on MEMBERSHIP instead: any
        // build of any member of the book spec re-stitches the whole course and
        // delivers it. It is this module's own documented replacement for
        // `refreshPreviewCopy` (see server/lib/preview-integration.mjs's header).
        //
        // Inert until the flag is set: `previewEnv()` returns `enabled: false`
        // without `TLDA_PREVIEW_INTEGRATION=1`, so landing this changes no
        // behaviour anywhere until a deployment opts in. Non-fatal for the same
        // reason the old trigger was: a failed refresh must not turn a build that
        // published into one that failed.
        if (process.env.TLDA_PREVIEW_INTEGRATION === '1') {
          schedulePreviewRefresh(name, job.sourceRevision)
        } else {
          await refreshPreviewCopy(name)
        }
        return result
      }
      const sink = sinks[message.m]
      if (!sink) throw new Error(`unknown build worker RPC: ${message.m}`)
      return sink(...(message.a || []))
    },
  }, options)
  // Every status this server reports reads a pending build through this queue.
  setBuildSubmissionReader(id => queue.store.submission(id))
  return queue
}

export function createDispatcher(transport) {
  return createDispatcherWithOptions(transport)
}

let headNotifier = null
let activeDispatcher = null
export const buildWorkState = () => activeDispatcher?.workState() || null
let admissionOutcomeNotifier = null

/**
 * Whether this revision's build is waiting for an execution slot and none of its
 * rows has started. The queue's own rows are the authority: they are reset to
 * pending by a restart on their own, and nothing has to be written, or can fail
 * to be written, for the answer to stay true. A project with no dispatcher yet
 * has nothing queued.
 */
export function isRevisionQueued(project, revision, queue = activeDispatcher) {
  if (!queue || !project || !revision) return false
  const { pending = [], running = [] } = queue.inspect()
  const mine = job => job.name === project && job.sourceRevision === revision
  return pending.some(mine) && !running.some(mine)
}

/**
 * When a revision of this project was accepted: its queue submission's
 * creation, the row whose id is the revision's `acceptSeq`. Null when this
 * queue does not hold the revision.
 */
export function revisionAcceptedAt(project, revision, queue = activeDispatcher) {
  if (!queue?.store || !project || !revision) return null
  return normalizeIsoTimestamp(queue.store.get(project, revision)?.created_at) ?? null
}

/**
 * This project's build that is running now, with when its save was accepted,
 * or null. Another project's build holding the slots is not this project's.
 */
export function runningBuildOf(project, queue = activeDispatcher) {
  return runningBuildsOf(project, queue).at(-1) ?? null
}

/**
 * Every build of this project running now, oldest save first, each with when
 * its save was accepted. Two saves of one project can build at once, one per
 * execution slot.
 */
export function runningBuildsOf(project, queue = activeDispatcher) {
  if (!queue || !project) return []
  const { running = [] } = queue.inspect()
  return running
    .filter(candidate => candidate.name === project)
    .sort((a, b) => (a.acceptSeq ?? 0) - (b.acceptSeq ?? 0))
    .map(job => ({ sourceRevision: job.sourceRevision, acceptSeq: job.acceptSeq, acceptedAt: job.queuedAt ?? null }))
}

/**
 * The project's most recent saves whose builds finished, newest first, each
 * with when it was accepted and the recorded version that shows it. One entry
 * per save, not per recorded version: a save whose render was unchanged, or
 * that rendered nothing (`not_required`), is shown by the version already
 * recorded and still gets its own entry. A save with no accept time in this
 * queue is left out rather than given another time.
 * @param {string} project
 * @param {Array<any>} lifecycles the project's lifecycle rows, as listRevisionLifecycles returns them
 */
export function builtSavesOf(project, lifecycles, { limit = 5, queue = activeDispatcher } = {}) {
  if (!queue?.store || !project || !Array.isArray(lifecycles)) return []
  const ascending = [...lifecycles].sort((a, b) => (a.acceptSeq ?? 0) - (b.acceptSeq ?? 0))
  const finished = []
  let shown = null
  for (const row of ascending) {
    const versioned = row?.version?.state === 'versioned' ? row.version.result?.shadowVersion : null
    if (versioned) shown = versioned
    if (versioned || (row?.build?.state === 'not_required' && shown)) finished.push({ row, shadowVersion: shown })
  }
  const saves = []
  for (let i = finished.length - 1; i >= 0 && saves.length < limit; i -= 1) {
    const { row, shadowVersion } = finished[i]
    const acceptedAt = revisionAcceptedAt(project, row.sourceRevision, queue)
    if (acceptedAt) saves.push({ sourceRevision: row.sourceRevision, acceptSeq: row.acceptSeq ?? null, acceptedAt, shadowVersion })
  }
  return saves
}

/** The build queue's database, for a project rename's row rewrite (S4). */
export function buildQueueDatabase(queue = dispatcher()) {
  return queue.store.db
}

/** Run an operation that no revision admission can interleave with. */
export function withBuildAdmissionsHeld(operation, queue = dispatcher()) {
  return queue.serializeAdmissions(operation)
}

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
    reportViewingVerdicts({ changes, running: activeDispatcher.runningPriorities?.() || [] })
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
    previewIntegration: boundPreviewIntegrationOptions(),
  })
  return activeDispatcher
}

function dispatcher() { return activeDispatcher || initBuildDispatcher() }

/**
 * Refuse a proposal whose live-root snapshot conflicts with the one the
 * revision already holds — before the queue writes anything.
 *
 * Position is the whole point. A conflict caught after the row exists leaves
 * work a later drain or a restart's `recover()` can find, and the obligation is
 * that a conflicting proposal never becomes runnable at all. Checked here, the
 * queue is untouched: the previously accepted revision keeps its row and its
 * terminal state, and nothing was removed to make room for a refusal.
 *
 * An identical set is not a conflict. The daemon re-proposes standing refs, so
 * the same snapshot arrives repeatedly and must be idempotent.
 */
/**
 * THE SENDER: the branch's own live-root declaration, read from the revision.
 *
 * Not a wire change, and not the project record. Both admission routes derive
 * the proposal entirely from its ref name, so there is no field to carry a path
 * list; and a field on the project record is GLOBAL ACROSS BRANCHES, which
 * cannot express Skip's model at all -- *"Git owns relationships between
 * roots"*, branch per chapter, one root live on each. My first attempt put it
 * there and reintroduced the mutable-current-state hazard the revision snapshot
 * exists to remove; sane-book-consultant stopped it.
 *
 * So the declaration is `tlda.liveRoots` in the project's `_quarto.yml`, read
 * AT THE REVISION. That makes it per-branch and revision-bound by
 * construction: the bytes are part of the commit, so there is no current state
 * to drift, no second home to keep in step, and a branch that declares a
 * different live root says so in its own tree.
 *
 * NOT `.tlda-daemon.yaml`, which was my first choice and is validated by a
 * CLOSED allow-list -- measured, not assumed: a top-level `liveRoots` there is
 * rejected with *"project daemon override supports only regions, profiles,
 * grants, models, default, agentConfigDir"*, so committing it would break every
 * mint for the project. book-build-advocate-jr found it; my own lane routing
 * card warns about exactly that and I had not checked it.
 *
 * AND NOT A NEW FILE, which is where I was headed. Quarto 1.9.38 accepts an
 * unknown top-level `tlda:` key and renders clean -- measured by rendering a
 * book with one -- so the project's existing config is a valid home and no new
 * surface is needed. The renderer tolerating it is the dependency this takes
 * on, and it is why that was measured rather than reasoned about.
 *
 * ONE BLOB, NOT A MATERIALIZATION. `readRevisionFile` is a single
 * `git cat-file blob`. The admission path this replaces materialized all 747
 * files of the revision and walked every include graph, which is the fan-out
 * that made one edit 55 rows and timed out 81 times in a day. This must not
 * reintroduce a cost of that kind, and a single blob read is the cheapest thing
 * that can answer the question.
 *
 * And it keeps the capability with Skip rather than with an agent: he edits a
 * committed file in the repo he is already working in, and the next proposal
 * carries it. No command, no API call, no agent in the path.
 */
export async function liveRootsDeclaredAt(project, revision) {
  if (!revision) return null
  let text
  try {
    const git = await (await sourceLifecycleStore(project)).gitRepository()
    // FOUR CANDIDATES, because `_quarto.yml` is a git symlink in this course:
    // mode 120000, whose blob bytes are the TARGET PATH `_quarto_book.yml`. A
    // reader that takes the first name parses that pointer string, finds no
    // `tlda.liveRoots`, and concludes the revision declares nothing -- which
    // would have made every real book build refuse for want of a declaration
    // that is one file over. agent-icck measured the same defect in the Part
    // stamp (`305067f9c`); this is the same rule as
    // `qmd-doc-closure.findBookConfig`.
    const names = ['_quarto.yml', '_quarto.yaml', '_quarto_book.yml', '_quarto_book.yaml']
    // Missing candidates and symlink pointer blobs are ordinary here. Read
    // them in one Git batch instead of paying for a subprocess per candidate.
    const candidates = await git.readRevisionFiles(revision, names)
    for (const name of names) {
      const bytes = candidates.get(name)
      if (!bytes) continue
      const candidate = bytes.toString('utf8')
      let parsed
      try {
        parsed = parseYaml(candidate)
      } catch (error) {
        throw new Error(`${project}: ${name} at ${revision} is not readable as YAML: ${error?.message || error}`)
      }
      // A pointer string is not a config. An object that declares a project or a
      // book is, and the first such wins.
      if (parsed?.project || parsed?.book) { text = candidate; break }
    }
    if (text === undefined) return null
  } catch (error) {
    // Reported, not defaulted. Being unable to read the declaration is not the
    // same as there being none, and treating it as none would compile nothing
    // and report success -- the shape of the old aggregate failure.
    throw new Error(
      `${project}: could not read _quarto.yml at ${revision} to find the live-root declaration:`
      + ` ${error?.message || error}`,
    )
  }
  const declared = parseYaml(text)?.tlda?.liveRoots
  // ABSENT AND EMPTY ARE DIFFERENT. Absent means this project does not use live
  // roots, nothing is recorded, and every format that builds one root keeps its
  // existing path untouched. An empty list is a branch with nothing live --
  // real in Skip's model, compiles nothing, still links.
  if (declared === undefined || declared === null) return null
  if (!Array.isArray(declared) || declared.some(root => typeof root !== 'string' || !root.trim())) {
    throw new Error(
      `${project}: tlda.liveRoots in _quarto.yml at ${revision} is not a list of paths`
      + ` (${JSON.stringify(declared)}). Refusing rather than reading it as "no roots are live".`,
    )
  }
  return declared.map(root => String(root).replace(/\\/g, '/').replace(/^\.?\/+/, ''))
}

async function refuseConflictingLiveRoots(project, { revision, liveRoots }) {
  if (!Array.isArray(liveRoots) || !revision) return
  const lifecycle = await sourceLifecycleStore(project)
  const held = lifecycle.listRevisionLifecycles(project).find(item => item.sourceRevision === revision)
  if (!Array.isArray(held?.liveRoots)) return
  const normalize = roots => [...new Set(roots.map(root => String(root).replace(/\\/g, '/').replace(/^\.?\/+/, '')))].sort()
  const heldSet = normalize(held.liveRoots)
  const incoming = normalize(liveRoots)
  if (heldSet.join('\n') === incoming.join('\n')) return
  throw new Error(
    `[build:${project}] ${String(revision).slice(0, 12)} is not admitted: it already records live roots`
    + ` [${heldSet.join(', ')}] and this proposal declares [${incoming.join(', ')}]. A revision keeps the`
    + ' declaration it was formed against. Nothing was admitted, queued, compiled or removed, and the'
    + ' accepted state is unchanged. Push the roots you want, which gives them a revision of their own.',
  )
}

async function recordAdmission(job, { liveRoots = null } = {}) {
  const lifecycle = await sourceLifecycleStore(job.name)
  const row = lifecycle.recordRevisionAdmission(job.name, job.sourceRevision, job.acceptSeq)
  // The live-root snapshot lands in the same serialized step as the admission
  // it belongs to, so no drain can start a worker that reads a revision whose
  // declaration has not arrived. Throws on a conflicting set; the caller turns
  // that into a refused admission and stops the row.
  if (Array.isArray(liveRoots)) lifecycle.recordRevisionLiveRoots(job.name, job.sourceRevision, liveRoots)
  return row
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
async function recordDisposition(job, state, result = null, sinks = SINKS) {
  if (state === 'killed' && result?.reason === 'cancelled') {
    const lifecycle = await sourceLifecycleStore(job.name)
    const actor = await readRevisionActor(await lifecycle.gitRepository(), job.sourceRevision)
    sinks.emitGlobalEvent('build-card', {
      name: job.name,
      buildCancelled: true,
      sourceRevision: job.sourceRevision,
      acceptSeq: job.acceptSeq,
      summary: `Submission ${job.acceptSeq}, revision ${job.sourceRevision}, was cancelled.`,
      editedBy: actor.actor,
    })
  }
  // A settled build that is not a failure records nothing here. Whether a
  // revision is still building, and how a replaced, cancelled or silently
  // completed build ended, is read from its queue row when the status is
  // computed (projectRevisionStatus). Four records written here existed only to
  // keep such a row from reading `building` forever, each added after a
  // different terminal path had left one stuck.
  if (state !== 'failed') return
  const reason = result?.error || result?.reason || 'build worker exited without recording a reason'
  const diagnostic = reasonWithStack(reason, result?.errorStack)
  // The admission is written first because `recordRevisionPhase` refuses a
  // revision it has never seen; admission normally already exists from the
  // admit path, so this is a no-op that covers only the ordering gap.
  if (job.sourceRevision) {
    try {
      const lifecycle = await sourceLifecycleStore(job.name)
      lifecycle.recordRevisionAdmission(job.name, job.sourceRevision, job.acceptSeq)
      lifecycle.recordRevisionPhase(job.name, job.sourceRevision, 'build', 'build_failed', { ok: false, error: reason })
    } catch (e) {
      // Best effort, same as the records below: this runs from the queue's
      // settle path, where throwing would abandon the rest of the disposition
      // and take `drain()` with it. The log below still gets written without it.
      console.error(`[build] could not record failed lifecycle phase for ${job.name}: ${e?.message || e}`)
    }
  }
  try {
    await updateProject(job.name, { buildStatus: 'error' })
  } catch (e) {
    // Best effort, and deliberately not fatal: this runs from the queue's
    // settle path, where throwing would abandon the rest of the disposition and
    // take `drain()` with it — so a project whose status could not be written
    // would also stop the next build from starting. The log below is the more
    // important of the two records and is still worth writing without it.
    console.error(`[build] could not record failed disposition for ${job.name}: ${e?.message || e}`)
  }
  // No instance: this path runs after the worker is gone and its instance has
  // been removed, so the reason is the only account that exists. This is the
  // same call the worker makes, doing the same thing with the same writer —
  // with one exception: when this attempt's worker already published (its
  // acknowledgment rides result.diagnostics), the full log it carried out
  // must stand, completed with any failure detail that arrived after its
  // write rather than replaced. Text cannot authorize this — an identical
  // failure with a failed publication looks the same — so only the ack for
  // THIS attempt passes the flag. Missing ack keeps the exact fallback.
  const published = result?.diagnostics?.wrote === 'build.log'
  try {
    publishBuildDiagnostics(job.name, null, diagnostic, published ? { alreadyPublished: true } : {})
  } catch (e) {
    // Never let recording the reason replace the failure being recorded.
    console.error(`[build] could not write failure log for ${job.name}: ${e?.message || e}`)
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
    await reportBuildFailure(job.name, reason, job.sourceRevision, job.acceptSeq, { ignoreStaleLatexLog: Date.now(), alreadyReported: published })
  } catch (e) {
    console.error(`[build] could not record failure sentinel for ${job.name}: ${e?.message || e}`)
  }
}

/**
 * Admit one revision as one build. Every format, no exceptions.
 *
 * Skip's build model, 2026-10-03: the queue is *"literally the same fucking
 * queue"*, a row is a *"full project build"*, and admission does not select
 * documents — *"TLDA builds the root that changed. Nothing else"*, decided by
 * the build, which is the only thing holding the tree it needs to decide.
 *
 * WHAT THIS REPLACES, because the deletion is the point. Admission used to
 * emit one row per implicated document plus a scope row, and decide which
 * documents were implicated by materializing the whole revision into a temp
 * directory — 747 files for the course — and walking every member's include
 * graph. That walk routinely failed and said so, reporting documents as
 * including themselves, and a member whose walk failed was admitted anyway
 * with empty routing text, which made it bypass the change search and be
 * admitted *whatever changed*. One edit became 55 rows. The whole thing ran
 * inside the daemon's RPC window and timed out 81 times in one day.
 *
 * None of that is replaced by a cheaper version of itself. It is gone, and
 * nothing here looks at what changed.
 */
/**
 * Admit one revision as one build. Every format, no exceptions.
 *
 * Skip's build model, 2026-10-03: the queue is *"literally the same fucking
 * queue"*, a row is a *"full project build"*, and admission does not select
 * documents — *"TLDA builds the root that changed. Nothing else"*, decided by
 * the build.
 *
 * WHAT THIS REPLACES. Admission used to emit one row per implicated document
 * plus a scope row, deciding which documents were implicated by materializing
 * the whole revision into a temp directory and walking every member's include
 * graph. The walk failed routinely and said so, reporting documents as
 * including themselves, and a member whose walk failed was admitted anyway with
 * empty routing text — which made it bypass the change search and be admitted
 * whatever changed. One edit became 55 rows, inside the daemon's RPC window,
 * and timed out 81 times in one day. None of it is replaced by a cheaper
 * version of itself.
 *
 * The revision's live-root snapshot rides `submission.liveRoots` into
 * `admitBuild`, which records it through `recordAdmission` inside the same
 * serialized transition as the admission — before any drain can start a worker
 * that would read it. A conflicting snapshot throws from there; this stops that
 * revision's row and refuses, so a conflict cannot end in a quiet build of the
 * superseded declaration.
 */
export async function admitProposal(submission, options = {}) {
  // Read from the revision being proposed, so the snapshot recorded against it
  // is the declaration that revision itself carries.
  if (!Array.isArray(submission.liveRoots)) {
    const declared = await liveRootsDeclaredAt(submission.project, submission.revision)
    if (declared) submission = { ...submission, liveRoots: declared }
  }
  // No catch, and no compensating cancellation. `checkBeforeAdmit` refuses a
  // conflicting snapshot before any row is written, so there is nothing to
  // undo — and the cancellation I had here was actively destructive: a
  // conflict is two proposals of the SAME revision, so stopping "this
  // revision's" build stopped the accepted one. The refusal propagates to the
  // caller, which reports it as a failed admission naming project and revision.
  //
  // If the race past that check ever happens, the lifecycle's atomic refusal
  // throws and the row that exists carries the FIRST snapshot. Building it is
  // correct rather than a defect: the revision keeps the declaration it was
  // formed against, which is what immutability means here.
  return dispatcher().admitBuild(submission.project, submission, options)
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
  // One row per revision, so this is that row or nothing.
  const held = queue.store.get(project, sourceRevision)
  const rows = held ? [held] : []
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
  if (buildFormatOf(await readProject(project)) === 'qmd'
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
      retried: [{ id: scope.id, state: scope.state, previousState: donor.state }],
      ...(expectedRevision !== undefined ? { submissionId: scope.id } : {}),
    }
  }
  const retried = []
  for (const row of failed) {
    const admitted = await queue.admitBuild(
      project,
      { revision: sourceRevision, daemonId: row.daemon_id, branch: row.branch, kind: row.kind },
      { retryTerminal: true },
    )
    retried.push({ id: admitted.id, state: admitted.state, previousState: row.state })
  }
  const primary = retried[0]
  return {
    ok: true, state: primary.state, previousState: primary.previousState, revision: sourceRevision, retried,
    ...(expectedRevision !== undefined ? { submissionId: primary.id } : {}),
  }
}

/**
 * Recompile the roots whose retained compiled output has gone missing.
 *
 * COMPILED OUTPUT IS A CACHE. Removing its bytes has to cause recompilation,
 * not wedge the project — and before this it wedged the project, because every
 * reader of the store raised. The readers now answer "no retained build" for a
 * root whose bytes are gone, which is already the answer that makes
 * `ordinaryRootsToCompile` compile that root. What was still missing is a way
 * to ASK for the repair without editing source: a revision that has already
 * been accepted and built cannot be re-submitted, since identical bytes produce
 * an identical revision and the source transaction treats that as a no-op.
 *
 * NOT A SECOND SCHEDULER, and not a general rebuild API. It re-admits the
 * project's accepted revision through the one transition `admitBuild` already
 * implements under `retryTerminal`, exactly as `rerunFailedRevision` does for a
 * failed one. The only thing it adds is the justification for re-admitting a
 * revision whose build COMPLETED, which `rerunFailedRevision` deliberately
 * refuses: a measured cache miss. No miss, no admission — so this cannot become
 * the "rebuild whenever you like" verb that refusal exists to prevent.
 *
 * WHICH REVISION IT BUILDS, and the distinction matters. It builds the
 * project's ACCEPTED revision — what the server has, what the published head
 * names — never the daemon checkout's branch head, which is what
 * `rebuildLinkedProject` publishes and which would drag unrelated working-tree
 * edits into a cache repair.
 *
 * It does NOT reproduce the lost build. The retained artifact a repair replaces
 * was usually built at an ancestor revision — that is the point of retaining
 * per root: a chapter nobody touched keeps the artifact it got three revisions
 * ago — and `admitBuild` refuses any revision the published head is not an
 * ancestor of, settling it `killed / needs-rebase`. So the recompiled artifact
 * is a NEW build with its own id and its own source revision, and this reports
 * the build it stands in for rather than presenting it as the same one. An
 * exact historical build, asked for by build id, is not repairable here at all.
 *
 * COALESCING IS THE QUEUE'S, not a second mechanism: the store holds one row
 * per `(project, revision)`, and a duplicate admission returns the row that
 * exists. Two concurrent repairs of the same project collapse to one build, and
 * a repair asked for while that revision is already pending or running joins it
 * instead of displacing it.
 */
export async function rebuildMissingArtifacts(project, { branch = 'main', storeRoot = configuredArtifactStoreRoot() } = {}) {
  if (!await readProject(project)) return { ok: false, reason: 'no-project' }
  // Reads and classifies. Corrupt metadata raises out of here rather than being
  // repaired by rendering over it.
  const misses = listArtifactCacheMisses(project, branch, storeRoot || getProjectsDir())
  const described = misses.map(miss => ({
    root: miss.root,
    cause: miss.cause,
    lostBuildId: miss.buildId,
    lostSourceRevision: miss.sourceRevision,
    output: miss.output,
  }))
  if (misses.length === 0) return { ok: true, scheduled: false, reason: 'no-cache-miss', misses: [] }

  const lifecycle = await sourceLifecycleStore(project)
  const { sourceRevision } = projectRevisionStatus(lifecycle.listRevisionLifecycles(project))
  if (!sourceRevision) return { ok: false, reason: 'no-accepted-revision', misses: described }

  // GENUINELY UNAVAILABLE SOURCE STATE is its own answer, distinct from a cache
  // miss: bytes that can be rendered again and bytes that cannot are different
  // problems, and reporting the second as the first would schedule a build that
  // must fail. Asked of the repository rather than assumed from the record.
  const git = await lifecycle.gitRepository()
  const unavailable = []
  for (const entry of described) {
    if (!entry.lostSourceRevision) {
      unavailable.push({ ...entry, reason: 'no source revision is recorded for the lost build' })
      continue
    }
    if (!(await git.readCommitMeta(entry.lostSourceRevision)).date) {
      unavailable.push({ ...entry, reason: `revision ${entry.lostSourceRevision} is not in this project's source history` })
    }
  }

  const queue = dispatcher()
  const held = queue.store.get(project, sourceRevision)
  if (!held) return { ok: false, reason: 'no-build-record', revision: sourceRevision, misses: described, unavailable }
  // Already queued or running for this revision: that build will recompile the
  // missing roots when it reaches the relevance pass, so joining it is the
  // whole of the coalescing requirement. Displacing it would throw away work in
  // flight to schedule the same work again.
  if (['pending', 'running'].includes(held.state)) {
    return {
      ok: true, scheduled: false, reason: 'already-building', joined: held.id,
      state: held.state, revision: sourceRevision, misses: described, unavailable,
    }
  }
  const admitted = await queue.admitBuild(
    project,
    { revision: sourceRevision, daemonId: held.daemon_id, branch: held.branch, kind: held.kind },
    { retryTerminal: true },
  )
  return {
    ok: true,
    scheduled: true,
    revision: sourceRevision,
    submissionId: admitted.id,
    state: admitted.state,
    previousState: held.state,
    // Reported, never folded into the build's identity: these are the builds
    // the recompiled artifacts stand in for, not builds that will be reproduced.
    misses: described,
    unavailable,
  }
}

// The retried attempt by its own id. One row per revision, so a mismatch means
// the attempt was replaced rather than that a sibling document's row was read.
function findRevisionAttempt(store, project, revision, submissionId) {
  const held = store.get(project, revision)
  const rows = held ? [held] : []
  return { rows, recorded: rows.find(row => row.id === submissionId) || null }
}

export async function acceptedRevisionBuildStatus(project, revision, submissionId, queue = dispatcher()) {
  requireExactRebuildRevision(project, revision)
  if (!Number.isSafeInteger(submissionId) || submissionId < 1) {
    throw Object.assign(new Error(`${project}: submissionId must be a positive integer`), { status: 400 })
  }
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
  const row = lifecycle.listRevisionLifecycles(project).find(item => item.sourceRevision === revision)
  // The worker's own record, when it is this attempt's; otherwise the queue's
  // reading of the settled submission. A worker killed between its render and
  // its result message records nothing, and this wait has to end on the queue.
  const stored = row?.build
  const fresh = stored && !['pending', 'leased'].includes(stored.state)
    && Date.parse(stored.updatedAt) >= Date.parse(recorded.created_at)
  const build = fresh ? stored : (buildAsQueued(row)?.settledInQueue ? buildAsQueued(row) : stored)
  const recheck = findRevisionAttempt(queue.store, project, revision, submissionId)
  if (!recheck.recorded) {
    throw Object.assign(new Error(`${project}: submission ${submissionId} for ${revision} was replaced while reading its outcome`), { status: 409 })
  }
  if (!build || !(fresh || build.settledInQueue)) {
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

export async function deleteProjectAndBuildSubmissions(name, queue = dispatcher(), sourceRoomDaemon = null) {
  return serializedPublication(name, async () => {
    await sourceRoomDaemon?.closeProject(name)
    await queue.removeProject(name)
    await deleteProject(name)
  })
}

export async function recoverProposalBuilds() {
  const queue = dispatcher()
  try {
    for (const project of await listProjects()) {
      try {
        const git = await (await sourceLifecycleStore(project.name)).gitRepository()
        for (const proposal of await listProposalRefs(git.gitDir)) {
          // A refused proposal the accepted head has since moved past is not
          // re-admitted, so its refusal is not told again on every start.
          if (await proposalSupersededByAcceptedHead({ gitDir: git.gitDir, project: project.name, revision: proposal.revision,
            queued: Boolean(queue.store.get(project.name, proposal.revision)) })) continue
          try {
            // Already-admitted work keeps its existing recovery semantics.
            // A bare retained ref has no operation provenance: startup must
            // not infer an edit exemption for a new queue admission.
            if (!queue.store.get(project.name, proposal.revision)) await requireSourceOperation('unknown', {}, project.name)
            // Through the same expansion live proposals take, so a qmd revision
            // admitted before the restart comes back with its chapter rows rather
            // than a lone scope row that would settle without rendering.
            await admitProposal({ project: project.name, ...proposal })
            await reportAdmissionOutcome({ project: project.name, ref: proposal.ref, revision: proposal.revision, error: null })
          } catch (error) {
            // A project deleted since the pass listed it is not refused: its
            // whole recovery ends below, unreported.
            if (!await readProject(project.name)) throw error
            // One invalid immutable ref must not skip its siblings: each
            // refusal stays named for the next recovery and reaches the
            // operator through the refusal report.
            await reportAdmissionOutcome({ project: project.name, ref: proposal.ref, revision: proposal.revision, error })
          }
        }
        // Recovery succeeded for this project: clear any standing recovery
        // alarm. Silent when nothing stands; later projects unaffected.
        await reportAdmissionOutcome({ project: project.name, ref: null, revision: null, stage: 'startup-recovery', error: null })
      } catch (error) {
        // The pass lists projects once and then works through them, which
        // takes a while after a start; a project deleted in the meantime has
        // nothing left to recover, and its "not found" is not a failure.
        if (!await readProject(project.name)) {
          console.log(`[build-recovery] project ${project.name} was deleted during recovery; skipped`)
          continue
        }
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

/**
 * Restore the stranded revision lifecycles from their own queue rows.
 *
 * One operator-invoked pass, for one event. It reads every project's journal,
 * plans each restoration against that revision's queue row
 * (`lifecycle-reconciliation.mjs` decides; this writes), and reports what it
 * would do. `apply` is false by default, because the plan is the thing to read
 * before anything is written.
 *
 * NOT A SUBSYSTEM AND NOT A SCHEDULER. It admits nothing, builds nothing,
 * removes no queue row, invents no `version` record and does not touch
 * `acceptSeq`. The only write is `recordRevisionPhase` -- the same writer the
 * live disposition path uses -- moving a revision's build phase from the
 * `pending` a vanished attempt left behind to the state its own queue row
 * already holds. No unattended job may call it: `AGENTS.md` is explicit that a
 * job which waits on a condition and then acts is a deployer whatever it is
 * called, and the same reasoning applies to a pass that rewrites journals.
 *
 * THE BEFORE-STATE IS WRITTEN FIRST. Every revision lifecycle row of every
 * project the run would touch is serialized to `evidenceDir` before the first
 * write, so the operation can be reversed from a recorded file rather than from
 * memory. An `apply` without an `evidenceDir` is refused: the record is not
 * optional, and a repair that cannot be undone is not one this should offer.
 *
 * THE ADMISSION CHAIN IS HELD ONLY TO WRITE, and only one project at a time.
 * `transition` is one global promise chain that serializes everything the queue
 * does, `drain()` included, so whatever holds it stops builds from starting.
 * Writing one project's phases takes it, because an admission must not land
 * between re-reading a revision's phase and recording the one its queue row
 * implies. PLANNING TAKES IT NOT AT ALL: a plan writes nothing, so the worst a
 * stale read can produce is a plan entry that is no longer true, and the write
 * pass re-reads under the hold and skips anything that settled in between. A
 * read that stalls real builds would be an outage that changed nothing, which
 * is the wrong price for a proposal -- and the dry run is the part of this that
 * gets pointed at a machine someone is working on.
 */
export async function reconcileStrandedLifecycles({
  project = null,
  apply = false,
  evidenceDir = null,
  queue = dispatcher(),
} = {}) {
  if (apply && !evidenceDir) {
    throw new Error(
      'reconcileStrandedLifecycles: applying requires evidenceDir, where the before-state of every'
      + ' journal it would touch is written before the first write. Refusing an irreversible run.',
    )
  }
  const names = project ? [project] : (await listProjects()).map(entry => entry.name).sort()
  if (project && !await readProject(project)) return { ok: false, reason: 'project-not-found', project }

  const runningRevisions = () => {
    const { running = [] } = queue.inspect()
    return new Set(running.map(job => `${job.name}\t${job.sourceRevision}`))
  }

  // Pass one: plan everything, writing nothing and TAKING NO HOLD.
  //
  // WHY NOT UNDER THE ADMISSION HOLD, which is where this started. `transition`
  // is one global promise chain: everything the queue does is serialized
  // through it, `drain()` included, so an operation holding it stops builds
  // from starting for as long as it runs. Taking it once per project across
  // every project on the box -- 79 of them when this was written -- would mean
  // a *read* that repeatedly stalls real builds. A read that blocks a build is
  // an outage even though it changed nothing, and the dry run is the part of
  // this that will be pointed at a machine someone is teaching from.
  //
  // Nothing is lost by dropping it. The plan writes nothing, so a stale read
  // here cannot corrupt anything; it can only produce a plan entry that is no
  // longer true. The apply pass below re-reads each revision's phase under the
  // hold and skips any that settled in between, so correctness comes from that
  // re-read rather than from this pass agreeing with the queue at a single
  // instant. A plan is a proposal, not a transaction.
  const plans = []
  for (const name of names) {
    const lifecycle = await sourceLifecycleStore(name)
    const live = runningRevisions()
    const rows = lifecycle.listRevisionLifecycles(name)
    plans.push({
      name,
      rows,
      ...planLifecycleReconciliation(name, rows, {
        queueRowFor: revision => queue.store.get(name, revision),
        isRunning: revision => live.has(`${name}\t${revision}`),
      }),
    })
  }

  const writes = plans.flatMap(plan => plan.writes)
  const skips = plans.flatMap(plan => plan.skips)
  const summary = summarizeReconciliation({ writes, skips })
  if (!apply) return { ok: true, applied: false, summary, writes, skips }

  // The before-state, complete, before the first write.
  const touched = plans.filter(plan => plan.writes.length > 0)
  mkdirSync(evidenceDir, { recursive: true })
  const beforePath = join(evidenceDir, `lifecycle-before-${new Date().toISOString().replaceAll(':', '-')}.json`)
  writeFileSync(beforePath, `${JSON.stringify({
    recordedAt: new Date().toISOString(),
    what: 'every revision lifecycle row of every project this run would write to, read before any write',
    plannedWrites: writes.length,
    projects: Object.fromEntries(touched.map(plan => [plan.name, plan.rows])),
  }, null, 2)}\n`)

  const recorded = []
  const failures = []
  for (const plan of touched) {
    await withBuildAdmissionsHeld(async () => {
      const lifecycle = await sourceLifecycleStore(plan.name)
      for (const write of plan.writes) {
        // Re-read under the hold rather than trusting pass one: between the two
        // passes a real build may have settled this revision honestly, and that
        // record must stand rather than be overwritten by one derived from a row.
        const current = lifecycle.listRevisionLifecycles(plan.name)
          .find(row => row.sourceRevision === write.revision)
        if (!current || !['pending', 'leased'].includes(current.build?.state)) {
          skips.push({ ...write, skipped: 'settled-between-plan-and-write' })
          continue
        }
        try {
          lifecycle.recordRevisionPhase(plan.name, write.revision, 'build', write.to, write.result)
          recorded.push(write)
        } catch (error) {
          // Reported, never swallowed into a success: a run that could not
          // write is a run whose report must say which entry it failed on.
          failures.push({ ...write, error: error?.message || String(error) })
        }
      }
    }, queue)
  }
  return {
    ok: failures.length === 0,
    applied: true,
    beforeStatePath: beforePath,
    summary: { ...summarizeReconciliation({ writes: recorded, skips }), planned: writes.length, failed: failures.length },
    writes: recorded,
    skips,
    failures,
  }
}
