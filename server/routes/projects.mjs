/**
 * Project API routes.
 *
 * Mounted at /api/projects in the unified server.
 *
 * Endpoints:
 *   POST   /                    Create project
 *   GET    /                    List projects
 *   GET    /:name               Project info
 *   DELETE /:name               Remove project
 *   GET    /:name/files         List source files
 *   GET    /:name/source/:file  Read source file content
 *   GET    /:name/markdown-preview  Read-only Markdown outside rendered pages
 *   GET    /:name/build/status  Build status + log
 *   POST   /:name/cache/clear   Delete carried compiler caches (dryRun=1 to list)
 */

import { Router } from 'express'
import { overlaySvgProblem } from '../../shared/overlay-svg.mjs'
import { isLockedSourceCardRetarget } from '../../shared/document-shape-schemas.mjs'
import { describeSilent, firstAnsweringViewer, mostRecentConnection, VIEWER_PING_WAIT_MS } from '../lib/viewer-capture-target.mjs'
import { execFile } from 'child_process'
import { createHash, randomUUID } from 'crypto'
import { access, mkdir, readFile, readdir, rename, rm, stat, unlink, utimes, writeFile } from 'fs/promises'
import { existsSync, readFileSync, readdirSync, mkdirSync, statSync, writeFileSync } from 'fs'
import { join, basename, dirname, resolve, sep, isAbsolute } from 'path'
import { promisify, isDeepStrictEqual } from 'util'
import { configuredReadToken, requireRead, requireOperatorWrite } from '../lib/auth.mjs'
import { requireTeachingOperation, teachingOverrideFromRequest } from '../../shared/teaching-guard.mjs'
import { RESOLVED_UPLOAD_DIR, bareUploadLinks, resolveUploadPath } from './fleet.mjs'
import { roomAccessFor } from '../lib/room-access.mjs'
import {
  createProject, readProject, updateProject, listProjects, addProjectDocumentRoot,
  readProjectMeta,
  listSourceFiles, hashSourceFiles, readSourceFileAsync, readSourceFileBytesAsync, writeSourceFileAsync, deleteSourceFileAsync, readBuildLogAsync, buildLogModifiedAsync, sourceDir as getSourceDir, outputDir as getOutputDir,
  extractBuildErrors, extractPipelineWarningsAsync, getProjectsDir, projectDir as getProjectDir,
  projectPartsRoot, readProjectPartsManifest, writeProjectPartsManifest, referencedSourcePaths,
  projectDocumentRoots,
  listDocumentAssociations,
  isClientOwnedSourcePath, readClientSourceManifest,
  beginProjectSourceTransaction,
  updateClientSourceManifest,
  replaceSourceFilesAsync,
  sourceLifecycleStore,
  checkpointProjectPartWritebackOffloop,
  liveProjectDir,
  serializeProjectStoreOperation,
} from '../lib/project-store.mjs'
import { deriveBookCollections, hasRetainedBookPage } from '../lib/book-collections.mjs'
import { deleteProjectAndBuildSubmissions, serializedPublication, withBuildAdmissionsHeld, rerunFailedRevision, rebuildMissingArtifacts, reconcileStrandedLifecycles, acceptedRevisionBuildStatus, isRevisionQueued, killBuild, revisionAcceptedAt, runningBuildOf, runningBuildsOf, builtSavesOf } from '../lib/build-dispatch.mjs'

// The wire status says `building` for a waiting build and a running one alike, as it
// always has, so nothing that waits on it changes. This says which: true only while
// the revision is queued and none of it has started.
const buildIsQueued = (name, durableStatus) => durableStatus.status === 'building' && isRevisionQueued(name, durableStatus.sourceRevision)
import { importProjectPromotionStream, validatePromotionName, writeProjectPromotionStream } from '../lib/project-promotion.mjs'
import { promotionExportHeaders, requirePromotionExport, validatePromotionSourceOrigin } from '../lib/promotion-source.mjs'
import { frozenClassroomArchiveTemplate } from '../lib/classroom-handout.mjs'
import { compareCourseSurfaces, pageBuildCurrency, resolvePublishedBase } from '../lib/course-surface-marks.mjs'
import { projectRevisionStatus } from '../lib/source-lifecycle.mjs'
import { buildAsQueued } from '../lib/project-revision-status.mjs'
import { normalizeBuildTimings } from '../lib/build-timings.mjs'
import { outlineForRegion, regionFromSpan, regionOffsetsFromSpan, structuralLeaves, displayParts, summandSpans, proseParts } from '../lib/outline/outline.mjs'
import { buildModel, assertRoundTrip, emitModelMarkdown, parseEditedOutline, check as checkOutlineEdit, render as renderOutline, openedEdit, checkOpenedEdit } from '../lib/outline/model.mjs'
import { checkLabelInsert } from '../lib/outline/label-insert.mjs'
import { formatEditableTexOutline, previewTexOutlineEdits, texOutlineEditorData } from '../../shared/tex-outline.mjs'
import { outlineHeadings, parseTexOutline, selectTexOutline } from '../../shared/tex-outline-parser.mjs'
import { addTexOutlineClauses } from '../lib/outline/tex-outline-clauses.mjs'
import { formatTexOutlineFile, readTexOutlineFile, validateTexPath } from '../../shared/tex-outline-file.mjs'
import { findTextNearSourceLine, sourceTextSpanToPdfSpans } from '../lib/synctex-query.mjs'
import { compareHighlightFeedbackBySource, highlightFeedbackFromShape } from '../lib/highlight-feedback.mjs'
import { inventoryPublicationHalves, inventoryRenderedDocuments } from '../lib/publication-inventory.mjs'
import { TASK_DOC_FILENAME, TASK_DOC_PROJECT_ID, STATUS_TASK_DOC_ROW_LIMIT, materializeTaskDocs } from '../lib/task-doc-materializer.mjs'
import { clearCompilerCache } from '../lib/clear-compiler-cache.mjs'
import { isCacheFailure } from '../../shared/cache-failure.mjs'
import { measureProjectInfoSync, measureProjectInfoWait } from '../lib/http-project-info-observation.mjs'
import { NO_SOURCE_LOOKUP_MESSAGE, projectHasSourceLookup } from '../../shared/source-lookup.mjs'
import { resolveSpawnMachine } from '../lib/spawn-routing.mjs'
import { basenameOf, pageOffsetFor, projectTargets, resolveLineAcrossRoots } from '../../shared/root-lookup.mjs'
import { unbuiltSourcePageFile, markdownColumnFileForSource, markdownProjectRootColumn, listProjectPartColumns, pageInfoFromDocumentColumns, listLazyMarkdownColumns, markdownDocumentColumnForOutputFile, declaredLeanColumns } from '../lib/document-columns.mjs'
import { extractQuartoProjectMacros } from '../lib/quarto-macros.mjs'
import { createRecordingRouter, recordingDecidesByRoom as decidesByRoom } from './recordings.mjs'
export { sendRecordingAudio } from './recordings.mjs'
import { materializeRecordingAudioClip } from '../lib/recording-audio-clip.mjs'
import { isManagedSourcePath, normalizeSourceManifest, referencedRootsFromPaths, sourceManifestContext } from '../../shared/source-manifest.mjs'
import historyRoutes from './history.mjs'
import { getRoomRecords, getRecord, putShape, updateShape, deleteShape, onShapeChange, getOrCreateRoom, broadcastSignal, getLastSignal, onSignal, replaceRoomSnapshot, getShapesAt, emitGlobalEvent, onGlobalEvent, UntypedRoomRecordError, LockedSourceCardError } from '../lib/sync-rooms.mjs'
import { getActiveEnvName, getFleetServerUrl, getServerUrl } from '../../shared/config.mjs'
import { FORMATS_WITH_OWN_PAGE_INFO, owningFormat } from '../../shared/document-formats.mjs'
import { gitBlobId } from '../../shared/git-blob-id.mjs'
import { writeSentinel } from '../lib/sentinel.mjs'
import { scanMarkdownDeps } from '../../shared/markdown-deps.mjs'
import { messageNamesPath, readHumanMessagePath, readSharedDocumentThroughOwner } from '../lib/document-association-sources.mjs'
import { readShadowChangelog, readShadowIndexInfo } from '../lib/shadow-changelog.mjs'
import { clearSourceSyncConflicts, clearSourceSyncRefusal, recordSourceSyncConflicts, recordSourceSyncRefusal, sourceConflictOwner } from '../lib/source-sync-conflicts.mjs'
import { classroomPrincipal, requireClassroomDocumentAccess, requireClassroomDocumentReader } from './classroom.mjs'
import { buildFormatOf, defaultTexTarget, firstDeclaredRoot, formatForDocumentPath, normalizeDocumentRoots } from '../../shared/document-roots.mjs'
import { createProjectPartRecord, isSourcePart } from '../../shared/project-parts.mjs'
import { sourcePartOutputFile, sourcePartsIndex } from '../lib/source-parts-index.mjs'
import { CopyLiveRoomError, copyLiveRoomSnapshot } from '../lib/copy-live-room.mjs'
import { CopySubmissionTreeError, copySubmissionTree } from '../lib/copy-submission-tree.mjs'
import { readDocumentSummaries, readProjectDocuments } from '../lib/root-manifests.mjs'

const router = Router()
const execFileAsync = promisify(execFile)

const teachingGate = operation => async (req, res, next) => {
  try { await requireTeachingOperation(operation, { ...teachingOverrideFromRequest(req), target: req.params.name }); next() }
  catch (error) { res.status(error.status || 423).json({ ok: false, error: error.message }) }
}

function execFileWithInput(file, args, input, options) {
  const execution = execFileAsync(file, args, options)
  execution.child.stdin.end(input)
  return execution
}

async function pathExists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function mapWithConcurrency(items, concurrency, mapper, signal) {
  const results = {}
  let nextIndex = 0
  const workerCount = Math.min(concurrency, items.length)
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      signal?.throwIfAborted()
      const item = items[nextIndex++]
      results[item] = await mapper(item)
    }
  }))
  return results
}

// Formats that already write their own page-info.json via their own build
// pipeline (server/lib/format-builders.mjs) — writing a parts-only one would
// clobber it. Everything else (svg, png, ...) has no page-info.json of
// its own, so a project's parts get one. The viewer needs the same fact to
// know whether a page-info.json it fetches is parts or the document's own
// pages, so the set lives in shared/ rather than here.

function sameOrigin(a, b) {
  try {
    return new URL(a).origin === new URL(b).origin
  } catch {
    return a === b
  }
}

async function fetchJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) })
  if (!res.ok) throw new Error(`${url} returned ${res.status}`)
  return res.json()
}

async function fetchFleetPages(fleetServer, path, field, { limit = 200, stopAfterFirst = false } = {}) {
  const rows = []
  let cursor = null
  let nextCursor = null
  let total = 0
  do {
    const url = new URL(path, fleetServer)
    url.searchParams.set('limit', String(limit))
    if (cursor) url.searchParams.set('cursor', cursor)
    const page = await fetchJson(url.toString())
    rows.push(...(Array.isArray(page?.[field]) ? page[field] : []))
    total = Number.isFinite(page?.total) ? page.total : rows.length
    nextCursor = page?.nextCursor || null
    cursor = stopAfterFirst ? null : nextCursor
  } while (cursor)
  return { rows, total, nextCursor }
}

async function taskDocFleetSource(localFleetStore, { boundedTasksLimit = null } = {}) {
  const fleetServer = getFleetServerUrl()
  const storeServer = getServerUrl()
  if (sameOrigin(fleetServer, storeServer)) return localFleetStore

  const taskPage = await fetchFleetPages(fleetServer, '/api/tasks', 'tasks', {
    limit: Number.isFinite(boundedTasksLimit) ? boundedTasksLimit : 200,
    stopAfterFirst: Number.isFinite(boundedTasksLimit),
  })
  const tasks = taskPage.rows
  const taskTotal = taskPage.total
  const nextCursor = taskPage.nextCursor
  return {
    async getAgentsByIds(ids) {
      const agents = []
      for (let i = 0; i < ids.length; i += 200) {
        const url = new URL('/api/agents/lookup', fleetServer)
        url.searchParams.set('ids', ids.slice(i, i + 200).join(','))
        const payload = await fetchJson(url.toString())
        agents.push(...(payload.agents || []))
      }
      return agents
    },
    getActiveTasks() {
      return tasks
    },
    ...(Number.isFinite(boundedTasksLimit)
      ? {
          getActiveTasksPage() {
            return { tasks, nextCursor }
          },
          getActiveTaskCount() {
            return taskTotal
          },
        }
      : {}),
  }
}

// Mount history sub-router.
//
// Carries the classroom gate itself rather than inheriting the one below: this
// mount is declared before `router.use('/:name', …)`, so express reaches it
// first and a request for a submission's history never met that gate. Measured
// on the live course box — `/api/projects/<submission>/history/shadow` answered
// 200 to the shared class read token while the same token was refused the
// document. A history route reads the same student's work through its
// revisions.
router.use('/:name/history', requireRead, requireClassroomDocumentAccess, historyRoutes)

// List all projects
// Each status is read from its project's journal and the build queue when the
// list is asked for (about 50 ms across 225 journals, measured on the iMac
// 2026-11-11). The table that held a copy was wrong for every project on
// testing: 77 rows for 225 projects, 76 of them `unknown`.
export async function listProjectsWithLifecycleStatus() {
  return Promise.all((await listProjects()).map(async project => {
    const durableStatus = projectRevisionStatus((await sourceLifecycleStore(project.name, { existingProject: project }))
      .listRevisionLifecycles(project.name))
    return {
      ...project,
      buildStatus: durableStatus.status,
      buildPhase: durableStatus.phase,
      sourceRevision: durableStatus.sourceRevision,
      acceptSeq: durableStatus.acceptSeq,
    }
  }))
}

/**
 * The listing minus the handed-in work this caller may not open.
 *
 * A name is student information on its own here: a submission project is
 * `submission-<assignment>-<course>:<login>`, so the index publishes who is
 * enrolled and what they turned in even when the document behind it is refused.
 * `router.use('/:name', …)` already gates the documents; this gates the index,
 * and both ask `documentAccess` so there is one rule rather than two.
 *
 * Only the submission half is filtered. A solutions document a student has not
 * unlocked stays listed and 403s on open, which is what it did before.
 */
function readableProjects(req, projects) {
  const mayRead = projectReadFilter(req)
  return projects.filter(project => mayRead(project.name))
}

/**
 * A predicate over project names, from the one classroom rule.
 *
 * `requireClassroomDocumentAccess` answers for a name in the path. Two routes
 * take their names in the request BODY instead, so no path gate can see them,
 * and both return a project's history. This is the same decision for those.
 */
function projectReadFilter(req) {
  const store = req.app?.locals?.classroomStore
  if (!store) return () => true
  const resolvePrincipal = req.app?.locals?.resolveClassroomPrincipal || classroomPrincipal
  const principal = resolvePrincipal(req, store)
  return name => {
    const access = store.documentAccess(name, principal)
    return access.submission ? access.allowed : true
  }
}

// `{ documents }` for a project's response, or `{ documentsError }` naming the
// output that could not be read, so one bad output does not fail a listing.
async function documentSummaryFields(name) {
  try {
    return { documents: await readDocumentSummaries(getOutputDir(name)) }
  } catch (error) {
    return { documentsError: `${name}: its build output's document index or a manifest it names could not be read (${error.message})` }
  }
}

router.get('/', requireRead, async (req, res) => {
  let projects = readableProjects(req, await listProjectsWithLifecycleStatus())
  if (req.query.purpose === 'mint') {
    try {
      const names = await req.app.locals.mintableProjectNames(req.query.user, req.query.machine ? String(req.query.machine) : null)
      projects = projects.filter(project => names.has(project.name))
    } catch (error) {
      return res.status(409).json({ error: error.message, projects: [] })
    }
  }
  const names = new Set(projects.map(project => project.name))
  const parents = req.app.locals.projectPickerParents?.() || {}
  // What each root is, from each project's build output -- asked for, since it
  // reads every listed project's output.
  const withDocuments = String(req.query.include || '').split(',').includes('documents')
  res.json({ projects: await Promise.all(projects.map(async project => {
    const parent = parents[project.name]
    return {
      ...project,
      ...(parent !== undefined ? { pickerParent: names.has(parent) ? parent : null } : {}),
      ...(withDocuments ? await documentSummaryFields(project.name) : {}),
    }
  })) })
})

// Also declared before `router.use('/:name', …)`, so it carries the gate too.
router.post('/:name/document-associations', requireRead, requireClassroomDocumentAccess, async (req, res) => {
  const requested = Array.isArray(req.body?.documents) ? req.body.documents : []
  const documents = []
  for (const document of requested) {
    if (document?.kind !== 'shared') {
      documents.push(document)
      continue
    }
    try {
      const result = await readSharedDocumentThroughOwner({
        fleetStore: req.app.locals.fleetStore,
        sendDaemonEphemeral: req.app.locals.sendDaemonEphemeral,
        document,
      })
      // The similarity index's size bound (its worker cuts the text to its own
      // window). The owner's daemon returns the whole file, because the same read
      // serves the Markdown preview at any size.
      const size = Buffer.byteLength(result.text, 'utf8')
      if (size > 1_000_000) return res.status(502).json({ error: `Document exceeds similarity index limit: ${size}` })
      documents.push({ ...document, text: result.text })
    } catch (error) {
      return res.status(error.code === 'NO_ROUTE' ? 409 : error.code === 'NO_DAEMON' ? 503 : 502).json({ error: error.message })
    }
  }
  try {
    res.json({ associations: await listDocumentAssociations(req.params.name, documents) })
  } catch (error) {
    res.status(400).json({ error: error.message })
  }
})

router.get('/meta', requireRead, async (req, res) => {
  res.json(await readProjectMeta())
})

// Space-time changelogs for an explicit page of project rows.
router.post('/history/shadow/changelog/batch', requireRead, async (req, res) => {
  const mayRead = projectReadFilter(req)
  const names = [...new Set(
    (Array.isArray(req.body?.projects) ? req.body.projects : [])
      .filter(name => typeof name === 'string' && name.length > 0),
  )].filter(mayRead)
  if (names.length === 0) return res.json({ projects: {} })
  if (names.length > 50) {
    return res.status(400).json({ error: 'At most 50 projects may be requested at once' })
  }

  const controller = new AbortController()
  const stopOnClose = () => {
    if (!res.writableEnded) controller.abort()
  }
  res.once('close', stopOnClose)
  try {
    const projects = await mapWithConcurrency(names, 4, async name => {
      try {
        return await readShadowChangelog(name, { limit: null, signal: controller.signal })
      } catch (error) {
        if (error.name === 'AbortError') throw error
        return { commits: [], totalPages: 0, error: error.message }
      }
    }, controller.signal)
    if (!controller.signal.aborted) res.json({ projects })
  } catch (error) {
    if (error.name !== 'AbortError') throw error
  } finally {
    res.off('close', stopOnClose)
  }
})

// Select real project histories and establish the shared clock before any row
// strips render. A synthetic init or one build does not qualify as history.
router.post('/history/shadow/index', requireRead, async (req, res) => {
  const mayRead = projectReadFilter(req)
  const names = [...new Set(
    (Array.isArray(req.body?.projects) ? req.body.projects : [])
      .filter(name => typeof name === 'string' && name.length > 0),
  )].filter(mayRead)
  if (names.length === 0) return res.json({ projects: {}, oldest: null })
  if (names.length > 500) {
    return res.status(400).json({ error: 'At most 500 projects may be requested at once' })
  }

  const controller = new AbortController()
  const stopOnClose = () => {
    if (!res.writableEnded) controller.abort()
  }
  res.once('close', stopOnClose)
  const errors = {}
  let scanned
  try {
    scanned = await mapWithConcurrency(names, 8, async name => {
      try {
        return await readShadowIndexInfo(name, { signal: controller.signal })
      } catch (error) {
        if (error.name === 'AbortError') throw error
        errors[name] = error.message
        return null
      }
    }, controller.signal)
  } catch (error) {
    if (error.name === 'AbortError') return
    throw error
  } finally {
    res.off('close', stopOnClose)
  }
  if (controller.signal.aborted) return
  const projects = Object.fromEntries(
    Object.entries(scanned).filter(([, info]) => info !== null),
  )
  const histories = Object.values(projects)
  res.json({
    projects,
    oldest: histories.length > 0
      ? Math.min(...histories.map(info => info.oldest.timestamp))
      : null,
    errors,
  })
})

// GET /health — check sync health for all docs that have a snapshot
// GET /health — whether each project's room loads, a few rooms at a time, and
// whether its saves reached it. The second is asked of each connected daemon
// once for all its bindings (`projectsSyncHealth`), not once per project; a
// red row is a refusal that holds, never a daemon that cannot be reached.
// `?only=rooms` reads rooms alone, for a caller with a short timeout.
router.get('/health', requireRead, async (req, res) => {
  const health = {}
  const dir = getProjectsDir()
  const projects = []
  for (const project of await listProjects()) {
    if (await pathExists(join(dir, project.name, 'sync-snapshot.json'))) projects.push(project.name)
  }
  const syncing = Promise.resolve(req.query?.only === 'rooms' ? {} : req.app?.locals?.projectsSyncHealth?.(projects) ?? {})
    .catch(error => { console.warn(`[projects/health] sync state could not be read: ${error?.message || error}`); return {} })
  let next = 0
  await Promise.all(Array.from({ length: Math.min(8, projects.length) }, async () => {
    while (next < projects.length) {
      const name = projects[next++]
      try {
        const room = await getOrCreateRoom(syncRoomName(name))
        const shapes = room.getCurrentSnapshot().documents?.filter(d => d.state?.typeName === 'shape').length || 0
        health[name] = { ok: true, shapes }
      } catch (e) {
        health[name] = { ok: false, error: e.message }
      }
    }
  }))
  const sync = await syncing
  for (const name of projects) {
    if (health[name].ok && sync[name]) health[name] = { shapes: health[name].shapes, ...sync[name] }
  }
  res.json(health)
})

// GET /events/stream — Global SSE stream of project-level events (doc-arrived, etc.)
router.get('/events/stream', requireRead, async (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  })
  res.write('data: {"type":"connected"}\n\n')

  const keepalive = setInterval(() => res.write(':\n\n'), 15000)

  const unsub = onGlobalEvent((event) => {
    res.write(`data: ${JSON.stringify(event)}\n\n`)
  })

  req.on('close', () => {
    clearInterval(keepalive)
    unsub()
  })
})

// List archived projects
router.get('/archived', requireRead, async (req, res) => {
  const projects = (await listProjects()).filter(p => p.archived)
  res.json({ projects })
})

