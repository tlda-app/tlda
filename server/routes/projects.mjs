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

import express, { Router } from 'express'
import { execFile } from 'child_process'
import { createHash, randomUUID } from 'crypto'
import { access, mkdir, readFile, readdir, rm, unlink, writeFile } from 'fs/promises'
import { existsSync, readFileSync, readdirSync, mkdirSync, statSync, writeFileSync } from 'fs'
import { join, basename, dirname, resolve, sep } from 'path'
import { promisify } from 'util'
import { configuredReadToken, requireRead, requireOperatorWrite } from '../lib/auth.mjs'
import { requireTeachingOperation, teachingOverrideFromRequest } from '../../shared/teaching-guard.mjs'
import { RESOLVED_UPLOAD_DIR } from './fleet.mjs'
import { answerThreadAccess } from '../../shared/classroom-rooms.mjs'
import { roomAccessFor } from '../lib/room-access.mjs'
import { threadAuthorBelongsToAnswer, threadLayerAuthor } from '../../shared/thread-layer-author.mjs'
import {
  createProject, readProject, updateProject, listProjects,
  readProjectMeta,
  listSourceFiles, hashSourceFiles, readSourceFileAsync, writeSourceFileAsync, deleteSourceFileAsync, readBuildLogAsync, buildLogModifiedAsync, sourceDir as getSourceDir, outputDir as getOutputDir,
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
  indexedProjectLifecycleStatuses,
  indexPromotedProject,
  liveProjectDir,
  serializeProjectStoreOperation,
} from '../lib/project-store.mjs'
import { deriveBookCollections } from '../lib/book-collections.mjs'
import { deleteProjectAndBuildSubmissions, serializedPublication, rerunFailedRevision, rebuildMissingArtifacts, acceptedRevisionBuildStatus, isRevisionQueued } from '../lib/build-dispatch.mjs'

