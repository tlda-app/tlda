import { createClientLogHandler } from './lib/client-log-sink.mjs'
import express from 'express'
import { createServer } from 'node:http'
import { WebSocketServer } from 'ws'
import fs from 'node:fs/promises'
import { join, relative, sep, isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import { ClassroomStore } from './lib/classroom-store.mjs'
import { initAuth } from './lib/auth.mjs'
import { classroomFiles } from './lib/classroom-files.mjs'
import { createClassroomSubmissionFiles } from './lib/classroom-submission-files.mjs'
import { classroomReaderCors, classroomReaderUrls, classroomSocketOriginAllowed, requestOrigin, approvedReaderOrigins } from './lib/classroom-reader-session.mjs'
import { classroomPrincipal, createClassroomRouter, requireClassroomDocumentAccess, serveReceivedClassroomSubmission } from './routes/classroom-api.mjs'
import { canonicalizeDocsRequest } from './lib/classroom-doc-assets.mjs'
import { privateClassroomDocs } from './lib/private-classroom-docs.mjs'
import { resolvePublishedAssetPath } from './lib/site-lib-asset.mjs'
import { privateExercisePreparationPolicy, privatePageIdentityHeaders } from './lib/private-page-policy.mjs'
import { injectBridge, injectSlidesBridge } from './lib/html-injector.mjs'
import { createRecordingRouter, recordingDecidesByRoom } from './routes/recordings.mjs'
import { roomAccessFor } from './lib/room-access.mjs'
import { bookRoomOf, studentOverlayRoomOwner } from '../shared/classroom-rooms.mjs'
import { initSyncRooms, getOrCreateRoom, getRoomRecords, getShapesAt, listActiveRooms, assertTypedRoomRecord, flushAllRooms, closeAllRooms } from './lib/sync-rooms.mjs'
import { readBuildInfo } from './lib/build-info.mjs'
import { readProjectDocuments } from './lib/root-manifests.mjs'
import { owningFormat } from '../shared/document-formats.mjs'
import { classroomRecordingCourse } from './lib/classroom-recording-access.mjs'
import { createClassroomAudioMaterializer } from './lib/recording-audio-clip.mjs'
import { retainedRecordingSvg } from './lib/classroom-recorded-svg.mjs'
import { classroomCommonRoomCourse } from './lib/classroom-publication-course.mjs'

/** A Classroom-only process: explicit storage, existing persons and room schema. */
export function createClassroomBackend({ database, filesRoot, roomsRoot, clientLogFile, readerUrls = [], buildInfoPath, publicationManifestPath = null }) {
  for (const [key, value] of Object.entries({ database, filesRoot, roomsRoot, clientLogFile })) {
    if (typeof value !== 'string' || !isAbsolute(value)) throw new Error(`Classroom requires an explicit absolute ${key}`)
  }
  if (publicationManifestPath !== null && (typeof publicationManifestPath !== 'string' || !isAbsolute(publicationManifestPath))) {
    throw new Error('Classroom publicationManifestPath must be an explicit absolute path')
  }
  const readers = classroomReaderUrls(readerUrls)
  // The existing operator gate remains separate from Classroom membership.
  // Never inherit a development server's gate-off grant on this private backend.
  initAuth({ tokenGating: true, tokensFromEnvironmentOnly: true })
  const store = new ClassroomStore(database)
  const files = classroomFiles({ filesRoot, roomsRoot, store })
  initSyncRooms(roomsRoot)
  const app = express()
  app.disable('x-powered-by')
  app.locals.classroomStore = store
  app.locals.classroomReaderUrls = readers
  app.locals.classroomFrontendEntry = 'app.html'
  app.locals.classroomSubmissionFiles = createClassroomSubmissionFiles(files.projectDir)
  app.use(classroomReaderCors(app.locals.classroomReaderUrls))
  // The Classroom front end and its published pages report their faults here,
  // the one back end they are configured with. Anyone reading a page may
  // report; entries are size-limited per request and the file rotates.
  app.post('/api/log', express.json({ limit: '256kb', type: ['application/json', 'text/plain'] }), createClientLogHandler({ clientLogFile }))
  app.use(express.json({ limit: '50mb' }))
  const principalFor = req => (app.locals.resolveClassroomPrincipal || classroomPrincipal)(req, store)
  const roomAccess = (req, roomId) => {
    const overlay = studentOverlayRoomOwner(roomId)
    const document = bookRoomOf(overlay?.bookRoomId || roomId).replace(/^doc-/, '')
    const principal = principalFor(req)
    const resolution = overlay
      ? { courseId: classroomRecordingCourse(store, document, { room: roomId }), reason: 'No stored private-room course owner' }
      : classroomCommonRoomCourse(store, document, publicationManifestPath)
    const courseId = resolution.courseId
    if (!courseId) return { access: 'deny', reason: resolution.reason }
    const student = principal?.role === 'student' && store.getStudent(principal.studentId)
    const member = courseId && (store.isInstructorOf(principal, courseId)
      || (student?.active && student.courseId === courseId && principal.courseId === courseId))
    const access = member ? roomAccessFor({ roomId, principal, classroomStore: store }) : 'deny'
    return { access, reason: access === 'deny' ? 'This identity has no stored membership or permission for the annotation room' : null }
  }
  const readRecords = async roomId => {
    files.roomDirectory(roomId)
    if (!listActiveRooms().includes(roomId)) {
      // An export must report an unreadable retained snapshot rather than
      // accepting the room loader's recovery to an empty room as complete.
      JSON.parse(await fs.readFile(join(files.roomDirectory(roomId), 'sync-snapshot.json'), 'utf8'))
    }
    return getRoomRecords(roomId, null)
  }
  app.use('/api/classroom', createClassroomRouter({
    store, submissionFiles: app.locals.classroomSubmissionFiles,
    projectDir: files.projectDir, sourceDir: files.sourceDir,
    readerUrls: app.locals.classroomReaderUrls,
    resolvePrincipal: req => principalFor(req),
    roomAccess,
    resolveSubmissionBuild: files.submissionBuild,
    readRoomRecords: readRecords,
    listFeedbackRooms: async studentId => {
      const suffix = `::student::${studentId}`
      const rooms = new Set(listActiveRooms().filter(room => room.endsWith(suffix)))
      for (const entry of await fs.readdir(roomsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.endsWith(suffix)) continue
        try { await fs.access(join(files.roomDirectory(entry.name), 'sync-snapshot.json')) }
        catch (error) { if (error.code === 'ENOENT') continue; throw error }
        rooms.add(`doc-${entry.name}`)
      }
      return [...rooms]
    },
    putRoomRecords: async (roomId, records) => {
      files.roomDirectory(roomId)
      for (const record of records) assertTypedRoomRecord(record, roomId)
      const room = await getOrCreateRoom(roomId)
      await room.updateStore(store => {
        for (const record of records) {
          const pageId = record.parentId
          if (typeof pageId === 'string' && pageId.startsWith('page:') && !store.get(pageId)) {
            store.put({ id: pageId, typeName: 'page', name: 'Page 1', index: 'a1', meta: {} })
          }
          store.put(record)
        }
      })
      return records.map(record => record.id).filter(id => room.getRecord(id))
    },
  }))

  const privateDocs = privateClassroomDocs({ store, projectsDir: filesRoot, readProject: files.readProject, allowReaderShell: false,
    sendManifest: (req, res, pages) => {
      // The document the entitled pages belong to.
      const documents = readProjectDocuments(join(files.projectDir(req.docsAsset.name), 'output'))
      const wanted = new Set(pages.map(page => page.file))
      const manifest = documents.find(entry => entry.manifest.pages.some(page => wanted.has(page.file)))?.manifest
        || documents.find(entry => entry.owner)?.manifest
      if (!manifest) return res.status(404).json({ error: 'The retained document manifest is missing' })
      // The reader needs the existing rendering contract and entitled pages,
      // never authored roots, source mappings or the manifest's asset inventory.
      const fields = ['file', 'width', 'height', 'title', 'format', 'tocLevel', 'map', 'group', 'groupIndex', 'slideIndex', 'indexh', 'indexv', 'tabLabel', 'variant']
      const pick = (value, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]))
      return res.json({ version: 1, kind: 'tlda-document',
        source: { format: manifest.source.format, renderer: manifest.source.renderer },
        document: { format: manifest.document.format },
        pages: pages.map(page => ({ ...pick(page, fields),
          ...(Array.isArray(page.slides) ? { slides: page.slides.map(slide => pick(slide, ['index', 'indexh', 'indexv', 'title', 'id', 'measuredHeight'])) } : {}),
        })),
        assets: [], sourceMapping: 'none',
        view: { kind: manifest.view.kind, capabilities: { ...manifest.view.capabilities, sourceMapping: false } },
      })
    } })
  app.use('/docs', canonicalizeDocsRequest, serveReceivedClassroomSubmission, privateDocs)
  app.use('/docs', async (req, res) => {
    const { name, filePath } = req.docsAsset
    const outputRoot = join(files.projectDir(name), 'output')
    const filename = await resolvePublishedAssetPath(outputRoot, filePath)
    if (!filename) return res.status(404).json({ error: 'Not found' })
    res.set('Cache-Control', 'private, no-store')
    if (!/\.html?$/i.test(filename)) return res.sendFile(filename, { dotfiles: 'allow' })
    const bytes = await fs.readFile(filename)
    const html = bytes.toString('utf8')
    const policy = privateExercisePreparationPolicy({ store, principal: principalFor(req),
      parentOrigins: [...new Set([requestOrigin(req), ...approvedReaderOrigins(req)])],
      documentKey: name, file: filePath, resolvedFile: relative(outputRoot, filename).split(sep).join('/'), bytes, pages: files.readPages(name) })
    res.set(privatePageIdentityHeaders(policy))
    return res.type('html').send(/<div\b[^>]*\bclass=["'][^"']*\breveal\b/i.test(html)
      ? injectSlidesBridge(html) : injectBridge(html, `/docs/${encodeURIComponent(name)}/`, '', { privatePageCapture: policy }))
  })

  const projects = express.Router()
  const shapeReadPath = req => req.method === 'GET' && /^\/[^/]+\/shapes(?:\/at\/[^/]+)?$/.test(req.path)
  const recordingPath = path => /^\/recording(?:s|-drafts|-draft\/[A-Za-z0-9_-]+(?:\/(?:audio|svg-page))?|\/[A-Za-z0-9_-]+(?:\/(?:audio|svg-page|propose-interval|owner-interval|publish))?)?$/.test(path)
  projects.param('name', (req, res, next, name) => {
    try { files.documentName(name) } catch { return res.status(404).json({ error: 'Not found' }) }
    if (!files.knownDocument(name) && !recordingPath(req.path.slice(req.path.indexOf('/', 1)))
      && !(shapeReadPath(req) && classroomCommonRoomCourse(store, name, publicationManifestPath).declared)) return res.status(404).json({ error: 'Classroom document not found' })
    return next()
  })
  projects.get('/:name', async (req, res, next) => {
    const name = req.params.name
    const sendMetadata = (_req, _res, pages) => res.json({ name,
      title: files.readProject(name)?.title || name, format: owningFormat(files.readProject(name)) || 'html',
      ...files.submissionBuild(name), tocAvailable: files.hasToc(name),
      pageInfo: pages, pageFiles: pages.map(page => page.file) })
    req.docsAsset = { name, filePath: 'page-info.json' }
    const received = store.submissionDocumentOwner(name)
    if (received?.received) {
      if (!store.mayReadStudentWork(principalFor(req), received)) return res.status(403).json({ error: 'This submitted work is private to its entitled classroom readers' })
      res.set('Cache-Control', 'private, no-store')
      return sendMetadata(req, res, files.readPages(name))
    }
    return privateClassroomDocs({ store, projectsDir: filesRoot, readProject: files.readProject, allowReaderShell: false, sendPages: sendMetadata })(req, res, next)
  })
  projects.use('/:name', (req, res, next) => {
    if (recordingDecidesByRoom(req) || recordingPath(req.path)) return next()
    return requireClassroomDocumentAccess(req, res, next)
  })
  projects.use((req, res, next) => {
    if (req.method === 'POST' && /^\/[^/]+\/recording$/.test(req.path)
      && !/^[A-Za-z0-9_-]{1,128}$/.test(String(req.body?.id || ''))) return res.status(400).json({ error: 'Invalid recording id' })
    next()
  })
  const recordings = createRecordingRouter({ projectDir: files.projectDir, readProject: files.readProject,
    standaloneClassroom: true, materializeAudioClip: createClassroomAudioMaterializer(),
    sendRecordedSvg: async (req, res, recording, next, interval = null) => {
      try {
        const name = req.params.name
        const retained = await retainedRecordingSvg({ filesRoot, documentKey: name, recording, interval,
          shapeId: req.query.shape, version: req.query.version })
        // Reuse the current exact page/solution gate as well as the recording
        // gate above. A saved recording never grants another page or project.
        req.docsAsset = { name, filePath: retained.file }
        return privateClassroomDocs({ store, projectsDir: filesRoot, readProject: files.readProject, allowReaderShell: false,
          sendAsset: (_req, response) => response.set('Cache-Control', 'private, no-store').type('image/svg+xml').sendFile(retained.path, { dotfiles: 'deny' }),
        })(req, res, error => error ? next(error) : res.status(404).json({ error: 'The retained SVG page has no current Classroom page entitlement' }))
      } catch (error) {
        if (error.status) return res.status(error.status).json({ error: error.message })
        return next(error)
      }
    } })
  recordings.param('id', (_req, res, next, id) => /^[A-Za-z0-9_-]{1,128}$/.test(id) ? next() : res.status(400).json({ error: 'Invalid recording id' }))
  projects.use(recordings)
  projects.get('/:name/shapes', async (req, res) => {
    const roomId = `doc-${req.params.name}`
    const decision = roomAccess(req, roomId)
    if (decision.access === 'deny') return res.status(403).json({ error: decision.reason })
    return res.json(await getRoomRecords(roomId, req.query.type || null))
  })
  projects.get('/:name/shapes/at/:timestamp', async (req, res) => {
    const roomId = `doc-${req.params.name}`
    const decision = roomAccess(req, roomId)
    if (decision.access === 'deny') return res.status(403).json({ error: decision.reason })
    const timestamp = Number(req.params.timestamp)
    if (!Number.isSafeInteger(timestamp) || timestamp <= 0) return res.status(400).json({ error: 'Invalid timestamp (unix ms)' })
    return res.json(await getShapesAt(req.params.name, timestamp))
  })
  app.use('/api/projects', projects)
  app.get(['/api/health', '/health'], (_req, res) => {
    try { store.db.prepare('SELECT 1').get(); res.json({ status: 'ok', service: 'classroom' }) }
    catch { res.status(503).json({ status: 'error', service: 'classroom', error: 'Classroom database unavailable' }) }
  })
  app.get('/api/build-info', (_req, res) => {
    const info = readBuildInfo(buildInfoPath)
    return res.status(info.status).json(info.ok ? { ...info.buildInfo, service: 'classroom' } : { error: info.error })
  })
  app.use((_req, res) => res.status(404).json({ error: 'Not found' }))
  app.use((error, _req, res, _next) => {
    console.error('[classroom]', error)
    if (!res.headersSent) res.status(error.status || 500).json({ error: `Classroom request failed: ${error.message}` })
  })
  const server = createServer(app)
  const sync = new WebSocketServer({ noServer: true })
  server.on('upgrade', async (req, socket, head) => {
    const refuse = status => { socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`) }
    try {
      const url = new URL(req.url, `http://${req.headers.host}`)
      if (!url.pathname.startsWith('/sync/')) return refuse('404 Not Found')
      req.app = app
      req.query = { classroomToken: url.searchParams.get('classroomToken') }
      if (!req.query.classroomToken && !classroomSocketOriginAllowed(req)) return refuse('403 Forbidden')
      const roomId = decodeURIComponent(url.pathname.slice(6))
      files.roomDirectory(roomId)
      const { access } = roomAccess(req, roomId)
      if (access === 'deny') return refuse('403 Forbidden')
      const room = await getOrCreateRoom(roomId)
      sync.handleUpgrade(req, socket, head, ws => room.handleSocketConnect({
        sessionId: url.searchParams.get('sessionId') || randomUUID(), socket: ws, isReadonly: access === 'read',
      }))
    } catch (error) {
      console.error('[classroom] sync admission failed:', error.message)
      refuse('400 Bad Request')
    }
  })
  return { app, server, store, files, async close() {
    for (const client of sync.clients) client.terminate()
    await flushAllRooms()
    closeAllRooms()
    await new Promise(resolve => { server.closeAllConnections(); server.close(resolve) })
    sync.close()
    store.close()
  } }
}