// Book collections, derived live from accepted manifests.
//
// A collection is a project whose accepted revision carries a manifest
// declaring book items, with those items in manifest order and each one's
// project binding validated. Read-only and additive like `/:name/document-roots`:
// it computes from existing state and stores nothing. `errors` carries one
// entry per owner whose manifest could not be read or parsed; a valid
// no-book declaration appears in neither array.
router.get('/book-collections', requireRead, async (req, res) => {
  try {
    res.json(await deriveBookCollections())
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// Restore revision lifecycles stranded at `pending` by the 31 October 2026
// admission reset, from the queue rows that hold their real terminal state.
//
// A dry run by default and a dry run is the point: `apply` is only honoured
// when it arrives explicitly, and applying without an evidence directory is
// refused by `reconcileStrandedLifecycles` itself, so a run that cannot be
// undone cannot be asked for. Declared above `POST /` and before any
// `/:name` route so no project name shadows it.
//
// `requireOperatorWrite` and nothing unattended: this rewrites journals, and
// `AGENTS.md`'s rule about jobs that wait on a condition and then act applies
// to it as much as to a deploy.
router.post('/lifecycle-reconciliation', requireOperatorWrite, async (req, res) => {
  try {
    const apply = req.body?.apply === true
    const project = typeof req.body?.project === 'string' && req.body.project ? req.body.project : null
    const evidenceDir = typeof req.body?.evidenceDir === 'string' && req.body.evidenceDir ? req.body.evidenceDir : null
    const result = await reconcileStrandedLifecycles({ project, apply, evidenceDir })
    if (!result.ok && result.reason === 'project-not-found') {
      return res.status(404).json({ ...result, error: `${project}: project not found` })
    }
    // A partial run reports which entries failed and still returns the rest:
    // the writes that landed are durable, and hiding them behind an error would
    // leave a caller unable to tell what state the journals are in.
    res.status(result.ok ? 200 : 207).json(result)
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message })
  }
})

function isDevbotHealthProbe(body) {
  if (!body) return false
  const name = String(body.name || '')
  const title = String(body.title || '')
  return (
    (/^devbot-render-[a-f0-9]{8}-(?:markdown|quarto|latex)$/.test(name) && /^Devbot (?:markdown|quarto|latex) render probe$/.test(title)) ||
    (/^devbot-materialize-[a-f0-9]{8}$/.test(name) && title === 'Devbot file materialization probe')
  )
}

// Create project
router.post('/', requireOperatorWrite, async (req, res) => {
  try {
    const { name, title, documentRoots, expectedDocumentRoots, relink, restore } = req.body
    if (!name) return res.status(400).json({ error: 'name is required' })
    // A project is its document roots, each carrying its format. A sender still
    // naming a main file or a project format would otherwise get a project with
    // no document, and no word of why.
    const retired = ['mainFile', 'format'].filter(key => Object.hasOwn(req.body, key))
    if (retired.length) {
      return res.status(400).json({
        error: `${name}: a project is its document roots; send documentRoots [{ path, format }]. This request also sent ${retired.map(key => `${key} ${JSON.stringify(req.body[key])}`).join(' and ')}, which no longer name a root or a format (documentRoots ${JSON.stringify(documentRoots ?? null)}). Nothing was created or changed.`,
      })
    }
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
      return res.status(400).json({ error: 'name must be lowercase alphanumeric with hyphens' })
    }
    // `tlda project link` names an existing project and a different document,
    // and the roots are written only here, at creation. Without this a relink
    // to another file left the server building the one it was first linked
    // with. Only a caller that says it is relinking gets this; a plain create
    // of a taken name is still refused.
    const existing = await readProject(name)
    if (existing && relink !== true && restore !== true) return res.status(409).json({ error: `Project ${name} already exists` })
    if (restore === true) {
      if (!existing) return res.status(404).json({ error: `Project ${name} does not exist; restore does not create projects` })
      if (existing.archived || existing.sourceOwner) return res.status(409).json({ error: `Project ${name} must be active and have its own source checkout to restore` })
      if (!Array.isArray(documentRoots) || !documentRoots.length) return res.status(400).json({ error: 'restore requires explicit document roots' })
      const project = await updateProject(name, {
        documentRoots: normalizeDocumentRoots(documentRoots, existing),
      })
      if (!project) return res.status(404).json({ error: `Project ${name} disappeared during restore` })
      emitGlobalEvent('project-changed', { name })
      return res.json({ ...project, restored: true })
    }
    if (existing) {
      const { project, removedRoots } = await serializeProjectStoreOperation(name, async () => {
        const current = await readProject(name)
        if (!current) throw new Error(`Project ${name} disappeared while relinking`)
        const nextRoots = normalizeDocumentRoots(documentRoots, { existing: current.documentRoots })
        const kept = new Set(nextRoots.map(root => root.path))
        const removedRoots = (current.documentRoots || [])
          .map(root => typeof root === 'string' ? root : root?.path)
          .filter(path => path && !kept.has(path))
        const hasBase = Object.hasOwn(req.body, 'expectedDocumentRoots')
        if ((removedRoots.length || hasBase) && (!hasBase || !isDeepStrictEqual(expectedDocumentRoots, current.documentRoots))) {
          throw new Error(`${name}: relink refused; it would remove document roots ${JSON.stringify(removedRoots)} without a matching current declaration. Received base ${JSON.stringify(expectedDocumentRoots) ?? 'none'}; current documentRoots ${JSON.stringify(current.documentRoots)}. Project metadata was preserved.`)
        }
        const project = await updateProject(name, {
          documentRoots: nextRoots,
        }, { expected: { documentRoots: current.documentRoots } })
        // Explicit relinking still replaces the selection, including removals.
        return { project, removedRoots }
      })
      emitGlobalEvent('project-changed', { name })
      return res.status(200).json({ ...project, relinked: true, removedRoots })
    }
    const devbotProbe = isDevbotHealthProbe(req.body)
    const created = createProject({ name, title, documentRoots })
    const project = devbotProbe ? await updateProject(created.name, { archived: true }) : created
    await (await sourceLifecycleStore(project.name)).gitRepository()
    emitGlobalEvent('project-changed', { name: project.name })
    res.status(201).json(project)
  } catch (e) {
    res.status(409).json({ error: e.message })
  }
})

// The exact issued archive is read by another configured tlda environment
// through the existing server-to-server authentication boundary.
router.get('/:name/issued-template/:revision', requirePromotionExport, async (req, res) => {
  try {
    validatePromotionName(req.params.name)
    if (!await readProject(req.params.name)) return res.status(404).json({ error: `Issued template source project ${req.params.name} is absent` })
    const result = await frozenClassroomArchiveTemplate({
      templateDocKey: req.params.name, templateVersion: req.params.revision,
      templateFile: req.query.templateFile, templateArchiveFile: req.query.templateArchiveFile,
      templateSha256: req.query.templateSha256, templateBuildTree: req.query.templateBuildTree || null,
    })
    const { archive, ...metadata } = result
    res.json({ ...metadata, sourceEnvironment: getActiveEnvName(), ...(req.query.includeArchive === '1' ? { archive: archive.toString('base64') } : {}) })
  } catch (error) {
    res.status(409).json({ error: `Issued template ${req.params.name}@${req.params.revision}: ${error.message}` })
  }
})

// A promotion source is read by another configured tlda environment, never by
// a client-provided archive. Publication serialization makes metadata,
// lifecycle identity, and output one coherent snapshot.
router.get('/:name/promotion-export/:revision', requirePromotionExport, async (req, res) => {
  try {
    validatePromotionName(req.params.name)
    const project = await readProject(req.params.name)
    if (!project) return res.status(404).json({ error: 'Project not found' })
    const lifecycle = await sourceLifecycleStore(req.params.name, { existingProject: project })
    res.status(200).type('application/vnd.tlda.promotion-v2')
    await writeProjectPromotionStream({
      name: req.params.name,
      revision: req.params.revision,
      sourceEnvironment: getActiveEnvName(),
      projectRoot: liveProjectDir(req.params.name),
      lifecycleStore: lifecycle,
      serialize: serializedPublication,
      destination: res,
    })
  } catch (error) {
    if (res.headersSent) res.destroy(error)
    else res.status(409).json({ error: error.message })
  }
})

// The caller names only a configured source environment and exact revision.
// The destination obtains and verifies the artifact server-to-server.
router.post('/:name/promote', requireOperatorWrite, async (req, res) => {
  try {
    validatePromotionName(req.params.name)
    const sourceEnvironment = String(req.body?.sourceEnvironment || '')
    const revision = String(req.body?.revision || '')
    const sourceOrigin = validatePromotionSourceOrigin(getServerUrl(sourceEnvironment))
    const sourceUrl = new URL(`/api/projects/${encodeURIComponent(req.params.name)}/promotion-export/${encodeURIComponent(revision)}`, sourceOrigin)
    const response = await fetch(sourceUrl, {
      headers: promotionExportHeaders(),
      signal: AbortSignal.timeout(300000),
    })
    if (!response.ok) {
      const refusal = await response.json().catch(() => ({}))
      throw new Error(`trusted source ${sourceEnvironment} refused promotion: ${refusal?.error || response.status}`)
    }
    if (!response.body || response.headers.get('content-type') !== 'application/vnd.tlda.promotion-v2') throw new Error('trusted source returned an invalid promotion stream')
    const result = await importProjectPromotionStream({
      stream: response.body,
      sourceEnvironment,
      name: req.params.name,
      revision,
      projectsRoot: getProjectsDir(),
      serialize: serializeProjectStoreOperation,
    })
    // The record of what was published, when, and from where — which nothing
    // wrote before, so nobody could ask when a project was last published.
    //
    // `recordRevisionPhase` stamps `updatedAt`, so the WHEN costs nothing, and
    // the importer merges the journal rather than replacing it, so the record
    // accumulates across promotions instead of being overwritten by the next
    // one. Written only when something actually moved: an idempotent re-run
    // published nothing, and stamping it would make the record answer "when did
    // we last check" while reading as "when did we last publish".
    //
    // Deliberately NOT the unreleased indicator's input. That compares against
    // the live published surface, because a record can say published while the
    // surface says otherwise, and closing that gap is the point of the
    // indicator. This is for auditability.
    if (result.promoted) {
      const lifecycle = await sourceLifecycleStore(req.params.name)
      lifecycle.recordRevisionPhase(req.params.name, revision, 'promotion', 'promoted', { from: sourceEnvironment })
    }
    emitGlobalEvent('project-changed', { name: req.params.name })
    res.status(result.promoted ? 201 : 200).json(result)
  } catch (error) {
    res.status(409).json({ error: error.message })
  }
})

/**
 * The recording routes that decide for themselves, by the recording's room
 * (`requireRecordingCreate`, `requireRecordingAccess`): filing one, adding its
 * audio, and playing a draft. A person with only their classroom sign-in has
 * no bearer token, and a sticky they wrote in their own layer, or one returned
 * to them, is still theirs to play — so these are not put behind the bearer
 * gate below. A recording with no room still answers to the operator there.
 */
router.use('/:name', async (req, res, next) => {
  if (decidesByRoom(req)) return next()
  const admitted = () => requireClassroomDocumentAccess(req, res, next)
  if ((req.method === 'GET' || req.method === 'HEAD') && req.path === '/') {
    // Check the exact page lists this response will expose, not a different
    // project read after admission. Existing submission admission is unchanged.
    const project = await measureProjectInfoWait(res, 'projectStoreWorkerWaitMs', () => readProject(req.params.name))
    const includePageInfo = req.query.include === 'page-info'
    const storedPageLists = [project?.pageFiles, project?.pageInfo]
    const needsPageWitness = storedPageLists.every(pages => pages == null || (Array.isArray(pages) && !pages.length))
    let pageInfo
    if ((includePageInfo || needsPageWitness) && FORMATS_WITH_OWN_PAGE_INFO.has(owningFormat(project))) {
      try {
        pageInfo = await measureProjectInfoWait(res, 'pageInfoReadMs', async () =>
          JSON.parse(await readFile(join(getOutputDir(req.params.name), 'page-info.json'), 'utf8')))
      } catch { /* Preserve the metadata handler's absent-page-info response. */ }
    }
    req.classroomReaderProject = project
    req.classroomReaderPageInfo = includePageInfo ? pageInfo : undefined
    // A bare response may have no stored page list. Use its actual output
    // index as the witness without adding pageInfo to that response. Stored
    // pages remain part of admission even when include replaces pageInfo.
    const solutionPages = storedPageLists.every(pages => pages == null || Array.isArray(pages))
      ? [...(project?.pageFiles || []), ...(project?.pageInfo || []).map(page => page?.file),
        ...((includePageInfo || needsPageWitness) && Array.isArray(pageInfo) ? pageInfo.map(page => page?.file) : [])]
      : []
    return measureProjectInfoSync(res, 'classroomAdmissionMs', () =>
      requireClassroomDocumentReader(req, res, admitted, req.params.name, { solutionPages, metadata: true }))
  }
  return requireRead(req, res, admitted)
})

// Get project
router.get('/:name', async (req, res) => {
  const project = req.classroomReaderProject
  if (!project) return res.status(404).json({ error: 'Project not found' })

  const pageInfo = req.classroomReaderPageInfo

  const lifecycle = await measureProjectInfoWait(res, 'lifecycleStoreWaitMs', () => sourceLifecycleStore(req.params.name))
  const { lifecycles, durableStatus } = measureProjectInfoSync(res, 'lifecycleJournalReadMs', () => {
    const lifecycles = lifecycle.listRevisionLifecycles(req.params.name)
    return { lifecycles, durableStatus: projectRevisionStatus(lifecycles) }
  })
  const buildQueued = measureProjectInfoSync(res, 'buildQueueCheckMs', () =>
    buildIsQueued(req.params.name, durableStatus))
  const tocAvailable = await measureProjectInfoWait(res, 'tocAccessWaitMs', () =>
    access(join(getOutputDir(req.params.name), 'toc.json')).then(() => true, () => false))
  const sourcePaths = await measureProjectInfoWait(res, 'referencedSourcePathsWaitMs', () =>
    referencedSourcePaths(req.params.name).catch(() => []))
  const documentFields = await measureProjectInfoWait(res, 'documentSummariesWaitMs', () => documentSummaryFields(req.params.name))
  // The chat-reference seed of project membership. This is the payload the
  // watcher already reads its source context from, so the roots arrive by the
  // channel that already carries mainFile rather than a second call.
  res.json({
    ...project,
    buildStatus: durableStatus.status,
    buildQueued,
    // The latest save's accept time and this project's running build, so the
    // version wheel and build pill can name saves by time.
    acceptedAt: revisionAcceptedAt(req.params.name, durableStatus.sourceRevision),
    runningBuild: runningBuildOf(req.params.name),
    // Every build of this project running now, oldest save first: a second
    // save can build beside the first, one per execution slot.
    runningBuilds: runningBuildsOf(req.params.name),
    // The saves whose builds finished, each by its accept time, for the
    // wheel's rows below the latest save.
    builtSaves: builtSavesOf(req.params.name, lifecycles),
    // Whether the build wrote a table of contents. A deck's build removes it on
    // purpose, so a client that asks first never requests a file that is not there.
    tocAvailable,
    buildPhase: durableStatus.phase,
    sourceRevision: durableStatus.sourceRevision,
    acceptSeq: durableStatus.acceptSeq,
    referencedSourcePaths: sourcePaths,
    // What each root is: built or not, and whether its pages are paged, html
    // or slides. The project itself has no format.
    ...documentFields,
    ...(pageInfo && { pageInfo }),
  })
})

// Resolve checkout files through their owning daemon; never infer identity from
// a filename suffix or replace current checkout bytes with an older upload.
async function submitClickedProjectFile(req, name, sourcePath) {
  const absolute = String(sourcePath || '')
  if (!absolute.startsWith('/') || !/\.(md|markdown)$/i.test(absolute)) return null
  // A sender's absolute path is live only when a bound checkout owns it.
  // Failure to reach that owner must still refuse, rather than copy old bytes.
  if (resolve(absolute).startsWith(`${RESOLVED_UPLOAD_DIR}${sep}`)) return null
  const adopt = req.app?.locals?.adoptClickedSourceDocument
  if (!adopt) throw new Error(`${name}: live source ownership lookup is unavailable; uploaded bytes were not substituted`)
  const adopted = await adopt(name, absolute)
  if (!adopted) return null
  const submission = adopted?.submission
  if (!adopted?.tracked || !adopted.path || !submission?.ok || !submission.revision) {
    throw new Error(`${name}: clicked checkout document ${absolute} was not submitted: ${JSON.stringify(submission || adopted)}`)
  }
  return { path: adopted.path, staged: !adopted.wasTracked, revision: submission.revision }
}

// A Markdown file of the project's bound checkout that no root reaches yet,
// named project-relative by an app link. The checkout's machine resolves and
// stages it and declares it a root, exactly as for an absolute click path.
async function adoptCheckoutProjectFile(req, name, checkoutPath) {
  const relative = typeof checkoutPath === 'string' ? checkoutPath.trim() : ''
  if (!relative) return null
  if (relative.startsWith('/') || relative.includes('\\') || relative.split('/').some(part => !part || part === '.' || part === '..')
    || !/\.(md|markdown)$/i.test(relative)) {
    throw Object.assign(new Error(`${name}: ${JSON.stringify(checkoutPath)} is not a project-relative Markdown path`), { status: 400 })
  }
  const send = req.app?.locals?.sendProjectSourceDaemon
  if (!send) throw new Error(`${name}: the project's checkout is unreachable from this server; ${relative} was not linked`)
  const adopted = await send(name, 'project-git-remote', { operation: 'adopt-document', projectPath: relative })
  const submission = adopted?.submission
  if (!adopted?.tracked || !adopted.path || !submission?.ok || !submission.revision) {
    throw new Error(`${name}: checkout document ${relative} was not submitted: ${JSON.stringify(submission || adopted)}`)
  }
  return { path: adopted.path, staged: true, revision: submission.revision }
}

// A Markdown file already committed in the project's accepted source revision
// (a voice recording transcript, or a rehearsal document, written through
// /source-room/files) is filed into the project by declaring it in
// documentRoots on that revision; nothing is uploaded or resubmitted. A path the
// accepted tree does not hold is an error, never a silent upload fallback.
async function findAcceptedBranchMarkdown(name, sourcePath) {
  const relative = typeof sourcePath === 'string' ? sourcePath.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '') : ''
  if (relative.startsWith('/')) {
    // An absolute path reaches here only when no checkout binding owns it.
    throw new Error(`${name}: ${relative} is not owned by a checkout binding, and the click carried no uploaded attachment URL`)
  }
  const parts = relative.split('/')
  if (!relative || parts.includes('..') || parts.some(part => part.startsWith('.')) || !/\.(md|markdown)$/i.test(relative)) {
    throw Object.assign(new Error(`${name}: ${JSON.stringify(sourcePath ?? null)} is not a project-relative Markdown path`), { status: 400 })
  }
  const git = await (await sourceLifecycleStore(name)).gitRepository()
  const revision = (await git.head(name)) || null
  const manifest = revision ? await git.readManifest(revision) : []
  if (!manifest.some(entry => entry.path === relative)) {
    throw Object.assign(new Error(`${name}: ${relative} is not in the accepted source${revision ? ` at ${revision}` : ''}; submit it through source-room/files before declaring it`), { status: 404 })
  }
  return { projectPath: relative, added: false, revision }
}

// An attachment's stored upload name is its stable identity in the destination
// branch. Reopening it uses the edited branch file, not the original upload.
async function addClickedAttachment(req, name, body) {
  const parsed = new URL(String(body?.sourceUrl || ''), 'https://tlda.invalid')
  const uploadPath = parsed.pathname === '/api/file' && parsed.searchParams.get('path')
  if (!uploadPath) throw new Error(`${name}: clicked file has no uploaded attachment URL`)
  const upload = resolveUploadPath(uploadPath)
  if (!upload.startsWith(`${RESOLVED_UPLOAD_DIR}${sep}`)) throw new Error(`${name}: clicked file is outside the upload directory`)
  const projectPath = basename(upload)
  if (projectPath.startsWith('.') || !/\.(md|markdown|lean|pdf)$/i.test(projectPath)) throw new Error(`${name}: clicked attachment is not a Markdown, Lean or PDF document`)
  const markdown = /\.(md|markdown)$/i.test(projectPath)
  // A PDF is filed as its bytes; it is read as one, never as text. One from
  // this project's own checkout is that checkout's file (often the paper's
  // build output), and filing its upload would make a second copy a root.
  if (/\.pdf$/i.test(projectPath)) {
    const sent = String(body?.sourcePath || '')
    const owner = sent.startsWith('/') ? await req.app?.locals?.clickedSourceOwner?.(name, sent) : null
    if (owner) throw Object.assign(new Error(`${name}: ${sent} is already a file of this project's checkout on ${owner.key}; it is not filed again from chat`), { status: 409 })
    return fileClickedDocument(req, name, projectPath, () => readFile(upload))
  }
  return fileClickedDocument(req, name, projectPath, async () => {
    const text = await readFile(upload, 'utf8')
    return markdown ? bareUploadLinks(text) : text
  })
}

// The bytes of a path as its sender meant it: the same read the
// /api/file-preview hover uses — through the sender's daemon, or the sending
// machine for a person behind the message-names-path gate — so a file that
// previews opens the same copy. No new resolver: the two reader functions and
// the gate are shared. Null when the body carries no message identity.
async function readMessageDocument(req, body) {
  const eventId = Number(body?.event)
  const filePath = String(body?.sourcePath || '').trim()
  if (!Number.isSafeInteger(eventId) || eventId <= 0 || !filePath) return null
  const fleetStore = req.app?.locals?.fleetStore
  const sendDaemonEphemeral = req.app?.locals?.sendDaemonEphemeral
  const event = await fleetStore?.getEventById?.(eventId)
  if (!event) throw Object.assign(new Error(`message #${eventId} not found`), { status: 404 })
  const sender = await fleetStore?.getAgent?.(event.from)
  if (sender?.human === true && !messageNamesPath(event, filePath)) {
    throw Object.assign(new Error(`${filePath} as sent by ${event.from} in #${eventId}: message #${eventId} does not name this path, so it is not read`), { status: 400 })
  }
  try {
    const read = sender?.human === true
      ? await readHumanMessagePath({ fleetStore, sendDaemonEphemeral, daemonConnections: req.app?.locals?.daemonConnections, resolveSpawnMachine, sender, machine: event.metadata?.context?.machine, path: filePath })
      : await readSharedDocumentThroughOwner({ fleetStore, sendDaemonEphemeral, document: { authorId: event.from, path: filePath } })
    if (typeof read?.text !== 'string') throw new Error('the sender did not return readable text')
    // Where the sender's daemon found the file. Absent from a daemon that
    // predates reporting it.
    const resolvedPath = typeof read.path === 'string' && read.path.startsWith('/') ? read.path : null
    return { eventId, filePath, text: read.text, resolvedPath }
  } catch (error) {
    if (error.status) throw error
    const status = error.code === 'NO_ROUTE' ? 404 : 502
    throw Object.assign(new Error(`${filePath} as sent by ${event.from} in #${eventId}: ${error.message}`), { status })
  }
}

// A path named in a chat message, opened from another project: the sender's
// bytes filed under the path as written. Behind the stronger identities (the
// shared project's bytes, a bound checkout, an upload) and ahead of the
// viewed project's accepted source — when the sender's copy cannot be read,
// that failure is the answer, never a different project's bytes.
async function addClickedMessageDocument(req, name, body, read) {
  if (!read) return null
  const relative = read.filePath.replace(/\\/g, '/').replace(/^(\.\/)+/, '')
  if (!relative || relative.startsWith('/') || relative.split('/').some(part => !part || part === '..' || part.startsWith('.')) || !/\.(md|markdown)$/i.test(relative)) {
    throw Object.assign(new Error(`${name}: ${JSON.stringify(body?.sourcePath ?? null)} is not a project-relative Markdown path`), { status: 400 })
  }
  return fileClickedDocument(req, name, relative, async () => read.text)
}

// Another project's document, embedded here, is a SOURCE PART: one record in
// this project's parts manifest naming `{project, path}` in the other
// project's accepted source. Nothing is copied and no document root is added;
// the window renders the source's accepted head on every request (the /docs
// route) and opens the original in its own project. One Part per source: a
// repeat embed, including a simultaneous one, returns the same Part.
// A file of this same project is not a Part: it is already its own document.
const SOURCE_PART_PATH = /\.(md|markdown|lean)$/i
async function sourcePartFor(name, body) {
  const sourceProject = String(body?.sourceProject || '')
  if (!sourceProject || sourceProject === name) return null
  const path = String(body?.sourcePath || '').replace(/\\/g, '/').replace(/^(\.\/)+/, '')
  if (!path || path.startsWith('/') || path.split('/').some(part => !part || part === '..' || part.startsWith('.')) || !SOURCE_PART_PATH.test(path)) {
    throw Object.assign(new Error(`${name}: ${JSON.stringify(body?.sourcePath ?? null)} is not a Markdown or Lean path in ${sourceProject}`), { status: 400 })
  }
  if (!await readProject(sourceProject)) throw Object.assign(new Error(`${name}: source project "${sourceProject}" does not exist`), { status: 404 })
  const sourceGit = await (await sourceLifecycleStore(sourceProject)).gitRepository()
  const head = await sourceGit.head(sourceProject)
  const entry = head && (await sourceGit.readManifest(head)).find(item => item.path === path)
  if (!entry) throw Object.assign(new Error(`${name}: ${path} is not in ${sourceProject}'s accepted source${head ? ` at ${head}` : ''}`), { status: 404 })
  const part = await serializeProjectStoreOperation(name, async () => {
    const manifest = await readProjectPartsManifest(name)
    const held = manifest.parts.find(item => isSourcePart(item) && item.storage.project === sourceProject && item.storage.path === path)
    if (held) return { part: held, created: false }
    const created = createProjectPartRecord({
      id: randomUUID(), kind: 'source', title: basename(path),
      storage: { type: 'source', project: sourceProject, path },
      metadata: { revisionAtEmbed: head, embeddedAt: new Date().toISOString() },
    })
    await writeProjectPartsManifest(name, { ...manifest, parts: [...manifest.parts, created] })
    sourcePartsIndex.add(name, created)
    return { part: created, created: true }
  })
  return { ...part, sourceProject, path, head }
}

// The click path's filing: a path the accepted tree already holds opens as it
// stands; otherwise its bytes are submitted against the observed head.
async function fileClickedDocument(req, name, projectPath, readContent) {
  const lifecycle = await sourceLifecycleStore(name)
  const git = await lifecycle.gitRepository()
  const expectedRevision = (await git.head(name)) || null
  const manifest = expectedRevision ? await git.readManifest(expectedRevision) : []
  if (manifest.some(entry => entry.path === projectPath)) return { projectPath, added: false, revision: expectedRevision }

  const daemon = req.app?.locals?.sourceRoomDaemon
  if (!daemon?.submitFiles) throw new Error(`${name}: source-room submission is unavailable`)
  const content = await readContent()
  // A Lean file or a PDF is declared before it is submitted. `lean` is never
  // inferred from the extension, and a .pdf no root reaches is build output, so
  // the source room publishes either only as a declared root: declared
  // afterwards, the filing revision would leave out the very file it files. A
  // submission that does not land takes the declaration back with it.
  const lean = /\.lean$/i.test(projectPath)
  const pdf = /\.pdf$/i.test(projectPath)
  const declareFirst = lean || pdf
  const rootsBefore = declareFirst ? (await readProject(name))?.documentRoots : undefined
  const declared = declareFirst ? (await addProjectDocumentRoot(name, projectPath, lean ? 'lean' : 'pdf')).documentRoots : undefined
  let submitted, failure
  try {
    submitted = await daemon.submitFiles(name, {
      files: [pdf
        ? { path: projectPath, content: Buffer.from(content).toString('base64'), encoding: 'base64' }
        : { path: projectPath, content, encoding: 'utf8' }],
      expectedRevision,
    })
    if (!submitted?.body?.ok || !submitted.body.revision) {
      failure = Object.assign(new Error(submitted?.body?.error || `${name}: attachment submission returned no revision`), { status: submitted?.status || 500 })
    }
  } catch (error) {
    failure = error
  }
  if (failure) {
    if (declareFirst && !isDeepStrictEqual(declared, rootsBefore)) {
      try {
        await updateProject(name, { documentRoots: rootsBefore }, { expected: { documentRoots: declared } })
      } catch (rollback) {
        failure.message += `; the ${projectPath} declaration made for this filing was not taken back: ${rollback.message}`
      }
    }
    throw failure
  }
  return { projectPath, added: true, revision: submitted.body.revision }
}

