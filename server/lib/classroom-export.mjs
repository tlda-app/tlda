import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { createHash } from 'node:crypto'
import { strToU8, unzipSync } from 'fflate'
import { studentOverlayRoomOwner } from '../../shared/classroom-rooms.mjs'
import { roomAccessFor } from './room-access.mjs'
import { resolvePublishedAssetPath } from './site-lib-asset.mjs'
import { solutionsVariantFileFor } from './classroom-solution-variant.mjs'

const RECORDING_ID = /^[A-Za-z0-9_-]{1,128}$/
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

/** Pin ordinary entitled output bytes, before serve-time bridge injection. */
export async function submittedPageIdentities({ store, principal, contentRef, projectDir, submissionFiles }) {
  const received = store.submissionArtifact(contentRef)
  if (received) {
    const entryPath = submissionFiles.entryPath(received.archiveFile, received.pagePath)
    const archive = await submissionFiles.read(contentRef, received.archiveFile)
    const bytes = unzipSync(new Uint8Array(archive), { filter: entry => entry.name === entryPath })[entryPath]
    if (!bytes) throw new Error('The received entry page is absent from its stored ZIP.')
    return [{ documentKey: contentRef, file: received.pagePath, resolvedFile: received.pagePath,
      pageSha256: sha256(bytes), build: null, title: received.title || '' }]
  }
  const output = join(projectDir(contentRef), 'output')
  const metadataPath = await resolvePublishedAssetPath(output, 'page-info.json')
  if (!metadataPath) throw new Error('The submission has no rendered page inventory.')
  const metadata = await readFile(metadataPath)
  const info = JSON.parse(metadata.toString('utf8'))
  if (!Array.isArray(info) || !info.length) throw new Error('The submission has no rendered pages.')
  const pages = [], pinned = []
  for (const page of info) {
    const file = page.file
    if (typeof file !== 'string' || !file.endsWith('.html') || /[?#\\]/.test(file)) throw new Error('A submitted page has no supported HTML output path.')
    const variant = solutionsVariantFileFor({ store, principal, pageInfo: info, servedFilePath: file })
    const variantPath = variant ? await resolvePublishedAssetPath(output, variant) : null
    const resolvedFile = variantPath ? variant : file
    const path = variantPath || await resolvePublishedAssetPath(output, file)
    if (!path) throw new Error(`Submitted page ${file} has no rendered output bytes.`)
    const bytes = await readFile(path)
    const native = info.find(entry => entry.file === resolvedFile)
    pages.push({ documentKey: contentRef, file, resolvedFile, pageSha256: sha256(bytes),
      build: native?.build ?? null, width: page.width, height: page.height, title: page.title || '' })
    pinned.push({ path, digest: sha256(bytes) })
  }
  // A build may replace outputs during this read. Never publish a mixed pin.
  if (!metadata.equals(await readFile(metadataPath))) throw new Error('The rendered page inventory changed while preparing the export.')
  for (const { path, digest } of pinned) {
    if (sha256(await readFile(path)) !== digest) throw new Error('A rendered page changed while preparing the export.')
  }
  return pages
}

// Walk everything that was handed in, including files the source editor does
// not own. A failed read is an export gap, never an empty successful folder.
async function sourceFiles(dir, base = dir) {
  const found = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) found.push(...await sourceFiles(path, base))
    else found.push({ path: relative(base, path), bytes: new Uint8Array(await readFile(path)) })
  }
  return found
}

function recordedShapes(meta) {
  const shapes = []
  const snapshot = value => {
    for (const record of Object.values(value?.document?.store || {})) if (record.typeName === 'shape') shapes.push(record)
  }
  snapshot(meta.baseSnapshot)
  for (const event of meta.events || []) {
    if (event.kind === 'base') snapshot(event.snapshot)
    if (event.kind === 'stroke') shapes.push(...(event.put || []).filter(record => record.typeName === 'shape'))
  }
  return shapes
}

function identityOf(shape) {
  return shape.meta?.marks || shape.meta?.thread || shape.meta?.sendTo
}

