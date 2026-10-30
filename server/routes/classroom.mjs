import { Router, urlencoded } from 'express'
import { ClassroomStore } from '../lib/classroom-store.mjs'
import { extractToken, resolveIdentity, requireRead } from '../lib/auth.mjs'
import { approvedReaderOrigins, requestOrigin, embeddedClassroomToken, installClassroomReaderSessionRoutes, sendClassroomReaderRefusal, validatedReaderReturn } from '../lib/classroom-reader-session.mjs'
import { injectBridge } from '../lib/html-injector.mjs'
import { privatePageCapturePolicy, privatePageIdentityHeaders } from '../lib/private-page-policy.mjs'
import { join, extname } from 'node:path'
import { zipSync, unzipSync } from 'fflate'
import { buildClassroomExport } from '../lib/classroom-export.mjs'
import { readProject, projectDir, liveProjectDir, sourceDir, sourceLifecycleStore } from '../lib/project-store.mjs'
import { createClassroomSubmissionFiles } from '../lib/classroom-submission-files.mjs'
import { projectRevisionStatus } from '../lib/source-lifecycle.mjs'
import { rerunFailedRevision } from '../lib/build-dispatch.mjs'
import { inspectBuiltSubmissionArchive } from '../lib/classroom-submission.mjs'
import { isSupportedRenderDependency } from '../../cli/lib/html-artifact-files.mjs'
import { deriveClassroomHandout, frozenClassroomTemplate, remoteFrozenClassroomTemplate } from '../lib/classroom-handout.mjs'
import { classroomPublicationLocation } from '../../shared/classroom-publication-route.mjs'
import { publishedSolutionForAssignment } from '../../shared/classroom-publication-page.mjs'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { studentOverlayRoomId } from '../../shared/classroom-rooms.mjs'

/** A recording id that names a file in a recordings directory and nothing else. */
const RECORDING_ID = /^[A-Za-z0-9_-]{1,128}$/

/**
 * Copy a sticky's recording into the room its copy is placed in, and every
 * sticky nested inside it.
 *
 * A recording is as visible as the room it is in (`requireRecordingAccess`),
 * so the copy is the recipient's because it is in their layer, and the original
 * stays wherever it was written. A reply holds the sticky it answers, and that
 * one may hold the one before: each plays from its own recording, so each is
 * copied into the same room and the copy's references are rewritten to the
 * copies. Otherwise the recipient would play the outer sticky and find the
 * conversation inside it locked in someone else's layer. Written beside the
 * originals, under the chapter the stickies were written on.
 */
function copyStickyRecording(doc, recordingId, room, copies = new Map()) {
  if (copies.has(recordingId)) return copies.get(recordingId)
  const dir = join(projectDir(String(doc)), 'recordings')
  const source = join(dir, `${recordingId}.json`)
  const sourceAudio = join(dir, `${recordingId}.audio`)
  if (!existsSync(source)) throw new StickyCopyError(`No recording ${recordingId} is stored under ${doc}`)
  const meta = JSON.parse(readFileSync(source, 'utf8'))
  const inkOnly = meta.duration_ms === 0 && meta.audioMime === ''
  if (!inkOnly && !existsSync(sourceAudio)) throw new StickyCopyError(`Recording ${recordingId} under ${doc} has no audio yet; it may still be uploading`)
  const id = `${recordingId}-r${crypto.randomBytes(4).toString('hex')}`
  copies.set(recordingId, id)
  const nested = record => {
    if (record?.typeName !== 'shape' || record.type !== 'av-sticky' || record.props?.doc !== doc) return record
    const inner = String(record.props.recordingId || '')
    if (!RECORDING_ID.test(inner)) return record
    return { ...record, props: { ...record.props, recordingId: copyStickyRecording(doc, inner, room, copies) } }
  }
  const nestedIn = snapshot => snapshot?.document?.store
    ? { ...snapshot, document: { ...snapshot.document, store: Object.fromEntries(Object.entries(snapshot.document.store).map(([key, record]) => [key, nested(record)])) } }
    : snapshot
  const events = (meta.events || []).map(event => event.kind === 'stroke' ? { ...event, put: event.put.map(nested) }
    : event.kind === 'base' ? { ...event, snapshot: nestedIn(event.snapshot) }
    : event)
  // A take that continues an earlier one plays the earlier one first, so the
  // earlier one travels too, copied under this room and renamed in the copy.
  const prelude = meta.prelude && RECORDING_ID.test(String(meta.prelude.recordingId || ''))
    ? { ...meta.prelude, recordingId: copyStickyRecording(doc, String(meta.prelude.recordingId), room, copies) }
    : meta.prelude
  if (!inkOnly) copyFileSync(sourceAudio, join(dir, `${id}.audio`))
  // Metadata last, atomically: any required recorded audio is already present.
  const path = join(dir, `${id}.json`)
  writeFileSync(`${path}.tmp`, JSON.stringify({ ...meta, id, room, events, baseSnapshot: nestedIn(meta.baseSnapshot), ...(prelude ? { prelude } : {}) }))
  renameSync(`${path}.tmp`, path)
  return id
}

class StickyCopyError extends Error {}

const require = createRequire(import.meta.url)
const QRCode = require('qrcode-terminal/vendor/QRCode')
const QRErrorCorrectLevel = require('qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel')
const DEVICE_TRANSFER_TTL_MS = 10 * 60 * 1000
// A repair link is read out of an email rather than off the screen of the device
// that made it, so it has to survive the gap between the instructor sending it and
// the student getting to it. Still single-use, and still a credential for one
// student, which is what bounds it — the expiry is not the thing keeping it safe.
const REPAIR_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000

function xmlText(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
  })[character])
}

function courseInitials(course) {
  const words = String(course.title || course.id).trim().split(/\s+/).filter(Boolean)
  return (words.length > 1 ? `${words[0][0]}${words.at(-1)[0]}` : words[0]?.slice(0, 2) || 'TL').toUpperCase()
}

export function classroomWebManifest({ course, project }) {
  const start = new URL('/', 'http://tlda.invalid')
  start.searchParams.set('project', project)
  start.searchParams.set('course', course.id)
  return {
    id: `/?course=${encodeURIComponent(course.id)}`,
    name: course.title,
    short_name: course.id,
    description: `${course.title} in tlda`,
    start_url: `${start.pathname}${start.search}`,
    scope: '/',
    display: 'standalone',
    background_color: '#f7f7f4',
    theme_color: '#f7f7f4',
    icons: [{ src: '/tlda-mark.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' }],
  }
}

export function classroomIconSvg(course) {
  const label = xmlText(courseInitials(course))
  const title = xmlText(course.title)
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192" role="img" aria-labelledby="title"><title id="title">${title}</title><rect width="192" height="192" rx="38" fill="#f7f7f4"/><path d="M44 48h104v96H44z" fill="#fff" stroke="#262626" stroke-width="8"/><text x="96" y="111" text-anchor="middle" font-family="system-ui,sans-serif" font-size="42" font-weight="700" fill="#262626">${label}</text></svg>`
}