// Both checkout and filed-upload legs answer with the reader's contract: the column
// produces opens `/docs/<name>/<outputFile>`, and the docs route serves that
// address from the project's live source through the same two resolvers this
// waits on. The response must not answer on source occupancy alone, so it
// waits for the published head to contain the requested revision — the
// publication swaps the source tree before advancing the head, and a
// source-only publication correctly records `not_required`, so the head is
// the gate, not a build state — and for the addressed document to be found
// there. The resolved column must be THIS project-source path: the same
// output address can be a part under the parts root, and a part is a
// different document from the filed branch file. Build-failure states for the
// submitted revision stop the wait loudly, exactly as the sibling legs read
// them; the deadline is a visible failure, never a quiet return, because a
// response is a promise that the document opens.
export async function waitForServedDocument(name, projectPath, outputFile, revision) {
  const lifecycle = await sourceLifecycleStore(name)
  const git = await lifecycle.gitRepository()
  const srcDir = getSourceDir(name)
  const deadline = Date.now() + 120000
  while (Date.now() < deadline) {
    const head = await git.head(name)
    const contains = head && (!revision || head === revision || await git.isAncestor(revision, head))
    if (contains) {
      const project = await readProject(name)
      if (project) {
        const declared = normalizeDocumentRoots(project.documentRoots, project)
        if (!declared.some(root => root.path === projectPath)
          && await access(join(srcDir, projectPath)).then(() => true, () => false)) {
          throw Object.assign(new Error(`${name}: accepted Markdown file ${projectPath} exists in project source but is missing its declared document root (source revision ${head}); the document cannot be opened`), { status: 409 })
        }
        const columns = await listLazyMarkdownColumns(name, { project, srcDir, outputFile })
        const column = columns.find(item => item.file === outputFile)
          || (owningFormat(project) === 'markdown'
            ? await markdownDocumentColumnForOutputFile(name, outputFile, { srcDir })
            : null)
        if (column && column.sourceRoot === srcDir && column.sourceFile === projectPath) return column
      }
    }
    // Read through the queue: a replaced, cancelled or unresolvable build keeps
    // the `pending` its admission stored, and only the queue says it ended.
    const row = revision && lifecycle.listRevisionLifecycles(name).find(item => item.sourceRevision === revision)
    const outcome = row && buildAsQueued(row)
    if (outcome && ['build_failed', 'partial', 'cancelled', 'superseded', 'unresolved'].includes(outcome.state)) {
      throw new Error(`${name}: adding ${projectPath} ended ${outcome.state}: ${JSON.stringify(outcome.result)}`)
    }
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  throw new Error(`${name}: ${projectPath} was not servable from a published revision within 120 seconds (requested revision ${revision || 'current head'})`)
}

// The exact branch file that was just filed or found, resolved directly:
// we know precisely which branch file this is, and going back through the
// path resolver would re-enter the author-absolute-path guard.
function liveDocumentForBranchPath({ project, projectPath, title = null, provenance = null }) {
  return {
    kind: 'project-document',
    live: true,
    title: title || null,
    state: 'available',
    status: 'ready',
    project,
    projectArtifactId: null,
    projectPath,
    localPath: null,
    localPathVerified: false,
    contentType: 'text/markdown',
    provenance,
    error: null,
    render: { kind: 'markdown', project, projectPath },
    ready: true,
    recipientRef: null,
  }
}

router.post('/:name/parts', requireOperatorWrite, async (req, res) => {
  try {
    const name = req.params.name
    if (!await readProject(name)) return res.status(404).json({ ok: false, error: `No project "${name}"` })
    const source = await sourcePartFor(name, req.body)
    if (source) {
      if (source.created) emitGlobalEvent('project-changed', { name })
      return res.json({
        ok: true, kind: 'source-part', live: true, readOnly: true, partId: source.part.id, title: source.part.title,
        sourceProject: source.sourceProject, sourcePath: source.path, revision: source.head, created: source.created,
        outputFile: sourcePartOutputFile(source.part.id),
      })
    }
    // Once the checkout identifies the file, a failed submission is an error;
    // falling back to the upload would silently replace the reader's source.
    let local = await adoptCheckoutProjectFile(req, name, req.body?.checkoutPath)
      || await submitClickedProjectFile(req, name, req.body?.sourcePath)
    const message = local || req.body?.sourceUrl ? null : await readMessageDocument(req, req.body)
    // A path the sender wrote relative to its own directory can name a file of
    // this project's own checkout. Then that file is the document, opened live,
    // not the sender's bytes filed again under the path as written: 2026-12-01,
    // a wireframe named from the course root was filed into its own project as
    // `_projects/<project>/notes/wireframe.md`, a second, frozen copy.
    if (message?.resolvedPath) local = await submitClickedProjectFile(req, name, message.resolvedPath)
    const filed = (local
      ? null
      : req.body?.sourceUrl
        ? await addClickedAttachment(req, name, req.body)
        : (await addClickedMessageDocument(req, name, req.body, message)) || await findAcceptedBranchMarkdown(name, req.body?.sourcePath))
    const projectPath = local?.path || filed.projectPath
    if (filed) {
      // Checkout adoption declares its document through the owning daemon.
      // Filed uploads need the same membership before the viewer resolves them,
      // including re-clicks of files accepted before they were declared.
      // A Lean file is declared as one: its type implies no document format.
      await addProjectDocumentRoot(name, projectPath, /\.lean$/i.test(projectPath) ? 'lean' : null)
    }
    const outputFile = markdownColumnFileForSource(projectPath)
    const servedColumn = await waitForServedDocument(name, projectPath, outputFile, local?.revision || filed?.revision)
    emitGlobalEvent('project-changed', { name })
    const result = liveDocumentForBranchPath({
      project: name,
      projectPath,
      title: servedColumn?.title || req.body?.title || null,
      provenance: req.body?.provenance,
    })
    res.json({ ok: true, ...result, adoption: local, branchAdd: filed, outputFile })
  } catch (error) {
    res.status(error.status || 500).json({ ok: false, error: error?.message || String(error) })
  }
})

// A `.qmd` or `.tex` named in chat is a place in the open project when the
// project already carries it: its checkout tracks the file and the accepted
// revision -- which is the document closure -- holds it. Then the click opens
// the project at that file. Nothing is declared or submitted: a chapter or an
// \input fragment filed as its own root would build alone and fail.
router.get('/:name/source-place', requireRead, async (req, res) => {
  try {
    const name = req.params.name
    const project = await readProject(name)
    if (!project) return res.status(404).json({ error: `No project "${name}"` })
    const requested = String(req.query.path || '').trim()
    if (!/\.(qmd|tex|pdf)$/i.test(requested)) return res.status(400).json({ error: `${JSON.stringify(requested)} is not a .qmd, .tex or .pdf path` })
    // A relative path means what it meant to its sender, so it is resolved
    // where the message was written, as the Markdown click path does.
    const absolute = requested.startsWith('/')
      ? requested
      : (await readMessageDocument(req, { event: req.query.event, sourcePath: requested }))?.resolvedPath || null
    if (!absolute) {
      return res.json({ reached: false, reason: `${requested} is relative and ${req.query.event ? `message #${req.query.event}'s sender did not report where it found it` : 'no message was given to resolve it against'}` })
    }
    const lookup = req.app?.locals?.clickedSourceOwner
    if (!lookup) throw new Error(`${name}: checkout ownership lookup is unavailable`)
    const owner = await lookup(name, absolute)
    const git = await (await sourceLifecycleStore(name)).gitRepository()
    const revision = (await git.head(name)) || null
    const manifest = revision ? await git.readManifest(revision) : []
    if (/\.pdf$/i.test(absolute)) {
      // A PDF from elsewhere is a document to add. One in this project's own
      // checkout is not: beside a .tex the project carries, it is that paper's
      // build output, and the click opens the paper; otherwise it is already a
      // file of this checkout, which filing would copy.
      if (!owner) return res.json({ reached: false, inCheckout: false, reason: `${absolute} is not in a checkout bound to ${name}` })
      const tex = await lookup(name, absolute.replace(/\.pdf$/i, '.tex'))
      const texPath = tex?.answer?.tracked ? tex.answer.path : null
      if (texPath && manifest.some(entry => entry.path === texPath)) {
        return res.json({ reached: true, builtFrom: texPath, projectPath: texPath,
          page: `${String(defaultTexTarget(project)?.mainFile || texPath).replace(/\.tex$/i, '')}.html`, pageSource: texPath, revision })
      }
      return res.json({ reached: false, inCheckout: true,
        reason: `${absolute} is already a file of ${name}'s checkout on ${owner.key}, not a document to add from chat` })
    }
    const projectPath = owner?.answer?.tracked ? owner.answer.path : null
    if (!projectPath) {
      return res.json({ reached: false, reason: owner ? `${absolute} is in ${name}'s checkout on ${owner.key} but not tracked` : `${absolute} is not in a checkout bound to ${name}` })
    }
    if (!manifest.some(entry => entry.path === projectPath)) {
      return res.json({ reached: false, projectPath, reason: `${projectPath} is not in ${name}'s accepted source${revision ? ` at ${revision.slice(0, 7)}` : ''}` })
    }
    // A TeX file is a place in the paper SyncTeX maps. A Quarto file opens at
    // the page the build made from it, read from the document manifest; an
    // included fragment opens at the one page there is, and with several pages
    // has none of its own.
    let page = null
    let pageSource = projectPath
    if (/\.tex$/i.test(projectPath)) {
      page = `${String(defaultTexTarget(project)?.mainFile || projectPath).replace(/\.tex$/i, '')}.html`
    } else {
      // The pages of the document the project opens as its own.
      const pages = readProjectDocuments(getOutputDir(name)).filter(document => document.owner).flatMap(document => document.manifest.pages).filter(entry => typeof entry?.file === 'string')
      const entry = pages.find(item => item.source?.file === projectPath) || (pages.length === 1 ? pages[0] : null)
      page = entry?.file || null
      pageSource = typeof entry?.source?.file === 'string' ? entry.source.file : null
      if (!page) {
        return res.json({ reached: true, projectPath, page: null, revision,
          reason: pages.length ? `${projectPath} is included by one of ${name}'s ${pages.length} pages and has no page of its own` : `${name} has no built page yet` })
      }
    }
    res.json({ reached: true, projectPath, page, pageSource, revision })
  } catch (error) {
    res.status(error.status || 500).json({ error: error?.message || String(error) })
  }
})

// The transient part of a shared document. Revived from the July project-parts
// path (65abe76e6, 5376f7e6e; its byte-writing half was removed in 6e81ddf31):
// `parts/<id>.md` and its parts-manifest row under the project directory,
// outside `source/` -- no commit, no build. A share writes it as soon as the
// message arrives, opening nothing; a click or Go shows it at once from
// `/docs/<name>/parts/<id>.html` while the click path commits the document, and
// the client deletes it (DELETE /:name/parts/:id) once the committed document is
// served. One part per shared source: a repeated share or the click finds it.
// A part that is never clicked stays uncommitted and unlisted until a later
// transient write in the same project prunes it, once it is a day old.
//
// The transient parts are a per-project LRU cache. "Used" is a write or a click
// (`clicked: true`), recorded as the part file's mtime. A write evicts the
// least-recently-used transient parts of other sources while the project holds
// more than TRANSIENT_PART_MAX_COUNT of them or more than TRANSIENT_PART_MAX_BYTES.
// An evicted part costs only a re-write when it is clicked: the click writes
// what it does not find. Bounds measured 2026-11-23 on 52 shared .md uploads
// from fleet history (p50 12 KB, p95 46 KB, max 55 KB; at most 19 in one
// message): a write's time grows with the parts held (p50 5 ms at 40, 10 ms at
// 140, 41 ms at 840), so 50 keeps it near the empty-project cost, and 2 MiB
// lets the count bind unless the shared documents run above p95.
const TRANSIENT_PART_MAX_AGE_MS = 24 * 60 * 60 * 1000
const TRANSIENT_PART_MAX_COUNT = 50
const TRANSIENT_PART_MAX_BYTES = 2 * 1024 * 1024
router.post('/:name/parts/transient', requireOperatorWrite, async (req, res) => {
  try {
    const name = req.params.name
    if (!await readProject(name)) return res.status(404).json({ ok: false, error: `No project "${name}"` })
    let key, readMarkdown
    let extension = '.md'
    if (req.body?.sourceProject) {
      // Another project's document is a source Part, never a copy here.
      return res.status(400).json({ ok: false, error: `${name}: a document of ${req.body.sourceProject} opens as a source Part (POST /parts), not a transient copy` })
    } else if (typeof req.body?.checkoutPath === 'string') {
      // A file of this project's own checkout, opened from its app link before
      // any root reaches it. POST /parts with the same checkoutPath links it.
      const file = req.body.checkoutPath.trim()
      if (!file || file.startsWith('/') || file.includes('\\') || file.split('/').some(part => !part || part === '.' || part === '..')
        || !/\.(md|markdown)$/i.test(file)) {
        return res.status(400).json({ ok: false, error: `${name}: ${JSON.stringify(req.body.checkoutPath)} is not a project-relative Markdown path` })
      }
      key = `checkout:${file}`
      readMarkdown = async () => {
        const text = await readProjectMarkdownSource(req, name, file)
        if (text === null) throw Object.assign(new Error(`${name}: no Markdown source at ${file}`), { status: 404 })
        return text
      }
    } else if (Number.isSafeInteger(Number(req.body?.event)) && Number(req.body.event) > 0 && req.body?.sourcePath) {
      key = `message:${Number(req.body.event)}:${req.body.sourcePath}`
      readMarkdown = async () => (await readMessageDocument(req, req.body)).text
    } else {
      const parsed = new URL(String(req.body?.sourceUrl || ''), 'https://tlda.invalid')
      const uploadPath = parsed.pathname === '/api/file' && parsed.searchParams.get('path')
      const upload = uploadPath ? resolveUploadPath(uploadPath) : ''
      if (!upload.startsWith(`${RESOLVED_UPLOAD_DIR}${sep}`) || !/\.(md|markdown|lean)$/i.test(upload)) {
        return res.status(400).json({ ok: false, error: `${name}: a transient part needs a shared Markdown or Lean upload or project document` })
      }
      if (/\.lean$/i.test(upload)) extension = '.lean'
      key = `upload:${basename(upload)}`
      readMarkdown = () => readFile(upload, 'utf8')
    }
    const root = projectPartsRoot(name)
    let manifest = await readProjectPartsManifest(name)
    const held = manifest.parts.find(part => part.metadata?.transientSource === key)
    if (held && await access(join(root, held.path)).then(() => true, () => false)) {
      if (req.body?.clicked === true) {
        const now = new Date()
        await utimes(join(root, held.path), now, now)
      }
      return res.json({ ok: true, partId: held.id, outputFile: markdownColumnFileForSource(held.path) })
    }
    const markdown = await readMarkdown()
    // Prune and evict, here and nowhere else: a write first deletes this
    // project's transient parts older than a day, then the least recently used
    // while over either bound, never the one for this source. Committed
    // documents and ordinary parts are never touched.
    const cutoff = Date.now() - TRANSIENT_PART_MAX_AGE_MS
    const kept = []
    const stale = []
    for (const part of manifest.parts) {
      if (part.metadata?.transient !== true || part.metadata.transientSource === key) continue
      const info = await stat(join(root, part.path)).catch(() => null)
      if (!info || info.mtimeMs < cutoff) stale.push(part)
      else kept.push({ part, used: info.mtimeMs, bytes: info.size })
    }
    kept.sort((a, b) => a.used - b.used)
    let count = kept.length + 1
    let bytes = kept.reduce((sum, entry) => sum + entry.bytes, Buffer.byteLength(markdown))
    for (const entry of kept) {
      if (count <= TRANSIENT_PART_MAX_COUNT && bytes <= TRANSIENT_PART_MAX_BYTES) break
      stale.push(entry.part)
      count -= 1
      bytes -= entry.bytes
    }
    if (stale.length) {
      for (const part of stale) await rm(join(root, part.path), { force: true })
      manifest = { ...manifest, parts: manifest.parts.filter(part => !stale.includes(part)) }
    }
    const id = randomUUID()
    const path = `parts/${id}${extension}`
    await mkdir(join(root, 'parts'), { recursive: true })
    await writeFile(join(root, path), markdown)
    const title = typeof req.body?.title === 'string' && req.body.title ? req.body.title : basename(path)
    await writeProjectPartsManifest(name, {
      ...manifest,
      parts: [...manifest.parts.filter(part => part !== held),
        createProjectPartRecord({ id, kind: 'text', path, title, metadata: { transient: true, transientSource: key } })],
    })
    res.json({ ok: true, partId: id, outputFile: markdownColumnFileForSource(path) })
  } catch (error) {
    res.status(error.status || 500).json({ ok: false, error: error?.message || String(error) })
  }
})

// Parts available to open, independently of the project's primary document.
router.get('/:name/parts', requireRead, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  const columns = await listProjectPartColumns(req.params.name)
  // Clicked files are durable document roots in project source, not copies
  // in the parts manifest. List them at their actual served address.
  let computedRoots
  for (const root of normalizeDocumentRoots(project.documentRoots, project)) {
    // The built document's own first root is its pages, not a part.
    if (root.path === firstDeclaredRoot(project, buildFormatOf(project))) continue
    if (root.format !== 'markdown') {
      // Older declarations can carry the parent TeX project's svg tag.
      // Use the same computed identity as Files and the Markdown reader.
      if (root.format !== 'svg' || !/\.(md|markdown)$/i.test(root.path)) continue
      computedRoots ??= await projectDocumentRoots(req.params.name, { project })
      if (!computedRoots.some(doc => doc.path === root.path && doc.format === 'markdown')) continue
    }
    const outputFile = markdownColumnFileForSource(root.path)
    if (columns.some(column => column.file === outputFile)) continue
    const column = await markdownProjectRootColumn(req.params.name, root.path)
    if (column) columns.push(column)
  }
  columns.push(...await declaredLeanColumns(req.params.name, { project }))
  res.json(pageInfoFromDocumentColumns(req.params.name, columns))
})

// Refresh the managed task document as a first-class project part. Unlike the
// generic markdown artifact route, this preserves tlda-kind: task-doc so the
// markdown renderer installs the task controls.
router.post('/:name/task-doc/refresh', requireOperatorWrite, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  const fleetStore = req.app?.locals?.fleetStore
  if (!fleetStore) return res.status(503).json({ ok: false, error: 'Fleet store not available' })

  try {
    const isStatusDoc = req.params.name === 'status'
    const sourceFleetStore = await taskDocFleetSource(fleetStore, {
      boundedTasksLimit: isStatusDoc ? STATUS_TASK_DOC_ROW_LIMIT : null,
    })
    const page = isStatusDoc && typeof sourceFleetStore.getActiveTasksPage === 'function'
      ? sourceFleetStore.getActiveTasksPage({ limit: STATUS_TASK_DOC_ROW_LIMIT })
      : null
    const taskTotal = isStatusDoc && typeof sourceFleetStore.getActiveTaskCount === 'function'
      ? sourceFleetStore.getActiveTaskCount()
      : null
    const result = await materializeTaskDocs({
      fleetStore: sourceFleetStore,
      projectNames: [req.params.name],
      globalProjectNames: isStatusDoc ? [req.params.name] : [],
      taskRows: page?.tasks || null,
      taskTotal,
      useProjectPartsRoot: true,
      writeGlobal: false,
      changes: [{ type: 'refresh', description: `refresh task doc for ${req.params.name}` }],
      checkpoint: checkpointProjectPartWritebackOffloop,
    })
    const touched = result.touchedDirs?.includes(projectPartsRoot(req.params.name)) || false
    emitGlobalEvent('project-changed', { name: req.params.name })
    res.json({
      ok: true,
      project: req.params.name,
      touched,
      taskCount: isStatusDoc
        ? result.taskTotal
        : result.tasks.filter(task => task.projectName === req.params.name).length,
      part: {
        id: TASK_DOC_PROJECT_ID,
        kind: 'task-doc',
        path: TASK_DOC_FILENAME,
        outputFile: markdownColumnFileForSource(TASK_DOC_FILENAME),
      },
    })
  } catch (e) {
    res.status(500).json({ ok: false, error: e?.message || String(e) })
  }
})

// Remove a project part (its file + manifest entry) and tell open viewers to
// reload so the removed column disappears from the canvas.
router.delete('/:name/parts', requireOperatorWrite, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  const ids = Array.isArray(req.body?.ids)
    ? [...new Set(req.body.ids.map(id => String(id || '').trim()).filter(Boolean))]
    : []
  if (!ids.length) return res.status(400).json({ error: 'ids must be a non-empty array' })

  const root = projectPartsRoot(req.params.name)
  const manifest = await readProjectPartsManifest(req.params.name)
  const byId = new Map(manifest.parts.map(part => [part.id, part]))
  const missing = ids.filter(id => !byId.has(id))
  if (missing.length) return res.status(404).json({ error: 'Part not found', missing })

  for (const id of ids) {
    const part = byId.get(id)
    // A source Part holds no file here: its path is the other project's.
    const targetPath = isSourcePart(part) ? '' : String(part.path || part.storage?.path || '')
    if (targetPath && !targetPath.startsWith('/') && !targetPath.split('/').includes('..')) {
      const localPath = join(root, targetPath)
      if (await pathExists(localPath)) await rm(localPath)
    }
  }
  const deleted = new Set(ids)
  await writeProjectPartsManifest(req.params.name, {
    ...manifest,
    parts: manifest.parts.filter(part => !deleted.has(part.id)),
  })
  for (const id of ids) sourcePartsIndex.remove(req.params.name, id)
  res.json({ ok: true, deleted: ids })
})

router.delete('/:name/parts/:id', requireOperatorWrite, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  const root = projectPartsRoot(req.params.name)
  const manifest = await readProjectPartsManifest(req.params.name)
  const part = manifest.parts.find(p => p.id === req.params.id)
  if (!part) return res.status(404).json({ error: 'Part not found' })
  const targetPath = isSourcePart(part) ? '' : String(part.path || part.storage?.path || '')
  if (targetPath && !targetPath.startsWith('/') && !targetPath.split('/').includes('..')) {
    const localPath = join(root, targetPath)
    if (await pathExists(localPath)) await rm(localPath)
  }
  await writeProjectPartsManifest(req.params.name, {
    ...manifest,
    parts: manifest.parts.filter(p => p.id !== req.params.id),
  })
  sourcePartsIndex.remove(req.params.name, req.params.id)
  res.json({ ok: true, deleted: req.params.id })
})

// Read a project-owned markdown artifact part. With ?version=<git hash>, reads
// the immutable bytes from that project source repo version instead of the
// current overwritten file.
router.get('/:name/parts/:partId/markdown', requireRead, async (req, res) => {
  try {
    const project = await readProject(req.params.name)
    if (!project) return res.status(404).json({ ok: false, error: 'Project not found' })
    const root = projectPartsRoot(req.params.name)
    const manifest = await readProjectPartsManifest(req.params.name)
    const part = manifest.parts.find(p => p.id === req.params.partId)
    if (!part) return res.status(404).json({ ok: false, error: 'Part not found' })
    if (isSourcePart(part)) {
      return res.status(409).json({ ok: false, error: `Part ${part.id} is a live window onto ${part.storage.project}; it stores no Markdown here` })
    }
    const targetPath = String(part.path || part.storage?.path || '')
    if (!targetPath || targetPath.startsWith('/') || targetPath.split('/').includes('..')) {
      return res.status(400).json({ ok: false, error: 'Project part has invalid path' })
    }

    const version = typeof req.query.version === 'string' ? req.query.version.trim() : ''
    let markdown
    if (version) {
      if (!/^[0-9a-f]{7,40}$/i.test(version)) {
        return res.status(400).json({ ok: false, error: 'Invalid project part version' })
      }
      ;({ stdout: markdown } = await execFileAsync('git', ['show', `${version}:${targetPath}`], {
        cwd: root,
        encoding: 'utf8',
      }))
    } else {
      markdown = await readFile(join(root, targetPath), 'utf8')
    }

    res.type('text/markdown').send(markdown)
  } catch (e) {
    const message = e?.message || String(e)
    const status = /not found|exists on disk|Path .* does not exist/i.test(message) ? 404 : 500
    res.status(status).json({ ok: false, error: message })
  }
})