// The wire status says `building` for a waiting build and a running one alike, as it
// always has, so nothing that waits on it changes. This says which: true only while
// the revision is queued and none of it has started.
const buildIsQueued = (name, durableStatus) => durableStatus.status === 'building' && isRevisionQueued(name, durableStatus.sourceRevision)
import { importProjectPromotionStream, validatePromotionName, writeProjectPromotionStream } from '../lib/project-promotion.mjs'
import { promotionExportHeaders, requirePromotionExport, validatePromotionSourceOrigin } from '../lib/promotion-source.mjs'
import { frozenClassroomArchiveTemplate } from '../lib/classroom-handout.mjs'
import { changedTextRegions } from '../lib/changed-text-regions.mjs'
import { compareCourseSurfaces, pageBuildCurrency, resolvePublishedBase } from '../lib/course-surface-marks.mjs'
import { projectRevisionStatus } from '../lib/source-lifecycle.mjs'
import { emitSourceEditEvent } from '../lib/source-edit-event.mjs'
import { outlineForRegion, regionFromSpan, structuralLeaves } from '../lib/outline/outline.mjs'
import { buildModel, assertRoundTrip } from '../lib/outline/model.mjs'
import { findTextNearSourceLine, sourceTextSpanToPdfSpans } from '../lib/synctex-query.mjs'
import { compareHighlightFeedbackBySource, highlightFeedbackFromShape } from '../lib/highlight-feedback.mjs'
import { inventoryPublicationHalves, inventoryRenderedDocuments } from '../lib/publication-inventory.mjs'
import { TASK_DOC_FILENAME, TASK_DOC_PROJECT_ID, STATUS_TASK_DOC_ROW_LIMIT, materializeTaskDocs } from '../lib/task-doc-materializer.mjs'
import { clearCompilerCache } from '../lib/clear-compiler-cache.mjs'
import { isCacheFailure } from '../../shared/cache-failure.mjs'
import { NO_SOURCE_LOOKUP_MESSAGE, projectHasSourceLookup } from '../../shared/source-lookup.mjs'
import { markdownColumnFileForSource, markdownProjectRootColumn, listProjectPartColumns, pageInfoFromDocumentColumns, listLazyMarkdownColumns, markdownDocumentColumnForOutputFile } from '../lib/document-columns.mjs'
import { clipRecordingData, readRecordingPublication, writeCandidateClip, writeOwnerInterval, writePublishedRecording } from '../lib/recording-publication.mjs'
import { materializeRecordingAudioClip } from '../lib/recording-audio-clip.mjs'
import { isManagedSourcePath, normalizeSourceManifest, referencedRootsFromPaths, sourceManifestContext } from '../../shared/source-manifest.mjs'
import historyRoutes from './history.mjs'
import { getRoomRecords, getRecord, putShape, updateShape, deleteShape, onShapeChange, getOrCreateRoom, broadcastSignal, getLastSignal, onSignal, replaceRoomSnapshot, getShapesAt, emitGlobalEvent, onGlobalEvent, UntypedRoomRecordError } from '../lib/sync-rooms.mjs'
import { getActiveEnvName, getFleetServerUrl, getServerUrl } from '../../shared/config.mjs'
import { FORMATS_WITH_OWN_PAGE_INFO } from '../../shared/document-formats.mjs'
import { gitBlobId } from '../../shared/git-blob-id.mjs'
import { writeSentinel } from '../lib/sentinel.mjs'
import { scanMarkdownDeps } from '../../shared/markdown-deps.mjs'
import { readSharedDocumentThroughOwner } from '../lib/document-association-sources.mjs'
import { readShadowChangelog, readShadowIndexInfo } from '../lib/shadow-changelog.mjs'
import { clearSourceSyncConflicts, clearSourceSyncRefusal, recordSourceSyncConflicts, recordSourceSyncRefusal, sourceConflictOwner } from '../lib/source-sync-conflicts.mjs'
import { classroomPrincipal, requireClassroomDocumentAccess, requireClassroomDocumentReader } from './classroom.mjs'
import { formatForDocumentPath, normalizeDocumentRoots } from '../../shared/document-roots.mjs'
import { CopyLiveRoomError, copyLiveRoomSnapshot } from '../lib/copy-live-room.mjs'
import { CopySubmissionTreeError, copySubmissionTree } from '../lib/copy-submission-tree.mjs'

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
export async function listProjectsWithLifecycleStatus() {
  const lifecycleStatuses = indexedProjectLifecycleStatuses()
  return (await listProjects()).map(project => {
    const durableStatus = lifecycleStatuses.get(project.name) || {
      status: 'unknown', phase: null, sourceRevision: null, acceptSeq: null,
    }
    return {
      ...project,
      buildStatus: durableStatus.status,
      buildPhase: durableStatus.phase,
      sourceRevision: durableStatus.sourceRevision,
      acceptSeq: durableStatus.acceptSeq,
    }
  })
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

router.get('/', requireRead, async (req, res) => {
  res.json({ projects: readableProjects(req, await listProjectsWithLifecycleStatus()) })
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
router.get('/health', requireRead, async (req, res) => {
  const health = {}
  const dir = getProjectsDir()
  for (const project of await listProjects()) {
    const snapPath = join(dir, project.name, 'sync-snapshot.json')
    if (!await pathExists(snapPath)) continue
    try {
      const room = await getOrCreateRoom(syncRoomName(project.name))
      const snapshot = room.getCurrentSnapshot()
      const shapes = snapshot.documents?.filter(d => d.state?.typeName === 'shape').length || 0
      health[project.name] = { ok: true, shapes }
    } catch (e) {
      health[project.name] = { ok: false, error: e.message }
    }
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

// Create project
router.post('/', requireOperatorWrite, async (req, res) => {
  try {
    const { name, title, mainFile, format, documentRoots } = req.body
    if (!name) return res.status(400).json({ error: 'name is required' })
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
      return res.status(400).json({ error: 'name must be lowercase alphanumeric with hyphens' })
    }
    const project = createProject({ name, title, mainFile, format, documentRoots: normalizeDocumentRoots(documentRoots, { mainFile, format }) })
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
      onActivated: async () => {
        const lifecycle = await sourceLifecycleStore(req.params.name)
        indexPromotedProject(req.params.name, lifecycle)
      },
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
function decidesByRoom(req) {
  if (req.method === 'POST') return /^\/recording(\/[^/]+\/audio)?$/.test(req.path)
  if (req.method === 'GET' || req.method === 'HEAD') return /^\/recording-draft\/[^/]+(\/audio)?$/.test(req.path)
  return false
}

router.use('/:name', async (req, res, next) => {
  if (decidesByRoom(req)) return next()
  const admitted = () => requireClassroomDocumentAccess(req, res, next)
  if ((req.method === 'GET' || req.method === 'HEAD') && req.path === '/') {
    // Check the exact page lists this response will expose, not a different
    // project read after admission. Existing submission admission is unchanged.
    const project = await readProject(req.params.name)
    const includePageInfo = req.query.include === 'page-info'
    const storedPageLists = [project?.pageFiles, project?.pageInfo]
    const needsPageWitness = storedPageLists.every(pages => pages == null || (Array.isArray(pages) && !pages.length))
    let pageInfo
    if ((includePageInfo || needsPageWitness) && FORMATS_WITH_OWN_PAGE_INFO.has(project?.format)) {
      try {
        pageInfo = JSON.parse(await readFile(join(getOutputDir(req.params.name), 'page-info.json'), 'utf8'))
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
    return requireClassroomDocumentReader(req, res, admitted, req.params.name, { solutionPages, metadata: true })
  }
  return requireRead(req, res, admitted)
})

// Get project
router.get('/:name', async (req, res) => {
  const project = req.classroomReaderProject
  if (!project) return res.status(404).json({ error: 'Project not found' })

  const pageInfo = req.classroomReaderPageInfo

  const durableStatus = projectRevisionStatus((await sourceLifecycleStore(req.params.name)).listRevisionLifecycles(req.params.name))
  // The chat-reference seed of project membership. This is the payload the
  // watcher already reads its source context from, so the roots arrive by the
  // channel that already carries mainFile rather than a second call.
  res.json({
    ...project,
    buildStatus: durableStatus.status,
    buildQueued: buildIsQueued(req.params.name, durableStatus),
    // Whether the build wrote a table of contents. A deck's build removes it on
    // purpose, so a client that asks first never requests a file that is not there.
    tocAvailable: await access(join(getOutputDir(req.params.name), 'toc.json')).then(() => true, () => false),
    buildPhase: durableStatus.phase,
    sourceRevision: durableStatus.sourceRevision,
    acceptSeq: durableStatus.acceptSeq,
    referencedSourcePaths: await referencedSourcePaths(req.params.name).catch(() => []),
    ...(pageInfo && { pageInfo }),
  })
})

// Resolve checkout files through their owning daemon; never infer identity from
// a filename suffix or replace current checkout bytes with an older upload.
async function submitClickedProjectFile(req, name, sourcePath) {
  const absolute = String(sourcePath || '')
  if (!absolute.startsWith('/') || !/\.(md|markdown)$/i.test(absolute)) return null
  // A stored upload is a static attachment. A sender's absolute source path
  // names a live file: inability to reach its owner is not permission to copy
  // the older uploaded bytes and call that copy live.
  if (resolve(absolute).startsWith(`${RESOLVED_UPLOAD_DIR}${sep}`)) return null
  const adopt = req.app?.locals?.adoptClickedSourceDocument
  if (!adopt) throw new Error(`${name}: live source ownership lookup is unavailable; uploaded bytes were not substituted`)
  const adopted = await adopt(name, absolute)
  const submission = adopted?.submission
  if (!adopted?.tracked || !adopted.path || !submission?.ok || !submission.revision) {
    throw new Error(`${name}: clicked checkout document ${absolute} was not submitted: ${JSON.stringify(submission || adopted)}`)
  }
  return { path: adopted.path, staged: !adopted.wasTracked, revision: submission.revision }
}

// An attachment's stored upload name is its stable identity in the destination
// branch. Reopening it uses the edited branch file, not the original upload.
async function addClickedAttachment(req, name, body) {
  const parsed = new URL(String(body?.sourceUrl || ''), 'https://tlda.invalid')
  const uploadPath = parsed.pathname === '/api/file' && parsed.searchParams.get('path')
  if (!uploadPath) throw new Error(`${name}: clicked file has no uploaded attachment URL`)
  const upload = resolve(uploadPath)
  if (!upload.startsWith(`${RESOLVED_UPLOAD_DIR}${sep}`)) throw new Error(`${name}: clicked file is outside the upload directory`)
  const projectPath = basename(upload)
  if (projectPath.startsWith('.') || !/\.(md|markdown)$/i.test(projectPath)) throw new Error(`${name}: clicked attachment is not a Markdown document`)
  const lifecycle = await sourceLifecycleStore(name)
  const git = await lifecycle.gitRepository()
  const expectedRevision = (await git.head(name)) || null
  const manifest = expectedRevision ? await git.readManifest(expectedRevision) : []
  if (manifest.some(entry => entry.path === projectPath)) return { projectPath, added: false, revision: expectedRevision }

  const daemon = req.app?.locals?.sourceRoomDaemon
  if (!daemon?.submitFiles) throw new Error(`${name}: source-room submission is unavailable`)
  const content = await readFile(upload, 'utf8')
  const submitted = await daemon.submitFiles(name, {
    files: [{ path: projectPath, content, encoding: 'utf8' }],
    expectedRevision,
  })
  if (!submitted?.body?.ok || !submitted.body.revision) {
    throw Object.assign(new Error(submitted?.body?.error || `${name}: attachment submission returned no revision`), { status: submitted?.status || 500 })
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
async function waitForServedDocument(name, projectPath, outputFile, revision) {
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
        const columns = await listLazyMarkdownColumns(name, { project, srcDir })
        const column = columns.find(item => item.file === outputFile)
          || (project.format === 'markdown'
            ? await markdownDocumentColumnForOutputFile(name, outputFile, { srcDir })
            : null)
        if (column && column.sourceRoot === srcDir && column.sourceFile === projectPath) return
      }
    }
    const outcome = revision && lifecycle.listRevisionLifecycles(name).find(item => item.sourceRevision === revision)?.build
    if (outcome && ['build_failed', 'partial', 'cancelled', 'superseded'].includes(outcome.state)) {
      throw new Error(`${name}: adding ${projectPath} ended ${outcome.state}: ${JSON.stringify(outcome.result)}`)
    }
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  throw new Error(`${name}: ${projectPath} was not servable from a published revision within 120 seconds (requested revision ${revision || 'current head'})`)
}

// A click whose file is not in a bound checkout enters the project's
// versioned source — the same boundary every edit rides. The upload is
// filed under its sender's last two segments and pinned to the branch
// head that the collision check was read at, so a re-click of the same
// file reopens the branch's CURRENT content and never overwrites it with
// the old upload. (Skip, 2026-10-04: "it should be added to whatever
// fucking project i click on it from" and "we ONLY have live updating
// documents. that's the fucking design." — the branch file is the live
// versioned document, not a display copy.)
async function submitClickedUploadToBranch(req, name, body) {
  const daemon = req.app?.locals?.sourceRoomDaemon
  if (!daemon?.submitFiles) return { ok: false, reason: 'no-source-room' }
  const parsed = new URL(String(body?.sourceUrl || ''), 'https://tlda.invalid')
  const uploadPath = parsed.pathname === '/api/file' && parsed.searchParams.get('path')
  if (!uploadPath) return { ok: false, reason: 'not-an-uploaded-file' }
  const upload = resolve(uploadPath)
  if (!upload.startsWith(`${RESOLVED_UPLOAD_DIR}${sep}`)) return { ok: false, reason: 'outside-upload-dir' }
  // The sender's last directory as well as the filename: a bare basename
  // makes the resolution far too loose — any notes.md anywhere would match
  // this one — and two segments cost nothing.
  const senderPath = String(body?.sourcePath || upload).replace(/\\/g, '/')
  const segments = senderPath.split('/').filter(Boolean).slice(-2)
  const branchPath = segments.join('/')
  const leaf = segments[segments.length - 1] || ''
  if (!branchPath || segments.some(part => part.startsWith('.')) || !/\.(md|markdown)$/i.test(leaf)) {
    return { ok: false, reason: 'unusable-name', branchPath }
  }
  // Head first, then the collision check AT that head, then a write pinned
  // to it. Reading the head afterwards would leave a gap: a writer who took
  // this name in between would move the head, the pin would match theirs,
  // and their file would be overwritten. An occupied name means a re-click:
  // the branch's current content is the document, not the upload.
  let expectedRevision, occupied
  try {
    const git = await (await sourceLifecycleStore(name)).gitRepository()
    expectedRevision = (await git.head(name)) || null
    const manifest = expectedRevision ? await git.readManifest(expectedRevision) : []
    occupied = manifest.some(entry => String(entry?.path ?? entry) === branchPath)
  } catch (error) {
    return { ok: false, reason: 'branch-tree-unreadable', branchPath, detail: error.message }
  }
  if (occupied) return { ok: true, branchPath, revision: expectedRevision, reused: true }
  let content
  try {
    content = await readFile(upload, 'utf8')
  } catch (error) {
    return { ok: false, reason: 'unreadable-upload', detail: error.message }
  }
  const submitted = await daemon.submitFiles(name, {
    files: [{ path: branchPath, content, encoding: 'utf8' }],
    expectedRevision,
  })
  if (!submitted || submitted.status >= 400) {
    return { ok: false, reason: 'submit-refused', status: submitted?.status, detail: submitted?.body?.error || null }
  }
  return { ok: true, branchPath, revision: submitted?.body?.revision || null, reused: false }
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
    // Once the checkout identifies the file, a failed submission is an error;
    // falling back to the upload would silently replace the reader's source.
    const local = await submitClickedProjectFile(req, name, req.body?.sourcePath)
    if (!local) {
      const filed = await submitClickedUploadToBranch(req, name, req.body)
      if (filed.ok) {
        emitGlobalEvent('project-changed', { name })
        const outputFile = markdownColumnFileForSource(filed.branchPath)
        // Fresh filings and re-clicks alike: the response is the reader's
        // promise, so it waits for the document's revision to be published
        // and the docs resolvers to find it (see waitForServedDocument). A
        // re-click of an occupied name is no exception — source occupancy is
        // not proof of service.
        await waitForServedDocument(name, filed.branchPath, outputFile, filed.revision)
        return res.json({
          ok: true,
          ...liveDocumentForBranchPath({ project: name, projectPath: filed.branchPath, title: req.body?.title, provenance: req.body?.provenance }),
          branchAdd: { path: filed.branchPath, revision: filed.revision, reused: filed.reused },
          outputFile,
        })
      }
      if (filed.reason !== 'not-an-uploaded-file' && filed.reason !== 'outside-upload-dir') {
        // The upload was usable but the branch write did not land. Say what
        // happened rather than falling through to a slower leg.
        console.warn(`[projects] clicked-upload branch filing failed for ${name}: ${JSON.stringify(filed)}`)
        return res.status(500).json({ ok: false, error: `${name}: filing the clicked file into the project branch failed (${filed.reason})`, filing: filed })
      }
    }
    const attachment = local ? null : await addClickedAttachment(req, name, req.body)
    const projectPath = local?.path || attachment.projectPath
    const outputFile = markdownColumnFileForSource(projectPath)
    await waitForServedDocument(name, projectPath, outputFile, local?.revision || attachment?.revision)
    const result = liveDocumentForBranchPath({
      project: name,
      projectPath,
      title: req.body?.title,
      provenance: req.body?.provenance,
    })
    res.json({ ok: true, ...result, adoption: local, branchAdd: attachment, outputFile })
  } catch (error) {
    res.status(error.status || 500).json({ ok: false, error: error?.message || String(error) })
  }
})

// Markdown-part columns for a project whose own main document is NOT
// markdown — e.g. the scratch/notes parts on a LaTeX/svg project. Any
// project format can have parts; each part always renders through the
// markdown renderer regardless of the parent project's own format.
router.get('/:name/parts', requireRead, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  const columns = await listProjectPartColumns(req.params.name)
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
    const targetPath = String(part.path || part.storage?.path || '')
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
  res.json({ ok: true, deleted: ids })
})

router.delete('/:name/parts/:id', requireOperatorWrite, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  const root = projectPartsRoot(req.params.name)
  const manifest = await readProjectPartsManifest(req.params.name)
  const part = manifest.parts.find(p => p.id === req.params.id)
  if (!part) return res.status(404).json({ error: 'Part not found' })
  const targetPath = String(part.path || part.storage?.path || '')
  if (targetPath && !targetPath.startsWith('/') && !targetPath.split('/').includes('..')) {
    const localPath = join(root, targetPath)
    if (await pathExists(localPath)) await rm(localPath)
  }
  await writeProjectPartsManifest(req.params.name, {
    ...manifest,
    parts: manifest.parts.filter(p => p.id !== req.params.id),
  })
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

// Archive/unarchive project
router.patch('/:name/archive', requireOperatorWrite, async (req, res) => {
  try {
    const { archived } = req.body
    const project = await updateProject(req.params.name, { archived: !!archived })
    res.json({ ok: true, archived: project.archived })
  } catch (e) {
    res.status(404).json({ error: e.message })
  }
})

router.patch('/:name/star', requireOperatorWrite, async (req, res) => {
  try {
    const { starred } = req.body
    const updates = { starred: !!starred }
    if (updates.starred) updates.archived = false
    const project = await updateProject(req.params.name, updates)
    res.json({ ok: true, starred: project.starred, archived: project.archived })
  } catch (e) {
    res.status(404).json({ error: e.message })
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
    await deleteProjectAndBuildSubmissions(req.params.name)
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

// List source files
router.get('/:name/files', requireRead, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  const files = await listSourceFiles(req.params.name)
  const rootDocuments = await projectDocumentRoots(req.params.name)
  const documents = []
  for (const root of rootDocuments) {
    if (root.format === 'markdown') {
      const document = await markdownProjectRootColumn(req.params.name, root.path)
      if (document && !documents.some(existing => existing.sourceFile === document.sourceFile)) {
        documents.push({ sourceFile: document.sourceFile, outputFile: document.outputFile, title: document.title, format: 'markdown' })
      }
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

// The accepted Git tree is the source closure, including figure inputs/media.
router.get('/:name/source-changes', requireRead, async (req, res) => {
  const { base, head } = req.query
  if (![base, head].every(revision => typeof revision === 'string' && /^[0-9a-f]{40}$/i.test(revision))) {
    return res.status(400).json({ error: 'base and head must be full source revision hashes' })
  }
  if (!await readProject(req.params.name)) return res.status(404).json({ error: 'Project not found' })
  try {
    const git = await (await sourceLifecycleStore(req.params.name)).gitRepository()
    const accepted = await git.head(req.params.name)
    if (!await git.isAncestor(base, accepted) || !await git.isAncestor(head, accepted)) {
      return res.status(409).json({ error: `Cannot compare ${base} to ${head}: both revisions must belong to this project's accepted source history` })
    }
    res.set('Cache-Control', 'no-store')
    res.json({ base, head, ...await git.diffRevisions(base, head) })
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
    const lifecycle = await sourceLifecycleStore(req.params.name)
    const send = req.app?.locals?.sendProjectSourceDaemon
    for (const file of candidates) {
      const current = await lifecycle.readCurrentFile(file)
      let source = current?.content?.toString('utf8') ?? null
      if (source === null && send) {
        try {
          source = (await send(req.params.name, 'project-git-remote', { operation: 'read-checkout-markdown', file })).content
        } catch (error) {
          if (error.code !== 'ENOENT' && !/ENOENT/.test(error.message)) throw error
        }
      }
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
router.get('/:name/source/:file', requireRead, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  try {
    if (req.query.revision) {
      const send = req.app?.locals?.sendProjectSourceDaemon
      if (!send) return res.status(503).json({ error: 'project source daemon routing is not configured' })
      const result = await send(req.params.name, 'project-git-remote', {
        operation: 'read-file',
        revision: String(req.query.revision),
        file: req.params.file,
      })
      res.set('X-TLDA-Source-Revision', result.revision)
      return res.set('Content-Type', 'text/plain; charset=utf-8').send(result.content)
    }
    const current = await (await sourceLifecycleStore(req.params.name)).readCurrentFile(req.params.file)
    if (current) {
      if (current.content === null) return res.status(404).json({ error: 'File not found' })
      res.set('X-TLDA-Source-Revision', current.sourceRevision)
      return res.set('Content-Type', 'text/plain; charset=utf-8').send(current.content)
    }
    const content = await readSourceFileAsync(req.params.name, req.params.file)
    if (content === null) return res.status(404).json({ error: 'File not found' })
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
  if (project.format !== 'svg' && targets.length === 0) return res.json({ macros: {} })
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
      const modelDir = join(getOutputDir(req.params.name), 'outlines')
      await mkdir(modelDir, { recursive: true })
      await writeFile(join(modelDir, `${slug}.model.json`), JSON.stringify(model), 'utf8')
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
      const inventory = inventoryRenderedDocuments(output)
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
  // now, from the source as it stands now. Listed once, not per page.
  const lazyFiles = new Set((await listLazyMarkdownColumns(req.params.name, { project, srcDir })).map(column => column.file))
  const comparedAtMs = Date.now()
  const currency = await Promise.all(comparedRows.map(async page => {
    // A stale page-info can name a linked document the current page list no
    // longer contains; the route still serves it through the same fallback.
    const lazy = lazyFiles.has(page.file)
      || (project.format === 'markdown' && page.file != null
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
  const buildLog = await readBuildLogAsync(req.params.name)
  const logModified = await buildLogModifiedAsync(req.params.name)
  const { errors, warnings, logMissing } = await extractBuildErrors(req.params.name)
  const pipelineWarnings = await extractPipelineWarningsAsync(req.params.name)

  res.json({
    status: durableStatus.status,
    queued: buildIsQueued(req.params.name, durableStatus),
    phase: durableStatus.phase,
    sourceRevision: durableStatus.sourceRevision,
    acceptSeq: durableStatus.acceptSeq,
    lastBuild: project.lastBuild,
    log: buildLog,
    // `lastBuild` is the last COMPLETED build, so during a run it names an
    // earlier one and the log beside it may belong to either. This says when the
    // log was last written: newer than `lastBuild` means you are reading the
    // build in flight.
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
    res.json({ project: req.params.name, dryRun: result.dryRun, removed: result.removed, totalBytes: result.totalBytes })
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
    res.status(e instanceof UntypedRoomRecordError ? 400 : 500).json({ error: e.message })
  }
})

// --- Lecture recordings (voice-classroom M1) ---
// Stored under server/projects/{name}/recordings/:
//   {id}.json   — metadata + timestamped stroke/camera events
//   {id}.audio  — raw audio blob (webm/opus or mp4)

function recordingsDir(name) {
  return join(getProjectDir(name), 'recordings')
}

/** The resolved identity, through whatever resolver the app installed. */
function classroomPrincipalFor(req, store) {
  const resolve = req.app?.locals?.resolveClassroomPrincipal || classroomPrincipal
  return resolve(req, store)
}

/**
 * May this caller take part in the thread on `answer`?
 *
 * A lecture keeps `requireOperatorWrite`, which is right for it — a lecture belongs to the
 * person who gave it. A thread layer does not: Skip, *"its a thread anyone can
 * reply to anything"*, so the student whose answer it is has to be able to read
 * the instructor's layer and add one of their own. Reading it is not optional,
 * because replying to a layer means warping against its playhead.
 *
 * `null` means "not a thread layer", so the caller falls back to the rw rule
 * and nothing about lectures changes.
 */
function answerThreadWriteAccess(req, answer) {
  if (!answer?.submissionRoomId) return null
  const store = req.app?.locals?.classroomStore
  if (!store) return 'deny'
  const room = String(answer.submissionRoomId)
  // Same two spellings the sync gate resolves, for the same reason: the room
  // carries a `doc-` prefix the submissions record does not.
  const submission = store.submissionDocumentOwner(room)
    || store.submissionDocumentOwner(room.replace(/^doc-/, ''))
  return answerThreadAccess({
    principal: classroomPrincipalFor(req, store),
    submissionOwnerId: submission?.studentId ?? null,
  })
}

/**
 * Lectures admit any caller the bearer admitted. A thread layer admits only a
 * thread participant by identity — never the bearer alone. A bearer that could
 * file an answer layer would store a row no participant could have written
 * (`answerThreadWriteAccess` denies it; the store names no owner for it), and
 * the stamping below would then have to either refuse what the gate admitted
 * or store an authorless layer that answers nothing about who said it.
 */
function allowRwOrAnswerThread(req, answer) {
  const thread = answerThreadWriteAccess(req, answer)
  if (thread !== null) return thread === 'write'
  return !!req.identity
}

function readRecordingMeta(dir, id) {
  const metaPath = join(dir, `${id}.json`)
  if (!existsSync(metaPath)) return null
  try {
    return JSON.parse(readFileSync(metaPath, 'utf8'))
  } catch {
    return null
  }
}

function sameAnswerRef(left, right) {
  if (!left && !right) return true
  return left?.submissionRoomId === right?.submissionRoomId
    && left?.problemId === right?.problemId
}

function sameLayerAuthor(left, right) {
  if (!left && !right) return true
  if (left?.role !== right?.role) return false
  return left?.role === 'instructor'
    || (left?.role === 'student' && left.studentId === right?.studentId)
}

const notAParticipant = (res) =>
  res.status(403).json({ error: 'This answer\'s thread is open to the student whose answer it is and to the instructor' })

/**
 * A recording made in a layer is in that layer's room, and is as visible as the
 * room: whoever may read the room plays it, whoever may write the room records
 * there. Skip: "recordings are in the layer they're in ... if you record in
 * your private layer, then it's in your private layer. If you do a recording
 * in the class layer, then it's there." So a sticky in someone's Mine is
 * theirs, one in the Class layer is the class's, and a returned sticky's copy
 * is in its student's Mine. No second rule: the room's (`roomAccessFor`), the
 * same answer live sync gives.
 */
function recordingRoomAccess(req, room) {
  const store = req.app?.locals?.classroomStore
  return roomAccessFor({ roomId: String(room), principal: store ? classroomPrincipalFor(req, store) : null, classroomStore: store })
}

const notInRoom = (res, room, wanted) =>
  res.status(403).json({ error: `This recording is in ${room}, which you may not ${wanted}` })

/**
 * A stored recording: its room's readers to play it and its writers to add to
 * it; for one with no room, its answer's participants if it is a thread layer,
 * else the operator.
 */
function requireRecordingAccess(req, res, next) {
  const meta = readRecordingMeta(recordingsDir(req.params.name), req.params.id)
  if (meta?.room) {
    const access = recordingRoomAccess(req, meta.room)
    const wanted = req.method === 'GET' || req.method === 'HEAD' ? 'read' : 'write'
    return access === 'write' || (wanted === 'read' && access === 'read') ? next() : notInRoom(res, meta.room, wanted)
  }
  if (!meta?.answer) return requireOperatorWrite(req, res, next)
  return answerThreadWriteAccess(req, meta.answer) === 'write' ? next() : notAParticipant(res)
}

/** Creating one. The room or answer is in the body, since nothing is stored yet. */
function requireRecordingCreate(req, res, next) {
  const room = req.body?.room
  if (room) return recordingRoomAccess(req, room) === 'write' ? next() : notInRoom(res, room, 'write')
  const answer = req.body?.answer
  if (!answer) return requireOperatorWrite(req, res, next)
  return allowRwOrAnswerThread(req, answer) ? next() : notAParticipant(res)
}

router.post('/:name/recording', requireRecordingCreate, (req, res) => {
  const project = readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Not found' })
  const meta = req.body
  if (!meta?.id || !Array.isArray(meta.events)) {
    return res.status(400).json({ error: 'Recording needs id and events[]' })
  }
  // Who said this layer, stamped from the resolved identity — never from the
  // client's body, where a caller could speak as the other side of the thread.
  // The client's `author`, if any, is deleted first and unconditionally: a body
  // with no answer would otherwise keep whatever it claimed. The create gate
  // above (`requireRecordingCreate`) admitted an answer layer only as a thread
  // participant; `answerThreadWriteAccess` said so from the identity, and the
  // stamping re-derives from the same identity, so a stored layer always names
  // a participant the gate could have admitted. The 409 below is the belt: if
  // the re-derivation ever disagrees with the gate, the layer is refused
  // rather than stored authorless. A lecture (no answer) stores nothing:
  // stamping one would change every existing row's shape for a thread it does
  // not belong to.
  delete meta.author
  if (meta.answer?.submissionRoomId) {
    const store = req.app?.locals?.classroomStore
    const submission = store ? (store.submissionDocumentOwner(String(meta.answer.submissionRoomId))
      || store.submissionDocumentOwner(String(meta.answer.submissionRoomId).replace(/^doc-/, ''))) : null
    const author = store ? threadLayerAuthor({ principal: classroomPrincipalFor(req, store), answer: meta.answer }) : null
    if (!threadAuthorBelongsToAnswer({ author, answer: meta.answer, submissionOwnerId: submission?.studentId ?? null })) {
      return res.status(409).json({ error: 'Recording author does not belong to this answer' })
    }
    if (author) meta.author = author
  }
  const dir = recordingsDir(req.params.name)
  mkdirSync(dir, { recursive: true })
  const metaPath = join(dir, `${meta.id}.json`)
  if (existsSync(metaPath)) {
    try {
      const existing = JSON.parse(readFileSync(metaPath, 'utf8'))
      // A checkpoint may extend only the layer that this id already names.
      // Both answer participants can read each other's layer, so accepting the
      // same id from the other participant would relabel the existing audio.
      // Legacy thread rows have no author and therefore fail closed here: a
      // retry cannot establish who made audio that is already stored.
      if ((existing.room ?? null) !== (meta.room ?? null) || !sameAnswerRef(existing.answer, meta.answer) || !sameLayerAuthor(existing.author, meta.author)) {
        return res.status(409).json({
          error: 'This recording id already belongs to another thread layer',
          code: 'RECORDING_IDENTITY_MISMATCH',
        })
      }
      if (Number(existing.duration_ms) > Number(meta.duration_ms)) {
        return res.status(409).json({
          error: 'A newer recording checkpoint is already stored',
          code: 'STALE_RECORDING_CHECKPOINT',
        })
      }
    } catch { /* the recordings listing exposes corrupt metadata; do not hide it here */ }
  }
  writeFileSync(metaPath, JSON.stringify(meta))
  res.json({ ok: true, id: meta.id })
})

// POST /:name/recording/:id/audio — store the raw audio blob (binary body)
router.post('/:name/recording/:id/audio', requireRecordingAccess, express.raw({ type: () => true, limit: '500mb' }), (req, res) => {
  const project = readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Not found' })
  const dir = recordingsDir(req.params.name)
  const metaPath = join(dir, `${req.params.id}.json`)
  if (!existsSync(metaPath)) return res.status(404).json({ error: 'Record metadata first' })
  if (!req.body || !req.body.length) return res.status(400).json({ error: 'Empty audio body' })
  const audioPath = join(dir, `${req.params.id}.audio`)
  // Delivery is idempotent by recording id. A checkpoint whose metadata was
  // acknowledged before finalization can retry audio without another metadata
  // request; never let that late, shorter blob replace the completed lecture.
  if (existsSync(audioPath)) {
    return res.json({ ok: true, id: req.params.id, bytes: statSync(audioPath).size, state: 'private-draft', existing: true })
  }
  writeFileSync(audioPath, req.body)
  res.json({ ok: true, id: req.params.id, bytes: req.body.length, state: 'private-draft' })
})

// Raw captures and their review state are private to the teaching token.
/**
 * The private drafts this caller may see.
 *
 * This route used to be `rw` and therefore meant one thing: the instructor's
 * unpublished lectures. It now also holds the layers of answer threads, which
 * the student whose answer it is has to be able to find — so the gate moved
 * from the route to each row, and **a row a caller is not entitled to must not
 * appear here at all.**
 *
 * The asymmetry is deliberate and is the whole of the rule: rw sees everything
 * it saw before, and **anyone else sees only thread layers on their own
 * answers, never a lecture.** Widening the route without narrowing the rows
 * would have published the instructor's unpublished lectures to every enrolled
 * student, which is the failure this function exists to prevent.
 */
router.get('/:name/recording-drafts', requireRead, (req, res) => {
  const dir = recordingsDir(req.params.name)
  if (!existsSync(dir)) return res.json({ recordings: [] })
  const isInstructor = classroomPrincipalFor(req, req.app?.locals?.classroomStore)?.role === 'instructor'
  const recordings = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      try {
        const m = JSON.parse(readFileSync(join(dir, f), 'utf8'))
        if (!existsSync(join(dir, `${m.id}.audio`))) return null
        // A lecture is never anyone else's; a layer is, if the answer is theirs.
        if (!isInstructor && (!m.answer || answerThreadWriteAccess(req, m.answer) !== 'write')) return null
        const publication = readRecordingPublication(dir, m.id)
        if (publication?.state === 'published') return null
        // `answer`, the parent's id, and who said the layer, so a thread's
        // shape and speakers can be read off the listing. The warp itself is
        // not here: composing a path needs every ancestor's events and audio
        // anyway, and those come with the recording.
        return {
          id: m.id,
          title: m.title,
          created: m.created,
          duration_ms: m.duration_ms,
          publication,
          ...(m.answer ? { answer: m.answer } : {}),
          ...(m.parent?.layerId ? { parentLayerId: m.parent.layerId } : {}),
          ...(m.author ? { author: m.author } : {}),
        }
      } catch (error) {
        // A recording that will not parse is NOT the same as no recording, and
        // this used to answer 200 {"recordings":[]} for both. Nothing is slow
        // and nothing throws outward, so no profiler and no guard can see it --
        // the only thing that finds it is a person noticing their lecture is
        // missing. Say so instead.
        console.error(`[recordings] unreadable recording metadata ${f}: ${error.message}`)
        // Reported to the instructor, whose lecture it may be. To anyone else
        // this row is the one thing we could not check entitlement on, so it is
        // dropped rather than announced -- the fallback must not be the leak.
        return isInstructor ? { id: f.replace(/\.json$/, ''), unreadable: true, error: error.message } : null
      }
    })
    .filter(Boolean)
    .sort((a, b) => String(b.created).localeCompare(String(a.created)))
  res.json({ recordings })
})

router.get('/:name/recording-draft/:id', requireRecordingAccess, (req, res) => {
  const dir = recordingsDir(req.params.name)
  const metaPath = join(dir, `${req.params.id}.json`)
  if (!existsSync(metaPath)) return res.status(404).json({ error: 'Recording not found' })
  const recording = JSON.parse(readFileSync(metaPath, 'utf8'))
  res.json({ ...recording, publication: readRecordingPublication(dir, recording.id), privateDraft: true })
})

// Serve a recording's audio without reading it into memory.
//
// Both audio routes used to do `readFileSync(audioPath)` and `.send(buf)` with
// `Accept-Ranges: none`, against an upload limit of 500mb. That is a synchronous
// read of the whole file on the event loop: one student opening one lecture
// blocks every other request, every socket message and every daemon RPC for the
// length of that read. It is the same shape as the 809ms edit-log stall, on a
// bigger file.
//
// res.sendFile streams it and handles Range, ETag and Last-Modified — so seeking
// in a lecture fetches the bytes around the seek instead of the whole recording,
// which is also what `Accept-Ranges: none` was denying. Using express's own
// implementation rather than hand-rolling range parsing, because that is a
// solved problem with edge cases (suffix ranges, unsatisfiable ranges, HEAD)
// that a hand-rolled version gets wrong quietly.
export function sendRecordingAudio(res, audioPath, metaPath) {
  let mime = 'audio/webm'
  if (existsSync(metaPath)) {
    try {
      mime = (JSON.parse(readFileSync(metaPath, 'utf8')).audioMime || mime).split(';')[0]
    } catch { /* a corrupt meta file must not make the audio unplayable */ }
  }
  res.type(mime)
  return res.sendFile(basename(audioPath), { root: dirname(audioPath), acceptRanges: true, dotfiles: 'deny' }, (error) => {
    if (!error || res.headersSent) return
    // Carry sendFile's OWN status. A first version of this returned 500 for
    // everything, which turned a client asking for a range past the end of the
    // file -- an ordinary, correct thing for a player to do while seeking --
    // into a server error. Caught only once the test stopped exercising a copy
    // of this handler and imported the real one.
    const status = error.status || error.statusCode || 500
    if (status === 416) return res.status(416).end()
    res.status(status).json({ error: `Audio read failed: ${error.message}` })
  })
}

router.get('/:name/recording-draft/:id/audio', requireRecordingAccess, (req, res) => {
  const dir = recordingsDir(req.params.name)
  const audioPath = join(dir, `${req.params.id}.audio`)
  const metaPath = join(dir, `${req.params.id}.json`)
  if (!existsSync(audioPath) || !existsSync(metaPath)) return res.status(404).json({ error: 'Audio not found' })
  return sendRecordingAudio(res, audioPath, metaPath)
})

// POST /:name/recording/:id/propose-interval — the owner proposes the class
// interval themselves.
//
// The proposal used to be reachable only over the fleet websocket, whose handler
// refuses anything that is not an authenticated fleet agent
// (`lecture-recording-proposal` in unified-server.mjs). That made publication a
// three-step path across two parties, and the owner's first step -- Save my
// boundaries -- failed with "Recording needs an agent proposal before owner
// review" until an agent had run an MCP call that has no UI anywhere. A teacher
// with a recorded lecture could not publish it to a student alone.
//
// This is the same `writeCandidateClip` the agent path calls, with the owner as
// the actor rather than a fleet id. It does not relax who may publish: the route
// is `requireOperatorWrite` exactly like owner-interval and publish, and `proposedBy` still
// records which actor proposed, so an owner self-proposal and an agent proposal
// stay distinguishable in the record. No new lifecycle state, because nothing
// consumes a distinction beyond that actor.
router.post('/:name/recording/:id/propose-interval', requireOperatorWrite, (req, res) => {
  const dir = recordingsDir(req.params.name)
  const metaPath = join(dir, `${req.params.id}.json`)
  if (!existsSync(metaPath)) return res.status(404).json({ error: 'Recording not found' })
  try {
    res.json(writeCandidateClip(dir, JSON.parse(readFileSync(metaPath, 'utf8')), req.body, 'classroom:rw'))
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) return res.status(400).json({ error: error.message })
    return res.status(409).json({ error: error.message })
  }
})

router.put('/:name/recording/:id/owner-interval', requireOperatorWrite, (req, res) => {
  const dir = recordingsDir(req.params.name)
  const metaPath = join(dir, `${req.params.id}.json`)
  if (!existsSync(metaPath)) return res.status(404).json({ error: 'Recording not found' })
  try {
    res.json(writeOwnerInterval(dir, JSON.parse(readFileSync(metaPath, 'utf8')), req.body, 'classroom:rw'))
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) return res.status(400).json({ error: error.message })
    return res.status(409).json({ error: error.message })
  }
})

router.post('/:name/recording/:id/publish', requireOperatorWrite, async (req, res) => {
  const dir = recordingsDir(req.params.name)
  const metaPath = join(dir, `${req.params.id}.json`)
  if (!existsSync(metaPath)) return res.status(404).json({ error: 'Recording not found' })
  const recording = JSON.parse(readFileSync(metaPath, 'utf8'))
  const candidate = readRecordingPublication(dir, recording.id)
  if (candidate?.state !== 'candidate-clip') return res.status(409).json({ error: 'Review and save the class interval before publication' })
  try {
    await materializeRecordingAudioClip(dir, recording.id, candidate)
    res.json(writePublishedRecording(dir, recording, 'classroom:rw'))
  } catch (error) {
    return res.status(500).json({ error: `Recording publication failed: ${error.message}` })
  }
})

// GET /:name/recordings — list recordings (newest first)
router.get('/:name/recordings', requireRead, (req, res) => {
  const dir = recordingsDir(req.params.name)
  if (!existsSync(dir)) return res.json({ recordings: [] })
  const recordings = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      try {
        const m = JSON.parse(readFileSync(join(dir, f), 'utf8'))
        if (readRecordingPublication(dir, m.id)?.state !== 'published') return null
        return { id: m.id, title: m.title, created: m.created, duration_ms: m.duration_ms }
      } catch (error) {
        // Same as the drafts listing above: unreadable is not absent.
        console.error(`[recordings] unreadable recording metadata ${f}: ${error.message}`)
        return { id: f.replace(/\.json$/, ''), unreadable: true, error: error.message }
      }
    })
    .filter(Boolean)
    .sort((a, b) => String(b.created).localeCompare(String(a.created)))
  res.json({ recordings })
})

// GET /:name/recording/:id — full metadata + events
router.get('/:name/recording/:id', requireRead, (req, res) => {
  const dir = recordingsDir(req.params.name)
  const metaPath = join(recordingsDir(req.params.name), `${req.params.id}.json`)
  if (!existsSync(metaPath)) return res.status(404).json({ error: 'Recording not found' })
  const publication = readRecordingPublication(dir, req.params.id)
  if (publication?.state !== 'published') return res.status(404).json({ error: 'Recording not found' })
  const recording = JSON.parse(readFileSync(metaPath, 'utf8'))
  res.json(clipRecordingData(recording, publication))
})

// GET /:name/recording/:id/audio — stream the audio blob
router.get('/:name/recording/:id/audio', requireRead, (req, res) => {
  const dir = recordingsDir(req.params.name)
  const publication = readRecordingPublication(dir, req.params.id)
  if (publication?.state !== 'published') return res.status(404).json({ error: 'Audio not found' })
  const audioPath = join(dir, 'publication', `${req.params.id}.audio`)
  const metaPath = join(dir, `${req.params.id}.json`)
  if (!existsSync(audioPath)) return res.status(404).json({ error: 'Audio not found' })
  return sendRecordingAudio(res, audioPath, metaPath)
})

// PUT /:name/shapes/:id — atomic update (send partial props to merge)
router.put('/:name/shapes/:id', requireOperatorWrite, async (req, res) => {
  const project = await readProject(req.params.name)
  if (!project) return res.status(404).json({ error: 'Not found' })
  const shapeId = req.params.id.startsWith('shape:') ? req.params.id : `shape:${req.params.id}`
  const updates = req.body
  try {
    await updateShape(syncRoomName(req.params.name), shapeId, (current) => {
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
          const mainFile = files.map(file => file.path).find(path => /\.qmd$/i.test(path)) || 'submission.qmd'
          createProject({ name: req.params.name, title: req.params.name, mainFile, format: 'qmd' })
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
    res.json({ ok: true, shapes: shapeCount })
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

// POST /:name/source-cursor — word-level source cursor location using highlight span resolver
router.post('/:name/source-cursor', requireRead, async (req, res) => {
  const name = req.params.name
  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Not found' })

  const file = req.body.file || project.mainFile || project.main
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

    const geometry = await sourceTextSpanToPdfSpans(name, file, sourceLines, {
      startLine: line,
      startCol: wordSpan.start,
      endLine: line,
      endCol: wordSpan.end,
    })
    if (!geometry) return res.status(404).json({ error: `Could not compute cursor position for ${file}:${line}` })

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
    const mainFile = file || project.mainFile || project.main
    if (!mainFile) return res.status(400).json({ error: 'No main file configured for project' })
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
    const geometry = await sourceTextSpanToPdfSpans(name, mainFile, sourceLines, {
      startLine: matchStartLine,
      startCol: matchStartCol,
      endLine: matchEndLine,
      endCol: matchEndCol,
    })
    if (!geometry) {
      return res.status(404).json({ error: `Could not compute highlight position for lines ${matchStartLine}–${matchEndLine}` })
    }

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

export default router