export function classroomTransferQrSvg(value) {
  const qr = new QRCode(-1, QRErrorCorrectLevel.M)
  qr.addData(value)
  qr.make()
  const quiet = 4
  const size = qr.getModuleCount() + quiet * 2
  const modules = []
  for (let row = 0; row < qr.getModuleCount(); row++) {
    for (let col = 0; col < qr.getModuleCount(); col++) {
      if (qr.isDark(row, col)) modules.push(`M${col + quiet} ${row + quiet}h1v1h-1z`)
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h${size}v${size}H0z"/><path fill="#000" d="${modules.join('')}"/></svg>`
}

/**
 * The URL a transfer code is redeemed at.
 *
 * `returnPath` and `project` are arguments rather than things read off the
 * request, because the two callers differ on both. A student adding a device is
 * making a link for themselves: their page is where they want to land, and it
 * already names the project. An instructor is making a link for somebody else:
 * the gradebook they are standing on is not the student's destination and names
 * no project. The transfer code is the credential in both cases — no token of
 * any kind is written into the URL, because a link that leaves the browser must
 * never carry a capability.
 *
 * `project` matters because without it the app never calls `loadDocument` and
 * shows the manifest picker instead — a repaired student would arrive at a list
 * of documents rather than in their class.
 */
function deviceTransferUrl(req, courseId, transferCode, { returnPath = '', project = null } = {}) {
  const protocol = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim()
  const origin = `${protocol}://${req.get('host')}`
  const requested = String(returnPath || '').startsWith('/') ? new URL(returnPath, origin) : null
  const url = requested?.origin === origin ? requested : new URL('/', origin)
  url.searchParams.delete('classroomToken')
  url.searchParams.delete('name')
  url.searchParams.delete('pwtab')
  url.searchParams.delete('pw')
  url.searchParams.set('workspace', 'classroom-transfer')
  url.searchParams.set('course', courseId)
  url.searchParams.set('transfer', transferCode)
  if (project) url.searchParams.set('project', project)
  return url.toString()
}

/**
 * The enrolment token a request carries.
 *
 * The classroom API sends it as a header. A document fetch cannot always: the
 * sync path already reads `classroomToken` off the URL because a browser
 * WebSocket cannot set headers, and the same token on the same page URL is what
 * lets a student reach their own submission through `/docs`. Same value, same
 * source, two carriers.
 */
function studentToken(req) {
  const cookie = String(req.headers?.cookie || '')
    .split(';')
    .map(part => part.trim())
    .find(part => part.startsWith('tlda_classroom_token='))
  const cookieToken = cookie ? decodeURIComponent(cookie.slice('tlda_classroom_token='.length)) : null
  return req.headers['x-tlda-student-token'] || req.query?.classroomToken || cookieToken || null
}

function rememberStudentToken(req, res, token) {
  const secure = req.protocol === 'https' || req.headers['x-forwarded-proto'] === 'https'
  const flags = `HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 86400}${secure ? '; Secure' : ''}`
  res.append('Set-Cookie', `tlda_classroom_token=${encodeURIComponent(token)}; ${flags}`)
}

/**
 * Who this request is, from classroom identity tokens alone.
 *
 * A token carries identity and nothing else. A student token resolves against
 * the students table, an instructor token against the instructors table, and a
 * bearer token resolves against nothing — it is not consulted here at all. A
 * shared secret has no members, and "grouped to the instructors" presupposes a
 * group with members. Instructor membership is checked where it is used
 * (`store.isInstructorOf`), never here.
 */
export function classroomPrincipal(req, store) {
  const embedded = !req.headers?.['x-tlda-student-token'] && !req.query?.classroomToken ? embeddedClassroomToken(req) : null
  if (embedded && req.headers?.origin) {
    const instructor = store.instructorForBrowserSession?.(embedded)
    if (instructor) return { role: 'instructor', instructorId: instructor.id, courseId: instructor.courseId, displayName: instructor.displayName, preferredName: instructor.preferredName, pronouns: instructor.pronouns }
  }
  const token = studentToken(req)
  const student = store.studentForToken(token)
  if (student) return { role: 'student', studentId: student.id, courseId: student.courseId, displayName: student.displayName, preferredName: student.preferredName, pronouns: student.pronouns, layerScope: student.layerScope }
  const instructor = (store.instructorForToken ? store.instructorForToken(token) : null)
    || (embedded ? store.instructorForBrowserSession?.(embedded) : null)
  if (instructor) return { role: 'instructor', instructorId: instructor.id, courseId: instructor.courseId, displayName: instructor.displayName, preferredName: instructor.preferredName, pronouns: instructor.pronouns }
  return null
}

/**
 * Which carrier the classroom credential arrived on, for refusal logging.
 * Shape only — a refusal that will not say what it resolved is the defect
 * this exists for, and the token itself is never logged.
 */
export function classroomTokenCarrier(req) {
  if (req.headers?.['x-tlda-student-token']) return 'header'
  if (req.query?.classroomToken) return 'query'
  const cookie = String(req.headers?.cookie || '')
    .split(';')
    .map(part => part.trim())
    .find(part => part.startsWith('tlda_classroom_token='))
  if (cookie) return 'cookie'
  return 'none'
}

/**
 * One line on a refusal: who was turned away from whose work, and what the
 * request resolved to. Role and carrier, never the token — the next
 * disagreement is settled by "a student over the header reached someone
 * else's submission" rather than by re-deriving which credential rode where.
 */
export function logClassroomRefusal(req, principal, docKey) {
  const who = principal?.role === 'student' ? `student:${principal.studentId}`
    : principal?.role === 'instructor' ? `instructor:${principal.instructorId}`
    : 'nobody'
  console.warn(`[classroom] refused "${docKey}" who=${who} carrier=${classroomTokenCarrier(req)} course=${principal?.courseId ?? 'none'}`)
}

/**
 * Give the browser the identity it has just proved, so the document's own
 * subresources can prove it too.
 *
 * A page authenticates with a header. The stylesheets and scripts it links do
 * NOT: the browser fetches those itself and attaches only cookies. So a reader
 * whose identity travels as a header is admitted to the document and refused
 * every asset it references -- measured on `dda5b2c0e`'s successor as 403s on
 * `bootstrap.min.css`, `tippy.css` and `quarto-syntax-highlighting*.css`, which
 * is a chapter arriving unstyled and half-built rather than an error anyone
 * can read. A student never meets this, because their identity IS the cookie.
 *
 * Bounded deliberately. It runs only after the gate above has admitted the
 * caller, only when a principal actually resolved, and only when the identity
 * arrived by some carrier OTHER than the cookie. So it hands back the exact
 * credential the caller supplied and proved -- never one they did not have,
 * and never over the top of a cookie already in place.
 */
function rememberCarrierAsCookie(req, res, principal) {
  if (!principal) return
  const carried = req.headers['x-tlda-student-token'] || req.query?.classroomToken
  if (!carried) return
  if (String(req.headers?.cookie || '').includes('tlda_classroom_token=')) return
  rememberStudentToken(req, res, String(carried))
}

export function requireClassroomDocumentAccess(req, res, next) {
  const store = req.app?.locals?.classroomStore
  if (!store || !req.params?.name) return next()
  const resolvePrincipal = req.app?.locals?.resolveClassroomPrincipal || classroomPrincipal
  const principal = resolvePrincipal(req, store)
  const access = store.documentAccess(req.params.name, principal)
  if (!access.restricted || access.allowed) {
    rememberCarrierAsCookie(req, res, principal)
    return next()
  }
  logClassroomRefusal(req, principal, req.params.name)
  const error = access.submission
    ? 'A submitted assignment is readable by the student who handed it in and by an instructor'
    : 'Classroom solution access requires instructor access or a submitted assignment'
  if (sendClassroomReaderRefusal(req, res, error)) return
  return res.status(403).json({ error })
}

/** Serve received output through the existing docs surface, with no project. */
export async function serveReceivedClassroomSubmission(req, res, next) {
  const store = req.app?.locals?.classroomStore
  const asset = req.docsAsset
  if (!store || !asset || !['GET', 'HEAD'].includes(req.method)) return next()
  const { name } = asset
  const filePath = asset.filePath || ''
  const owner = store.submissionDocumentOwner(name)
  if (!owner?.received || filePath.startsWith('history/')) return next()
  const principal = (req.app.locals.resolveClassroomPrincipal || classroomPrincipal)(req, store)
  if (!store.mayReadStudentWork(principal, owner)) {
    logClassroomRefusal(req, principal, name)
    return res.status(403).json({ error: 'This submitted work is private to its entitled classroom readers' })
  }
  rememberCarrierAsCookie(req, res, principal)
  res.set('Cache-Control', 'private, no-store')
  const artifact = store.submissionArtifact(name)
  if (!artifact) return res.status(404).json({ error: 'The received archive is missing' })
  // Same initial scrolling-page bounds as the HTML builder; the bridge reports
  // the rendered extent after load. This is view metadata, not a server build.
  const page = { file: artifact.pagePath, width: 1041, height: 1000, format: 'html', title: artifact.title || owner.assignmentId }
  if (filePath === 'page-info.json') return res.json([page])
  // Owners/instructors can follow relative downloads too. A common-layer
  // rendered-document grant does not open the student's authored source.
  if (!ownsStudent(principal, owner.studentId, store, owner.courseId)
    && !isSupportedRenderDependency(filePath) && !/\.pdf$/i.test(filePath)) {
    return res.status(404).json({ error: 'Not found' })
  }
  const match = /^received\/([a-f0-9-]{36})\/(.+)$/.exec(filePath)
  if (!match) return res.status(404).json({ error: 'Not found' })
  const submissionFiles = req.app.locals.classroomSubmissionFiles || createClassroomSubmissionFiles(liveProjectDir)
  const entryPath = match[2]
  let files
  try { files = unzipSync(new Uint8Array(await submissionFiles.read(name, `${match[1]}.zip`)), { filter: entry => entry.name === entryPath }) }
  catch (error) { return res.status(error.code === 'ENOENT' ? 404 : 500).json({ error: `The stored submission ZIP could not be read: ${error.message}` }) }
  if (!Object.hasOwn(files, entryPath) || entryPath.endsWith('/')) return res.status(404).json({ error: 'Not found' })
  if (/\.html?$/i.test(entryPath)) {
    const bytes = Buffer.from(files[entryPath])
    const parentOrigins = [...new Set([new URL(requestOrigin(req)).origin, ...approvedReaderOrigins(req)])]
    const capturePolicy = privatePageCapturePolicy({ store, principal, parentOrigins, documentKey: name,
      file: filePath, resolvedFile: filePath, bytes, pages: [{ ...page, file: filePath }] })
    res.set(privatePageIdentityHeaders(capturePolicy))
    return res.type('html').send(injectBridge(bytes.toString('utf8'), `/docs/${encodeURIComponent(name)}/`, '', { privatePageCapture: capturePolicy }))
  }
  return res.type(extname(entryPath) || 'application/octet-stream').send(Buffer.from(files[entryPath]))
}

// Rendered classroom work and its page metadata are read as the entitled
// person. Source, history and mutation routes retain their operator boundary.
// Callers still run requireClassroomDocumentAccess after this admission gate.
export function requireClassroomDocumentReader(req, res, next, name = req.params?.name, { solutionPages = [], metadata = false } = {}) {
  const store = req.app?.locals?.classroomStore
  const resolvePrincipal = req.app?.locals?.resolveClassroomPrincipal || classroomPrincipal
  const principal = store && resolvePrincipal(req, store)
  const access = store && name && store.documentAccess(name, principal)
  if (principal && access?.restricted && access.allowed) return next()
  // Only callers serving current rendered work opt in. A source project or
  // unrelated project is not a solution destination just because it is open.
  if ((req.method === 'GET' || req.method === 'HEAD') && principal && access && !access.restricted
    && Array.isArray(solutionPages) && solutionPages.length) {
    // The assignment's handout is current rendered class material too. This
    // admission is used only by rendered-output and page-metadata callers;
    // source, history and mutations still pass through their operator gate.
    const isHandout = store.listAssignments(principal.courseId)
      .some(assignment => assignment.handoutDocKey === name)
    if (isHandout && solutionPages.every(page => typeof page === 'string' && page.endsWith('.html'))) return next()
    const assignments = store.listAssignments(principal.courseId)
      .filter(assignment => assignment.solutionsDocKey === name && store.maySeeSolutionsFor(assignment, principal))
    // A course book's index also contains chapters. Its own instructor needs
    // that current index to locate an assignment; this grants no page body,
    // source, history or mutation access. Those callers keep their own gates.
    if (metadata && assignments.length && store.isInstructorOf(principal, principal.courseId)
      && solutionPages.every(page => typeof page === 'string' && page.endsWith('.html'))) return next()
    if (solutionPages.every(page => typeof page === 'string' && assignments.some(assignment =>
      assignment.bookPageFile?.replace(/^_book\//, '') === page.replace(/^(?:app|_book)\//, '')))) return next()
  }
  return requireRead(req, res, next)
}

function ownsStudent(principal, studentId, store, courseId = null) {
  if (principal?.role === 'student' && principal.studentId === studentId) return true
  // An instructor of the student's course may act on their row: grading,
  // feedback, rerender, repair. Membership, not the role string alone — the
  // course id comes from the assignment or the path, never from the caller.
  if (principal?.role === 'instructor' && store && courseId) return store.isInstructorOf(principal, courseId)
  return false
}

// The rule itself is `store.mayReadStudentWork`, because the document, the
// index, the history and the sync room ask the same question. The stored
// student's course supplies authority even when no assignment was registered.
function canReadStudent(principal, assignmentId, studentId, store) {
  const student = store.getStudent(studentId)
  if (!student || !store.getSubmission(assignmentId, studentId)) return false
  return store.mayReadStudentWork(principal, { studentId, courseId: student.courseId })
}

// Submitting is what unlocks the solution. Skip, 26 June: "once you've submitted
// an assignment the solution becomes accessible to you and you can see it
// side-by-side yours."
//
// Documents are fetched by key, so handing an unsubmitted student
// solutionsDocKey hands them the solutions — the difference between a rule and
// a suggestion is whether the key is in the response at all.
function forStudent(assignment, principal, store) {
  if (store.isInstructorOf(principal, assignment.courseId)) return assignment
  const submitted = store.getSubmission(assignment.id, principal.studentId)
  if (submitted) return assignment
  const { solutionsDocKey, solutionsVersion, ...withheld } = assignment
  return { ...withheld, solutionsLocked: Boolean(solutionsDocKey?.trim()) }
}

export async function classroomTemplateVersion(templateDocKey, { loadProject = readProject, loadLifecycle = sourceLifecycleStore } = {}) {
  const project = await loadProject(templateDocKey)
  if (!project) throw new Error('template document not found')
  const status = projectRevisionStatus((await loadLifecycle(templateDocKey)).listRevisionLifecycles(templateDocKey))
  if (status.status !== 'success') {
    const unit = status.phase ? status[status.phase] : status.build
    throw new Error(`template document build is not ready: ${templateDocKey} revision ${String(status.sourceRevision || 'unknown').slice(0, 12)} is ${status.status}`
      + `${status.phase ? ` in its ${status.phase} phase` : ''}, ${status.phase || 'build'} state ${unit?.state || 'unknown'}${unit?.updatedAt ? ` since ${unit.updatedAt}` : ''}`)
  }
  // A shadow snapshot is a different commit and has no build-tree trailer.
  // Freeze the successful lifecycle revision whose immutable commit names the
  // full tree used for this build, rather than its version-history projection.
  if (!status.sourceRevision) throw new Error('template document has no source revision to freeze against')
  return status.sourceRevision
}

/**
 * The template's source at the exact revision that was frozen.
 *
 * The version is a coordinate, not a fingerprint: it names which revision the
 * students started from, so a handout edited after the freeze is still compared
 * against what they were given. Reading current source here would report the
 * instructor's later edit as the student's mistake.
 *
 * This was once a sha256 over hashSourceFiles(), which can detect that the
 * handout moved but cannot say what it was. If you are weighing "detect the
 * change" against "fetch the change" again, the project already answered it:
 * AGENTS.md puts `eiv-paper@0b77278` beside npm's `pkg@1.2.3` and concludes
 * that a version is a coordinate on a thing you already named. A checksum is
 * not that, whatever it is called. Fetch the change.
 */
export async function classroomTemplateSource(templateDocKey, templateVersion, templateFile = null) {
  if (!templateFile) throw new Error(`${templateDocKey}: frozen revision ${templateVersion} names no student template file`)
  return frozenClassroomTemplate(templateDocKey, templateVersion, templateFile)
}

async function submissionBuild(contentRef) {
  const project = await readProject(contentRef)
  if (!project) return { buildStatus: 'missing', buildAt: null }
  const lifecycle = projectRevisionStatus((await sourceLifecycleStore(contentRef, { existingProject: project })).listRevisionLifecycles(contentRef))
  return { buildStatus: lifecycle.status, buildAt: project.lastBuildSuccess || project.lastBuild || null }
}

export function createClassroomRouter({ store = new ClassroomStore(), submissionFiles = createClassroomSubmissionFiles(liveProjectDir), resolvePrincipal = classroomPrincipal, resolveRegistrationAccess = null, resolveManifestAccess = null, resolveLinkAccessToken = null, resolveTemplateVersion = classroomTemplateVersion, readIssuedTemplate = remoteFrozenClassroomTemplate, deriveHandout = deriveClassroomHandout, putRoomRecords = null, readRoomRecords = null, listFeedbackRooms = null, readerUrls = [], resolveSubmissionBuild = submissionBuild, rerunFailedBuild = rerunFailedRevision } = {}) {
  const router = Router()
  router.use((req, res, next) => {
    // Confirmation uses a normal top-level form, not a script-driven bounce.
    if (req.path.endsWith('/instructor-handoff/confirm') && req.method === 'POST') return urlencoded({ extended: false, limit: '8kb' })(req, res, next)
    return next()
  })
  installClassroomReaderSessionRoutes(router, { store, bases: readerUrls })
  // The manifest and icon name a course and a project — neither is student
  // information — so they are open. The bearer check that used to sit here
  // (`resolveManifestAccess`) is gone: holding a class link must never be what
  // admits a reader, and the manifest is what the link IS.
  router.get('/courses/:courseId/manifest.webmanifest', (req, res) => {
    const course = store.getCourse(req.params.courseId)
    if (!course) return res.status(404).json({ error: 'Course not found' })
    const project = String(req.query.project || '').trim()
    if (!project) return res.status(400).json({ error: 'project is required' })
    res.set('Cache-Control', 'private, no-store')
    res.type('application/manifest+json').send(classroomWebManifest({ course, project }))
  })
  router.get('/courses/:courseId/icon.svg', (req, res) => {
    const course = store.getCourse(req.params.courseId)
    if (!course) return res.status(404).json({ error: 'Course not found' })
    res.set('Cache-Control', 'private, no-store')
    res.type('image/svg+xml').send(classroomIconSvg(course))
  })
  // Self-enrolment is the product: a student with no credential yet arrives and
  // leaves holding a per-person token. Gating this on a bearer would make the
  // class link the credential, which is exactly the model being removed. The
  // `resolveRegistrationAccess` parameter stays accepted and ignored so older
  // callers keep constructing.
  router.post('/courses/:courseId/register', (req, res) => {
    const preferredName = String(req.body?.preferredName || '').trim()
    const pronouns = String(req.body?.pronouns || '').trim()
    const universityLogin = String(req.body?.universityLogin || '').trim().toLowerCase()
    if (!preferredName || !universityLogin) return res.status(400).json({ error: 'preferredName and universityLogin are required' })
    if (!/^[a-z0-9._-]+$/.test(universityLogin)) return res.status(400).json({ error: 'universityLogin contains unsupported characters' })
    if (!store.getCourse(req.params.courseId)) return res.status(404).json({ error: 'Course not found' })
    const enrollmentToken = crypto.randomBytes(32).toString('hex')
    try {
      const student = store.registerStudent({ courseId: req.params.courseId, preferredName, pronouns, universityLogin, enrollmentToken })
      rememberStudentToken(req, res, enrollmentToken)
      return res.status(201).json({ student, enrollmentToken })
    } catch (error) {
      if (String(error?.code || '').startsWith('SQLITE_CONSTRAINT')) return res.status(409).json({ error: 'That university login is already registered for this course' })
      throw error
    }
  })
  // Redeeming is proving possession of the transfer code, which is itself a
  // per-student secret minted against their own row. No bearer is consulted.
  // FIRST-INSTRUCTOR BOOTSTRAP, INSIDE THE ONE BEARER EXCEPTION. The setup
  // CLI mints the first instructor for a course and there is nothing else to
  // authorise it with — no instructor identity exists yet to check membership
  // against. So a bearer caller creating a course with zero instructors mints
  // exactly one instructor row from the setup-supplied identity fields and
  // returns its per-person token once. A bearer caller against a course that
  // already has an instructor mints nothing: re-running setup re-records the
  // course and returns it without a token, so a lost first token is a named
  // one-time recovery, never a silent re-mint. An instructor-identity caller
  // creating a second course gets course-only — their identity already
  // resolves, so there is nothing to bootstrap. This stays inside course
  // creation; the instructors route below still requires a resolving
  // instructor of that course for every later mint.
  //
  // Defined ahead of the principal gate below ON PURPOSE: a bootstrap caller
  // holds only a bearer and no per-person token, so the gate would 401 them
  // before they arrived. The handler takes either an instructor identity (a
  // second course from an existing instructor) or any valid token. Tokens
  // carry no level — the bearer only admits, it grants nothing by itself.
  router.post('/courses', (req, res) => {
    const principal = resolvePrincipal(req, store)
    if (principal) req.classroomPrincipal = principal
    const authorised = principal?.role === 'instructor'
      || !!resolveIdentity(extractToken(req))
    if (!authorised) return res.status(401).json({ error: 'Unauthorized' })
    const { id, title, preferredName, pronouns, instructorDisplayName, instructorUniversityLogin } = req.body || {}
    if (!id || !title || !String(preferredName || '').trim()) return res.status(400).json({ error: 'id, title, and preferredName are required' })
    // A resolving instructor needs no bootstrap: their identity already
    // exists, and minting beside it would attach a second row to a call that
    // asked for a course.
    if (principal) return res.status(201).json(store.upsertCourse({ id, title, preferredName: String(preferredName).trim(), pronouns }))
    // Bootstrap identity is validated BEFORE the course row is touched: a
    // bearer caller that cannot name the first instructor must not create or
    // alter the course on the way to being refused. The refusal below asserts
    // both halves — no row, no mint.
    if (store.getCourse(id) && store.listInstructors(id).length > 0) {
      return res.status(201).json(store.upsertCourse({ id, title, preferredName: String(preferredName).trim(), pronouns }))
    }
    const login = String(instructorUniversityLogin || '').trim().toLowerCase()
    const displayName = String(instructorDisplayName || '').trim()
    if (!displayName || !login) return res.status(400).json({ error: 'instructorDisplayName and instructorUniversityLogin are required to bootstrap the first instructor' })
    if (!/^[a-z0-9._-]+$/.test(login)) return res.status(400).json({ error: 'instructorUniversityLogin contains unsupported characters' })
    const course = store.upsertCourse({ id, title, preferredName: String(preferredName).trim(), pronouns })
    const token = crypto.randomBytes(32).toString('hex')
    try {
      const instructor = store.registerInstructor({ courseId: id, displayName, preferredName: String(preferredName).trim(), pronouns, universityLogin: login, token })
      rememberStudentToken(req, res, token)
      return res.status(201).json({ ...course, instructor, token })
    } catch (error) {
      if (String(error?.code || '').startsWith('SQLITE_CONSTRAINT')) return res.status(409).json({ error: 'That university login is already an instructor for this course' })
      throw error
    }
  })
  router.post('/courses/:courseId/device-transfer/redeem', (req, res) => {
    const transferCode = String(req.body?.transferCode || '')
    if (!transferCode) return res.status(400).json({ error: 'transferCode is required' })
    const enrollmentToken = crypto.randomBytes(32).toString('hex')
    const result = store.redeemDeviceTransfer({ courseId: req.params.courseId, transferCode, enrollmentToken })
    if (result.status === 'invalid') return res.status(404).json({ error: 'Transfer link is invalid for this class' })
    if (result.status === 'expired') return res.status(410).json({ error: 'Transfer link has expired' })
    if (result.status === 'used') return res.status(409).json({ error: 'Transfer link has already been used' })
    rememberStudentToken(req, res, enrollmentToken)
    return res.json({ student: result.student, enrollmentToken })
  })
  // Redeeming the instructor's handoff is the browser's first login, so it
  // sits ahead of the principal gate with the device-transfer redeem: there is
  // no classroom identity yet to admit, and the gate would 401 the very call
  // that creates one.
  router.post('/courses/:courseId/instructor-handoff/redeem', (req, res) => {
    const transferCode = String(req.body?.transferCode || '')
    if (!transferCode) return res.status(400).json({ error: 'transferCode is required' })
    // The browser's own credential, minted here and never stored raw: the
    // store keeps only its hash, and the value below leaves solely as the
    // HttpOnly cookie. The instructor's long-lived token is untouched.
    const sessionToken = crypto.randomBytes(32).toString('hex')
    let result
    try {
      result = store.redeemInstructorBrowserHandoff({ courseId: req.params.courseId, transferCode, sessionToken })
    } catch (error) {
      // The transaction rolled back whole: the handoff stays redeemable and
      // no session row exists, so answer 500 with NO cookie rather than
      // admitting a browser the store never recorded.
      console.error(`[classroom] instructor handoff redeem failed for course "${req.params.courseId}": ${error?.message || error}`)
      return res.status(500).json({ error: 'Handoff redemption failed; the link remains usable' })
    }
    if (result.status === 'invalid') return res.status(404).json({ error: 'Handoff link is invalid for this class' })
    if (result.status === 'expired') return res.status(410).json({ error: 'Handoff link has expired' })
    if (result.status === 'used') return res.status(409).json({ error: 'Handoff link has already been used' })
    rememberStudentToken(req, res, sessionToken)
    return res.json({ instructor: { id: result.instructor.id, courseId: result.instructor.courseId, displayName: result.instructor.displayName } })
  })
  // A bearer that is PRESENT and resolves. `resolveIdentity` alone answers
  // operator for every caller when gating is off; requiring the token to be
  // carried keeps the two shell routes below off the path a classroom browser
  // takes, which never sends a bearer.
  const presentedBearer = req => {
    const token = extractToken(req)
    return !!token && !!resolveIdentity(token)
  }
  // Named recovery for the instructor who has lost both the per-person token
  // and every browser session: `tlda classroom login`. Admitted by the bearer,
  // the way the bootstrap in `POST /courses` is -- the one other place the
  // bearer authorises anything classroom. It rotates the instructor's token
  // (the old one stops resolving; browser sessions are separate rows and
  // survive) and mints a handoff with the new one, so the response carries
  // the opaque handoff URL. An explicit CLI export can also request the new
  // credential in the response body for private file storage. Ahead of the principal
  // gate ON PURPOSE: the caller holds no classroom identity, which is the
  // condition this exists for.
  router.post('/courses/:courseId/instructor-recovery', (req, res) => {
    if (!presentedBearer(req)) return res.status(401).json({ error: 'Unauthorized' })
    const courseId = req.params.courseId
    if (!store.getCourse(courseId)) return res.status(404).json({ error: 'Course not found' })
    const instructors = store.listInstructors(courseId)
    const login = String(req.body?.universityLogin || '').trim().toLowerCase()
    const row = login
      ? instructors.find(instructor => instructor.id === `${courseId}:${login}`) || null
      : instructors.length === 1 ? instructors[0] : null
    if (!row) {
      return res.status(login ? 404 : 400).json({
        error: login
          ? `No active instructor "${login}" in course "${courseId}"`
          : `Course "${courseId}" has ${instructors.length} active instructors; name one with universityLogin`,
        instructors: instructors.map(instructor => instructor.id.slice(courseId.length + 1)),
      })
    }
    const token = crypto.randomBytes(32).toString('hex')
    const createdAt = new Date().toISOString()
    const expiresAt = new Date(Date.parse(createdAt) + INSTRUCTOR_HANDOFF_TTL_MS).toISOString()
    const transferCode = crypto.randomBytes(32).toString('base64url')
    let handoffUrl
    try { handoffUrl = instructorHandoffUrl(req, courseId, transferCode, instructorMarkingAssignment(courseId, req.body?.assignment)) }
    catch (error) { return res.status(error.status || 400).json({ error: error.message }) }
    const recover = () => {
      store.rotateInstructorToken({ instructorId: row.id, token })
      store.createInstructorBrowserHandoff({ instructorId: row.id, courseId, transferCode, instructorToken: token, createdAt, expiresAt })
    }
    const exportInstructorToken = req.body?.exportInstructorToken === true
    if (exportInstructorToken) {
      // An export that cannot mint its handoff must not lose the old token.
      try { store.db.transaction(recover)() }
      catch { return res.status(500).json({ error: 'Instructor credential export failed; no token was changed' }) }
      res.setHeader('Cache-Control', 'no-store')
    } else recover()
    res.status(201).json({ handoffUrl, expiresAt, instructor: row, ...(exportInstructorToken ? { instructorToken: token } : {}) })
  })
  // The repair link minted from a shell (`tlda classroom repair`) over the
  // bearer, rather than from an instructor's browser. A caller without a
  // presented bearer falls through to the instructor-gated route below.
  router.post('/courses/:courseId/students/:studentId/repair-link', (req, res, next) => {
    if (!presentedBearer(req)) return next()
    return mintRepairLink(req, res)
  })
  // The course's assignments, read from a shell over the bearer
  // (`tlda classroom assignments`). A caller without a presented bearer
  // falls through to the principal-gated route below.
  router.get('/courses/:courseId/assignments', (req, res, next) => {
    if (!presentedBearer(req)) return next()
    if (!store.getCourse(req.params.courseId)) return res.status(404).json({ error: 'Course not found' })
    res.json({ assignments: store.listAssignments(req.params.courseId) })
  })
  // Attach an already-built solutions project to an assignment
  // (`tlda classroom attach`). The gradebook's marking link needs both a
  // solutions project and the page in it, and only `classroom setup` ever
  // wrote them -- for the homework it rendered itself. A homework that was
  // built as its own project had no way in, so "Open submitted work" was dead
  // for the course's real homework. The page defaults to the project's only
  // page; a project with several must have one named, and the refusal lists
  // them. Everything else on the assignment row is kept as it is.
  router.post('/courses/:courseId/assignments/:assignmentId/solutions', async (req, res) => {
    if (!presentedBearer(req)) return res.status(401).json({ error: 'Unauthorized' })
    const { courseId, assignmentId } = req.params
    const row = store.getAssignment(assignmentId)
    if (!row || row.courseId !== courseId) return res.status(404).json({ error: `Assignment "${assignmentId}" is not in course "${courseId}"` })
    const solutionsDocKey = String(req.body?.solutionsDocKey || '').trim()
    if (!solutionsDocKey) return res.status(400).json({ error: 'solutionsDocKey is required' })
    const project = await readProject(solutionsDocKey)
    if (!project) return res.status(404).json({ error: `Project "${solutionsDocKey}" does not exist` })
    const pages = Array.isArray(project.pageFiles) ? project.pageFiles : []
    let bookPageFile = String(req.body?.bookPageFile || '').trim()
    if (!bookPageFile) {
      if (pages.length !== 1) {
        return res.status(400).json({
          error: pages.length ? `Project "${solutionsDocKey}" has ${pages.length} pages; name one with bookPageFile` : `Project "${solutionsDocKey}" has no built page yet`,
          pages,
        })
      }
      bookPageFile = pages[0]
    } else if (bookPageFile.startsWith('/') || bookPageFile.split('/').includes('..') || !bookPageFile.endsWith('.html')) {
      return res.status(400).json({ error: 'bookPageFile must be a relative HTML path' })
    } else if (pages.length && !pages.includes(bookPageFile.replace(/^_book\//, ''))) {
      return res.status(400).json({ error: `"${bookPageFile}" is not a page of project "${solutionsDocKey}"`, pages })
    }
    const solutionsVersion = req.body?.solutionsVersion ? String(req.body.solutionsVersion) : row.solutionsVersion
    res.json(store.upsertAssignment({ ...row, solutionsDocKey, solutionsVersion, bookPageFile }))
  })
  router.use((req, res, next) => {
    const principal = resolvePrincipal(req, store)
    if (!principal) return res.status(401).json({ error: 'Unauthorized' })
    req.classroomPrincipal = principal
    next()
  })

  // Membership, not a role string: the principal carries an instructor id, and
  // the store answers whether that id is a member of THIS course's instructors
  // group. A bearer level is never consulted — a shared secret has no members.
  // Course-scoped so one course's instructor is not every course's.
  const instructorOf = courseIdOf => (req, res, next) => {
    const courseId = typeof courseIdOf === 'function' ? courseIdOf(req) : courseIdOf
    return store.isInstructorOf(req.classroomPrincipal, courseId)
      ? next()
      : res.status(403).json({ error: 'Instructor access required' })
  }
  const instructor = instructorOf(req => req.params.courseId ?? req.body?.courseId)

  // The instructor's own first login, in the shape the setup CLI drives.
  //
  // The browser holds no classroom identity yet, so the mint is proved by the
  // minted instructor token itself — carried as the classroom header, in
  // memory, for this one call — and not by the principal gate, which would
  // 401 the very caller this exists for. The response carries only the opaque
  // handoff URL: the code in it is single-use and short-lived, and redeeming
  // it sets the HttpOnly classroom cookie without ever returning any token
  // value. The cookie value is a separate browser-session credential — its
  // hash bound to the instructor row in instructor_browser_sessions — so the
  // CLI-held mint keeps resolving through the same-run gated calls and after,
  // each browser holds its own session, and no persisted token material ever
  // lands in the handoff rows.
  // AN HOUR, BECAUSE THE LINK HAS TO TRAVEL TO ANOTHER DEVICE. Ten minutes
  // assumed the instructor was at the keyboard where it was minted. Skip marks
  // on an iPad, so the link is read on one machine and opened on another --
  // "i just want the same shit on my fucking ipad" -- and ten minutes made that
  // a race he kept losing. Still single-use, still bound to one browser session,
  // still never returns a token value; only the window to spend it is longer.
  const INSTRUCTOR_HANDOFF_TTL_MS = 60 * 60 * 1000
  function instructorMarkingAssignment(courseId, requested) {
    const id = String(requested || '').trim()
    let assignment
    if (id) {
      assignment = store.getAssignment(id)
      if (!assignment || assignment.courseId !== courseId) throw new Error('assignment is not in this course')
    } else {
      const assignments = store.listAssignments(courseId)
      const markable = assignments.filter(row => row.solutionsDocKey && row.bookPageFile)
      if (markable.length !== 1) {
        const shellArg = value => /^[\w.:-]+$/.test(value) ? value : `'${String(value).replace(/'/g, "'\\''")}'`
        const detail = markable.length
          ? markable.map(row => `tlda classroom login --course ${shellArg(courseId)} --assignment ${shellArg(row.id)}`).join('\n')
          : assignments.map(row => `${row.id}: missing ${['solutionsDocKey', 'bookPageFile'].filter(field => !row[field]).join(', ')}`).join('\n') || 'No assignments are recorded.'
        throw new Error(`Course "${courseId}" has ${markable.length} assignments with a solution book destination. ${markable.length ? 'Name the assignment:' : 'No marking destination is available:'}\n${detail}`)
      }
      assignment = markable[0]
    }
    const missing = ['solutionsDocKey', 'bookPageFile'].filter(field => !assignment[field])
    if (missing.length) throw Object.assign(new Error(
      `Assignment "${assignment.id}" in course "${courseId}" has no solution book destination: missing ${missing.join(', ')}`,
    ), { status: 409 })
    return assignment
  }
  function instructorHandoffUrl(req, courseId, transferCode, assignment) {
    const protocol = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim()
    const origin = `${protocol}://${req.get('host')}`
    const readerBases = req.app?.locals?.classroomReaderUrls || []
    if (readerBases.length) {
      const reader = req.body?.reader || (readerBases.length === 1 ? readerBases[0] : null)
      if (!reader || !readerBases.includes(reader)) throw new Error('Choose one explicitly configured classroom reader base')
      const target = new URL('app.html', reader)
      target.searchParams.set('course', courseId)
      target.searchParams.set('classroomLogin', 'instructor')
      if (assignment) {
        // The issuer reads the finished reader metadata. This is navigation
        // within that reader, never a source of identity or assignment access.
        const location = req.body?.location
        if (location !== undefined) {
          if (typeof location !== 'string' || !location || /[:?#\\\0]/.test(location)
            || location.split('/').some(part => !part || part === '.' || part === '..')) {
            throw new Error('The published solution location must be a relative file path')
          }
          target.searchParams.set('location', location)
          target.searchParams.set('marking', '1')
        } else target.searchParams.set('location', classroomPublicationLocation(assignment.bookPageFile))
      }
      const url = new URL(`/api/classroom/courses/${encodeURIComponent(courseId)}/instructor-handoff/confirm`, origin)
      url.searchParams.set('returnTo', validatedReaderReturn(target.href, readerBases))
      url.searchParams.set('code', transferCode)
      return url.href
    }
    const url = new URL('/', origin)
    url.searchParams.delete('classroomToken')
    url.searchParams.delete('name')
    url.searchParams.delete('pwtab')
    url.searchParams.delete('pw')
    if (assignment) {
      const publicationBase = req.app?.locals?.classroomPublicationBase
      const publicationDir = req.app?.locals?.classroomPublicationDir
      // Use the publication's existing solution association, just as its
      // reader does. A mounted book alone does not contain every assignment.
      const publishedSolution = publicationBase && publicationDir
        ? publishedSolutionForAssignment(JSON.parse(readFileSync(join(publicationDir, 'page-info.json'), 'utf8')), assignment)
        : null
      if (publishedSolution) {
        url.pathname = `${publicationBase}app.html`
        url.searchParams.set('location', publishedSolution.file)
      } else {
        const page = assignment.bookPageFile.replace(/^_book\//, '')
        url.pathname = ['docs', assignment.solutionsDocKey, 'app', ...page.split('/').filter(Boolean)]
          .map(encodeURIComponent).join('/')
      }
    }
    url.searchParams.set('course', courseId)
    url.searchParams.set('handoff', transferCode)
    return url.toString()
  }
  router.post('/courses/:courseId/instructor-handoff', (req, res) => {
    const embeddedToken = embeddedClassroomToken(req)
    const principal = resolvePrincipal(req, store)
    const instructorToken = embeddedToken && store.instructorForBrowserSession?.(embeddedToken)?.id === principal?.instructorId
      ? embeddedToken : studentToken(req)
    const instructor = principal?.role === 'instructor' ? store.getInstructor(principal.instructorId) : null
    if (!instructor || instructor.courseId !== req.params.courseId) return res.status(401).json({ error: 'Unauthorized' })
    const createdAt = new Date().toISOString()
    const expiresAt = new Date(Date.parse(createdAt) + INSTRUCTOR_HANDOFF_TTL_MS).toISOString()
    const transferCode = crypto.randomBytes(32).toString('base64url')
    let handoffUrl
    try { handoffUrl = instructorHandoffUrl(req, req.params.courseId, transferCode, instructorMarkingAssignment(req.params.courseId, req.body?.assignment)) }
    catch (error) { return res.status(error.status || 400).json({ error: error.message }) }
    store.createInstructorBrowserHandoff({
      instructorId: instructor.id,
      courseId: req.params.courseId,
      transferCode,
      instructorToken,
      createdAt,
      expiresAt,
    })
    // The handoff code IS the credential in this URL, and it is single-use
    // with a ten-minute expiry — the raw instructor token never appears here.
    res.status(201).json({ handoffUrl, expiresAt })
  })
  router.post('/courses/:courseId/device-transfer', (req, res) => {
    const principal = req.classroomPrincipal
    if (principal.role !== 'student') return res.status(403).json({ error: 'Student access required' })
    if (principal.courseId !== req.params.courseId) return res.status(403).json({ error: 'Forbidden' })
    const createdAt = new Date().toISOString()
    const expiresAt = new Date(Date.parse(createdAt) + DEVICE_TRANSFER_TTL_MS).toISOString()
    const transferCode = crypto.randomBytes(32).toString('base64url')
    store.createDeviceTransfer({
      studentId: principal.studentId,
      courseId: principal.courseId,
      transferCode,
      createdAt,
      expiresAt,
    })
    // No bearer in the URL: the transfer code IS the credential, and writing a
    // shared secret into a link that leaves the browser rebuilds what this
    // change removes.
    const transferUrl = deviceTransferUrl(req, principal.courseId, transferCode, {
      returnPath: req.body?.returnPath,
    })
    res.status(201).json({ transferUrl, qrSvg: classroomTransferQrSvg(transferUrl), expiresAt })
  })

  /**
   * A repair link: the same device transfer, minted by the instructor.
   *
   * The enrolment token is stored hashed and printed once, at registration. A
   * student who never connected Positron, or who is working from an address the
   * class link has never reached, has no way back: the API that issues a transfer
   * is the one that needs the token they are missing. Nobody can recite it to
   * them — the instructor holds the hash too.
   *
   * So the instructor mints it instead, and the student's own row is what it is
   * minted against. It resolves to the same student id, so their submissions,
   * their marks and their layer are the ones they land in; nothing is created.
   *
   * It carries no bearer at all: the transfer code is the credential, and the
   * student redeems it with no prior identity. The `resolveLinkAccessToken`
   * parameter stays accepted and ignored so older callers keep constructing.
   *
   * `project` is where the student lands once redeemed, and it has to be said
   * because the instructor's page does not say it. Without one the app shows the
   * manifest picker rather than opening the class. The caller supplies it — the
   * store records no project for a course, and inventing a column to hold one
   * would be a schema decision this repair does not need.
   */
  const mintRepairLink = (req, res) => {
    const student = store.getStudent(req.params.studentId)
    if (!student || student.courseId !== req.params.courseId || !student.active) {
      return res.status(404).json({ error: 'Student not found in this course' })
    }
    const project = String(req.body?.project || '').trim()
    // Same rule the project routes enforce on creation, so a repair link cannot
    // name something that could never have been a project.
    if (project && !/^[a-z0-9][a-z0-9-]*$/.test(project)) {
      return res.status(400).json({ error: 'project is not a valid project name' })
    }
    const assignmentId = String(req.body?.assignmentId || '').trim()
    let landingPath = ''
    if (assignmentId) {
      const assignment = store.getAssignment(assignmentId)
      if (!assignment || assignment.courseId !== student.courseId) {
        return res.status(400).json({ error: 'assignment is not in this course' })
      }
      if (!store.getSubmission(assignmentId, student.id)) {
        return res.status(409).json({ error: 'The student has no submitted work for that assignment' })
      }
      landingPath = `/?workspace=classroom-work&assignment=${encodeURIComponent(assignmentId)}`
    }
    const createdAt = new Date().toISOString()
    const expiresAt = new Date(Date.parse(createdAt) + REPAIR_LINK_TTL_MS).toISOString()
    const transferCode = crypto.randomBytes(32).toString('base64url')
    store.createDeviceTransfer({ studentId: student.id, courseId: student.courseId, transferCode, createdAt, expiresAt })
    const repairUrl = deviceTransferUrl(req, student.courseId, transferCode, { project: project || null })
    const landedRepairUrl = landingPath ? (() => { const url = new URL(repairUrl); url.searchParams.set('landing', landingPath); return url.toString() })() : repairUrl
    res.status(201).json({ student, repairUrl: landedRepairUrl, qrSvg: classroomTransferQrSvg(landedRepairUrl), expiresAt })
  }
  router.post('/courses/:courseId/students/:studentId/repair-link', instructor, mintRepairLink)

  // An instructor enrols the way a student does: per-person token, minted once,
  // hashed at rest, returned once. The first instructor for a course arrives
  // over the bootstrap path above; every one after that is minted by an
  // instructor identity already in the group.
  router.post('/courses/:courseId/instructors', instructor, (req, res) => {
    const { displayName, preferredName, pronouns, universityLogin } = req.body || {}
    const login = String(universityLogin || '').trim().toLowerCase()
    if (!displayName || !login) return res.status(400).json({ error: 'displayName and universityLogin are required' })
    if (!/^[a-z0-9._-]+$/.test(login)) return res.status(400).json({ error: 'universityLogin contains unsupported characters' })
    if (!store.getCourse(req.params.courseId)) return res.status(404).json({ error: 'Course not found' })
    const token = crypto.randomBytes(32).toString('hex')
    try {
      const instructorRow = store.registerInstructor({ courseId: req.params.courseId, displayName, preferredName, pronouns, universityLogin: login, token })
      rememberStudentToken(req, res, token)
      return res.status(201).json({ instructor: instructorRow, token })
    } catch (error) {
      if (String(error?.code || '').startsWith('SQLITE_CONSTRAINT')) return res.status(409).json({ error: 'That university login is already an instructor for this course' })
      throw error
    }
  })

  router.post('/courses/:courseId/students', instructor, (req, res) => {
    const { id, displayName, preferredName, pronouns, enrollmentToken, active, layerScope } = req.body || {}
    if (!id || !(preferredName || displayName) || !enrollmentToken) return res.status(400).json({ error: 'id, preferredName, and enrollmentToken are required' })
    try {
      res.status(201).json(store.upsertStudent({ id, courseId: req.params.courseId, displayName, preferredName, pronouns, enrollmentToken, active, layerScope }))
    } catch (error) {
      if (error.message.startsWith('invalid student layer scope:')) return res.status(400).json({ error: error.message })
      throw error
    }
  })

  router.post('/courses/:courseId/assignments', instructor, (req, res) => {
    const { id, title, dueAt, solutionsDocKey, solutionsVersion, sourceDocKey, handoutDocKey, handoutFilter, solutionFilter, bookPageFile } = req.body || {}
    if (!id || !title || !dueAt) return res.status(400).json({ error: 'id, title, and dueAt are required' })
    if (bookPageFile && (String(bookPageFile).startsWith('/') || String(bookPageFile).split('/').includes('..') || !String(bookPageFile).endsWith('.html'))) {
      return res.status(400).json({ error: 'bookPageFile must be a relative HTML path' })
    }
    res.status(201).json(store.upsertAssignment({ id, courseId: req.params.courseId, title, dueAt, solutionsDocKey, solutionsVersion, sourceDocKey, handoutDocKey, handoutFilter, solutionFilter, bookPageFile }))
  })

  router.get('/courses/:courseId/assignments', (req, res) => {
    const p = req.classroomPrincipal
    if (p.role === 'student' && p.courseId !== req.params.courseId) return res.status(403).json({ error: 'Forbidden' })
    if (p.role === 'instructor' && !store.isInstructorOf(p, req.params.courseId)) return res.status(403).json({ error: 'Forbidden' })
    const assignments = store.listWorkAssignments(req.params.courseId, p.role === 'student' ? { studentId: p.studentId } : {})
    if (store.isInstructorOf(p, req.params.courseId)) return res.json({ assignments })
    res.json({ assignments: assignments.map(assignment => ({
      ...forStudent(assignment, p, store),
      submission: store.getSubmission(assignment.id, p.studentId),
    })) })
  })

  // One page, one asymmetry: the instructor gets the whole class, a student gets
  // the same shape holding only their own row. The student id comes from the
  // token and is never read from the path, so this cannot be aimed at anyone
  // else — the narrowing is the principal, not a parameter.
  router.get('/courses/:courseId/status', async (req, res) => {
    const p = req.classroomPrincipal
    if (p.role === 'student' && p.courseId !== req.params.courseId) return res.status(403).json({ error: 'Forbidden' })
    if (p.role === 'instructor' && !store.isInstructorOf(p, req.params.courseId)) return res.status(403).json({ error: 'Forbidden' })
    const status = store.status(req.params.courseId, p.role === 'student' ? { studentId: p.studentId } : {})
    const builds = new Map()
    for (const row of status.rows) {
      for (const cell of row.assignments) {
        if (!cell.contentRef || cell.received) continue
        if (!builds.has(cell.contentRef)) builds.set(cell.contentRef, await resolveSubmissionBuild(cell.contentRef))
        Object.assign(cell, builds.get(cell.contentRef))
      }
    }
    // The page needs to know which side of the asymmetry it is rendering, and
    // the endpoint already knows. Carrying it here saves the client asking a
    // second question about a request it has already made.
    res.json({ ...status, viewer: { role: p.role } })
  })

  const sendExport = async (req, res, course, students, assignments, filename) => {
    try {
      if (typeof readRoomRecords !== 'function' || typeof listFeedbackRooms !== 'function') throw new Error('Feedback layer reads are not configured; no export was produced.')
      const { files } = await buildClassroomExport({ store, principal: req.classroomPrincipal, course, students, assignments,
        sourceDir, projectDir, submissionFiles, readRoomRecords, listFeedbackRooms, resolveSubmissionBuild })
      const archive = Buffer.from(zipSync(files))
      res.setHeader('Cache-Control', 'private, no-store')
      res.setHeader('Content-Type', 'application/zip')
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
      res.setHeader('Content-Length', archive.length)
      res.end(archive)
    } catch (error) {
      console.error(`[classroom] export failed for ${course.id}:`, error)
      res.status(500).json({ error: `The export could not be built: ${error.message}` })
    }
  }

  router.get('/courses/:courseId/export', instructor, async (req, res) => {
    const course = store.getCourse(req.params.courseId)
    if (!course) return res.status(404).json({ error: 'Course not found' })
    return sendExport(req, res, course, store.listStudents(course.id), store.listWorkAssignments(course.id), `${course.id}-submissions.zip`)
  })

  // The recipient is resolved from their identity, never a caller-supplied
  // student id. The builder sees only their row and returned feedback.
  router.get('/assignments/:assignmentId/mine/export', async (req, res) => {
    const principal = req.classroomPrincipal
    const assignment = store.workAssignment(req.params.assignmentId, principal.courseId, { studentId: principal.studentId || null })
    if (!assignment) return res.status(404).json({ error: 'Assignment not found' })
    if (principal.role !== 'student' || principal.courseId !== assignment.courseId) return res.status(403).json({ error: 'Only the student may download their own work here' })
    const student = store.getStudent(principal.studentId)
    if (!store.getSubmission(assignment.id, student.id)) return res.status(404).json({ error: 'Submission not found' })
    return sendExport(req, res, store.getCourse(assignment.courseId), [student], [assignment], `${assignment.id}-my-work.zip`)
  })

  // The assignment as he marks it: each problem, and every student's answer to
  // that problem, so he can hold one exercise still and flick through the class.
  // Stored membership supplies the course for received work; registered
  // assignment metadata remains course-scoped too.
  const instructorForAssignment = (req, res, next) => {
    const courseId = store.getStudent(req.params.studentId)?.courseId || req.classroomPrincipal.courseId
    const assignment = store.workAssignment(req.params.assignmentId, courseId)
    if (!assignment) return res.status(404).json({ error: 'Assignment not found' })
    req.classroomAssignment = assignment
    return store.isInstructorOf(req.classroomPrincipal, assignment.courseId)
      ? next()
      : res.status(403).json({ error: 'Instructor access required' })
  }
  // One student's work for one assignment, as the instructor's own export
  // reads it: the same builder as the course export, restricted to the named
  // student. The instructor session is the only credential, so nothing is
  // minted and no student identity is borrowed; the route exists so the
  // gradebook can build one student's marked PDF from the archive.
  router.get('/assignments/:assignmentId/students/:studentId/export', instructorForAssignment, async (req, res) => {
    const assignment = req.classroomAssignment
    const student = store.getStudent(req.params.studentId)
    if (!student || student.courseId !== assignment.courseId) return res.status(404).json({ error: 'Student not found in this course' })
    if (!store.getSubmission(assignment.id, student.id, { includeDrafts: true })) return res.status(404).json({ error: 'Submission not found' })
    return sendExport(req, res, store.getCourse(assignment.courseId), [student], [assignment], `${assignment.id}-${student.id}-work.zip`)
  })

  router.get('/assignments/:assignmentId/problems', instructorForAssignment, (req, res) => {
    const view = store.problems(req.params.assignmentId, req.classroomAssignment.courseId)
    if (!view) return res.status(404).json({ error: 'Assignment not found' })
    res.json(view)
  })

  router.get('/assignments/:assignmentId', (req, res) => {
    const p = req.classroomPrincipal
    const assignment = store.workAssignment(req.params.assignmentId, p.courseId, p.role === 'student' ? { studentId: p.studentId } : {})
    if (!assignment) return res.status(404).json({ error: 'Assignment not found' })
    if (p.role === 'student' && p.courseId !== assignment.courseId) return res.status(403).json({ error: 'Forbidden' })
    res.json(forStudent(assignment, p, store))
  })

  router.get('/assignments/:assignmentId/handout.zip', async (req, res) => {
    const assignment = store.getAssignment(req.params.assignmentId)
    if (!assignment) return res.status(404).json({ error: 'Assignment not found' })
    const p = req.classroomPrincipal
    if (p.role === 'student' && p.courseId !== assignment.courseId) return res.status(403).json({ error: 'Forbidden' })
    try {
      const archive = assignment.templateSourceEnvironment
        ? (await readIssuedTemplate(assignment, { includeArchive: true })).archive
        : await deriveHandout({
        sourceDocKey: assignment.templateDocKey || assignment.sourceDocKey,
        sourceVersion: assignment.templateVersion,
        handoutFilter: assignment.handoutFilter,
        templateSourceFile: assignment.templateSourceFile,
        assignmentId: assignment.id,
      })
      res.setHeader('Content-Type', 'application/zip')
      res.setHeader('Content-Disposition', `attachment; filename="${assignment.id}-handout.zip"`)
      res.setHeader('Content-Length', archive.length)
      res.end(archive)
    } catch (error) {
      console.error(`[classroom] handout derivation failed for ${assignment.id}:`, error)
      res.status(409).json({ error: `The assignment handout is not ready: ${error.message}` })
    }
  })

  router.put('/assignments/:assignmentId/template', instructorForAssignment, async (req, res) => {
    const { templateDocKey, templateFile = null, templateSourceFile = null,
      templateSourceEnvironment = null, templateVersion: issuedRevision = null,
      templateArchiveFile = null, templateSha256 = null } = req.body || {}
    if (!templateDocKey) return res.status(400).json({ error: 'templateDocKey is required' })
    try {
      if (templateSourceEnvironment) {
        const tuple = { templateDocKey, templateFile, templateSourceFile, templateSourceEnvironment,
          templateVersion: issuedRevision, templateArchiveFile, templateSha256 }
        const verified = await readIssuedTemplate(tuple)
        return res.json(store.freezeTemplate(req.params.assignmentId, { ...tuple, templateBuildTree: verified.buildTree }))
      }
      if (templateArchiveFile || templateSha256) throw new Error('issued archive freeze requires its explicit configured source environment')
      const templateVersion = await resolveTemplateVersion(templateDocKey)
      res.json(store.freezeTemplate(req.params.assignmentId, { templateDocKey, templateVersion, templateFile, templateSourceFile }))
    } catch (error) {
      const status = error.message.includes('not found') ? 404 : 409
      res.status(status).json({ error: error.message })
    }
  })

  // A student asking for their own work, without naming themselves. Their id
  // comes from their token, so there is no path here that can be pointed at
  // somebody else's submission by editing a URL.
  router.get('/assignments/:assignmentId/mine', (req, res) => {
    const p = req.classroomPrincipal
    if (p.role !== 'student') return res.status(400).json({ error: 'Only a student has a submission of their own' })
    const row = store.getSubmission(req.params.assignmentId, p.studentId)
    if (!row) return res.status(404).json({ error: 'Not submitted yet' })
    res.json(row)
  })

  // Who the caller is, by their token alone.
  //
  // The book surface needs this: a student reading the book has no assignment
  // in hand, but their annotations go to a room named for them, so the page has
  // to know who they are before it can open one. Same rule as `/mine` above —
  // the id comes from the token and the request cannot name anyone else.
  //
  // An instructor gets `role: 'instructor'` and no student id; they choose whose
  // overlay to read, and that choice is checked where it is made.
  // The name comes back with the id because the classroom surface says who is
  // reading it — the registered name, not the tlda identity the page would
  // otherwise show. It is the caller's own name, from the caller's own token.
  router.get('/me', (req, res) => {
    const p = req.classroomPrincipal
    if (p.role === 'student') return res.json({ role: 'student', studentId: p.studentId, courseId: p.courseId, displayName: p.displayName, preferredName: p.preferredName || p.displayName, pronouns: p.pronouns || null })
    // The name is the instructor's own, from their own token — the same rule as
    // the student branch above. The course row's name is the course's, and
    // reading it here is what put the instructor's identity on a column that
    // describes somebody else. `?course=` stays as the course being asked
    // about, and a caller asking about a course they are not a member of is
    // refused rather than answered.
    const courseId = String(req.query?.course || p.courseId || '')
    if (!courseId) return res.status(400).json({ error: 'course is required' })
    if (!store.isInstructorOf(p, courseId)) return res.status(403).json({ error: 'Forbidden' })
    const course = store.getCourse(courseId)
    if (!course) return res.status(404).json({ error: 'Course not found' })
    // A MISSING NAME IS A MISSING NAME, NOT A MISSING IDENTITY.
    //
    // This refused the whole call with 409 when `preferred_name` was empty. The
    // column was added by `4a01a1545` with a bare ALTER TABLE and no backfill,
    // so every course predating it was null forever — qtm285 among them, which
    // was every real course on the teaching box. The same commit gave students
    // `COALESCE(preferred_name, display_name)` and gave courses this refusal:
    // same field, same commit, opposite treatment.
    //
    // What it cost was not a badge. `useSolutionChapterMarking` asks who you are
    // before it installs and returns on a null identity, so the solution
    // chapter's marking never installed at all and the only visible trace was a
    // toast about a name.
    //
    // There is nothing to guard now: the store backfills the column and holds it
    // NOT NULL, so a course that exists has a name. The guard is gone rather
    // than kept as a fallback, because a fallback here would be unreachable code
    // standing where the failure used to be.
    res.json({ role: 'instructor', instructorId: p.instructorId, courseId, displayName: p.displayName, preferredName: p.preferredName || p.displayName, pronouns: p.pronouns || null })
  })

  router.get('/assignments/:assignmentId/submissions/:studentId', (req, res) => {
    const { assignmentId, studentId } = req.params
    if (!canReadStudent(req.classroomPrincipal, assignmentId, studentId, store)) return res.status(403).json({ error: 'Forbidden' })
    const row = store.getSubmission(assignmentId, studentId, { includeDrafts: store.isInstructorOf(req.classroomPrincipal, store.getStudent(studentId).courseId) })
    if (!row) return res.status(404).json({ error: 'Submission not found' })
    res.json(row)
  })

  router.get('/assignments/:assignmentId/submissions/:studentId/archive/:archiveFile', async (req, res) => {
    const { assignmentId, studentId } = req.params
    const student = store.getStudent(studentId)
    if (!student || !ownsStudent(req.classroomPrincipal, studentId, store, student.courseId)) return res.status(403).json({ error: 'Forbidden' })
    const submission = store.getSubmission(assignmentId, studentId)
    const artifact = submission && store.submissionArtifact(submission.contentRef)
    if (!artifact) return res.status(404).json({ error: 'No received archive for this submission' })
    res.set('Cache-Control', 'private, no-store')
    try { res.attachment('submission.zip').send(await submissionFiles.read(submission.contentRef, req.params.archiveFile)) }
    catch (error) { res.status(error.code === 'ENOENT' ? 404 : 500).json({ error: `The received archive could not be read: ${error.message}` }) }
  })

  // A submission arrives as an archive, not a file: an answer done on paper is
  // photographed and included with ordinary markdown image syntax, so the .qmd
  // cannot travel alone.
  //
  // The student's plugin supplies the built page. Persist its original archive
  // before recording the receipt metadata, without a project or server build.
  const receiveSubmissionArchive = (req, res, assignmentId, studentId) => {
    if (/[/\\\0]/.test(assignmentId) || assignmentId === '.' || assignmentId === '..') {
      return res.status(400).json({ error: 'The assignment identifier cannot be a file path' })
    }
    const student = store.getStudent(studentId)
    if (!student || !student.active || !ownsStudent(req.classroomPrincipal, studentId, store, student.courseId)) return res.status(403).json({ error: 'Forbidden' })

    const chunks = []
    let settled = false
    const fail = (code, body) => {
      if (settled) return
      settled = true
      res.status(code).json(body)
    }
    // A disconnect mid-upload must never be recorded as a submission. Telling a
    // student their work arrived when only half of it did is the exact failure
    // this whole path exists to prevent, so nothing is stored until the bytes
    // are complete and the archive has been read.
    req.on('aborted', () => fail(400, { error: 'The upload stopped before it finished. Nothing was recorded — please upload again.' }))
    req.on('error', error => fail(400, { error: `The upload failed in transit: ${error.message}. Nothing was recorded.` }))
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', async () => {
      if (settled) return
      const archive = Buffer.concat(chunks)
      if (!archive.length) return fail(422, { error: 'The upload was empty — no file bytes arrived.' })

      const pagePath = typeof req.query?.pagePath === 'string' ? req.query.pagePath : null
      const inspection = inspectBuiltSubmissionArchive(archive, { pagePath })
      if (!inspection.ok) return fail(422, { error: 'This archive cannot be marked yet.', problems: inspection.errors })

      let contentRef, archiveFile
      try {
        contentRef = store.getSubmission(assignmentId, studentId)?.contentRef
          || `submission-${crypto.createHash('sha256').update(JSON.stringify([assignmentId, studentId])).digest('hex')}`
        archiveFile = await submissionFiles.save(contentRef, archive)
        if (settled || req.aborted) { await submissionFiles.discard(contentRef, archiveFile); return }
        const storedPagePath = submissionFiles.pagePath(archiveFile, inspection.pagePath)
        const submission = store.submit({ assignmentId, studentId, contentRef, archiveFile,
          answerIds: inspection.answerIds, pagePath: storedPagePath, title: inspection.title })
        archiveFile = null // The committed receipt owns this immutable file now.
        settled = true
        res.json({ ...submission, qmdPath: inspection.qmdPath, answerIds: inspection.answerIds,
          pageUrl: `/docs/${encodeURIComponent(contentRef)}/${storedPagePath.split('/').map(encodeURIComponent).join('/')}`,
          archiveUrl: `/api/classroom/assignments/${encodeURIComponent(assignmentId)}/submissions/${encodeURIComponent(studentId)}/archive/${submission.archiveFile}` })
      } catch (error) {
        if (archiveFile) {
          try { await submissionFiles.discard(contentRef, archiveFile) }
          catch (cleanupError) {
            error = new AggregateError([error, cleanupError], `${error.message}; the unaccepted archive could not be removed: ${cleanupError.message}`)
          }
        }
        console.error(`[classroom] could not store submission ${contentRef}:`, error)
        fail(500, { error: `The archive and receipt could not be saved: ${error.message}. Any previously accepted submission is unchanged.` })
      }
    })
  }

  // A student never supplies their own id. The enrollment token is the
  // identity, and the assignment page is the assignment.
  router.post('/assignments/:assignmentId/mine/upload', (req, res) => {
    const p = req.classroomPrincipal
    if (p.role !== 'student') return res.status(400).json({ error: 'Only a student can upload work of their own' })
    return receiveSubmissionArchive(req, res, req.params.assignmentId, p.studentId)
  })

  router.post('/assignments/:assignmentId/submissions/:studentId/upload', (req, res) => {
    return receiveSubmissionArchive(req, res, req.params.assignmentId, req.params.studentId)
  })

  /**
   * Run a hand-in's build again, when the last one failed.
   *
   * The narrow answer to work that is accepted, stored, and unrenderable. A
   * build is keyed on the source revision, so once a submission's build has
   * failed nothing re-runs it: re-uploading the student's own bytes yields the
   * same revision and the source transaction does nothing, and a submission has
   * no daemon binding for `rebuildLinkedProject` to use. Before this, a hand-in
   * broken by a server bug stayed broken after the bug was fixed, and the only
   * way out was to edit the student's file.
   *
   * SCOPED TO A SUBMISSION ON PURPOSE. The project is read off the submission
   * record rather than taken from the caller, so this cannot name an arbitrary
   * project and cannot become a general rebuild API. It re-runs the revision
   * that is already accepted — it never proposes a new one, and never touches
   * stored source.
   *
   * A build that has not failed is refused rather than re-run, and the refusal
   * says which state it is in: re-running a successful build is a different
   * request and belongs to whoever wants to make it.
   */
  router.post('/assignments/:assignmentId/submissions/:studentId/rerender', instructorForAssignment, async (req, res) => {
    const { assignmentId, studentId } = req.params
    const submission = store.getSubmission(assignmentId, studentId, { includeDrafts: true })
    if (!submission) return res.status(404).json({ error: `${studentId} has not handed in ${assignmentId}, so there is no build to re-run.` })

    const project = submission.contentRef
    const result = await rerunFailedBuild(project)
    if (!result.ok) {
      const at = result.revision ? ` for revision ${result.revision.slice(0, 12)}` : ''
      const detail = {
        'no-accepted-revision': 'it has no accepted revision, so there is nothing to build',
        'no-build-record': `the queue holds no record of a build${at}`,
      }[result.reason] || `its build${at} is ${result.reason}, and only a failed build is re-run`
      return res.status(409).json({ error: `${project} was not re-run: ${detail}.`, state: result.reason })
    }
    res.json({ project, revision: result.revision, state: result.state, previousState: result.previousState })
  })

  router.post('/assignments/:assignmentId/submissions/:studentId/feedback', instructorForAssignment, (req, res) => {
    const { title, text, attached = true } = req.body || {}
    if (!title || !text) return res.status(400).json({ error: 'title and text are required' })
    const id = store.addFeedback({ assignmentId: req.params.assignmentId, studentId: req.params.studentId, title, text, attached })
    res.status(201).json({ id })
  })

  const missingSubmission = error => /submission not found/i.test(error?.message || '')

  router.post('/assignments/:assignmentId/submissions/:studentId/grade', instructorForAssignment, (req, res) => {
    try {
      res.json(store.setStatus(req.params.assignmentId, req.params.studentId, 'graded'))
    } catch (error) {
      if (!missingSubmission(error)) throw error
      res.status(404).json({ error: 'Submission not found' })
    }
  })

  /**
   * Put a copy of `sticky`, and of every recording it plays, into `roomId`:
   * the one move behind Return and Send. Answers with what it placed, or with
   * the response it already sent when it could not.
   */
  // Where a sticky sits beside its solution, carried with the copy: each
  // layer places it against its own rendering of the page (`src/classroom/stickyAnchor.ts`).
  const stickyAnchor = (sticky) => {
    const anchor = sticky?.meta?.anchor
    return anchor && typeof anchor.exerciseId === 'string' && Number.isFinite(anchor.dy)
      ? { anchor: { exerciseId: anchor.exerciseId, dy: anchor.dy, ...(Number.isFinite(anchor.dx) ? { dx: anchor.dx } : {}) } }
      : {}
  }
  const sendSticky = async (req, res, { assignment, roomId, meta }) => {
    if (!assignment?.solutionsDocKey) {
      res.status(409).json({ error: 'This received file has no recorded solutions chapter for this legacy return action' })
      return null
    }
    if (typeof putRoomRecords !== 'function') throw new Error('room writes are not configured')
    const sticky = req.body?.sticky
    if (sticky?.typeName !== 'shape' || sticky?.type !== 'av-sticky') {
      res.status(400).json({ error: `Only a sticky can be sent; got ${sticky?.typeName ?? 'nothing'} ${sticky?.type ?? ''}`.trim() })
      return null
    }
    const recordingId = String(sticky.props?.recordingId || '')
    if (!RECORDING_ID.test(recordingId)) {
      res.status(400).json({ error: `The sticky's recording id ${JSON.stringify(recordingId)} is not one` })
      return null
    }
    // Marking material lives in the book: the sticky's recording is filed
    // under the solutions chapter, like every marking layer.
    if (sticky.props.doc !== assignment.solutionsDocKey) {
      res.status(409).json({ error: `The sticky was recorded under ${sticky.props.doc}, not this assignment's solutions chapter ${assignment.solutionsDocKey}` })
      return null
    }
    let copiedId
    try {
      copiedId = copyStickyRecording(assignment.solutionsDocKey, recordingId, roomId)
    } catch (error) {
      if (!(error instanceof StickyCopyError)) throw error
      res.status(404).json({ error: error.message })
      return null
    }
    const shapeId = `shape:sent-${crypto.randomBytes(8).toString('hex')}`
    const placed = await putRoomRecords(roomId, [{
      ...sticky,
      id: shapeId,
      isLocked: false,
      props: { ...sticky.props, recordingId: copiedId },
      meta: { ...meta, ...stickyAnchor(sticky) },
    }])
    if (!placed.includes(shapeId)) {
      res.status(500).json({ error: `The sticky's copy ${shapeId} was written to ${roomId} but is not there on reading it back` })
      return null
    }
    return { roomId, shapeId, recordingId: copiedId }
  }

  // Return a marking sticky: a copy of it, and of its recording, to the student
  // whose answer it marks, in their own layer on the chapter it was written on.
  // The marker keeps theirs. The copy carries the thread it belongs to, so the
  // student can reply and send the reply back. See docs/layer-to-frame.md.
  router.post('/assignments/:assignmentId/submissions/:studentId/return-sticky', instructorForAssignment, async (req, res) => {
    try {
      const problemId = String(req.body?.problemId || '')
      const bookRoomId = String(req.body?.bookRoomId || '')
      if (!problemId || !bookRoomId) return res.status(400).json({ error: 'A returned sticky needs the problem it marks and the chapter room it was written on' })
      const submission = store.getSubmission(req.params.assignmentId, req.params.studentId, { includeDrafts: true })
      if (!submission) return res.status(404).json({ error: 'Submission not found' })
      const assignment = store.getAssignment(req.params.assignmentId)
      const marker = req.classroomPrincipal
      const sent = await sendSticky(req, res, {
        assignment,
        roomId: studentOverlayRoomId(bookRoomId, req.params.studentId),
        meta: {
          thread: {
            assignmentId: req.params.assignmentId,
            problemId,
            studentId: req.params.studentId,
            studentName: String(req.body.sticky?.meta?.marks?.studentName || req.params.studentId),
            instructorId: marker.instructorId,
            instructorName: marker.preferredName || marker.displayName || marker.instructorId,
            bookRoomId,
          },
        },
      })
      if (!sent) return
      res.json({ ...store.returnFeedback(req.params.assignmentId, req.params.studentId), returnedSticky: sent })
    } catch (error) {
      if (!missingSubmission(error)) throw error
      res.status(404).json({ error: 'Submission not found' })
    }
  })

  // Send a reply back: the student whose answer a thread is about sends their
  // reply sticky to the instructor who returned to them, into that
  // instructor's own layer on the same chapter. Changes nothing about the
  // submission's status.
  router.post('/assignments/:assignmentId/submissions/:studentId/reply-sticky', async (req, res) => {
    const principal = req.classroomPrincipal
    if (principal?.role !== 'student' || principal.studentId !== req.params.studentId) {
      return res.status(403).json({ error: 'Only the student whose answer this thread is about sends a reply in it' })
    }
    const assignment = store.getAssignment(req.params.assignmentId)
    if (!assignment) return res.status(404).json({ error: 'Assignment not found' })
    const submission = store.getSubmission(req.params.assignmentId, req.params.studentId, { includeDrafts: true })
    if (!submission) return res.status(404).json({ error: 'Submission not found' })
    const problemId = String(req.body?.problemId || '')
    const bookRoomId = String(req.body?.bookRoomId || '')
    const instructorId = String(req.body?.instructorId || '')
    if (!problemId || !bookRoomId || !instructorId) return res.status(400).json({ error: 'A reply needs the problem, the chapter room and the instructor it goes to' })
    const instructor = store.getInstructor(instructorId)
    if (!instructor || !store.isInstructorOf({ role: 'instructor', instructorId, courseId: assignment.courseId }, assignment.courseId)) {
      return res.status(404).json({ error: `${instructorId} is not an instructor of this course` })
    }
    const sent = await sendSticky(req, res, {
      assignment,
      roomId: studentOverlayRoomId(bookRoomId, instructorId),
      meta: {
        thread: {
          assignmentId: req.params.assignmentId,
          problemId,
          studentId: req.params.studentId,
          studentName: principal.preferredName || principal.displayName || req.params.studentId,
          instructorId,
          instructorName: instructor.preferredName || instructor.displayName || instructorId,
          bookRoomId,
        },
      },
    })
    if (!sent) return
    res.json({ sentSticky: sent })
  })

  return router
}