// Read and rename the linked checkout through its owning machine.
router.get('/:name/directory', requireRead, async (req, res) => {
  try {
    if (!await readProject(req.params.name)) return res.status(404).json({ error: 'Project not found' })
    const send = req.app?.locals?.sendProjectSourceDaemon
    if (!send) return res.status(503).json({ error: 'Project source daemon routing is not configured' })
    res.json(await send(req.params.name, 'project-source-directory'))
  } catch (error) { res.status(409).json({ error: error.message }) }
})

router.patch('/:name/directory', requireOperatorWrite, async (req, res) => {
  const { directoryName, destinationDir = null, expectedSourceDir, bindingId } = req.body || {}
  const validDestination = destinationDir !== null
    ? typeof destinationDir === 'string' && isAbsolute(destinationDir) && destinationDir === destinationDir.trim()
      && !destinationDir.includes('\0') && !directoryName
    : typeof directoryName === 'string' && !!directoryName.trim() && directoryName === directoryName.trim()
      && directoryName !== '.' && directoryName !== '..' && !/[/\\\0]/.test(directoryName)
  if (!validDestination || typeof expectedSourceDir !== 'string' || !expectedSourceDir || typeof bindingId !== 'string' || !bindingId) {
    return res.status(400).json({ error: 'One directory name or absolute destination, and the current source directory and binding, are required' })
  }
  try {
    if (!await readProject(req.params.name)) return res.status(404).json({ error: 'Project not found' })
    const send = req.app?.locals?.sendProjectSourceDaemon
    if (!send) return res.status(503).json({ error: 'Project source daemon routing is not configured' })
    const renamed = await send(req.params.name, 'project-source-rename-directory', {
      ...(destinationDir === null ? { directoryName } : { destinationDir }), expectedSourceDir, bindingId,
    })
    emitGlobalEvent('project-changed', { name: req.params.name })
    res.json({ ok: true, ...renamed })
  } catch (error) { res.status(409).json({ error: error.message }) }
})

function bookProjectIdentity(project) {
  return Object.fromEntries(['archived', 'completedBook', 'documentRoots']
    .map(field => [field, project[field]]))
}

// A book chapter's completion and Edit act on its place in the primary book, so
// they need it to be a member with its retained page. An item outside the
// chapter list (a homework, a deck) has no book page; its own project output is
// what readers open, and completion leaves that in place. Merging an active
// item's branch into course main (merge-book) needs only the book whose course
// checkout it merges into. In every case the daemon still refuses an item that
// does not share that course's history, or whose branch lacks accepted work.
//
// requireMember: true, a member only; false, any active item (merge-book);
// 'if-member', a member's rules for a member and the item rules otherwise
// (completion and Edit).
async function bookActionContext(name, completed, { requireMember = true } = {}) {
  const project = await readProject(name)
  const primary = (await deriveBookCollections()).collections.find(collection => collection.primary)
  const member = primary?.members.find(member => member.name === name)
  if (!requireMember) {
    if (!project || project.archived || !primary) {
      throw new Error(`${name}: merging into course main requires an active project and a primary book (${!project ? 'no such project' : project.archived ? 'the project is archived' : 'no primary book'})`)
    }
  } else if (requireMember === 'if-member' && project && primary && !member) {
    if (!!project.archived !== completed || !!project.completedBook !== completed
      || (completed && project.completedBook.book !== primary.owner)) {
      throw new Error(`${name}: ${completed ? 'Edit' : 'completion'} of an item outside the book's chapter list requires a ${completed ? 'completed' : 'current active'} item of the primary book's course`)
    }
  } else if (!project || !member || member.state !== 'linked' || !!member.completed !== completed
    || !!project.archived !== completed || !hasRetainedBookPage(name, member.item)) {
    throw new Error(`${name}: ${completed ? 'Edit' : 'completion'} requires a ${completed ? 'completed' : 'current active'} primary-book item with its own retained page`)
  }
  const acceptedRevision = projectRevisionStatus((await sourceLifecycleStore(name)).listRevisionLifecycles(name)).sourceRevision
  return { project, primary, member, acceptedRevision }
}

function sameBookActionContext(start, current, complete) {
  // A non-member's action does not depend on the book's chapter list, only on
  // still not being in it.
  if (start.primary.owner !== current.primary.owner || (start.member && start.primary.manifestRev !== current.primary.manifestRev)
    || start.member?.item !== current.member?.item || (complete && start.acceptedRevision !== current.acceptedRevision)) {
    throw new Error(`${start.project.name}: accepted source or primary membership changed while its book action was pending; project metadata was preserved`)
  }
}

function serializeBookPublication(project, book, operation) {
  const names = [...new Set([project, book])].sort()
  const next = index => index === names.length ? operation() : serializedPublication(names[index], () => next(index + 1))
  return next(0)
}

// The final check and write for a book action. Admissions record accepted heads
// in the build queue's chain, not under the publication locks, so both heads
// are compared, and the record written, while that chain is held.
function commitBookAction(start, heads, updates) {
  return withBuildAdmissionsHeld(async () => {
    for (const [name, expected] of Object.entries(heads)) {
      const current = projectRevisionStatus((await sourceLifecycleStore(name)).listRevisionLifecycles(name)).sourceRevision
      if (current !== expected) {
        throw new Error(`${start.project.name}: accepted source changed for ${name} while its book action was pending (expected ${expected}, current ${current}); project metadata was preserved`)
      }
    }
    return updateProject(start.project.name, updates, { expected: bookProjectIdentity(start.project) })
  })
}

function refuseCompletedBookItem(project) {
  if (project?.completedBook) {
    throw Object.assign(new Error(`${project.name}: this is a completed book item; use Edit to return it to editing`), { status: 409 })
  }
}

// Merge the accepted item branch without completing the item. The existing
// daemon audit owns the Git merge; only completion calls its separate close.
router.post('/:name/merge-book', requireOperatorWrite, async (req, res) => {
  try {
    const mergedBook = await serializeProjectStoreOperation(req.params.name, async () => {
      const start = await bookActionContext(req.params.name, false, { requireMember: false })
      const send = req.app?.locals?.sendProjectSourceDaemon
      if (!send) throw new Error('Project source daemon routing is not configured')
      return serializeBookPublication(start.project.name, start.primary.owner, async () => {
        const merged = await send(start.project.name, 'project-book-completion', {
          book: start.primary.owner, acceptedRevision: start.acceptedRevision, mergeIntoMain: true,
        })
        if (merged?.book !== start.primary.owner || merged.branch !== `tlda/${start.project.name}`
          || !merged.revision || !merged.courseBindingId) {
          throw new Error(`${start.project.name}: the source daemon did not confirm its merged course branch`)
        }
        return merged
      })
    })
    res.json({ ok: true, mergedBook })
  } catch (error) {
    res.status(error.status || 409).json({ error: error.message })
  }
})

// Archive/unarchive project. Related book actions use the existing per-project
// store serialization; ordinary Archive keeps its existing mutation/response.
router.patch('/:name/archive', requireOperatorWrite, async (req, res) => {
  try {
    const { archived, completeBook } = req.body
    if (completeBook === true && archived !== true) return res.status(400).json({ error: 'Completing a book item requires archived: true' })
    const result = await serializeProjectStoreOperation(req.params.name, async () => {
      if (completeBook !== true) {
        refuseCompletedBookItem(await readProject(req.params.name))
        return { project: await updateProject(req.params.name, { archived: !!archived }) }
      }
      const start = await bookActionContext(req.params.name, false, { requireMember: 'if-member' })
      const send = req.app?.locals?.sendProjectSourceDaemon
      if (!send) throw new Error('Project source daemon routing is not configured')
      const audited = await send(start.project.name, 'project-book-completion', { book: start.primary.owner, acceptedRevision: start.acceptedRevision })
      if (audited?.book !== start.primary.owner || !audited.branch || !audited.revision || !audited.courseBindingId) {
        throw new Error(`${start.project.name}: the source daemon did not confirm its completed course branch`)
      }
      const committed = await serializeBookPublication(start.project.name, start.primary.owner, async () => {
        sameBookActionContext(start, await bookActionContext(start.project.name, false, { requireMember: 'if-member' }), true)
        const completedBook = { ...audited, id: randomUUID() }
        const project = await commitBookAction(start,
          { [start.project.name]: start.acceptedRevision, ...(start.member ? { [start.primary.owner]: start.primary.manifestRev } : {}) },
          { archived: true, completedBook })
        return { project, completedBook }
      })
      await send(start.project.name, 'project-book-completion-close', {
        completedBook: committed.completedBook,
      })
      return committed
    })
    // Only the completion is announced; ordinary Archive keeps its silent write.
    if (result.completedBook) emitGlobalEvent('project-changed', { name: req.params.name })
    res.json({ ok: true, archived: result.project.archived, ...(result.completedBook ? { completedBook: result.completedBook } : {}) })
  } catch (e) {
    res.status(e.status || (req.body?.completeBook === true ? 409 : 404)).json({ error: e.message })
  }
})

// Reading a completed item never creates a checkout. Only this explicit Edit
// request returns it to active work, after the owning daemon confirms linking.
router.post('/:name/edit', requireOperatorWrite, async (req, res) => {
  let linked = null
  try {
    const document = await serializeProjectStoreOperation(req.params.name, async () => {
      const start = await bookActionContext(req.params.name, true, { requireMember: 'if-member' })
      const send = req.app?.locals?.sendProjectSourceDaemon
      if (!send) throw new Error('Project source daemon routing is not configured')
      const result = await send(start.primary.owner, 'project-book-edit', {
        bindingId: start.project.completedBook.courseBindingId, itemProject: start.project.name,
        completedBook: start.project.completedBook, projectMetadata: start.project,
      })
      if (result?.project !== start.project.name || !result.workBranch?.ok || result.branch !== start.project.completedBook.branch
        || typeof result.sourceDir !== 'string') {
        throw new Error(`${start.project.name}: the source daemon did not confirm its restored editing checkout`)
      }
      linked = result
      return serializeBookPublication(start.project.name, start.primary.owner, async () => {
        sameBookActionContext(start, await bookActionContext(start.project.name, true, { requireMember: 'if-member' }), false)
        return commitBookAction(start, start.member ? { [start.primary.owner]: start.primary.manifestRev } : {}, { archived: false, completedBook: null })
      })
    })
    emitGlobalEvent('project-changed', { name: req.params.name })
    res.json({ ok: true, ...linked, document })
  } catch (error) {
    const message = linked ? `${req.params.name}: checkout ${linked.sourceDir} on ${linked.branch} was prepared and retained, but Edit could not confirm the project-state update: ${error.message}` : error.message
    res.status(409).json({ error: message })
  }
})

// Correct a project's display title.
//
// The title is recorded once at creation and is never re-derived from the
// document, so a renamed paper keeps its original title everywhere the project
// is listed. This is the only way to bring the two back into agreement.
router.patch('/:name/title', requireOperatorWrite, async (req, res) => {
  const title = typeof req.body?.title === 'string' ? req.body.title.trim() : ''
  if (!title) return res.status(400).json({ error: 'title must be a non-empty string' })
  try {
    const project = await updateProject(req.params.name, { title, titleEdited: true })
    if (!project) return res.status(404).json({ error: `Project ${req.params.name} not found` })
    emitGlobalEvent('project-changed', { name: req.params.name })
    res.json({ ok: true, title: project.title })
  } catch (e) {
    res.status(404).json({ error: e.message })
  }
})

router.patch('/:name/star', requireOperatorWrite, async (req, res) => {
  try {
    const { starred } = req.body
    const updates = { starred: !!starred }
    if (updates.starred) updates.archived = false
    // Starring unarchives, so a completed book item returns only through Edit.
    const project = await serializeProjectStoreOperation(req.params.name, async () => {
      if (updates.starred) refuseCompletedBookItem(await readProject(req.params.name))
      return updateProject(req.params.name, updates)
    })
    res.json({ ok: true, starred: project.starred, archived: project.archived })
  } catch (e) {
    res.status(e.status || 404).json({ error: e.message })
  }
})

// Toggle autoSync (git mirror sync)
router.patch('/:name/auto-sync', requireOperatorWrite, async (req, res) => {
  try {
    const { autoSync } = req.body
    const project = await updateProject(req.params.name, { autoSync: !!autoSync })
    res.json({ ok: true, autoSync: project.autoSync })
  } catch (e) {
    res.status(404).json({ error: e.message })
  }
})

// Delete project
router.delete('/:name', requireOperatorWrite, async (req, res) => {
  try {
    await deleteProjectAndBuildSubmissions(req.params.name, undefined, req.app.locals.sourceRoomDaemon)
    res.json({ ok: true })
  } catch (e) {
    res.status(404).json({ error: e.message })
  }
})

/**
 * The project's documents, COMPUTED from its tree.
 *
 * Skip, 2026-08-26: *"document roots is just a computed property of the git
 * branch"*, *"just have an endpoint that returns a list"*, and the rule --
 * *"create the directed include graph. roots are roots"*, with *"xr = link"*.
 *
 * The stored `documentRoots` this will replace is written once at link time and
 * appended to by the chat click-adopt path, and **nothing ever recomputes it**.
 * So a project's idea of its own documents is a snapshot of the moment somebody
 * linked it: add a paper to the branch and the project still describes the old
 * tree.
 *
 * Read-only and additive on purpose. The stored field still exists and is still
 * what everything reads; this is the list to point them at, one at a time,
 * before it is deleted.
 */
router.get('/:name/document-roots', requireRead, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: `No project "${req.params.name}"` })
  try {
    res.json({ documentRoots: await projectDocumentRoots(req.params.name) })
  } catch (e) {
    res.status(500).json({ error: `Could not read the source tree for "${req.params.name}": ${e.message}` })
  }
})

// Adoption is additive; explicit relinking above still replaces the selection.
router.post('/:name/document-roots', requireOperatorWrite, async (req, res) => {
  try {
    const project = await addProjectDocumentRoot(req.params.name, req.body?.path)
    emitGlobalEvent('project-changed', { name: project.name })
    res.json({ documentRoots: project.documentRoots })
  } catch (error) {
    res.status(error.status || 409).json({ error: error.message })
  }
})

router.patch('/:name/source-owner', requireOperatorWrite, teachingGate('relink'), async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  const raw = req.body?.sourceOwner
  // Explicit null clears the projection flag. Non-null values retain the
  // existing set path below: clearing must be deliberate, never a missing
  // field. The merge-only store records the null rather than deleting the
  // key, which every reader treats as absent.
  if (raw === null) {
    const updated = await updateProject(req.params.name, { sourceOwner: null })
    emitGlobalEvent('project-changed', { name: req.params.name })
    res.json({ ok: true, project: updated })
    return
  }
  const sourceOwner = String(raw || '').trim()
  if (!sourceOwner) return res.status(400).json({ error: 'sourceOwner is required' })
  if (sourceOwner === req.params.name) return res.status(400).json({ error: 'A project cannot own its own source projection' })
  if (!await readProject(sourceOwner)) return res.status(400).json({ error: `Source owner ${sourceOwner} does not exist` })
  const updated = await updateProject(req.params.name, { sourceOwner })
  emitGlobalEvent('project-changed', { name: req.params.name })
  res.json({ ok: true, project: updated })
})

// The files of the project's current accepted source revision: exactly the set
// /source/:file serves with a revision identity. `/files` walks the checkout,
// which can be empty for a project held by the revision store, or wider than
// what the revision holds. `files` is null when the project has no revision.
router.get('/:name/source-files', requireRead, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  const lifecycle = await sourceLifecycleStore(req.params.name)
  const head = await (await lifecycle.gitRepository()).head(req.params.name)
  const revision = head ? await lifecycle.readRevision(head) : null
  res.json({ sourceRevision: revision ? head : null, files: revision ? revision.manifest : null })
})

// List source files
router.get('/:name/files', requireRead, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  const files = await listSourceFiles(req.params.name)
  const output = req.query.markdownOutput
  if (typeof output === 'string' && output.endsWith('.html')) {
    // A linked document can be served lazily without being a document root.
    // Only the served column identifies its source. Use the accepted tree to
    // rule out two source paths sharing the same output or a parts-root alias.
    const name = req.params.name
    const documents = []
    if (output.startsWith('/') || output.includes('\\') || output.startsWith('history/') || output.split('/').some(part => !part || part === '..' || part === '.')) {
      return res.json({ files, documents })
    }
    const { liveMarkdownColumnForPage } = await import('../lib/historical-markdown.mjs')
    const column = await liveMarkdownColumnForPage(name, project, output)
    if (!column) return res.json({ files, documents })
    const git = await (await sourceLifecycleStore(name)).gitRepository()
    const head = await git.head(name)
    const accepted = head ? (await git.readManifest(head)).map(entry => entry.path) : files
    const partId = column.metadata?.partId
    const parts = await readProjectPartsManifest(name)
    const otherPart = parts.parts.some(part => part.id !== partId && !isSourcePart(part)
      && markdownColumnFileForSource(part.path || part.storage?.path) === output)
    const otherSource = [...files, ...accepted].some(path => (partId || path !== column.sourceFile)
      && /\.(md|markdown)$/i.test(path) && markdownColumnFileForSource(path) === output)
    if (!otherSource && !otherPart && (partId || accepted.includes(column.sourceFile))) {
      documents.push({ sourceFile: column.sourceFile, outputFile: column.file, title: column.title, format: column.format,
        ...(partId && { partId }) })
    }
    return res.json({ files, documents })
  }
  const rootDocuments = await projectDocumentRoots(req.params.name)
  // A TeX root in a project whose build does not compile TeX is listed at its
  // source page (unbuiltTexColumns), not at pages that will never exist.
  // A TeX root is unbuilt here when TeX does not own the build (other-documents.mjs).
  const texUnbuilt = buildFormatOf(project) !== 'svg'
  const documents = []
  for (const root of rootDocuments) {
    if (root.format === 'markdown') {
      const document = await markdownProjectRootColumn(req.params.name, root.path)
      if (document && !documents.some(existing => existing.sourceFile === document.sourceFile)) {
        documents.push({ sourceFile: document.sourceFile, outputFile: document.outputFile, title: document.title, format: 'markdown' })
      }
      continue
    }
    const unbuilt = root.format === 'svg' && texUnbuilt
      ? unbuiltSourcePageFile(root.path.replace(/\\/g, '/').replace(/^\.?\//, ''))
      : null
    if (unbuilt) {
      documents.push({ sourceFile: root.path, outputFile: unbuilt, title: root.path.split('/').pop(), format: 'tex-source' })
      continue
    }
    const rootBase = root.path.split('/').pop()
    const outputFile = root.format === 'svg'
      ? `${rootBase.replace(/\.tex$/i, '')}-page-1.svg`
      : root.path.replace(/\.(?:tex|qmd|md|markdown|html|htm)$/i, '.html')
    documents.push({
      sourceFile: root.path,
      outputFile,
      title: root.path.split('/').pop().replace(/\.[^.]+$/, ''),
      format: root.format,
    })
  }
  // A filed Lean document is a declared root only; the computed roots above
  // never infer one from its extension.
  for (const column of await declaredLeanColumns(req.params.name, { project })) {
    documents.push({ sourceFile: column.sourceFile, outputFile: column.outputFile, title: column.title, format: 'lean' })
  }
  res.json({ files, documents })
})

router.post('/:name/source-room/files', requireOperatorWrite, async (req, res) => {
  const daemon = req.app?.locals?.sourceRoomDaemon
  if (!daemon?.submitFiles) return res.status(503).json({ ok: false, error: 'source-room Git submission is not configured' })
  try {
    const result = await daemon.submitFiles(req.params.name, req.body || {})
    res.status(result.status).json(result.body)
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message })
  }
})

router.get('/:name/source-head', requireRead, async (req, res) => {
  try {
    const git = await (await sourceLifecycleStore(req.params.name)).gitRepository()
    res.json({ revision: await git.head(req.params.name) })
  } catch (error) {
    res.status(404).json({ error: error.message })
  }
})

/**
 * The document closure at one revision, or null when the revision's own tree
 * already is that closure.
 *
 * **An accepted revision needs no work, and that is not an optimisation, it is
 * what accepting means.** The daemon submits the closure and nothing else, so
 * an accepted revision's tree IS the document. A plain commit from the
 * author's checkout is the other case: `cf27f37a` on `bregman-duality` carries
 * 1,899 paths -- `.DS_Store`, Playwright screenshots, `.outlines/` drafts,
 * `.bak-` files -- of which the document is two. Comparing that tree against
 * an accepted one reported about 1,898 deletions, and every one of them was a
 * file that had never been part of the document. Told to a man checking
 * whether agents had wrecked his paper, that is the worst sentence this
 * surface can produce, and it is false.
 *
 * Nothing here computes a closure of its own. `scanTexDependencyClosure` and
 * `scanMarkdownDependencyClosure` already do it from a directory, and
 * extracting a tree to scan the extraction is the move the daemon's project
 * sync already makes. Membership of the accepted set is read exactly the way
 * this file's build-status route reads it, from the lifecycle journal.
 *
 * A declared root absent at this revision contributes nothing rather than
 * failing: a document that did not exist yet is a fact about that revision,
 * not an error. A root that was merely RENAMED is resolved to the name the
 * revision carries, so its closure is found rather than silently empty.
 */
async function documentClosureAt(name, project, revision, lifecycle) {
  const accepted = lifecycle.listRevisionLifecycles(name)
    .some(entry => entry.sourceRevision === revision)
  if (accepted) return null

  const declared = (project.documentRoots || [])
    .map(root => (typeof root === 'string' ? root : root?.path))
    .filter(Boolean)
  if (declared.length === 0) return null

  const { checkoutSource, historicalMainFile } = await import('../lib/shadow-repo.mjs')
  const { scanTexDependencyClosure } = await import('../../shared/tex-deps.mjs')
  const { scanMarkdownDependencyClosure } = await import('../../shared/markdown-deps.mjs')

  const tree = await checkoutSource(name, revision)
  try {
    const closure = new Set()
    const pending = []
    for (const root of declared) {
      try {
        pending.push(await historicalMainFile(name, revision, root, tree))
      } catch {
        // Absent at this revision. Not an error: it is simply not part of the
        // document as this revision had it.
      }
    }
    const scanned = new Set()
    while (pending.length) {
      const document = pending.shift()
      if (scanned.has(document)) continue
      scanned.add(document)
      closure.add(document)
      const found = /\.tex$/i.test(document)
        ? scanTexDependencyClosure(document, tree)
        : scanMarkdownDependencyClosure(document, tree)
      for (const file of found.files) {
        closure.add(file)
        if (/\.(tex|md|markdown|qmd)$/i.test(file) && !scanned.has(file)) pending.push(file)
      }
    }
    return closure
  } finally {
    await rm(tree, { recursive: true, force: true })
  }
}

// The accepted Git tree is the source closure, including figure inputs/media.
router.get('/:name/source-changes', requireRead, async (req, res) => {
  const { base, head } = req.query
  if (![base, head].every(revision => typeof revision === 'string' && /^[0-9a-f]{40}$/i.test(revision))) {
    return res.status(400).json({ error: 'base and head must be full source revision hashes' })
  }
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  try {
    const lifecycle = await sourceLifecycleStore(req.params.name)
    const git = await lifecycle.gitRepository()
    const accepted = await git.head(req.params.name)
    if (!await git.isAncestor(base, accepted) || !await git.isAncestor(head, accepted)) {
      return res.status(409).json({ error: `Cannot compare ${base} to ${head}: both revisions must belong to this project's accepted source history` })
    }
    const { changed, deleted } = await git.diffRevisions(base, head)

    // Scoped to the document on BOTH sides. A path reported as changed has to
    // be part of the document as `head` has it; a path reported as deleted has
    // to have been part of it as `base` had it. A file that was never in the
    // document therefore cannot be reported as removed from it -- the claim is
    // not softened or counted down, it is not made. A null closure means that
    // side's tree already is the document, which is what an accepted revision's
    // tree is.
    const [headClosure, baseClosure] = await Promise.all([
      documentClosureAt(req.params.name, project, head, lifecycle),
      documentClosureAt(req.params.name, project, base, lifecycle),
    ])
    res.set('Cache-Control', 'no-store')
    res.json({
      base,
      head,
      changed: headClosure ? changed.filter(path => headClosure.has(path)) : changed,
      deleted: baseClosure ? deleted.filter(path => baseClosure.has(path)) : deleted,
    })
  } catch (error) {
    res.status(503).json({ error: `Source comparison unavailable: ${error.message}` })
  }
})

router.get('/:name/remotes', requireRead, async (req, res) => {
  const send = req.app?.locals?.sendProjectSourceDaemon
  if (!send) return res.status(503).json({ error: 'project source daemon routing is not configured' })
  try {
    const remotes = await send(req.params.name, 'project-git-remote', {
      operation: 'list',
      fetch: req.query.fetch === '1' || req.query.fetch === 'true',
    })
    // Tokens carry no level: an admitted caller is admitted everywhere. The
    // daemon's own per-remote writability still applies below.
    const writable = true
    res.json({
      project: req.params.name,
      writable,
      remotes: remotes.map(remote => ({
        ...remote,
        writable: remote.writable === false ? false : writable,
        branches: remote.branches.map(branch => ({
          ...branch,
          writable: remote.writable === false || branch.writable === false ? false : writable,
        })),
      })),
    })
  } catch (error) {
    res.status(503).json({ error: error.message })
  }
})

