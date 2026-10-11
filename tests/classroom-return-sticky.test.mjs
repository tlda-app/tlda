import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ClassroomStore } from '../server/lib/classroom-store.mjs'
import { closeProjectStore, initProjectStore, projectDir } from '../server/lib/project-store.mjs'
import { createClassroomRouter } from '../server/routes/classroom.mjs'
import { studentOverlayRoomId } from '../shared/classroom-rooms.mjs'

// Returning a marking sticky copies it, and its recording, to the student whose
// answer it marks: the shape into their own layer on the chapter, the recording
// as a new one tagged with that answer so they may play it. The marker's stays
// where it was.
//
// The room write is the real one's contract: it answers with the ids it reads
// back, not the ids it was asked for, so a write that did not land is a failed
// return rather than a returned submission with nothing in it.

const SOLUTIONS = 'hw1-solutions'
const BOOK_ROOM = 'doc-hw1-solutions'

function stickyRecord(recordingId, doc = SOLUTIONS) {
  return {
    id: 'shape:mine-sticky',
    typeName: 'shape',
    type: 'av-sticky',
    x: 105,
    y: 11160,
    rotation: 0,
    isLocked: false,
    opacity: 1,
    parentId: 'page:page',
    index: 'a1',
    props: { w: 1654, h: 1286, doc, recordingId, originX: 105, originY: 11160 },
    meta: { marks: { assignmentId: 'hw1', studentId: 'qtm285:ada', problemId: 'ans-exr-1', studentName: 'Ada', bookRoomId: BOOK_ROOM } },
  }
}

async function harness({ landing = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-return-sticky-'))
  const store = new ClassroomStore(path.join(dir, 'classroom.db'))
  await initProjectStore(path.join(dir, 'projects'))
  store.upsertCourse({ id: 'qtm285', title: 'QTM 285', preferredName: 'Instructor' })
  store.registerInstructor({ courseId: 'qtm285', displayName: 'Instructor', universityLogin: 'prof', token: 'prof-secret' })
  store.upsertStudent({ id: 'qtm285:ada', courseId: 'qtm285', displayName: 'Ada', enrollmentToken: 'ada-secret' })
  store.upsertAssignment({ id: 'hw1', courseId: 'qtm285', title: 'Homework 1', dueAt: '2026-09-01T20:00:00Z', solutionsDocKey: SOLUTIONS })
  store.submit({ assignmentId: 'hw1', studentId: 'qtm285:ada', contentRef: 'submission-hw1-ada' })

  const recordings = path.join(projectDir(SOLUTIONS), 'recordings')
  fs.mkdirSync(recordings, { recursive: true })
  fs.writeFileSync(path.join(recordings, 'rec-sticky.json'), JSON.stringify({ id: 'rec-sticky', doc: SOLUTIONS, duration_ms: 5000, events: [], author: { role: 'instructor' } }))
  fs.writeFileSync(path.join(recordings, 'rec-sticky.audio'), 'opus bytes')

  const rooms = new Map()
  const app = express()
  app.use(express.json({ limit: '5mb' }))
  app.use('/api/classroom', createClassroomRouter({
    store,
    resolvePrincipal(req) {
      if (req.headers['x-test-role'] === 'instructor') {
        const instructor = store.instructorForToken('prof-secret')
        return { role: 'instructor', instructorId: instructor.id, courseId: instructor.courseId }
      }
      if (req.headers['x-test-role'] === 'ada') return { role: 'student', studentId: 'qtm285:ada', courseId: 'qtm285' }
      return null
    },
    putRoomRecords: async (roomId, records) => {
      const room = rooms.get(roomId) ?? new Map()
      rooms.set(roomId, room)
      if (landing) for (const record of records) room.set(record.id, record)
      return records.map(record => record.id).filter(id => room.has(id))
    },
  }))
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
  })
  const returnSticky = (role, body) => fetch(`http://127.0.0.1:${server.address().port}/api/classroom/assignments/hw1/submissions/qtm285%3Aada/return-sticky`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-role': role },
    body: JSON.stringify(body),
  })
  const status = () => store.getSubmission('hw1', 'qtm285:ada', { includeDrafts: true }).gradingStatus
  const close = async () => {
    await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    store.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
  return { recordings, rooms, returnSticky, status, close }
}

test('a returned sticky lands in the student\'s own layer with a recording they may play', async () => {
  const h = await harness()
  try {
    const response = await h.returnSticky('instructor', { problemId: 'ans-exr-1', bookRoomId: BOOK_ROOM, sticky: stickyRecord('rec-sticky') })
    const body = await response.json()
    assert.equal(response.status, 200, JSON.stringify(body))
    assert.equal(h.status(), 'returned')

    const { roomId, shapeId, recordingId } = body.returnedSticky
    assert.equal(roomId, studentOverlayRoomId(BOOK_ROOM, 'qtm285:ada'), 'the copy went to the student\'s own layer on that chapter')
    const copy = h.rooms.get(roomId).get(shapeId)
    assert.equal(copy.type, 'av-sticky')
    assert.deepEqual([copy.x, copy.y], [105, 11160], 'the copy sits where the marker\'s does')
    assert.equal(copy.props.recordingId, recordingId)
    assert.equal(copy.meta.marks, undefined, 'the copy carries no Return of its own')

    assert.notEqual(recordingId, 'rec-sticky', 'the recording is a copy, not the original')
    const copied = JSON.parse(fs.readFileSync(path.join(h.recordings, `${recordingId}.json`), 'utf8'))
    assert.deepEqual(copied.answer, { submissionRoomId: 'doc-submission-hw1-ada', problemId: 'ans-exr-1' },
      'the copy is tagged with the answer, which is what lets its student play it')
    assert.equal(fs.readFileSync(path.join(h.recordings, `${recordingId}.audio`), 'utf8'), 'opus bytes')
    const original = JSON.parse(fs.readFileSync(path.join(h.recordings, 'rec-sticky.json'), 'utf8'))
    assert.equal(original.answer, undefined, 'the marker\'s recording is unchanged')
  } finally {
    await h.close()
  }
})