/** The source export's files and accounting; no source, room or grade writes. */
export async function buildClassroomExport({ store, principal, course, students, assignments, sourceDir, projectDir, submissionFiles, readRoomRecords, listFeedbackRooms, resolveSubmissionBuild }) {
  const instructor = store.isInstructorOf(principal, course.id)
  const isCourseInstructor = id => { const row = store.getInstructor(id); return Boolean(row && row.active !== 0 && row.courseId === course.id) }
  const files = {}, submissions = [], recordingIndexes = new Map(), roomRecords = new Map()
  const exportedAt = new Date().toISOString()
  const index = [`# ${course.title}`, '', `Exported ${exportedAt}.`, '',
    'Submitted source files remain in their assignment/student folders.',
    'Each submitted row below reports what was exported and any missing files.',
    'Feedback text and recording files are kept separately from submitted source.',
    'Recording JSON and audio preserve the original feedback, but are not a marked PDF.', '']

  async function recordingsFor(doc) {
    if (recordingIndexes.has(doc)) return recordingIndexes.get(doc)
    const dir = join(projectDir(doc), 'recordings'), records = new Map(), errors = []
    let entries
    try { entries = await readdir(dir) }
    catch (error) { if (error.code !== 'ENOENT') throw error; entries = [] }
    for (const file of entries.filter(file => file.endsWith('.json'))) {
      const id = file.slice(0, -5)
      if (!RECORDING_ID.test(id)) continue
      try { records.set(id, { meta: JSON.parse(await readFile(join(dir, file), 'utf8')), dir }) }
      catch (error) { errors.push(`Recording ${id} could not be read: ${error.message}`) }
    }
    const value = { records, errors }
    recordingIndexes.set(doc, value)
    return value
  }

  for (const assignment of assignments) {
    index.push(`## ${assignment.title} (${assignment.id}) — ${assignment.dueAt ? `due ${assignment.dueAt}` : 'no recorded deadline'}`, '')
    for (const student of students) {
      const submission = store.getSubmission(assignment.id, student.id, { includeDrafts: instructor })
      if (!submission) { index.push(`- ${student.displayName} (${student.id}) — **not submitted**`); continue }
      const root = `${assignment.id}/${student.id}`
      const row = { assignmentId: assignment.id, studentId: student.id, contentRef: submission.contentRef, submittedAt: submission.submittedAt,
        gradingStatus: submission.gradingStatus, sourceFiles: [], feedback: [], stickyRoots: [], recordings: [], issues: [], pdf: 'not included by this source/recording archive' }
      submissions.push(row)
      try {
        const received = store.submissionArtifact(submission.contentRef)
        const submittedFiles = received
          ? Object.entries(unzipSync(new Uint8Array(await submissionFiles.read(submission.contentRef, received.archiveFile)))).filter(([name]) => !name.endsWith('/'))
            .map(([path, bytes]) => ({ path, bytes }))
          : await sourceFiles(sourceDir(submission.contentRef))
        for (const file of submittedFiles) {
          files[`${root}/${file.path}`] = file.bytes
          row.sourceFiles.push(file.path)
        }
        if (!row.sourceFiles.length) row.issues.push('The submission is recorded, but its source directory is empty.')
      } catch (error) { row.issues.push(`Submitted source could not be read: ${error.message}`) }

      // An original may itself be called feedback.md (or use this directory).
      // Choose an unused auxiliary directory; never overwrite student bytes.
      let auxiliary = `${root}/_tlda-export`
      while (Object.keys(files).some(path => path === auxiliary || path.startsWith(auxiliary + '/'))) auxiliary += '_'
      row.feedbackDirectory = auxiliary
      if (submission.feedback.length) {
        const notes = submission.feedback.map(mark => `## ${mark.title}\n\n_${mark.visibility === 'returned' ? 'Returned to the student' : 'Draft, not yet returned'}_\n\n${mark.text}\n`)
        files[`${auxiliary}/feedback.md`] = strToU8(`# Feedback for ${student.displayName} — ${assignment.title}\n\n${notes.join('\n')}`)
        row.feedback = submission.feedback.map(({ id, title, text, visibility }) => ({ id, title, text, visibility }))
      }
      try { if (!submission.received) Object.assign(row, await resolveSubmissionBuild(submission.contentRef)) }
      catch (error) { row.issues.push(`Rendered-work state could not be read: ${error.message}`) }
      try { row.pages = await submittedPageIdentities({ store, principal, contentRef: submission.contentRef, projectDir, submissionFiles }) }
      catch (error) { row.pages = []; row.issues.push(`Rendered-page byte identities could not be established: ${error.message}`) }

      {
        try {
          // Marking is recorded on the solution page (the workspace handoff) or
          // on this student's own handed-in page (the classroom frontend). A
          // returned sticky names one of these two documents, and its
          // recordings are kept under that document.
          const docs = [assignment.solutionsDocKey, submission.contentRef].filter(Boolean)
          const indexes = await Promise.all(docs.map(recordingsFor))
          const data = { records: new Map(indexes.flatMap(index => [...index.records])), errors: indexes.flatMap(index => index.errors) }
          if (instructor) row.issues.push(...data.errors)
          else if (data.errors.length) row.issues.push('Some feedback metadata could not be read; completeness could not be established.')
          const roots = []
          // Discover roots from actual layers too. A root whose metadata file
          // vanished must be reported missing, not disappear from the inventory.
          const layerRooms = await listFeedbackRooms(student.id)
          const rooms = new Set([...layerRooms, ...[...data.records.values()].map(r => r.meta.room).filter(Boolean)])
          for (const room of rooms) {
            const owner = studentOverlayRoomOwner(room)
            if (!owner) continue
            if (!instructor && owner.studentId !== student.id) continue
            if (roomAccessFor({ roomId: room, principal, classroomStore: store }) === 'deny') continue
            // A room's records do not depend on the document: read each once per export.
            if (!roomRecords.has(room)) roomRecords.set(room, await readRoomRecords(room))
            for (const shape of roomRecords.get(room)) {
              // A received copy carries thread. A student's unsent/outgoing
              // reply is their own layer too, but is not returned marking.
              if (!instructor && !shape.meta?.thread) continue
              const identity = identityOf(shape)
              if (shape.type === 'av-sticky' && identity?.assignmentId === assignment.id && identity.studentId === student.id) {
                if (!docs.includes(shape.props?.doc)) row.issues.push(`Returned item ${shape.id} has no matching configured recording document and could not be exported.`)
                // Which side of the exchange the sticky sits on, from the room it was read in: this
                // student's own layer, or an active instructor of the course's. A room owned by
                // anyone else gets no side, and the client then claims no direction. Only this fact
                // leaves the room, never whose layer it was.
                else roots.push({ shape, room, side: owner.studentId === student.id ? 'student' : isCourseInstructor(owner.studentId) ? 'instructor' : undefined })
              }
            }
          }
          const copied = new Set()
          const copy = async (id, rootRoom, staged, visiting) => {
            if (!RECORDING_ID.test(String(id))) throw new Error('A feedback recording reference is invalid.')
            if (visiting.has(id)) throw new Error('A feedback recording refers back to itself and was not exported.')
            if (copied.has(id) || staged.ids.has(id)) return
            const held = data.records.get(id)
            if (!held) throw new Error(`Feedback recording ${id} is missing.`)
            const { meta, dir } = held
            // Return copies the entire nested/prelude graph into the recipient's
            // own room. The export follows that same boundary at EVERY edge.
            if (!meta.room || roomAccessFor({ roomId: meta.room, principal, classroomStore: store }) === 'deny'
              || (!instructor && meta.room !== rootRoom)) throw new Error('A feedback recording is outside the returned layer and was not exported.')
            visiting.add(id)
            if (meta.prelude) await copy(meta.prelude.recordingId, rootRoom, staged, visiting)
            for (const shape of recordedShapes(meta)) {
              if (shape.type === 'av-sticky') {
                if (!docs.includes(shape.props?.doc)) throw new Error('A nested feedback recording belongs to a different document and was not exported.')
                await copy(shape.props.recordingId, rootRoom, staged, visiting)
              }
              for (const ref of Object.values(shape.props || {}).filter(value => typeof value === 'string')) {
                for (const match of ref.matchAll(/\/docs\/([^/"'\s?#<>]+)/g)) {
                  const access = store.documentAccess(decodeURIComponent(match[1]), principal)
                  if (access.restricted && !access.allowed) throw new Error('A feedback snapshot references work this reader may not read and was not exported.')
                }
              }
            }
            staged.files[`${auxiliary}/recordings/${id}.json`] = strToU8(JSON.stringify(meta))
            try {
              staged.files[`${auxiliary}/recordings/${id}.audio`] = new Uint8Array(await readFile(join(dir, `${id}.audio`)))
            } catch (error) {
              if (meta.audioMime || error.code !== 'ENOENT') throw error
            }
            staged.ids.add(id)
            visiting.delete(id)
          }
          for (const rootShape of roots) {
            try {
              const staged = { files: {}, ids: new Set() }
              await copy(rootShape.shape.props.recordingId, rootShape.room, staged, new Set())
              Object.assign(files, staged.files)
              for (const id of staged.ids) { copied.add(id); row.recordings.push(id) }
              // Keep every root, even several for one exercise. Recording ids
              // name a graph, not the number of returned feedback items.
              const shapePath = `${auxiliary}/stickies/${encodeURIComponent(rootShape.shape.id)}.json`
              files[shapePath] = strToU8(JSON.stringify(rootShape.shape))
              row.stickyRoots.push({ shapePath, shapeId: rootShape.shape.id, recordingId: rootShape.shape.props.recordingId,
                documentKey: rootShape.shape.props.doc, problemId: identityOf(rootShape.shape).problemId, side: rootShape.side })
            } catch (error) { row.issues.push(error.message) }
          }
        } catch (error) { row.issues.push(`Feedback recordings could not be exported: ${error.message}`) }
      }
      if (submission.gradingStatus === 'returned' && !row.feedback.length && !row.recordings.length) {
        row.issues.push('This work is marked returned, but no readable returned feedback text or recordings were found.')
      }
      index.push(`- ${student.displayName} (${student.id}) — ${submission.gradingStatus}, submitted ${submission.submittedAt}; ${row.sourceFiles.length} source files, ${row.feedback.length} text feedback items, ${row.recordings.length} recording filesets.${row.issues.length ? ` **INCOMPLETE: ${row.issues.join(' ')}**` : ''}`)
    }
    index.push('')
  }
  const manifest = { courseId: course.id, exportedAt, scope: instructor ? 'instructor (includes draft feedback)' : 'own work and returned feedback', submissions }
  files['export.json'] = strToU8(JSON.stringify(manifest, null, 2))
  files['README.md'] = strToU8(index.join('\n'))
  return { files, manifest }
}