router.post('/:name/remotes', requireOperatorWrite, async (req, res) => {
  const send = req.app?.locals?.sendProjectSourceDaemon
  if (!send) return res.status(503).json({ error: 'project source daemon routing is not configured' })
  const operation = String(req.body?.operation || '')
  if (!['add', 'pull', 'push', 'checkout'].includes(operation)) {
    return res.status(400).json({ error: 'operation must be add, pull, push, or checkout' })
  }
  try {
    const result = await send(req.params.name, 'project-git-remote', {
      ...req.body,
      project: req.params.name,
      operation,
    })
    res.json({ ok: true, project: req.params.name, operation, result })
  } catch (error) {
    res.status(409).json({ ok: false, error: error.message })
  }
})

router.delete('/:name/remotes/:remote', requireOperatorWrite, async (req, res) => {
  const send = req.app?.locals?.sendProjectSourceDaemon
  if (!send) return res.status(503).json({ error: 'project source daemon routing is not configured' })
  try {
    const result = await send(req.params.name, 'project-git-remote', {
      operation: 'delete', name: req.params.remote,
    })
    res.json({ ok: true, project: req.params.name, operation: 'delete', result })
  } catch (error) {
    res.status(409).json({ ok: false, error: error.message })
  }
})

/**
 * The commits a proposer lacks, so that a refusal is recoverable.
 *
 * **Without this the 409 is a dead end that reads as working.** A refusal names
 * `currentRevision`, and the proposer is told to rebase onto it -- but it cannot
 * rebase onto a commit whose objects it does not have, and the accept that beat
 * it is by definition somebody else's commit. The replica fan-out does not close
 * this: it ships blobs and manifests, not git objects.
 *
 * The mirror does eventually deliver the objects, on accept, to every bound
 * checkout. That is a race, not a mechanism: the 409 can arrive first, and a
 * recovery path that works only when it loses the race is the shape this
 * replacement exists to remove. So the proposer asks, and is answered now.
 *
 * `have` is what the proposer holds, so the bundle is `have..source` -- and it
 * carries the refused ref too, because a proposer that wants to show somebody
 * what was refused needs the commit, not the sha.
 */
// A reader entry may name Markdown outside the synchronized document closure.
// Read it without adoption: viewing must not stage, submit or extend roots.
// A project-relative Markdown file's current text: the accepted source when it
// holds the file, else the bound checkout (a file no root reaches yet). Null
// when neither has it.
async function readProjectMarkdownSource(req, name, file) {
  const lifecycle = await sourceLifecycleStore(name)
  const current = await lifecycle.readCurrentFile(file)
  if (current?.content != null) return current.content.toString('utf8')
  const send = req.app?.locals?.sendProjectSourceDaemon
  if (!send) return null
  try {
    return (await send(name, 'project-git-remote', { operation: 'read-checkout-markdown', file })).content
  } catch (error) {
    if (error.code === 'ENOENT' || /ENOENT/.test(error.message)) return null
    throw error
  }
}

router.get('/:name/markdown-preview', requireRead, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  const page = String(req.query.page || '')
  if (!page || page.startsWith('/') || page.includes('\\') || page.split('/').some(part => !part || part === '..' || part === '.') || !/\.(html|md|markdown)$/i.test(page)) {
    return res.status(400).json({ error: 'a project-relative Markdown page is required' })
  }
  const candidates = /\.html$/i.test(page)
    ? ['.md', '.markdown'].map(extension => page.replace(/\.html$/i, extension))
    : [page]
  try {
    for (const file of candidates) {
      const source = await readProjectMarkdownSource(req, req.params.name, file)
      if (source === null) continue
      const { renderMarkdownColumnHtml } = await import('../lib/build-markdown.mjs')
      const { titleFromMarkdown } = await import('../lib/document-columns.mjs')
      const title = titleFromMarkdown(source) || file
      res.set('Cache-Control', 'no-store')
      return res.json({ file, title, html: renderMarkdownColumnHtml({ source, title, isTaskDoc: false }) })
    }
    return res.status(404).json({ error: `No Markdown source for ${page} in ${req.params.name}` })
  } catch (error) {
    return res.status(503).json({ error: `${req.params.name}: could not read ${page}: ${error.message}` })
  }
})

// Read a specific source file's content
// A tracked file whose bytes are not text is served as bytes. Reading one as
// UTF-8 rewrites it rather than mislabelling it -- every byte that is not
// valid UTF-8 becomes a three-byte replacement character -- so a project's
// own PDF, figure or archive came back through this route destroyed. Measured
// on 2026-10-30: a 3,011,384-byte PDF in source returned 5,116,755 bytes of
// `text/plain` under a different SHA-256, and the natural /docs URL 404s
// because that route serves the build's output directory rather than source.
//
// Text behaviour is unchanged, deliberately: every existing caller of this
// route reads text and the editor depends on exactly what it returns today,
// so the binary path is chosen by extension and nothing else moves. An
// extension this does not know stays on the text path it has always used.
const SOURCE_BINARY_TYPES = Object.freeze({
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tgz': 'application/gzip',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.sqlite': 'application/vnd.sqlite3',
  '.parquet': 'application/vnd.apache.parquet',
})

export function sourceBinaryContentType(filePath) {
  const name = String(filePath || '').toLowerCase()
  const dot = name.lastIndexOf('.')
  if (dot < 0) return null
  return SOURCE_BINARY_TYPES[name.slice(dot)] || null
}

router.get('/:name/source/:file', requireRead, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  try {
    const binaryType = sourceBinaryContentType(req.params.file)
    if (binaryType && !req.query.revision) {
      // Accepted source first, disk second, in the same order the text path
      // below uses. Reading disk directly would serve whatever the checkout
      // happens to hold, which is not the accepted revision whenever a newer
      // one has been admitted and not yet materialised -- the authority has to
      // be the same for a PDF as for a .tex (pic-route-reviewer, 10016037).
      // `readCurrentFile` already answers in bytes; only the text path decodes.
      const current = await (await sourceLifecycleStore(req.params.name)).readCurrentFile(req.params.file)
      const bytes = current
        ? current.content
        : await readSourceFileBytesAsync(req.params.name, req.params.file)
      if (bytes === null || bytes === undefined) return res.status(404).json({ error: 'File not found' })
      if (current) res.set('X-TLDA-Source-Revision', current.sourceRevision)
      res.set('Content-Type', binaryType)
      res.set('Content-Length', String(bytes.length))
      // RFC 5987 only: a bare `filename=` carries the name in the header's own
      // Latin-1 character set, so a Greek or Cyrillic basename is either
      // mangled or rejected outright. The encoded form is understood by every
      // browser that matters and is correct for any name.
      res.set('Content-Disposition', `${req.query.download === '1' ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(basename(req.params.file))}`)
      return res.send(bytes)
    }
    if (req.query.revision) {
      const revision = String(req.query.revision)
      const accepted = await (await sourceLifecycleStore(req.params.name)).readRevisionFile(revision, req.params.file)
      if (accepted !== null && accepted !== undefined) {
        res.set('X-TLDA-Source-Revision', revision)
        if (req.query.download === '1') res.attachment(basename(req.params.file))
        return res.set('Content-Type', 'text/plain; charset=utf-8').send(accepted)
      }
      const send = req.app?.locals?.sendProjectSourceDaemon
      if (!send) return res.status(503).json({ error: 'project source daemon routing is not configured' })
      const result = await send(req.params.name, 'project-git-remote', {
        operation: 'read-file',
        revision,
        file: req.params.file,
      })
      res.set('X-TLDA-Source-Revision', result.revision)
      if (req.query.download === '1') res.attachment(basename(req.params.file))
      return res.set('Content-Type', 'text/plain; charset=utf-8').send(result.content)
    }
    const current = await (await sourceLifecycleStore(req.params.name)).readCurrentFile(req.params.file)
    if (current) {
      if (current.content === null) return res.status(404).json({ error: 'File not found' })
      res.set('X-TLDA-Source-Revision', current.sourceRevision)
      if (req.query.download === '1') res.attachment(basename(req.params.file))
      return res.set('Content-Type', 'text/plain; charset=utf-8').send(current.content)
    }
    const content = await readSourceFileAsync(req.params.name, req.params.file)
    if (content === null) return res.status(404).json({ error: 'File not found' })
    if (req.query.download === '1') res.attachment(basename(req.params.file))
    res.set('Content-Type', 'text/plain; charset=utf-8').send(content)
  } catch (e) {
    res.status(400).json({ error: e.message })
  }
})

// Synctex path-based lookup: trace highlight path through synctex records
router.post('/:name/synctex-path', requireRead, async (req, res) => {
  const { getSourceFromPath } = await import('../lib/synctex-query.mjs')
  const { page, points, text, fragments, target } = req.body
  if (!page || !points?.length) {
    return res.status(400).json({ error: 'Required: page, points[]' })
  }
  try {
    // For multi-target projects, convert global page to local page within the target
    let localPage = page
    let resolvedTarget = target || ''
    if (!resolvedTarget) {
      // Client didn't send target — compute from project metadata
      const project = await readProject(req.params.name)
      if (project?.targets?.length > 1) {
        let offset = 0
        for (const t of project.targets) {
          if (page <= offset + t.pages) { resolvedTarget = t.texBase; break }
          offset += t.pages
        }
      }
    }
    if (resolvedTarget) {
      const project = await readProject(req.params.name)
      let offset = 0
      for (const t of (project?.targets || [])) {
        if (t.texBase === resolvedTarget) break
        offset += t.pages
      }
      localPage = page - offset
    }
    const result = await getSourceFromPath(req.params.name, localPage, points, text || '', fragments || [], resolvedTarget)
    if (!result) return res.status(404).json({ error: 'No synctex data or no match' })
    res.json(result)
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// Preamble macros (KaTeX-compatible, parsed during build from main tex file).
// Outputs are now per-target — fetch the primary target's macros.
// Four different conditions used to answer 200 {macros:{}} here: no such
// project, no macros artifact yet, an unparseable artifact, and a document
// whose preamble genuinely defines nothing. The caller could not tell them
// apart, so a failure arrived as the fact "this document has no macros" -- and
// the chat lint then reported that to an agent as "you have no project
// preamble set", which sent Skip to set a preamble that was already set.
//
// An empty body is now only ever the last of the four: a document that really
// has no macros. Everything else says what went wrong.
router.get('/:name/macros', requireRead, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: `No project "${req.params.name}"` })
  // A project's documents are its `targets`. Deriving ONE name from a single
  // declared file was wrong the moment a project had two documents: it answered
  // for whichever one that field happened to name and reported the others as
  // having no preamble. `main.tex` as a default made it worse -- a project with
  // no such document got a confident answer about a document that is not there.
  //
  // Each document has its own macros artifact, and this route can only answer
  // for one, so it names which: the project's first declared document, or the
  // one asked for by `?target=`.
  const targets = Array.isArray(project?.targets) ? project.targets : []
  if (owningFormat(project) !== 'svg' && targets.length === 0) {
    const macros = await extractQuartoProjectMacros({
      srcDir: getSourceDir(req.params.name),
      outDir: getOutputDir(req.params.name),
      mainFile: firstDeclaredRoot(project, 'qmd'),
    })
    return res.json({ macros })
  }
  const requested = String(req.query.target || '').trim()
  const target = requested ? targets.find(item => item?.texBase === requested) : targets[0]
  if (requested && !target) {
    return res.status(404).json({
      error: `${req.params.name} has no document "${requested}". Its documents are: ${targets.map(item => item?.texBase).filter(Boolean).join(', ') || 'none recorded'}.`,
    })
  }
  // Not built yet is not "no macros": the preamble is unknown until a build has
  // produced the artifact, and a document that has never been built is the case
  // most likely to be read as "you have no preamble". No targets recorded IS
  // that case -- they are written by the build -- so it takes the same answer
  // rather than a new one.
  const outputPath = target?.texBase ? join(getOutputDir(req.params.name), `${target.texBase}-macros.json`) : null
  if (!outputPath || !await pathExists(outputPath)) {
    return res.status(404).json({ error: `No macros artifact for "${req.params.name}" — the project has not been built yet` })
  }
  try {
    const data = JSON.parse(await readFile(outputPath, 'utf8'))
    res.json({ macros: data.macros || {} })
  } catch (e) {
    res.status(500).json({ error: `Macros artifact for "${req.params.name}" is unreadable: ${e.message}` })
  }
})

// Clause-grain outline of a word-precise source span — drives the "outline"
// highlighter. The span is (startLine,startCol)→(endLine,endCol), 1-indexed
// lines / 0-indexed cols, collapsed to whole words server-side. Lines are only
// a coordinate; the outline covers exactly the first-word→last-word substring.
// GET /:name/outline?startLine&startCol&endLine&endCol[&file=path.tex]
//   -> { markdown, span, file }
router.get('/:name/outline', requireRead, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  const startLine = parseInt(req.query.startLine, 10)
  const startCol = parseInt(req.query.startCol, 10)
  const endLine = parseInt(req.query.endLine, 10)
  const endCol = parseInt(req.query.endCol, 10)
  if (![startLine, startCol, endLine, endCol].every(Number.isFinite)) {
    return res.status(400).json({ error: 'startLine, startCol, endLine, endCol required' })
  }
  // The project's documents, COMPUTED from its branch -- not a single
  // configured file and not a guess at `main.tex`. It exists whether or not
  // the project has built, and it covers every format, where `targets` only
  // carries what a tex build recorded.
  const roots = await projectDocumentRoots(req.params.name)
  const firstRoot = roots.map(root => (typeof root === 'string' ? root : root?.path)).find(Boolean)
  const file = String(req.query.file || firstRoot || '')
  if (!file) {
    return res.status(409).json({ error: `${req.params.name} declares no documents, so there is nothing to outline. Pass ?file= to name one.` })
  }
  const texPath = join(getSourceDir(req.params.name), file)
  if (!await pathExists(texPath)) return res.status(404).json({ error: `tex not found: ${file}` })
  const text = await readFile(texPath, 'utf8')
  const region = regionFromSpan(text, startLine, startCol, endLine, endCol)
  const base = String(file).replace(/\.tex$/, '').split('/').pop()
  const slug = `${base}-L${startLine}c${startCol}-L${endLine}c${endCol}`
  try {
    // Best-effort clause outline; if the span yields nothing, fall back to the
    // raw highlighted text so the extracted note is never empty.
    let markdown = outlineForRegion(region)
    if (!markdown || !markdown.trim()) markdown = region
    // Persist the frozen-token model for the argument-chain artifact. This is
    // the FRAGILE step: structuralLeaves must be an EXACT partition of the
    // region, which fails for some LaTeX and used to throw a 500 here — so
    // extraction silently produced no note at all. Degrade gracefully.
    let modelOk = false
    try {
      const model = buildModel(region, structuralLeaves(region))
      assertRoundTrip(model, region)
      model.regionFile = file
      model.span = { startLine, startCol, endLine, endCol }
      // Where the region sits in the file, and the accepted source revision it
      // was read against, so an opened-token edit can be pinned to both.
      const offsets = regionOffsetsFromSpan(text, startLine, startCol, endLine, endCol)
      model.regionStart = offsets.start
      model.regionEnd = offsets.end
      model.revision = await (await sourceLifecycleStore(req.params.name)).gitRepository()
        .then(git => git.head(req.params.name)).catch(() => null) || null
      await writeOutlineModel(req.params.name, slug, model)
      modelOk = true
    } catch (modelErr) {
      console.warn(`[outline] token model unavailable for ${slug} (${String(modelErr?.message || modelErr)}); returning plain note`)
    }
    // Companion tex / md views so the note can offer the tex/md/outline switch.
    // tex is the raw region; md is its pandoc conversion (raw tex on failure).
    const tex = region
    let mdView = region
    try {
      ;({ stdout: mdView } = await execFileWithInput(
        'pandoc',
        ['-f', 'latex', '-t', 'markdown', '--wrap=none'],
        region,
        { encoding: 'utf8', timeout: 10000 },
      ))
    } catch { /* pandoc unavailable — fall back to raw tex */ }
    res.json({ markdown, tex, md: mdView, span: { startLine, startCol, endLine, endCol }, file, slug: modelOk ? slug : '' })
  } catch (e) {
    res.status(500).json({ error: String(e?.message || e) })
  }
})

// The outline's token model, written by GET /:name/outline, for the canvas
// OutlineShape (which has called these two routes since it was added; they
// were missing). GET returns the id-tagged outline, and for each display leaf
// its parts below the display: rows, each row's left side, relation, right
// side, and its \label or the offset where a label would go. Offsets are
// relative to the region; `regionStart` maps them into the file.
//   GET /:name/outline-model?slug=<slug>
//
// The models are server state, not build output. They used to live under
// `output/outlines/`, and build publication swaps `output/` wholesale, so the
// first build after an apply took every model with it and the next preview
// answered ENOENT. They live under the project's `.tlda/`, beside the parts
// manifest, which no build swap touches (see projectPartsRoot).
function outlineModelPath(name, slug) {
  if (!/^[A-Za-z0-9._-]+$/.test(String(slug || ''))) {
    throw Object.assign(new Error(`outline slug ${JSON.stringify(slug ?? null)} is not a model name`), { status: 400 })
  }
  return join(liveProjectDir(name), '.tlda', 'outlines', `${slug}.model.json`)
}

// Written to a temporary file beside it and renamed into place, so a read that
// races a write sees the old model or the new one, never half of either.
async function writeOutlineModel(name, slug, model) {
  const file = outlineModelPath(name, slug)
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, JSON.stringify(model), 'utf8')
    await rename(temporary, file)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

async function readOutlineModel(name, slug) {
  const file = outlineModelPath(name, slug)
  let model
  try { model = JSON.parse(await readFile(file, 'utf8')) } catch (error) {
    throw Object.assign(new Error(`no outline model ${slug} for ${name} (${error.code || error.message}); open the span with GET /api/projects/${name}/outline first`), { status: 404 })
  }
  return model
}

function outlineRegionLeaves(model) {
  let region = model.head
  const leaves = []
  for (const lf of model.leaves) {
    leaves.push({ ...lf, start: region.length, end: region.length + lf.text.length })
    region += lf.text + lf.joinerAfter
  }
  return { region, leaves }
}

function outlineDisplayParts(model) {
  const { region, leaves } = outlineRegionLeaves(model)
  const pick = (s) => (s ? { start: s.start, end: s.end, text: region.slice(s.start, s.end) } : null)
  return leaves.filter(lf => lf.kind === 'display').map(lf => {
    const parts = displayParts(region, lf.start, lf.end)
    return {
      leaf: lf.id,
      start: lf.start,
      end: lf.end,
      env: parts?.env || null,
      rows: (parts?.rows || []).map((row, index) => ({
        index,
        row: pick(row),
        content: pick(row.content),
        lhs: pick(row.lhs),
        relation: row.relation ? { ...pick(row.relation) } : null,
        rhs: pick(row.rhs),
        // The chain: links between every top-level relation, each with its
        // summands (top-level binary + and -) when it has more than one.
        links: row.links.map((link, k) => {
          const summands = summandSpans(region, link.start, link.end)
          return { index: k, ...pick(link), relationBefore: k ? row.relations[k - 1].text : null, summands: summands.length > 1 ? summands.map(pick) : [] }
        }),
        punct: row.punct ? pick(row.punct) : null,
        label: row.label ? { ...pick(row.label), key: row.label.key } : null,
        attach: row.attach,
      })),
    }
  })
}

// Paragraphs and sentences above the clause tokens (outline.mjs proseParts),
// with their text, for opening prose at a chosen level.
function outlineProse(model) {
  const { region, leaves } = outlineRegionLeaves(model)
  return proseParts(region, leaves).map((p, index) => ({
    index, start: p.start, end: p.end, text: region.slice(p.start, p.end),
    sentences: p.sentences.map((sn, si) => ({ index: si, start: sn.start, end: sn.end, text: region.slice(sn.start, sn.end), clauses: sn.clauses })),
  }))
}

router.get('/:name/outline-model', requireRead, async (req, res) => {
  try {
    const model = await readOutlineModel(req.params.name, req.query.slug)
    res.json({
      slug: req.query.slug,
      file: model.regionFile || null,
      span: model.span || null,
      regionStart: Number.isInteger(model.regionStart) ? model.regionStart : null,
      revision: model.revision || null,
      markdown: emitModelMarkdown(model),
      displays: outlineDisplayParts(model),
      prose: outlineProse(model),
    })
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message })
  }
})

// Apply an outline edit.
//   { slug, editedMd }  — the move-only outline (reorder/insert/delete):
//       answers the model check and the rendered region; writes nothing.
//   { slug, open: (see openedSpan), text,
//     mode: 'preview'|'apply', expectedRevision }
//       — one opened token at a chosen depth. Preview answers the before/after
//       and the exact file span, writing nothing. Apply submits the whole file
//       through the revision-checked source transaction against
//       expectedRevision, so a concurrent change is a 409, and answers the
//       inverse edit as `undo`.
//   { undo: { file, start, end, expect, text, expectedRevision }, mode: 'apply' }
//       — the inverse of an apply, through the same transaction and pin; it is
//       refused if the span no longer holds what the apply wrote.
async function readAcceptedText(name, revision, path) {
  const git = await (await sourceLifecycleStore(name)).gitRepository()
  const bytes = revision ? (await git.readRevisionFiles(revision, [path])).get(path) : null
  if (!bytes) throw Object.assign(new Error(`${name}: ${path} is not in the accepted source${revision ? ` at ${revision}` : ''}`), { status: 404 })
  // Offsets in this API are UTF-16 code units of the decoded text; the edit is
  // re-encoded as UTF-8 by the source transaction. Text that does not
  // round-trip would not come back byte-identical, so it is refused.
  const text = bytes.toString('utf8')
  if (!Buffer.from(text, 'utf8').equals(bytes)) {
    throw Object.assign(new Error(`${name}: ${path} at ${revision} is not valid UTF-8, so an opened-token edit could not keep its other bytes identical`), { status: 422 })
  }
  return text
}

// Every accepted .tex file at `revision`, for a project-wide label-key check.
async function readAcceptedTexSources(name, revision) {
  const git = await (await sourceLifecycleStore(name)).gitRepository()
  const paths = (await git.readManifest(revision)).map(entry => entry.path).filter(path => /\.tex$/i.test(path))
  const files = await git.readRevisionFiles(revision, paths)
  return paths.map(path => ({ path, text: files.get(path)?.toString('utf8') ?? '' }))
}

// The one span an opened token may change, in region offsets:
//   { paragraph }            a prose paragraph (proseParts)
//   { paragraph, sentence }  one sentence of that paragraph
//   { leaf }                 one token (a clause)
//   { leaf, row, part }      part of display row `row`: 'row' (its content,
//                            never its label, tags, comments or closing
//                            punctuation), 'lhs', 'rhs', 'link' with `link`,
//                            or 'summand' with `link` and `summand`
function openedSpan(model, open) {
  const { region, leaves } = outlineRegionLeaves(model)
  if (open && open.paragraph !== undefined && open.paragraph !== null) {
    const paragraphs = proseParts(region, leaves)
    const para = paragraphs[open.paragraph]
    if (!para) throw Object.assign(new Error(`this outline has no paragraph ${open.paragraph} (it has ${paragraphs.length}${paragraphs.length ? '' : '; an outline opened before sentence grouping was recorded has none, so reopen the span'})`), { status: 400 })
    if (open.sentence === undefined || open.sentence === null) return { start: para.start, end: para.end, region }
    const sent = para.sentences[open.sentence]
    if (!sent) throw Object.assign(new Error(`paragraph ${open.paragraph} has no sentence ${open.sentence} (it has ${para.sentences.length})`), { status: 400 })
    return { start: sent.start, end: sent.end, region }
  }
  const leaf = leaves.find(lf => lf.id === open?.leaf)
  if (!leaf) throw Object.assign(new Error(`no token [${open?.leaf}] in this outline`), { status: 400 })
  if (open.row === undefined || open.row === null) return { start: leaf.start, end: leaf.end, region }
  const parts = displayParts(region, leaf.start, leaf.end)
  const row = parts?.rows?.[open.row]
  if (!row) throw Object.assign(new Error(`token [${open.leaf}] has no row ${open.row}${parts ? ` (it has ${parts.rows.length})` : ' (it is not a display)'}`), { status: 400 })
  const part = open.part || 'row'
  let span = null
  let missing = ''
  if (part === 'attach') {
    // A zero-width span where an unlabelled row's \label would go: only an
    // insertion can happen there.
    if (row.label) throw Object.assign(new Error(`row ${open.row} of [${open.leaf}] already has \\label{${row.label.key}}`), { status: 400 })
    if (!Number.isInteger(row.attach)) throw Object.assign(new Error(`row ${open.row} of [${open.leaf}] has no attach point`), { status: 400 })
    span = { start: row.attach, end: row.attach }
  } else if (part === 'row') span = row.content
  else if (part === 'rhs') { span = row.rhs; missing = ' (no relation in the row)' }
  else if (part === 'lhs') span = row.lhs
  else if (part === 'link' || part === 'summand') {
    const link = row.links[open.link]
    if (!link) missing = ` ${open.link} (the row has links 0-${row.links.length - 1})`
    else if (part === 'link') span = link
    else {
      const summands = summandSpans(region, link.start, link.end)
      span = summands.length > 1 ? summands[open.summand] || null : null
      if (!span) missing = ` ${open.summand} in link ${open.link} (that link has ${summands.length > 1 ? `summands 0-${summands.length - 1}` : 'no top-level + or -'})`
    }
  }
  if (!span) throw Object.assign(new Error(`row ${open.row} of [${open.leaf}] has no ${part}${missing}`), { status: 400 })
  return { start: span.start, end: span.end, region, label: row.label ? { key: row.label.key, text: region.slice(row.label.start, row.label.end) } : null, attach: row.attach }
}