test('a write that does not read back is a failed return, and the submission stays unreturned', async () => {
  const h = await harness({ landing: false })
  try {
    const response = await h.returnSticky('instructor', { problemId: 'ans-exr-1', bookRoomId: BOOK_ROOM, sticky: stickyRecord('rec-sticky') })
    assert.equal(response.status, 500)
    assert.match((await response.json()).error, /not there on reading it back/)
    assert.notEqual(h.status(), 'returned')
  } finally {
    await h.close()
  }
})

test('a sticky recorded under another chapter is refused, and nothing is copied', async () => {
  const h = await harness()
  try {
    const before = fs.readdirSync(h.recordings).length
    const response = await h.returnSticky('instructor', { problemId: 'ans-exr-1', bookRoomId: BOOK_ROOM, sticky: stickyRecord('rec-sticky', 'other-chapter') })
    assert.equal(response.status, 409)
    assert.equal(fs.readdirSync(h.recordings).length, before)
    assert.notEqual(h.status(), 'returned')
  } finally {
    await h.close()
  }
})

test('a student cannot return a sticky', async () => {
  const h = await harness()
  try {
    const response = await h.returnSticky('ada', { problemId: 'ans-exr-1', bookRoomId: BOOK_ROOM, sticky: stickyRecord('rec-sticky') })
    assert.equal(response.status, 403)
    assert.equal(h.rooms.size, 0)
  } finally {
    await h.close()
  }
})

// The copy is for its student: the answer it carries is what the recording
// routes decide on. Through the real projects router, with the identities the
// unified server resolves. Gating is off here, as on a dev box, so a recording
// WITHOUT an answer would be open to every caller — another student reaching
// the copy is the failure this would show if the copy were not tagged.
test('the returned recording plays for its student and not for another', async () => {
  const { createServer } = await import('node:http')
  const { default: projectRoutes } = await import('../server/routes/projects.mjs')
  const { classroomPrincipal } = await import('../server/routes/classroom.mjs')
  const { createProject } = await import('../server/lib/project-store.mjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-return-sticky-play-'))
  const store = new ClassroomStore(path.join(dir, 'classroom.db'))
  await initProjectStore(path.join(dir, 'projects'))
  store.upsertCourse({ id: 'qtm285', title: 'QTM 285', preferredName: 'Instructor' })
  store.registerInstructor({ courseId: 'qtm285', displayName: 'Instructor', universityLogin: 'prof', token: 'prof-secret' })
  store.upsertStudent({ id: 'qtm285:ada', courseId: 'qtm285', displayName: 'Ada', enrollmentToken: 'ada-secret' })
  store.upsertStudent({ id: 'qtm285:bo', courseId: 'qtm285', displayName: 'Bo', enrollmentToken: 'bo-secret' })
  store.upsertAssignment({ id: 'hw1', courseId: 'qtm285', title: 'Homework 1', dueAt: '2026-09-01T20:00:00Z', solutionsDocKey: SOLUTIONS })
  store.submit({ assignmentId: 'hw1', studentId: 'qtm285:ada', contentRef: 'submission-hw1-ada' })
  createProject({ name: SOLUTIONS, title: 'Solutions', format: 'svg' })
  const recordings = path.join(projectDir(SOLUTIONS), 'recordings')
  fs.mkdirSync(recordings, { recursive: true })
  fs.writeFileSync(path.join(recordings, 'rec-sticky.json'), JSON.stringify({ id: 'rec-sticky', doc: SOLUTIONS, duration_ms: 5000, events: [] }))
  fs.writeFileSync(path.join(recordings, 'rec-sticky.audio'), 'opus bytes')

  const app = express()
  app.use(express.json({ limit: '5mb' }))
  app.locals.classroomStore = store
  app.locals.resolveClassroomPrincipal = (req, classroomStore) => classroomPrincipal(req, classroomStore)
  app.use('/api/projects', projectRoutes)
  app.use('/api/classroom', createClassroomRouter({
    store,
    putRoomRecords: async (_roomId, records) => records.map(record => record.id),
  }))
  const server = createServer(app)
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}`
    const as = token => ({ 'x-tlda-student-token': token })
    const returned = await fetch(`${base}/api/classroom/assignments/hw1/submissions/qtm285%3Aada/return-sticky`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...as('prof-secret') },
      body: JSON.stringify({ problemId: 'ans-exr-1', bookRoomId: BOOK_ROOM, sticky: stickyRecord('rec-sticky') }),
    })
    const body = await returned.json()
    assert.equal(returned.status, 200, JSON.stringify(body))
    const copy = body.returnedSticky.recordingId
    const play = (token, suffix = '') => fetch(`${base}/api/projects/${SOLUTIONS}/recording-draft/${copy}${suffix}`, { headers: as(token) })

    assert.equal((await play('ada-secret')).status, 200, 'its student reads the copy')
    assert.equal((await play('ada-secret', '/audio')).status, 200, 'and plays its audio')
    assert.equal((await play('bo-secret')).status, 403, 'another student is refused the copy')
    assert.equal((await play('bo-secret', '/audio')).status, 403, 'and its audio')
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    store.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
