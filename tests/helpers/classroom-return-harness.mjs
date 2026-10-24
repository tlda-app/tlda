import express from 'express'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ClassroomStore } from '../../server/lib/classroom-store.mjs'
import { closeProjectStore, initProjectStore, projectDir } from '../../server/lib/project-store.mjs'
import { createClassroomRouter } from '../../server/routes/classroom.mjs'
export const SOLUTIONS = 'hw1-solutions'
export const BOOK_ROOM = 'doc-hw1-solutions'
const TRANSCRIPT = { source: 'deepgram', status: 'captured', segments: [{ startMs: 100, endMs: 800, text: 'Synthetic feedback.' }] }

export async function harness({ landing = true, students = ['ada'], problems = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-return-sticky-'))
  const store = new ClassroomStore(path.join(dir, 'classroom.db'))
  await initProjectStore(path.join(dir, 'projects'))
  store.upsertCourse({ id: 'qtm285', title: 'QTM 285', preferredName: 'Instructor' })
  store.registerInstructor({ courseId: 'qtm285', displayName: 'Instructor', universityLogin: 'prof', token: 'prof-secret' })
  store.upsertAssignment({ id: 'hw1', courseId: 'qtm285', title: 'Homework 1', dueAt: '2026-09-01T20:00:00Z', solutionsDocKey: SOLUTIONS })
  for (const student of students) {
    store.upsertStudent({ id: `qtm285:${student}`, courseId: 'qtm285', displayName: student, enrollmentToken: `${student}-secret` })
    store.submit({ assignmentId: 'hw1', studentId: `qtm285:${student}`, contentRef: `submission-hw1-${student}` })
    const source = path.join(projectDir(`submission-hw1-${student}`), 'source')
    fs.mkdirSync(source, { recursive: true })
    fs.writeFileSync(path.join(source, 'main.md'), `# Synthetic answer\n\n${student}'s answer.\n${problems.map(problem => `\n## ${problem}\n${student}'s complete synthetic answer to ${problem}.\n`).join('')}`)
  }

  const recordings = path.join(projectDir(SOLUTIONS), 'recordings')
  fs.mkdirSync(recordings, { recursive: true })
  fs.writeFileSync(path.join(recordings, 'rec-sticky.json'), JSON.stringify({ id: 'rec-sticky', doc: SOLUTIONS, duration_ms: 5000, events: [], transcript: TRANSCRIPT, author: { role: 'instructor' } }))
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
      if (students.includes(req.headers['x-test-role'])) return { role: 'student', studentId: `qtm285:${req.headers['x-test-role']}`, courseId: 'qtm285' }
      return null
    },
    putRoomRecords: async (roomId, records) => {
      const room = rooms.get(roomId) ?? new Map()
      rooms.set(roomId, room)
      if (landing) for (const record of records) room.set(record.id, record)
      return records.map(record => record.id).filter(id => room.has(id))
    },
    readRoomRecords: async roomId => [...(rooms.get(roomId)?.values() || [])],
    listFeedbackRooms: async () => [...rooms.keys()],
  }))
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
  })
  const returnSticky = (role, body) => fetch(`http://127.0.0.1:${server.address().port}/api/classroom/assignments/hw1/submissions/qtm285%3Aada/return-sticky`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-role': role },
    body: JSON.stringify(body),
  })
  const status = (student = 'ada') => store.getSubmission('hw1', `qtm285:${student}`, { includeDrafts: true }).gradingStatus
  const request = (route, role, body) => fetch(`http://127.0.0.1:${server.address().port}/api/classroom${route}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', 'x-test-role': role },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const instructorId = store.instructorForToken('prof-secret').id
  const replySticky = body => fetch(`http://127.0.0.1:${server.address().port}/api/classroom/assignments/hw1/submissions/qtm285%3Aada/reply-sticky`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-test-role': 'ada' }, body: JSON.stringify({ ...body, instructorId }),
  })
  const close = async () => {
    await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    store.db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
  return { instructorId, recordings, rooms, returnSticky, replySticky, status, request, close }
}