// After an opened-token apply or its undo, the stored model still describes
// the revision before the edit: its offsets, and the revision the next edit is
// pinned to. Re-derive it from the file as submitted, over the same region
// shifted by the edit's change in length, so the next edit opens offsets that
// are true at the head it is pinned to. Refreshing only the pin would apply the
// old offsets to the new text. Only a model that was at the edit's base
// revision is re-derived; any other is left for the region check to refuse.
async function rederiveOutlineModel(name, slug, base, submitted, edit) {
  if (!slug) return { rederived: false, reason: 'the edit names no outline' }
  const model = await readOutlineModel(name, slug)
  if (model.revision !== base) return { rederived: false, reason: `the outline is at ${model.revision}, not the edit's base ${base}` }
  const start = model.regionStart
  const end = start + outlineRegionLeaves(model).region.length + (edit.text.length - edit.original.length)
  const region = edit.text.slice(start, end)
  const next = buildModel(region, structuralLeaves(region))
  assertRoundTrip(next, region)
  const lineCol = (offset) => {
    const before = edit.text.slice(0, offset)
    return { line: before.split('\n').length, col: offset - (before.lastIndexOf('\n') + 1) }
  }
  const s = lineCol(start), e = lineCol(end)
  Object.assign(next, {
    regionFile: model.regionFile,
    span: { startLine: s.line, startCol: s.col, endLine: e.line, endCol: e.col },
    regionStart: start,
    regionEnd: end,
    revision: submitted,
  })
  await writeOutlineModel(name, slug, next)
  return { rederived: true, revision: submitted }
}

async function rederiveAfterSubmit(name, slug, base, submitted, edit) {
  if (submitted.status >= 300 || !submitted.body?.ok || !submitted.body?.revision) return { rederived: false, reason: 'nothing was written' }
  try {
    return await rederiveOutlineModel(name, slug, base, submitted.body.revision, edit)
  } catch (error) {
    return { rederived: false, reason: String(error?.message || error) }
  }
}

async function submitOpenedFile(req, name, path, content, expectedRevision, editedBy) {
  const daemon = req.app?.locals?.sourceRoomDaemon
  if (!daemon?.submitFiles) throw Object.assign(new Error('source-room Git submission is not configured'), { status: 503 })
  return daemon.submitFiles(name, { files: [{ path, content, encoding: 'utf8' }], expectedRevision, ...(editedBy && { editedBy }) })
}

router.get('/:name/tex-outline', requireRead, async (req, res) => {
  const { name: project } = req.params
  const { file, section = null, lock = 'moves' } = req.query
  const depth = Number(req.query.depth ?? (section ? 4 : 3))
  try {
    validateTexPath(file)
    if (section !== null && typeof section !== 'string') throw new Error('Expected a single section selector')
    const git = await (await sourceLifecycleStore(project)).gitRepository()
    const expectedRevision = req.query.revision ?? await git.head(project)
    if (!expectedRevision) return res.status(404).json({ error: project + ' has no accepted source revision' })
    if (typeof expectedRevision !== 'string' || !/^[a-f0-9]{40}$/i.test(expectedRevision)) throw new Error('Expected a 40-character source revision')
    const text = await readAcceptedText(project, expectedRevision, file)
    const meta = { project, file, expectedRevision, section, depth, lock }
    const fileRoot = parseTexOutline(text)
    const root = selectTexOutline(fileRoot, section)
    if (depth === 5) await addTexOutlineClauses(text, root)
    if (req.query.editor === '1') {
      const headings = outlineHeadings(fileRoot)
      const names = new Set(headings.flatMap(n => [n.title.text, n.label]))
      const sections = headings.filter(n => n.rank <= 2).map(n => {
        let value = '@' + n.id
        while (names.has(value)) value = '@' + value
        return { value, title: n.title.text, rank: n.rank }
      })
      return res.set('Cache-Control', 'no-store').json({ ...texOutlineEditorData(text, meta, root), meta, sections })
    }
    const markdown = formatTexOutlineFile(meta, formatEditableTexOutline(text, meta, root))
    return res.set('Cache-Control', 'no-store').json({ markdown, expectedRevision })
  } catch (error) {
    return res.status(error.status || 400).json({ error: error.message })
  }
})

function texOutlineEdit(commit) {
  return async (req, res) => {
    const { name } = req.params
    try {
      const { markdown: draft, allowLockedEdit = false, editedBy } = req.body || {}
      if (typeof draft !== 'string' || typeof allowLockedEdit !== 'boolean') throw new Error('Expected outline Markdown and a boolean allowLockedEdit')
      const { meta, markdown } = readTexOutlineFile(draft)
      if (meta.project !== name) throw new Error('Draft belongs to project ' + meta.project + ', request names ' + name)
      const source = await readAcceptedText(name, meta.expectedRevision, meta.file)
      const root = meta.depth === 5 ? await addTexOutlineClauses(source, parseTexOutline(source, meta)) : undefined
      const { nextSource, ...preview } = previewTexOutlineEdits({ ...meta, baseSource: source, editedOutlineMarkdown: markdown, allowLockedEdit }, root)
      const answer = { ...preview, expectedRevision: meta.expectedRevision }
      if (!preview.ok) return res.status(422).json({ ...answer, written: false, error: [...preview.errors, ...preview.lockViolations.map(c => 'Locked text changed on #' + c.id)].join('\n') })
      if (!commit) return res.json({ ...answer, written: false })
      const submitted = await submitOpenedFile(req, name, meta.file, nextSource, meta.expectedRevision, editedBy)
      return res.status(submitted.status).json({ ...answer, ...submitted.body })
    } catch (error) {
      return res.status(error.status || 400).json({ error: error.message, written: false })
    }
  }
}
router.post('/:name/tex-outline/preview', requireRead, texOutlineEdit(false))
router.post('/:name/tex-outline/commit', requireOperatorWrite, texOutlineEdit(true))

router.post('/:name/outline-apply', requireOperatorWrite, async (req, res) => {
  const name = req.params.name
  const body = req.body || {}
  try {
    if (body.undo) {
      const u = body.undo
      if (body.mode !== 'apply') return res.status(400).json({ error: "undo is applied with mode: 'apply'" })
      const current = await readAcceptedText(name, u.expectedRevision, u.file)
      if (current.slice(u.start, u.end) !== u.expect) {
        return res.status(409).json({ error: `${u.file}: the span ${u.start}-${u.end} no longer holds the applied text at ${u.expectedRevision}; undo would overwrite a later change` })
      }
      const edit = openedEdit(current, { start: u.start, end: u.end }, u.text)
      const submitted = await submitOpenedFile(req, name, u.file, edit.text, u.expectedRevision)
      const outline = await rederiveAfterSubmit(name, u.slug, u.expectedRevision, submitted, { original: current, text: edit.text })
      return res.status(submitted.status).json({ ...submitted.body, undone: { file: u.file, start: u.start, end: edit.newSpan.end }, outline })
    }
    const model = await readOutlineModel(name, body.slug)
    if (body.editedMd !== undefined) {
      const entries = parseEditedOutline(String(body.editedMd))
      const verdict = checkOutlineEdit(model, entries)
      return res.json({ ...verdict, ok: verdict.violations.length === 0, rendered: verdict.violations.length ? null : renderOutline(model, entries), written: false })
    }
    if (!body.open) return res.status(400).json({ error: 'outline-apply needs editedMd, open, or undo' })
    if (typeof body.text !== 'string') return res.status(400).json({ error: 'the opened token\'s new text is required as `text`' })
    if (!Number.isInteger(model.regionStart) || !model.regionFile) {
      return res.status(409).json({ error: `outline model ${body.slug} predates file offsets; reopen the span with GET /api/projects/${name}/outline` })
    }
    const span = openedSpan(model, body.open)
    const revision = body.mode === 'apply' ? body.expectedRevision : (body.expectedRevision || model.revision)
    if (body.mode === 'apply' && typeof revision !== 'string') return res.status(400).json({ error: 'apply needs the expectedRevision the outline was opened at' })
    const current = await readAcceptedText(name, revision, model.regionFile)
    const regionEnd = model.regionStart + span.region.length
    if (current.slice(model.regionStart, regionEnd) !== span.region) {
      return res.status(409).json({ error: `${model.regionFile}: the outlined region is not at offsets ${model.regionStart}-${regionEnd} in the accepted source at ${revision}${model.revision && model.revision !== revision ? ` (the outline is at ${model.revision})` : ''}; reopen the span`, written: false })
    }
    const fileSpan = { start: model.regionStart + span.start, end: model.regionStart + span.end }
    if (body.open.part === 'attach') {
      const verdict = checkLabelInsert(body.text, await readAcceptedTexSources(name, revision))
      if (!verdict.ok) return res.status(400).json({ error: verdict.error, written: false })
    }
    const edit = openedEdit(current, fileSpan, body.text)
    const gate = checkOpenedEdit(current, edit.text, fileSpan)
    if (gate.violations.length) return res.status(400).json({ error: gate.violations.join('; ') })
    const answer = {
      file: model.regionFile, span: fileSpan, before: edit.before, after: edit.after,
      label: span.label, attach: Number.isInteger(span.attach) ? model.regionStart + span.attach : null,
      revision,
    }
    if (body.mode !== 'apply') return res.json({ ...answer, mode: 'preview', written: false })
    const submitted = await submitOpenedFile(req, name, model.regionFile, edit.text, revision)
    if (submitted.status >= 300 || !submitted.body?.ok) return res.status(submitted.status).json({ ...submitted.body, ...answer, written: false })
    const outline = await rederiveAfterSubmit(name, body.slug, revision, submitted, { original: current, text: edit.text })
    res.status(submitted.status).json({
      ...submitted.body, ...answer, mode: 'apply', written: true, outline,
      undo: { slug: body.slug, file: model.regionFile, start: edit.newSpan.start, end: edit.newSpan.end, expect: edit.after, text: edit.before, expectedRevision: submitted.body.revision },
    })
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message })
  }
})

// Source file hashes (for incremental push)
router.get('/:name/hashes', requireRead, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  res.json({ hashes: await hashSourceFiles(req.params.name) })
})

/**
 * Where this project's pages are published, so the marks below have something
 * to compare against and `tlda project publish` has somewhere to send.
 *
 * One setting, two features. A second place to record the destination is how a
 * status display and a publish command come to disagree about what "published"
 * means, which is the disagreement the marks exist to detect.
 */
router.patch('/:name/class-site', requireOperatorWrite, async (req, res) => {
  try {
    const updates = {}
    // `classSiteUrl` is gone: where a course publishes is derived from its own
    // `course-release.json`, not carried as a second field that must agree.
    for (const [field, label] of [['previewUrl', 'preview']]) {
      if (!(field in (req.body || {}))) continue
      const url = req.body[field]
      if (url != null && !/^https?:\/\//i.test(String(url))) {
        return res.status(400).json({ error: `${label} must be an http(s) address, not ${JSON.stringify(url)}` })
      }
      updates[field] = url ? String(url).replace(/\/$/, '') : null
    }
    const project = await updateProject(req.params.name, updates)
    res.json({ ok: true, previewUrl: project.previewUrl || null })
  } catch (e) {
    res.status(404).json({ error: e.message })
  }
})

/**
 * What a publish attempt did, recorded against the revision it carried.
 *
 * BOTH OUTCOMES. A publish that ran and died has to be distinguishable from one
 * nobody ran, or the mark beside a chapter cannot tell "not published yet" from
 * "publishing this broke" — and under Skip's rule the triangle appears only when
 * we KNOW something failed, so without this record a real failure is silently
 * indistinguishable from being merely behind.
 *
 * The command writes it, because the command is the only thing that knows
 * whether the push landed. That is the same shape as a build recording its own
 * outcome rather than being inferred from its artifacts.
 */
router.post('/:name/publish-outcome', requireOperatorWrite, async (req, res) => {
  try {
    const project = await readProject(req.params.name)
    if (!project) return res.status(404).json({ error: 'Project not found' })
    const revision = String(req.body?.revision || '')
    const ok = req.body?.ok === true
    if (!/^[0-9a-f]{40}$/i.test(revision)) {
      return res.status(400).json({ error: 'a publish outcome needs the exact revision it carried' })
    }
    // A refusal is recorded in the existing `publish` phase, not a new one: the
    // command reached the publish decision and declined, and the marks read it
    // back through the same record. `refused: true` is what makes it a refusal —
    // a failure with `error` but no `refused` stays a failure — and `transient`
    // is what keeps the mid-build race from triangling. The refusal reason must
    // name what only he can settle; "the publish did not complete" names nothing
    // and is rejected with the rest.
    const refused = req.body?.refused === true
    if (!ok && !refused && !req.body?.error) {
      return res.status(400).json({ error: 'a failed publish must say what failed' })
    }
    if (refused && (!req.body?.error || /did not complete/i.test(String(req.body.error)))) {
      return res.status(400).json({ error: 'a refused publish must name the reason it was refused' })
    }
    const lifecycle = await sourceLifecycleStore(req.params.name, { existingProject: project })
    lifecycle.recordRevisionPhase(req.params.name, revision, 'publish', ok ? 'published' : refused ? 'publish_refused' : 'publish_failed', {
      target: req.body?.target || null,
      files: Number.isInteger(req.body?.files) ? req.body.files : null,
      error: ok ? null : String(req.body.error),
      transient: refused && req.body?.transient === true ? true : undefined,
    })
    res.json({ ok: true })
  } catch (e) {
    res.status(409).json({ error: e.message })
  }
})

/**
 * Every file of the tree a class site serves, with its hash.
 *
 * The inventory only: each file is already served at `/docs/<name>/static/<path>`
 * to anyone who may read the project, so publishing fetches them from there and
 * checks them against these hashes. That is deliberately not a new transport —
 * a second way to get the published bytes is a second answer to "what is
 * published", and one of them will be wrong.
 */
// WHICH HALF OF A PUBLICATION, asked for rather than assumed.
//
// `static` is the default and is the bytes GitHub Pages serves -- the class
// site publish wants exactly those and nothing else, which is why it stays the
// answer to a bare request. `app` is the same render assembled for the canvas,
// which the server normally hands out per request; a copy that has to carry the
// canvas needs those bytes too, so it can ask. `all` is both, each path already
// prefixed with the half it came from.
//
// The halves are NOT the same files. `static/` has been through the course's
// own site assembler and `app/` has not, so publishing one in place of the
// other is not a path rewrite -- it is different content at the same address.
const PUBLICATION_HALVES = { static: ['static'], app: ['app'], all: ['static', 'app'] }

router.get('/:name/published-tree', requireRead, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  const requested = String(req.query.tree || 'static')
  const output = getOutputDir(req.params.name)
  if (requested === 'rendered') {
    try {
      const inventory = inventoryRenderedDocuments(output, { deriveHomework: req.query.deriveHomework === '1' })
      return res.json({ ...inventory, tree: requested, halves: [], sourceRevision: project.sourceRevision || null, buildStatus: project.buildStatus || 'unknown', publishRawApp: true })
    } catch (error) {
      return res.status(409).json({ error: `Cannot inventory rendered documents for "${req.params.name}": ${error.message}` })
    }
  }
  const halves = PUBLICATION_HALVES[requested]
  if (!halves) {
    return res.status(400).json({
      error: `tree must be one of ${[...Object.keys(PUBLICATION_HALVES), 'rendered'].join(', ')}; got ${JSON.stringify(requested)}`,
    })
  }
  const present = halves.filter(half => existsSync(join(output, half)))
  if (!present.length) {
    return res.status(409).json({
      error: `"${req.params.name}" has no ${halves.join('/')} tree, so it is not a publication build`,
      buildStatus: project.buildStatus || 'unknown',
      lastBuild: project.lastBuild || null,
    })
  }
  const files = inventoryPublicationHalves(output, present)
  // The preview publish fetches the canvas pages themselves rather than
  // copying their static twins, which needs the app route's publish-raw
  // bypass; a surface without it answers the reader shell, so the publish
  // refuses instead of staging the application as the page.
  res.json({ files, tree: requested, halves: present, sourceRevision: project.sourceRevision || null, buildStatus: project.buildStatus || 'unknown', publishRawApp: true })
})

/**
 * One mark per page: is what this project is serving what the class site is
 * serving.
 *
 * Computed here, on request, by asking both surfaces — not read from a release
 * record. A record saying a page was published is what let stale solutions
 * stand in front of a class, so the answer has to come from the pages
 * themselves, and it has to be the app that asks. A mark somebody has to run a
 * script to refresh is a report with colours on it.
 *
 * Every failure is reported as a row that could not be compared rather than as
 * a row that is missing: see `markForRow`. A slow class site must not repaint
 * his table of contents.
 */
/** When a file was last written, or null if it is not there to ask. */
function mtimeMs(path) {
  try {
    return statSync(path).mtimeMs
  } catch {
    return null
  }
}

router.get('/:name/toc-marks', requireRead, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  const pageInfoPath = join(getOutputDir(req.params.name), 'page-info.json')
  if (!existsSync(pageInfoPath)) {
    return res.json({ marks: [], why: `${req.params.name} has no built pages to compare` })
  }
  const pages = JSON.parse(readFileSync(pageInfoPath, 'utf8'))
  // Where this course publishes: its own `course-release.json` first, the legacy
  // `classSiteUrl` on the project when the record names nothing. His book has
  // the field and no record, so reading only the record capped every row at
  // preview — the stage expression cannot return `published` with a null base.
  // Absent both, the chain ends at preview and says so quietly.
  const courseRelease = await readSourceFileAsync(req.params.name, 'course-release.json')
    .then(text => JSON.parse(typeof text === 'string' ? text : String(text)))
    .catch(() => null)
  const publishedBase = resolvePublishedBase(courseRelease, project)
  // Declared rows that produced nothing, from the contents rather than from the
  // pages: a render failure deletes the page, and a row keyed only to a page
  // disappears with it. `writeTocJson` now keeps them with `page: null`.
  const tocPath = join(getOutputDir(req.params.name), 'toc.json')
  const unbuilt = existsSync(tocPath)
    ? JSON.parse(readFileSync(tocPath, 'utf8')).filter(row => row?.unbuilt && row.source)
    : []
  // Which document each build error is about. ATTRIBUTION BY PARSING, NOT BY
  // FIELD: LaTeX errors carry `file`, but a qmd render failure arrives as a
  // plain string with the filename inside the text, so this reads it out of
  // prose and will miss any message that names its document differently. Do not
  // treat this as structured.
  const { errors: buildErrors = [] } = await extractBuildErrors(req.params.name).catch(() => ({ errors: [] }))
  const failureText = buildErrors.map(e => (typeof e === 'string' ? e : e?.message || '')).filter(Boolean)
  const failureForSource = source => source
    ? failureText.find(text => text.includes(source)) || null
    : null
  // A publish that ran and failed — or was refused before it could run — from
  // the record the command writes. Without this the marks can only see that the
  // class site is behind, which is true of a publish nobody ran, one that died,
  // and one the command declined to attempt, and those want different actions.
  // Project-wide rather than per page: a publish carries the whole tree, so its
  // failure is a fact about the revision and not about one chapter.
  //
  // A refusal is not a retry problem. The mid-build refusal is transient — the
  // tree is being rewritten as the command reads it, so running it again is the
  // fix — and a mark that triangles on a state that clears itself trains him to
  // ignore the column. Every other refusal names something only he can settle
  // (which surface to publish from, which build is good, where the site lives),
  // so it triangles like a failure, with "refused" in place of "failed".
  const lifecycles = await sourceLifecycleStore(req.params.name, { existingProject: project })
    .then(store => store.listRevisionLifecycles(req.params.name))
    .catch(() => [])
  const publishFailure = (() => {
    const current = lifecycles.find(row => row.sourceRevision === project.sourceRevision)
    const outcome = current?.publish
    if (outcome?.state === 'publish_failed') {
      return outcome.result?.error || 'the last publish of this revision failed'
    }
    if (outcome?.state === 'publish_refused' && outcome.result?.transient !== true) {
      const reason = outcome.result?.error || 'the last publish of this revision was refused'
      return reason.startsWith('publish refused:') ? reason : `publish refused: ${reason}`
    }
    return null
  })()
  // The same status `build/status` reports, from the same place. The
  // `buildStatus` stored on the project is not it: a Quarto render was three
  // minutes into a run that route called `building` while the stored field
  // still said `success`, so a row reading that field would have called a
  // build in flight finished.
  const durableStatus = projectRevisionStatus(lifecycles)
  const comparedRows = [...pages, ...unbuilt.map(row => ({
    file: `app/book/${row.source.replace(/\.qmd$/i, '.html')}`,
    source: { file: row.source },
    unbuilt: true,
  }))]
  const marks = await compareCourseSurfaces(comparedRows, {
    failureFor: page => failureForSource(page.source?.file) || publishFailure,
    // THE PREVIEW, over HTTP, not this server's own disk.
    //
    // Skip: "we have a preview server showing the thing, make the configured
    // live site show exactly the same thing" — so the question a mark answers
    // is whether the PREVIEW and the class site agree. Reading this server's
    // own tree answered it about a surface he is not watching, and the two are
    // not interchangeable: measured 2026-09-20, the app served this course at
    // one revision and the preview at another, forty-nine minutes apart.
    //
    // No fallback to the local tree when the preview is unknown. A row we
    // cannot ask about is an error and says so; quietly answering a different
    // question instead is how this spent three weeks looking correct.
    // The app's own tree. An unbuilt row has no page here by definition, which
    // is `null` — asked, and not served — rather than unknown.
    // THE APP, over HTTP through its own serving mount — not this process's disk.
    //
    // An earlier version read the on-disk `static/` tree directly. That is the
    // same bytes only when nothing between the bytes and the reader touches
    // them — and the mount does touch them: `solutionsVariantPathFor` swaps in
    // the solutions rendering for entitled readers, `BARE_METADATA` aliases
    // resolve, and the plain output read is what 404s rather than what exists.
    // Reading around the mount answered about a surface nobody watches.
    //
    // Addressed at `static/` rather than `app/` for the reason the shell trap
    // documents: `/docs/<project>/app/…` answers 200 with the reader shell for
    // ANY path, invented ones included, so a comparison addressed there
    // fingerprints the same shell for every row. `static/` pages go out as the
    // build wrote them — no bridge, no title, no anchor — which is also what
    // the class site serves.
    //
    // Same-process fetch, not a network round trip: the request is served by
    // this server's own `/docs` mount, carrying this request's authorization,
    // so a gated page is asked as its reader rather than as the filesystem.
    readApp: async path => {
      // No port-sniffing: the server hands its own base URL to the routes at
      // listen (see app.locals.selfBaseUrl), because under TLS loopback needs
      // the cert-valid name and a guessed port is wrong in exactly the
      // environments where this matters.
      const base = req.app.locals.selfBaseUrl
      if (!base) throw new Error('the app has no address to ask itself')
      const url = `${base}/docs/${encodeURIComponent(req.params.name)}/static/${path.split('/').map(encodeURIComponent).join('/')}`
      const response = await fetch(url, { headers: req.headers?.authorization ? { authorization: req.headers.authorization } : {} })
      if (response.status === 404) return null
      if (!response.ok) throw new Error(`the app answered ${response.status} for ${path}`)
      return await response.text()
    },
    readPreview: async path => {
      // Throw rather than return undefined: the reason is what distinguishes
      // "nobody configured a preview" from "the preview did not answer", and
      // those read identically without it.
      //
      // And a bare fetch is not a check: a bare address can answer 200 with
      // anything — a proxy page, a stale shell, a captive portal — and the
      // mark would then swear the preview agrees with the app. So this asserts
      // a page came back before returning it, and a failure names the address
      // it could not get one from.
      if (!project.previewUrl) throw new Error('no preview address configured for this project')
      const base = project.previewUrl.replace(/\/$/, '')
      const url = `${base}/${path}`
      let response
      try { response = await fetch(url) }
      catch (e) { throw new Error(`preview at ${base} did not answer (${String(e?.message || e).slice(0, 120)})`) }
      if (response.status === 404) return null
      if (!response.ok) throw new Error(`preview at ${base} answered ${response.status} for ${path}`)
      const text = await response.text()
      if (!/<(main|body|html)[\s>]/i.test(text)) throw new Error(`preview at ${base} answered 200 with something that is not a page for ${path}`)
      return text
    },
    publishedBase,
    // Name the destination the row actually compared. "the class site" was a
    // fixed phrase while the configured target was his test site, so a row read
    // as reassurance about a surface he did not mean.
    target: publishedBase ? publishedBase.replace(/^https?:\/\//, '').replace(/\/static$/, '') : 'the published site',
    // What this project actually HAS. `readPreview` above throws when there is
    // no address, so without these the absence arrived as a failure to reach
    // one — a complaint aimed at every project that never asked for either.
    previewConfigured: Boolean(project.previewUrl),
    publishedConfigured: Boolean(publishedBase),
  })
  // When each page was last written, on both sides of the build. `page.file`
  // is where the render landed under the output directory and `page.source.file`
  // is the authored root it came from, which is the only record of which source
  // produced which page. In `comparedRows` order, which is the marks' order.
  //
  // Per-page detail is fine HERE and must not be copied into anything the class
  // site serves: naming a stale page in a published artifact announces the
  // filename of material deliberately withheld from the site, which is why
  // `build-site.py` publishes a count and no paths.
  const outDir = getOutputDir(req.params.name)
  const srcDir = getSourceDir(req.params.name)
  // Which pages the `/docs` route renders from current source on every view.
  // Those have no build artifact to stat — `output/index.html` stopped being
  // written when lazy serving landed — so an output-file mtime would read
  // "never rendered" for a page that renders on every view. The render's
  // timestamp is the comparison itself: what he is about to see is generated
  // now, from the source as it stands now. Ask only about the pages being
  // compared: enumerating all lazy roots scans the whole course tree even
  // when every page here is already-built QMD or TeX.
  const lazyFiles = new Set()
  for (const outputFile of new Set(comparedRows.map(page => page.file).filter(Boolean))) {
    for (const column of await listLazyMarkdownColumns(req.params.name, { project, srcDir, outputFile })) {
      lazyFiles.add(column.file)
    }
  }
  const comparedAtMs = Date.now()
  const currency = await Promise.all(comparedRows.map(async page => {
    // A stale page-info can name a linked document the current page list no
    // longer contains; the route still serves it through the same fallback.
    const lazy = lazyFiles.has(page.file)
      || (owningFormat(project) === 'markdown' && page.file != null
        && await markdownDocumentColumnForOutputFile(req.params.name, page.file, { srcDir }) != null)
    const renderedAt = lazy ? comparedAtMs : mtimeMs(join(outDir, ...String(page.file || '').split('/')))
    const sourceFile = page.source?.file ? join(srcDir, ...String(page.source.file).split('/')) : null
    const sourceEditedAt = sourceFile ? mtimeMs(sourceFile) : null
    // Both clock times travel with the verdict. A reader asking why a page is
    // marked has to be told what was compared, and a derived span alone —
    // "3h behind" — is the one thing that cannot be checked against anything.
    return { sourceEditedAt, renderedAt, ...pageBuildCurrency({ sourceEditedAt, renderedAt }) }
  }))
  res.json({
    marks: marks.map(({ page, source, stage, error, errorAt, why, destinations }, index) => ({ page, source, stage, error, errorAt, why, destinations, ...currency[index] })),
    // Whether the last build of this project succeeded, is running, or did not
    // succeed. It is the project's, not the page's — nothing records a build
    // state per page — so a row shows it as a fact about the build behind it.
    //
    // Both times, because they answer different questions and neither answers
    // the other's. `lastBuild` is rewritten when a build STARTS, so on a failed
    // build it is when that build began. The log is written where the build
    // ends, successfully or not, so its modification time is when it stopped.
    build: {
      status: durableStatus.status,
      queued: buildIsQueued(req.params.name, durableStatus),
      lastBuild: project.lastBuild || null,
      logModified: await buildLogModifiedAsync(req.params.name),
      // WHY IT FAILED, which the row could not say. `tocRowState` rendered "the
      // system does not record why", and its comment explained that the runner
      // stores neither exit code nor signal — true of the runner, and the
      // lifecycle journal records the failure's own message, which
      // `projectRevisionStatus` already returns as `build.result.error`. So the
      // reason was derived one function away from the payload and never
      // forwarded. Measured on a deliberately broken chapter: the journal held
      // `[quarto] chapters/chapter-sampling.qmd exited with status 1` while the
      // row said nothing was recorded.
      //
      // Passed whole; the display decides how much of it to show.
      reason: durableStatus.build?.result?.error ?? null,
    },
    publishedBase,
    previewUrl: project.previewUrl || null,
    comparedAt: new Date(comparedAtMs).toISOString(),
  })
})


router.post('/:name/builds/cancel', requireOperatorWrite, async (req, res) => {
  try {
    if (!await readProject(req.params.name)) return res.status(404).json({ error: 'Project not found' })
    const builds = await killBuild(req.params.name)
    res.status(builds.some(row => row.state === 'running') ? 202 : 200).json({ project: req.params.name, builds })
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message })
  }
})

// Build status + log
router.post('/:name/build/accepted-revision', requireOperatorWrite, async (req, res) => {
  try {
    await requireTeachingOperation('rebuild', { ...teachingOverrideFromRequest(req), target: req.params.name })
    if (!await readProject(req.params.name)) return res.status(404).json({ error: 'Project not found' })
    const revision = req.body?.revision
    if (typeof revision !== 'string') return res.status(400).json({ error: `${req.params.name}: a full accepted source revision is required` })
    const result = await rerunFailedRevision(req.params.name, revision)
    if (!result.ok) {
      return res.status(409).json({
        ...result,
        error: `${req.params.name}: accepted revision ${revision} was not retried: ${result.reason}; recorded revision ${result.revision || '(none)'}`,
      })
    }
    res.status(202).json({ project: req.params.name, ...result })
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message })
  }
})

// Recompile the roots whose retained compiled output is gone.
//
// The verb exists because a cache miss cannot be asked for any other way: the
// revision has already been accepted and built, so re-submitting its bytes is a
// no-op, and `build/accepted-revision` above deliberately refuses a revision
// whose build completed. It schedules nothing unless a miss is actually on
// disk, and the response names every miss it found so the caller can see what
// is being repaired and what cannot be.
//
// Poll it with `GET build/accepted-revision?revision=&submissionId=`: it admits
// through the same queue and returns that submission's identifiers.
router.post('/:name/build/missing-artifacts', requireOperatorWrite, async (req, res) => {
  try {
    await requireTeachingOperation('rebuild', { ...teachingOverrideFromRequest(req), target: req.params.name })
    if (!await readProject(req.params.name)) return res.status(404).json({ error: 'Project not found' })
    const branch = typeof req.body?.branch === 'string' && req.body.branch ? req.body.branch : 'main'
    const result = await rebuildMissingArtifacts(req.params.name, { branch })
    if (!result.ok) {
      return res.status(409).json({
        ...result,
        error: `${req.params.name}: missing compiled output was not scheduled for rebuild: ${result.reason}`,
      })
    }
    res.status(result.scheduled ? 202 : 200).json({ project: req.params.name, branch, ...result })
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message })
  }
})

router.get('/:name/build/accepted-revision', requireOperatorWrite, async (req, res) => {
  try {
    if (!await readProject(req.params.name)) return res.status(404).json({ error: 'Project not found' })
    res.json(await acceptedRevisionBuildStatus(req.params.name, req.query.revision, Number(req.query.submissionId)))
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message })
  }
})

router.get('/:name/build/status', requireRead, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  const durableStatus = projectRevisionStatus((await sourceLifecycleStore(req.params.name)).listRevisionLifecycles(req.params.name))
  const queued = buildIsQueued(req.params.name, durableStatus)
  const timings = durableStatus.status === 'building' || queued
    ? null
    : normalizeBuildTimings(durableStatus.build?.result?.timings)
  const buildLog = await readBuildLogAsync(req.params.name)
  const logModified = await buildLogModifiedAsync(req.params.name)
  const { errors, warnings, logMissing } = await extractBuildErrors(req.params.name)
  const pipelineWarnings = await extractPipelineWarningsAsync(req.params.name)

  res.json({
    status: durableStatus.status,
    queued,
    phase: durableStatus.phase,
    sourceRevision: durableStatus.sourceRevision,
    acceptSeq: durableStatus.acceptSeq,
    lastBuild: project.lastBuild,
    timings,
    log: buildLog,
    // File observation time, not revision provenance: a queued/running attempt
    // can coexist with the previous attempt's retained log.
    logModified,
    errors,
    warnings,
    // See the same field on build/errors below: an empty `errors` is only good
    // news when this is false.
    logMissing,
    pipelineWarnings,
  })
})

// LaTeX errors from the build log
router.get('/:name/build/errors', requireRead, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  const durableStatus = projectRevisionStatus((await sourceLifecycleStore(req.params.name)).listRevisionLifecycles(req.params.name))

  const { errors, warnings, logMissing } = await extractBuildErrors(req.params.name)
  const pipelineWarnings = await extractPipelineWarningsAsync(req.params.name)

  res.json({
    building: durableStatus.status === 'building',
    queued: buildIsQueued(req.params.name, durableStatus),
    phase: durableStatus.phase,
    status: durableStatus.status,
    sourceRevision: durableStatus.sourceRevision,
    acceptSeq: durableStatus.acceptSeq,
    lastBuild: project.lastBuild,
    errors: errors.map(e => e.message), // API returns flat strings for CLI compat
    warnings,
    // An empty `errors` is only good news when this is false. Without it a
    // caller cannot distinguish a clean build from one whose log we never got,
    // which is how `status: error` and `Clean.` were reported about the same
    // build.
    logMissing,
    pipelineWarnings,
    cacheFailure: errors.some(entry => isCacheFailure(typeof entry === 'string' ? entry : entry?.message)),
  })
})

// POST /:name/cache/clear — delete the project's carried compiler caches.
//
// The seed path clones prior-output caches (knitr `*_cache` dirs, `_freeze`,
// `.quarto` state) into every fresh build instance. When a carried cache goes
// stale it fails builds that would otherwise pass; clearing forces the next
// build cold. Deletes compiler-cache items only — never output or source
// (see clear-compiler-cache.mjs). `?dryRun=1` lists without deleting.
router.post('/:name/cache/clear', requireOperatorWrite, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  const dir = getProjectDir(req.params.name)
  if (!dir) return res.status(404).json({ error: 'Project has no live directory' })
  const dryRun = req.query.dryRun === 'true' || req.query.dryRun === '1'
  try {
    const result = clearCompilerCache(dir, { dryRun })
    // The build executor carries its own copy of these caches, in a workspace
    // this server cannot reach (it may be on another machine). The stamp rides
    // the project record on the next job, and the executor discards a cache
    // seeded before it (build-executor-cache.mjs reconcileCache). So that copy
    // is discarded at the next build, not now, and the reply says so.
    const clearedAt = dryRun ? null : new Date().toISOString()
    if (clearedAt) await updateProject(req.params.name, { compilerCacheClearedAt: clearedAt })
    res.json({
      project: req.params.name, dryRun: result.dryRun, removed: result.removed, totalBytes: result.totalBytes,
      executorWorkspace: { discardedAtNextBuild: !dryRun, clearedAt },
    })
  } catch (error) {
    res.status(500).json({ error: error?.message || String(error) })
  }
})

// ---------- Shape CRUD (backed by @tldraw/sync TLSocketRoom) ----------

// Map project name → sync room name (viewer connects as "doc-{name}")
function syncRoomName(projectName) {
  return `doc-${projectName}`
}

// GET /:name/shapes — list shapes, optionally filter by type
router.get('/:name/shapes', requireRead, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Not found' })
  const records = await getRoomRecords(syncRoomName(req.params.name), req.query.type || null)
  res.json(records)
})

// GET /:name/shapes/at/:timestamp — reconstruct shapes at a point in time
router.get('/:name/shapes/at/:timestamp', requireRead, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Not found' })
  const ts = parseInt(req.params.timestamp, 10)
  if (isNaN(ts) || ts <= 0) return res.status(400).json({ error: 'Invalid timestamp (unix ms)' })
  const result = await getShapesAt(req.params.name, ts)
  res.json(result)
})

// POST /:name/shapes — create a shape
router.post('/:name/shapes', requireOperatorWrite, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Not found' })
  const shape = req.body
  if (!shape?.id || !shape?.type) return res.status(400).json({ error: 'Shape must have id and type' })
  // Stamp creation time for temporal clustering
  if (!shape.meta) shape.meta = {}
  if (!shape.meta.createdAt) shape.meta.createdAt = Date.now()
  // Default required TLDraw fields if not provided
  if (!shape.parentId) shape.parentId = 'page:page'
  if (!shape.index) shape.index = 'a1'
  try {
    await putShape(syncRoomName(req.params.name), shape)
    res.json({ ok: true, id: shape.id })
  } catch (e) {
    if (e instanceof LockedSourceCardError) return res.status(409).json({ error: e.message })
    res.status(e instanceof UntypedRoomRecordError ? 400 : 500).json({ error: e.message })
  }
})

router.use(createRecordingRouter({ projectDir: getProjectDir, readProject, materializeAudioClip: materializeRecordingAudioClip }))

// PUT /:name/shapes/:id — atomic update (send partial props to merge)
router.put('/:name/shapes/:id', requireOperatorWrite, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Not found' })
  const shapeId = req.params.id.startsWith('shape:') ? req.params.id : `shape:${req.params.id}`
  const updates = req.body
  try {
    await updateShape(syncRoomName(req.params.name), shapeId, (current) => {
      if (isLockedSourceCardRetarget(current, updates)) throw new LockedSourceCardError(current, 'retarget')
      // Deep merge props
      const merged = { ...current, ...updates }
      if (updates.props) {
        merged.props = { ...current.props, ...updates.props }
      }
      if (updates.meta) {
        merged.meta = { ...current.meta, ...updates.meta }
      }
      // Preserve identity fields
      merged.id = current.id
      merged.type = current.type
      merged.typeName = current.typeName
      return merged
    })
    res.json({ ok: true, id: shapeId })
  } catch (e) {
    if (e instanceof LockedSourceCardError) return res.status(409).json({ error: e.message })
    if (e.message.includes('not found')) return res.status(404).json({ error: e.message })
    res.status(500).json({ error: e.message })
  }
})

// DELETE /:name/shapes/:id — delete a shape
router.delete('/:name/shapes/:id', requireOperatorWrite, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Not found' })
  const shapeId = req.params.id.startsWith('shape:') ? req.params.id : `shape:${req.params.id}`
  try {
    await deleteShape(syncRoomName(req.params.name), shapeId)
    res.json({ ok: true })
  } catch (e) {
    if (e instanceof LockedSourceCardError) return res.status(409).json({ error: e.message })
    res.status(500).json({ error: e.message })
  }
})

// GET/POST /:name/snapshot — read or replace the sync room's snapshot.
router.get('/:name/snapshot', requireOperatorWrite, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Not found' })
  try {
    const room = await getOrCreateRoom(syncRoomName(req.params.name))
    res.json(room.getCurrentSnapshot())
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

router.post('/:name/snapshot', requireOperatorWrite, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Not found' })
  const snapshot = req.body
  if (!snapshot?.documents) return res.status(400).json({ error: 'Invalid snapshot (missing documents)' })
  try {
    replaceRoomSnapshot(syncRoomName(req.params.name), snapshot)
    res.json({ ok: true })
  } catch (e) {
    res.status(e instanceof UntypedRoomRecordError ? 400 : 500).json({ error: e.message })
  }
})

// Copy the live room into this store exactly once, when the preview UI asks.
// Only the preview process receives TLDA_LIVE_STORE_URL; on every other server
// the capability probe says unavailable and the POST refuses without touching
// either room.
router.get('/:name/copy-live', requireOperatorWrite, (_req, res) => {
  res.json({ available: !!process.env.TLDA_LIVE_STORE_URL })
})

router.post('/:name/copy-live', requireOperatorWrite, async (req, res) => {
  try {
    const result = await copyLiveRoomSnapshot({
      project: req.params.name,
      liveStoreUrl: process.env.TLDA_LIVE_STORE_URL,
      token: configuredReadToken(),
      replaceSnapshot: snapshot => replaceRoomSnapshot(syncRoomName(req.params.name), snapshot),
    })
    res.json({ ok: true, ...result })
  } catch (error) {
    const status = error instanceof CopyLiveRoomError ? error.status : 500
    res.status(status).json({ error: error.message })
  }
})

// Binary-safe batch read of one project's revision files, for the preview
// store's one-shot submission-tree import. The per-file text route serves
// utf8 and would corrupt photos; readRevisionFiles is already binary-safe
// (one cat-file --batch spawn), it just had no HTTP exposure.
router.get('/:name/source-batch', requireOperatorWrite, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Not found' })
  let paths
  try {
    paths = JSON.parse(String(req.query.paths || '[]'))
  } catch {
    return res.status(400).json({ error: 'paths must be a JSON array of source paths' })
  }
  if (!Array.isArray(paths) || paths.some(path => typeof path !== 'string')) {
    return res.status(400).json({ error: 'paths must be a JSON array of source paths' })
  }
  try {
    const lifecycle = await sourceLifecycleStore(req.params.name, { existingProject: project })
    const git = await lifecycle.gitRepository()
    const revision = await git.head(req.params.name)
    if (!revision) return res.status(409).json({ error: `"${req.params.name}" has no committed revision to read` })
    const blobs = await lifecycle.readRevisionFiles(revision, paths)
    const files = {}
    for (const path of paths) {
      const blob = blobs.get(path)
      files[path] = blob == null ? { missing: true } : blob.toString('base64')
    }
    res.json({ revision, files })
  } catch (error) {
    res.status(500).json({ error: error.message })
  }
})

// Copy one live submission-* project tree into this store exactly once, when
// the preview UI asks. Same shape as copy-live: only the preview process
// receives TLDA_LIVE_STORE_URL, the probe says unavailable everywhere else,
// and the POST refuses without touching either side.
router.get('/:name/copy-submission', requireOperatorWrite, (_req, res) => {
  res.json({ available: !!process.env.TLDA_LIVE_STORE_URL })
})

router.post('/:name/copy-submission', requireOperatorWrite, async (req, res) => {
  try {
    const result = await copySubmissionTree({
      project: req.params.name,
      liveStoreUrl: process.env.TLDA_LIVE_STORE_URL,
      token: configuredReadToken(),
      replaceFiles: async (files) => {
        if (!await readProject(req.params.name)) {
          const submission = files.map(file => file.path).find(path => /\.qmd$/i.test(path)) || 'submission.qmd'
          createProject({ name: req.params.name, title: req.params.name, documentRoots: [{ path: submission, format: 'qmd' }] })
        }
        await replaceSourceFilesAsync(req.params.name, files)
      },
    })
    res.json({ ok: true, ...result })
  } catch (error) {
    const status = error instanceof CopySubmissionTreeError ? error.status : 500
    res.status(status).json({ error: error.message })
  }
})

// POST /:name/sync/clear — delete the sync snapshot so the room resets on next connect
router.post('/:name/sync/clear', requireOperatorWrite, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Not found' })
  try {
    // Replace with an empty snapshot (no shapes)
    const emptySnapshot = { documents: [], schema: undefined }
    replaceRoomSnapshot(syncRoomName(req.params.name), emptySnapshot)
    res.json({ ok: true, message: `Sync data cleared for ${req.params.name}` })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// GET /:name/sync/health — check if a doc's sync room can load without errors
router.get('/:name/sync/health', requireRead, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Not found' })
  try {
    const room = await getOrCreateRoom(syncRoomName(req.params.name))
    const snapshot = room.getCurrentSnapshot()
    const shapeCount = snapshot.documents?.filter(d => d.state?.typeName === 'shape').length || 0
    const syncHealth = req.app?.locals?.projectSyncHealth
    res.json({ shapes: shapeCount, ...(syncHealth ? await syncHealth(req.params.name) : { ok: true }) })
  } catch (e) {
    res.json({ ok: false, error: e.message })
  }
})

// POST /:name/signal — broadcast a signal to all connected viewers
router.post('/:name/signal', requireOperatorWrite, async (req, res) => {
  const { key, ...data } = req.body
  if (!key) return res.status(400).json({ error: 'key is required' })
  broadcastSignal(syncRoomName(req.params.name), key, data)
  // When a compare signal arrives, protect that hash from pruning
  if (key === 'signal:compare') {
    const { setCompareRef } = await import('../lib/shadow-repo.mjs')
    const ref = data?.data?.ref
    setCompareRef(req.params.name, ref ? ref.slice(0, 7) : null)
  }
  res.json({ ok: true })
})

// GET /:name/signal/stream — SSE stream of signal broadcasts (must be before :key route)
router.get('/:name/signal/stream', requireRead, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Not found' })

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  })
  res.write('data: {"type":"connected"}\n\n')

  // SSE keepalive to prevent proxy (Fly) from killing idle connections
  const keepalive = setInterval(() => res.write(':\n\n'), 15000)

  const unsub = onSignal(syncRoomName(req.params.name), (signal) => {
    res.write(`data: ${JSON.stringify(signal)}\n\n`)
  })

  req.on('close', () => { clearInterval(keepalive); unsub() })
})

// GET /:name/signal/:key — read last cached value of a signal
router.get('/:name/signal/:key', requireRead, async (req, res) => {
  const signal = getLastSignal(syncRoomName(req.params.name), req.params.key)
  if (!signal) {
    // `?optional=1` is a caller that expects an empty answer on a fresh page
    // load; it gets 204 so the browser does not log a failed request. Every
    // other caller keeps the 404 it has always been given.
    if (req.query.optional === '1') return res.status(204).end()
    return res.status(404).json({ error: 'No cached signal' })
  }
  res.json(signal)
})

// GET /:name/highlight-feedback — structured feedback from highlight shapes
router.get('/:name/highlight-feedback', requireRead, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Not found' })

  const records = await getRoomRecords(syncRoomName(req.params.name), 'highlight')
  const feedback = records
    .map(highlightFeedbackFromShape)
    .filter(Boolean)
    .sort(compareHighlightFeedbackBySource)

  res.json({ doc: req.params.name, feedback })
})

// GET /:name/shapes/stream — SSE stream of shape changes (must be before :id route)
router.get('/:name/shapes/stream', requireRead, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Not found' })

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  })
  res.write('data: {"type":"connected"}\n\n')

  // SSE keepalive to prevent proxy (Fly) from killing idle connections
  const keepalive = setInterval(() => res.write(':\n\n'), 15000)

  // Ensure room exists so we get change notifications (fire-and-forget — SSE doesn't wait)
  getOrCreateRoom(syncRoomName(req.params.name)).catch(e => console.warn(`[projects] room creation failed for ${req.params.name}: ${e.message}`))

  const unsub = onShapeChange(syncRoomName(req.params.name), (event) => {
    // Slim down changes for SSE — send action, id, shapeType, meta but not full state/diff
    const slim = { ...event }
    if (slim.changes) {
      slim.changes = slim.changes.map(c => {
        const entry = { action: c.action, id: c.id, shapeType: c.shapeType }
        if (c.state?.meta) entry.meta = c.state.meta
        return entry
      })
    }
    res.write(`data: ${JSON.stringify(slim)}\n\n`)
  })

  req.on('close', () => { clearInterval(keepalive); unsub() })
})

// GET /:name/shapes/:id — get a single shape
router.get('/:name/shapes/:id', requireRead, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Not found' })
  const shapeId = req.params.id.startsWith('shape:') ? req.params.id : `shape:${req.params.id}`
  const record = await getRecord(syncRoomName(req.params.name), shapeId)
  if (!record) return res.status(404).json({ error: 'Shape not found' })
  res.json(record)
})

// --- Coordinate constants (shared/layout-constants.json) ---
const _lc = JSON.parse(await readFile(join(import.meta.dirname, '..', '..', 'shared', 'layout-constants.json'), 'utf8'))
const PDF_WIDTH = _lc.PDF_WIDTH        // 612
const PDF_HEIGHT = _lc.PDF_HEIGHT      // 792
const TARGET_WIDTH = _lc.TARGET_WIDTH  // 800
const PAGE_GAP = _lc.PAGE_GAP          // 32
const PAGE_HEIGHT = PDF_HEIGHT * (TARGET_WIDTH / PDF_WIDTH)
const VIEWBOX_OFFSET = 72

function pdfToCanvasLocal(page, pdfX, pdfY) {
  const pageY = (page - 1) * (PAGE_HEIGHT + PAGE_GAP)
  const scaleX = TARGET_WIDTH / PDF_WIDTH
  const scaleY = PAGE_HEIGHT / PDF_HEIGHT
  return {
    x: (pdfX + VIEWBOX_OFFSET) * scaleX,
    y: pageY + (pdfY + VIEWBOX_OFFSET) * scaleY,
  }
}

// --- Float16 encode/decode for TLDraw base64 path segments ---
function toFloat16(value) {
  if (value === 0) return 0
  if (!isFinite(value)) return value > 0 ? 0x7c00 : 0xfc00
  const sign = value < 0 ? 1 : 0
  value = Math.abs(value)
  if (value > 65504) return sign ? 0xfc00 : 0x7c00
  if (value < 5.96e-8) return sign << 15
  const log2 = Math.log2(value)
  let exp = Math.floor(log2)
  let frac = value / Math.pow(2, exp) - 1
  if (exp < -14) {
    frac = value / Math.pow(2, -14)
    return (sign << 15) | Math.round(frac * 1024)
  }
  exp += 15
  if (exp >= 31) return sign ? 0xfc00 : 0x7c00
  return (sign << 15) | (exp << 10) | Math.round(frac * 1024)
}
function float16(bits) {
  const sign = bits >> 15
  const exp = (bits >> 10) & 0x1f
  const frac = bits & 0x3ff
  if (exp === 0) { const val = frac * (Math.pow(2, -14) / 1024); return sign ? -val : val }
  if (exp === 31) return frac ? NaN : (sign ? -Infinity : Infinity)
  const val = Math.pow(2, exp - 15) * (1 + frac / 1024)
  return sign ? -val : val
}

function encodeB64Path(points) {
  if (points.length === 0) return ''
  const firstBytes = 12
  const deltaBytes = (points.length - 1) * 6
  const buf = Buffer.alloc(firstBytes + deltaBytes)
  buf.writeFloatLE(points[0].x, 0)
  buf.writeFloatLE(points[0].y, 4)
  buf.writeFloatLE(points[0].z ?? 0.5, 8)
  let prevX = points[0].x, prevY = points[0].y, prevZ = points[0].z ?? 0.5
  for (let i = 1; i < points.length; i++) {
    const dx = points[i].x - prevX
    const dy = points[i].y - prevY
    const dz = (points[i].z ?? 0.5) - prevZ
    const off = 12 + (i - 1) * 6
    buf.writeUInt16LE(toFloat16(dx), off)
    buf.writeUInt16LE(toFloat16(dy), off + 2)
    buf.writeUInt16LE(toFloat16(dz), off + 4)
    prevX += float16(toFloat16(dx))
    prevY += float16(toFloat16(dy))
    prevZ += float16(toFloat16(dz))
  }
  return buf.toString('base64')
}

function wordSpanAtColumn(lineText, column) {
  if (!lineText) return null
  const len = lineText.length
  let pos = Math.max(0, Math.min(Math.floor(Number(column) || 0), len - 1))
  if (/\s/.test(lineText[pos]) && pos > 0 && !/\s/.test(lineText[pos - 1])) pos -= 1
  while (pos < len && /\s/.test(lineText[pos])) pos += 1
  if (pos >= len) {
    pos = len - 1
    while (pos >= 0 && /\s/.test(lineText[pos])) pos -= 1
  }
  if (pos < 0) return null

  let start = pos
  let end = pos + 1
  const isWord = (ch) => /[A-Za-z0-9_:\\.-]/.test(ch)
  const isCommand = lineText[start] === '\\' || (start > 0 && lineText[start - 1] === '\\')
  if (isCommand) {
    if (lineText[start] !== '\\') start -= 1
    end = start + 1
    while (end < len && /[A-Za-z@]+/.test(lineText[end])) end += 1
    return end > start + 1 ? { start, end } : null
  }
  if (isWord(lineText[pos])) {
    while (start > 0 && isWord(lineText[start - 1])) start -= 1
    while (end < len && isWord(lineText[end])) end += 1
    return { start, end }
  }
  return { start: pos, end: Math.min(len, pos + 1) }
}

/**
 * Which build target renders a source file, for the synctex span routes.
 * The file's lookup entry names its root; geometry pages are local to that
 * root, so the caller offsets them to global canvas pages. Falls back to the
 * legacy primary default when the file matches no root's lookup.
 */
export function highlightTargetOffset(name, project, file, line) {
  const targets = projectTargets(project)
  if (!targets || targets.length <= 1) return { texBase: undefined, pageOffset: 0 }
  const outDir = getOutputDir(name)
  const entries = targets.map(target => {
    let lookup = null
    try {
      lookup = JSON.parse(readFileSync(join(outDir, `${target.texBase}-lookup.json`), 'utf8'))
    } catch { /* a missing target lookup simply does not match */ }
    return { ...target, lookup }
  })
  const resolved = resolveLineAcrossRoots(entries, file, line)
  if (!resolved || resolved.matchedFile !== basenameOf(file)) return { texBase: undefined, pageOffset: 0 }
  return { texBase: resolved.texBase, pageOffset: pageOffsetFor(targets, resolved.targetIndex) }
}

// POST /:name/source-cursor — word-level source cursor location using highlight span resolver
router.post('/:name/source-cursor', requireRead, async (req, res) => {
  const name = req.params.name
  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Not found' })

  const file = req.body.file || defaultTexTarget(project)?.mainFile
  const line = Math.max(1, Math.floor(Number(req.body.line || 1)))
  const column = Math.max(0, Math.floor(Number(req.body.column || 0)))
  if (!file) return res.status(400).json({ error: 'No source file configured' })

  try {
    const sourceContent = await readSourceFileAsync(name, file)
    if (!sourceContent) return res.status(404).json({ error: `Source file not found: ${file}` })
    const sourceLines = sourceContent.split('\n')
    const lineText = sourceLines[line - 1] || ''
    const wordSpan = wordSpanAtColumn(lineText, column)
    if (!wordSpan) return res.status(404).json({ error: `No word near ${file}:${line}:${column}` })

    const target = highlightTargetOffset(name, project, file, line)
    const geometry = await sourceTextSpanToPdfSpans(name, file, sourceLines, {
      startLine: line,
      startCol: wordSpan.start,
      endLine: line,
      endCol: wordSpan.end,
    }, target.texBase ? { texBase: target.texBase } : {})
    if (!geometry) return res.status(404).json({ error: `Could not compute cursor position for ${file}:${line}` })
    geometry.page += target.pageOffset

    res.json({
      ok: true,
      file,
      line,
      column,
      text: lineText.slice(wordSpan.start, wordSpan.end),
      startCol: wordSpan.start,
      endCol: wordSpan.end,
      page: geometry.page,
      pdfSpans: geometry.pdfSpans,
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// POST /:name/highlight — text-based highlight using synctex data
router.post('/:name/highlight', requireRead, async (req, res) => {
  const name = req.params.name
  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Not found' })

  const { text, startLine, color = 'orange', file, createdBy, fleet_id, friendly_name } = req.body
  if (!text || startLine == null) {
    return res.status(400).json({ error: 'Missing required parameters: text, startLine' })
  }
  if (!projectHasSourceLookup(project)) return res.status(422).json({ error: NO_SOURCE_LOOKUP_MESSAGE })

  try {
    // 1. Read the source file
    // The TeX document asked for, else the project's default TeX target.
    const mainFile = file || defaultTexTarget(project)?.mainFile
    if (!mainFile) return res.status(400).json({ error: `The request names no file and ${name} declares no TeX document (roots: ${JSON.stringify((project.documentRoots || []).map(root => typeof root === 'string' ? root : root?.path))})` })
    if (!await readSourceFileAsync(name, mainFile)) return res.status(404).json({ error: `Source file not found: ${mainFile}` })

    const match = await findTextNearSourceLine(name, mainFile, startLine, text)
    if (!match) {
      return res.status(404).json({ error: `Text "${text.slice(0, 50)}..." not found near line ${startLine}` })
    }
    const {
      sourceLines,
      startLine: matchStartLine,
      startCol: matchStartCol,
      endLine: matchEndLine,
      endCol: matchEndCol,
    } = match
    const target = highlightTargetOffset(name, project, mainFile, matchStartLine)
    const geometry = await sourceTextSpanToPdfSpans(name, mainFile, sourceLines, {
      startLine: matchStartLine,
      startCol: matchStartCol,
      endLine: matchEndLine,
      endCol: matchEndCol,
    }, target.texBase ? { texBase: target.texBase } : {})
    if (!geometry) {
      return res.status(404).json({ error: `Could not compute highlight position for lines ${matchStartLine}–${matchEndLine}` })
    }
    geometry.page += target.pageOffset

    const page = geometry.page
    const segments = []
    let hlLeft = Infinity, hlRight = -Infinity
    let hlTop = Infinity, hlBottom = -Infinity

    for (const pdfSpan of geometry.pdfSpans) {
      const canvasStart = pdfToCanvasLocal(page, pdfSpan.xStart, pdfSpan.y)
      const canvasEnd = pdfToCanvasLocal(page, pdfSpan.xEnd, pdfSpan.y)
      hlLeft = Math.min(hlLeft, canvasStart.x)
      hlRight = Math.max(hlRight, canvasEnd.x)
      hlTop = Math.min(hlTop, canvasStart.y - 3)
      hlBottom = Math.max(hlBottom, canvasStart.y + 3)
    }

    if (hlLeft === Infinity) {
      return res.status(404).json({ error: `Could not compute highlight position for lines ${matchStartLine}–${matchEndLine}` })
    }

    for (const pdfSpan of geometry.pdfSpans) {
      const canvasStart = pdfToCanvasLocal(page, pdfSpan.xStart, pdfSpan.y)
      const canvasEnd = pdfToCanvasLocal(page, pdfSpan.xEnd, pdfSpan.y)
      const segLeft = canvasStart.x - hlLeft
      const segRight = canvasEnd.x - hlLeft
      const segY = canvasStart.y - 3 - hlTop

      segments.push({ type: 'free', path: encodeB64Path([
        { x: segLeft, y: segY, z: 0.5 },
        { x: segRight, y: segY, z: 0.5 },
      ])})
    }

    // 5. Create highlight shape via putShape (on top of all existing shapes)
    const shapeId = `shape:hl-${Date.now().toString(36)}`
    const allRecords = await getRoomRecords(syncRoomName(req.params.name), null)
    const maxIndex = allRecords
      .map(r => r.index || 'a0')
      .sort()
      .pop() || 'a0'
    // Append 'V' to put it after the highest existing index
    const topIndex = maxIndex + 'V'
    const shape = {
      id: shapeId,
      type: 'highlight',
      x: hlLeft,
      y: hlTop,
      index: topIndex,
      rotation: 0,
      isLocked: false,
      opacity: 0.7,
      props: {
        segments,
        color,
        size: 's',
        isComplete: true,
        isPen: false,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
      },
      meta: {
        createdAt: Date.now(),
        ...(createdBy ? { createdBy } : {}),
        ...(fleet_id ? { fleet_id } : {}),
        ...(friendly_name ? { friendly_name } : {}),
        highlightedText: text,
        highlightText: (() => {
          // Build context + ⟦highlight⟧ markers from the matched source
          const ctxStart = Math.max(0, matchStartLine - 2)
          const ctxEnd = Math.min(sourceLines.length, matchEndLine + 1)
          const passage = sourceLines.slice(ctxStart, ctxEnd).join(' ')
          const matchInPassage = passage.indexOf(text)
          if (matchInPassage >= 0) {
            const before = passage.slice(Math.max(0, matchInPassage - 40), matchInPassage)
            const after = passage.slice(matchInPassage + text.length, matchInPassage + text.length + 40)
            return (matchInPassage > 40 ? '...' : '') + before + '⟦' + text + '⟧' + after + (matchInPassage + text.length + 40 < passage.length ? '...' : '')
          }
          return '⟦' + text + '⟧'
        })(),
        sourceLines: sourceLines.slice(Math.max(0, matchStartLine - 2), matchEndLine + 1).map((content, i) => {
          const line = matchStartLine - 1 + i
          const isMatch = line >= matchStartLine && line <= matchEndLine
          return { line, content, highlighted: isMatch }
        }),
        sourceAnchor: { file: file || mainFile, line: matchStartLine },
      },
      parentId: 'page:page',
      typeName: 'shape',
    }

    await putShape(syncRoomName(name), shape)
    res.json({ ok: true, shapeId, page, startLine: matchStartLine, endLine: matchEndLine })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})


// GET /:name/shadow/log — list shadow commits with hashes and timestamps
router.get('/:name/shadow/log', requireRead, async (req, res) => {
  const repoDir = join(getProjectDir(req.params.name), 'shadow-repo')
  try {
    const { stdout: log } = await execFileAsync(
      'git',
      ['log', '--format=%H %aI', '--max-count=500'],
      { cwd: repoDir, encoding: 'utf8', timeout: 5000 },
    )
    const commits = log.trim().split('\n').filter(Boolean).map(line => {
      const [hash, ts] = line.split(' ')
      return { hash: hash.slice(0, 7), timestamp: ts }
    })
    res.json({ commits })
  } catch {
    res.json({ commits: [] })
  }
})

// GET /:name/shadow/bundle — the project's version history as a git bundle.
//
// This is what `tlda project merge` replays FROM. The spec leaves open whether
// the operation reads `refs/tlda/shadow/HEAD` in the local checkout or fetches
// the shadow from the server; the local ref is written only by
// daemon/shadow-mirror.mjs, which sits behind a trigger nothing calls, so today
// a checkout that has never been mirrored has no such ref and the choice is not
// open in practice. See docs/source-authority-state-machine.md §"A revision is
// a commit".
//
// A bundle rather than a stream of commits because a bundle IS a repository to
// `git clone`, so the client needs no new notion of how to read history — and
// because it is already how a shadow moves between environments
// (createShadowBundleBase64, used by the build runner's mirror path).
router.get('/:name/shadow/bundle', requireRead, async (req, res) => {
  try {
    // Resolving the directory is INSIDE the try. It can throw, and an
    // uncaught throw here leaves express to answer with an HTML error page —
    // which a JSON client reports as unparseable rather than as what happened.
    //
    // `shadowRepoDir`, NOT `join(getProjectDir(name), 'shadow-repo')`. Those are
    // two answers to one question and they differ exactly when a build is
    // running: `projectDir` is overridden to the build INSTANCE for the length
    // of a build (bin/build-worker.mjs), and the instance has no `shadow-repo`.
    // Asked that way the route reports "no version history" for a project whose
    // history is sitting right there, for as long as the build takes — and the
    // bundle it would then read is `createShadowBundleBase64`'s directory,
    // which is this one. Written the other way first and caught by the wire
    // test, which resolved null and answered 500.
    const { createShadowBundleBase64, shadowRepoDir } = await import('../lib/shadow-repo.mjs')
    const repoDir = shadowRepoDir(req.params.name)
    if (!existsSync(join(repoDir, '.git'))) {
      return res.status(404).json({ error: `no version history for ${req.params.name}` })
    }
    const head = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8', timeout: 5000 })).stdout.trim()
    const bundleBase64 = await createShadowBundleBase64(req.params.name, head)
    res.json({ head, bundleBase64 })
  } catch (e) {
    res.status(500).json({ error: `shadow bundle failed: ${e.message}` })
  }
})

const pendingViewerDeckCaptures = new Map()

router.post('/:name/viewer-deck-capture-result', requireRead, async (req, res) => {
  const requestId = req.body?.requestId
  if (!requestId) return res.status(400).json({ error: 'requestId required' })
  const pending = pendingViewerDeckCaptures.get(requestId)
  if (!pending) return res.status(404).json({ error: `unknown or expired viewer deck capture requestId ${requestId}` })
  clearTimeout(pending.timer)
  pending.detach?.()
  pendingViewerDeckCaptures.delete(requestId)
  pending.resolve(req.body)
  res.json({ ok: true })
})

router.post('/:name/viewer-deck-capture', requireRead, async (req, res) => {
  const explicitHuman = typeof req.body?.human === 'string' && req.body.human.trim() ? req.body.human.trim() : null
  const agentId = typeof req.body?.agentId === 'string' && req.body.agentId.trim() ? req.body.agentId.trim() : null
  const startedAt = Date.now()
  const elapsed = () => `${Math.round((Date.now() - startedAt) / 1000)} s`
  let requestId = null
  let targetHumanId = null
  let targetName = null
  let targetSocket = null
  const viewer = () => `${targetName || targetHumanId}'s browser (session ${targetSocket?._wsSessionId || 'unknown'})`

  // Every request ends here, so the server log carries one line for each:
  // who it went to and how it ended, refusals included. The HTTP client keeps
  // only `error`, so that string carries everything the caller needs.
  const logLine = what => console.log(`[viewer-deck-capture] ${requestId || 'not-sent'} ${req.params.name} human=${targetHumanId || explicitHuman || '-'} session=${targetSocket?._wsSessionId || '-'} agent=${agentId || '-'} ${what}`)
  const end = (status, body) => {
    logLine(body.ok ? `ok, ${body.states.length} state(s) after ${elapsed()}` : `${body.reason} after ${elapsed()}: ${body.error}`)
    res.status(status).json(body)
  }

  const humanPresence = req.app?.locals?.humanPresence
  const fleetStore = req.app?.locals?.fleetStore
  const sendFleetPush = req.app?.locals?.sendFleetPush
  if (!humanPresence || !fleetStore || !sendFleetPush) {
    return end(503, { ok: false, reason: 'viewer-capture-unavailable', error: 'viewer deck capture dependencies unavailable on server' })
  }

  // Each failure answers with the step that failed and what the server knew,
  // never Express's HTML error page: a thrown lookup here used to reach the
  // agent as "<!DOCTYPE html>…Internal Server Error".
  const step = 'resolve the viewer'
  let sentUnanswered = ''
  try {
    const nameOf = async id => (await fleetStore.resolveHumanByToken(id).catch(() => null))?.friendly_name || id
    if (explicitHuman) {
      const human = await fleetStore.resolveHumanByToken(explicitHuman)
      if (!human) {
        return end(404, { ok: false, reason: 'human-not-found', error: `viewer human "${explicitHuman}" not found` })
      }
      targetHumanId = human.id
      targetName = human.friendly_name || null
      const connections = humanPresence.connectionsFor(human.id)
      if (!connections.length) {
        return end(409, {
          ok: false,
          reason: 'human-not-here',
          humanId: human.id,
          friendlyName: human.friendly_name,
          error: `viewer "${human.friendly_name || human.id}" has no active browser connection`,
        })
      }
      const answering = await firstAnsweringViewer([human.id], humanPresence.connectionsFor)
      // A named viewer is never refused on the ping alone: an event-loop stall
      // on this server longer than the ping wait makes a live socket look
      // silent. Its newest connection gets the request and the capture wait
      // decides.
      targetSocket = answering.ws || mostRecentConnection(connections)
      if (!answering.ws) sentUnanswered = ` No connection answered a ${VIEWER_PING_WAIT_MS / 1000} s ping (${describeSilent(answering.silent, () => targetName || human.id)}), so it went to the newest one.`
    } else {
      const hereIds = humanPresence.hereIds()
      // The human this agent most recently spoke to first, then the others.
      const preferred = hereIds.length ? await fleetStore.resolveMostRecentSpokenHuman(agentId, hereIds) : null
      const order = preferred ? [preferred, ...hereIds.filter(id => id !== preferred)] : hereIds
      const answering = await firstAnsweringViewer(order, humanPresence.connectionsFor)
      if (!answering.candidates) {
        return end(409, { ok: false, reason: 'no-human-here', error: 'no human viewer has an active browser connection' })
      }
      if (!answering.ws) {
        const names = new Map()
        for (const id of new Set(answering.silent.map(s => s.humanId))) names.set(id, await nameOf(id))
        return end(409, {
          ok: false,
          reason: 'no-human-answering',
          error: `no human viewer's browser answered a ${VIEWER_PING_WAIT_MS / 1000} s ping: ${describeSilent(answering.silent, id => names.get(id))}`,
        })
      }
      targetHumanId = answering.humanId
      targetName = await nameOf(answering.humanId)
      targetSocket = answering.ws
    }
  } catch (err) {
    return end(500, { ok: false, reason: 'viewer-capture-error', step, error: `viewer deck capture could not ${step}: ${err?.message || String(err)}` })
  }

  // The overlay goes into a person's browser, so it must be the canvas-mark
  // SVG the overlay builder emits and nothing else (shared/overlay-svg.mjs).
  let overlay = null
  if (req.body?.overlay != null) {
    const raw = req.body.overlay
    const slides = Array.isArray(raw?.slides) ? raw.slides : null
    if (!slides) return end(400, { ok: false, reason: 'overlay-invalid', error: 'overlay.slides must be an array' })
    const defsProblem = overlaySvgProblem(String(raw.defs || ''))
    if (defsProblem) return end(400, { ok: false, reason: 'overlay-invalid', error: `overlay defs refused: ${defsProblem}` })
    const clean = []
    for (const [i, o] of slides.entries()) {
      const problem = overlaySvgProblem(String(o?.svg || ''))
      if (problem) return end(400, { ok: false, reason: 'overlay-invalid', error: `overlay slide ${i} refused: ${problem}` })
      clean.push({ id: typeof o.id === 'string' ? o.id : null, h: Number.isInteger(o.h) ? o.h : null, v: Number.isInteger(o.v) ? o.v : null, svg: String(o.svg) })
    }
    overlay = { defs: String(raw.defs || ''), slides: clean }
  }

  requestId = `vdc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const timeoutMs = Number.isFinite(Number(req.body?.timeoutMs)) && Number(req.body?.timeoutMs) > 0
    ? Math.min(Number(req.body.timeoutMs), 300000)
    : 180000

  let sentAt = null
  const sinceSent = () => `${Math.round((Date.now() - (sentAt ?? startedAt)) / 1000)} s`
  let release = () => {}
  const outcomePromise = new Promise((resolve, reject) => {
    const failWith = (status, reason, error) => Object.assign(new Error(error), { status, reason })
    const timer = setTimeout(() => {
      release()
      // The browser reports its stage only when it fails, so a silent one
      // leaves the stage unknown here.
      reject(failWith(504, 'viewer-capture-timeout', `${viewer()} sent no result within ${Math.round(timeoutMs / 1000)} s of the request and reported no failure, so the stage it reached is not known.${sentUnanswered}`))
    }, timeoutMs)
    // The viewer leaving ends the wait: nothing will answer on a closed socket.
    const onViewerClose = () => {
      if (!pendingViewerDeckCaptures.has(requestId)) return
      release()
      reject(failWith(502, 'viewer-socket-closed', `${viewer()} closed its connection ${sinceSent()} after the request was sent, before it answered.${sentUnanswered}`))
    }
    release = () => {
      clearTimeout(timer)
      targetSocket.off?.('close', onViewerClose)
      pendingViewerDeckCaptures.delete(requestId)
    }
    targetSocket.once('close', onViewerClose)
    pendingViewerDeckCaptures.set(requestId, { resolve, reject, timer, detach: () => targetSocket.off?.('close', onViewerClose) })
  })

  const slides = Array.isArray(req.body?.slides) ? req.body.slides : []
  let pushed = false
  let pushError = null
  try {
    pushed = sendFleetPush(targetSocket, {
      event: 'viewer-deck-capture-request',
      data: {
        requestId,
        project: req.params.name,
        deckFile: req.body?.deckFile || null,
        slides,
        frames: Array.isArray(req.body?.frames) ? req.body.frames : null,
        slideMap: Array.isArray(req.body?.slideMap) ? req.body.slideMap : [],
        viewportW: Number(req.body?.viewportW) || 1400,
        viewportH: Number(req.body?.viewportH) || 6200,
        dsf: Number(req.body?.dsf) || 1,
        // A recorded build to capture instead of the current one, and the
        // canvas marks to lay over the slides (view's version, annotations).
        version: typeof req.body?.version === 'string' && /^[0-9a-f]{7,40}$/i.test(req.body.version) ? req.body.version.slice(0, 7).toLowerCase() : null,
        overlay,
      },
    })
  } catch (err) {
    pushError = err?.message || String(err)
  }
  if (!pushed) {
    release()
    return end(502, {
      ok: false,
      reason: 'viewer-push-failed',
      humanId: targetHumanId,
      error: `the server could not send the capture request to ${viewer()}: ${pushError || 'the socket was not open, or the push was refused for it'}`,
    })
  }
  sentAt = Date.now()
  logLine(`sent (${slides.length} slide(s), wait ${Math.round(timeoutMs / 1000)} s)${sentUnanswered}`)

  try {
    const outcome = await outcomePromise
    if (!outcome?.ok) {
      return end(502, { ok: false, reason: 'viewer-capture-failed', humanId: targetHumanId, error: `${viewer()} reported the capture failed ${sinceSent()} after the request: ${outcome?.error || 'no reason given'}` })
    }
    const resolvedWalkVersion = Number.isInteger(outcome.walkVersion)
      ? outcome.walkVersion
      : (Number.isInteger(outcome.walkSummary?.walkVersion) ? outcome.walkSummary.walkVersion : null)
    end(200, {
      ok: true,
      humanId: targetHumanId,
      ...(resolvedWalkVersion != null ? { walkVersion: resolvedWalkVersion } : {}),
      states: outcome.states || [],
      walkSummary: outcome.walkSummary
        ? { ...outcome.walkSummary, ...(resolvedWalkVersion != null ? { walkVersion: resolvedWalkVersion } : {}) }
        : (resolvedWalkVersion != null ? { walkVersion: resolvedWalkVersion } : null),
    })
  } catch (err) {
    end(err?.status || 504, { ok: false, reason: err?.reason || 'viewer-capture-timeout', humanId: targetHumanId, error: err?.message || String(err) })
  }
})

export default router
