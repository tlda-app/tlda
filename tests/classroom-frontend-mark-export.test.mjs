// A mark made in the classroom frontend is recorded on the student's own
// handed-in page, so the copy Return writes into her layer names her
// submission document, not the solution page. Both marked PDFs are built from
// an export archive: hers from her own, the gradebook's from the instructor's
// per-student one. Each archive must carry that returned copy as a root on her
// submission document, with its recording. (The PDF loaders,
// src/classroom/ownAssignmentPdf.ts, take each root's documentKey from the
// archive and check only that it matches the shape.) A sticky naming another
// student's submission is still refused.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'
import { strFromU8, unzipSync } from 'fflate'

const { ClassroomStore } = await import('../server/lib/classroom-store.mjs')
const { setProjectPathOverride } = await import('../server/lib/project-store.mjs')
const { createClassroomRouter } = await import('../server/routes/classroom.mjs')

const COURSE = 'qtm285', ASSIGNMENT = 'hw1', SOLUTIONS = 'sol-doc'
const ADA = `${COURSE}:ada`, BIKO = `${COURSE}:biko`
const REF = (student) => `submission-${ASSIGNMENT}-${student}`
const ROOM = `doc-${REF(ADA)}::student::${ADA}`
const principals = {
  prof: { role: 'instructor', instructorId: `${COURSE}:prof`, courseId: COURSE },
  ada: { role: 'student', studentId: ADA, courseId: COURSE, layerScope: 'student' },
}
const identity = { assignmentId: ASSIGNMENT, studentId: ADA, problemId: 'ans-p1' }
const sticky = (id, doc, recordingId) => ({
  id, typeName: 'shape', type: 'av-sticky', parentId: 'page:page', index: 'a1', x: 10, y: 20, rotation: 0, isLocked: false, opacity: 1,
  props: { doc, recordingId, w: 300, h: 240 }, meta: { thread: identity },
})

const root = mkdtempSync(join(tmpdir(), 'tlda-frontend-mark-export-'))
const project = (name, files) => {
  const dir = join(root, name)
  for (const [path, content] of Object.entries(files)) { mkdirSync(join(dir, path, '..'), { recursive: true }); writeFileSync(join(dir, path), content) }
  setProjectPathOverride(name, dir)
}
const store = new ClassroomStore(join(root, 'classroom.db'))
store.upsertCourse({ id: COURSE, title: 'QTM 285', preferredName: 'Prof' })
store.registerStudent({ courseId: COURSE, preferredName: 'Ada', universityLogin: 'ada', enrollmentToken: 'tok-ada' })
store.registerStudent({ courseId: COURSE, preferredName: 'Biko', universityLogin: 'biko', enrollmentToken: 'tok-biko' })
store.registerInstructor({ courseId: COURSE, displayName: 'Prof', universityLogin: 'prof', token: 'tok-prof' })
store.upsertAssignment({ id: ASSIGNMENT, courseId: COURSE, title: 'Homework 1', dueAt: '2026-09-01T00:00:00.000Z', solutionsDocKey: SOLUTIONS })
const recording = (id) => JSON.stringify({ id, room: ROOM, title: id, duration_ms: 100, events: [] })
for (const student of [ADA, BIKO]) {
  store.submit({ assignmentId: ASSIGNMENT, studentId: student, contentRef: REF(student) })
  project(REF(student), {
    'source/main.qmd': 'source\n',
    'output/page-info.json': JSON.stringify([{ file: 'index.html', width: 800, height: 900, title: 'Homework 1' }]),
    'output/index.html': '<html><body>answer</body></html>',
    // The classroom frontend records on the submission document itself.
    ...(student === ADA ? { 'recordings/rec-frontend.json': recording('rec-frontend') } : { 'recordings/rec-foreign.json': recording('rec-foreign') }),
  })
}
project(SOLUTIONS, { 'recordings/.keep': '' })
store.returnFeedback(ASSIGNMENT, ADA)

let shapes = [sticky('shape:sent-frontend', REF(ADA), 'rec-frontend')]
async function exportFor(path, who) {
  const app = express()
  app.use('/api/classroom', createClassroomRouter({
    store,
    resolvePrincipal: (req) => principals[req.headers['x-test-principal']] || null,
    listFeedbackRooms: async (studentId) => (studentId === ADA ? [ROOM] : []),
    readRoomRecords: async (room) => (room === ROOM ? shapes : []),
    resolveSubmissionBuild: async () => ({ buildStatus: 'success', buildAt: null }),
  }))
  const server = createServer(app)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const port = (server.address()).port
    const response = await fetch(`http://127.0.0.1:${port}/api/classroom${path}`, { headers: { 'x-test-principal': who } })
    assert.equal(response.status, 200)
    return new Uint8Array(await response.arrayBuffer())
  } finally { await new Promise(resolve => server.close(resolve)) }
}
const own = `/assignments/${ASSIGNMENT}/mine/export`
const instructor = `/assignments/${ASSIGNMENT}/students/${encodeURIComponent(ADA)}/export`
const row = (bytes) => JSON.parse(strFromU8(unzipSync(bytes)['export.json'])).submissions[0]

try {
  const ownBytes = await exportFor(own, 'ada'), instructorBytes = await exportFor(instructor, 'prof')
  for (const [label, bytes] of [['her own archive', ownBytes], ['the instructor archive', instructorBytes]]) {
    const exported = row(bytes)
    assert.deepEqual(exported.issues, [], `${label}: no issue`)
    assert.deepEqual(exported.stickyRoots.map((item) => [item.shapeId, item.documentKey]), [['shape:sent-frontend', REF(ADA)]], `${label}: the frontend mark is a root on her submission document`)
    assert.deepEqual(exported.recordings, ['rec-frontend'], `${label}: its recording travels`)
  }
  for (const bytes of [ownBytes, instructorBytes]) {
    const files = unzipSync(bytes), exported = row(bytes)
    const shape = JSON.parse(strFromU8(files[exported.stickyRoots[0].shapePath]))
    assert.equal(shape.props.doc, exported.stickyRoots[0].documentKey, 'the archived shape names the same document as its root, which the PDF loader checks')
    assert.ok(files[`${exported.feedbackDirectory}/recordings/rec-frontend.json`], 'the recording the PDF loader reads is in the archive')
  }

  // Control: a returned copy naming another student's submission is not hers to export.
  shapes = [sticky('shape:sent-foreign', REF(BIKO), 'rec-foreign')]
  const refused = row(await exportFor(own, 'ada'))
  assert.equal(refused.stickyRoots.length, 0, 'a mark on another student\'s submission is not a root')
  assert.match(refused.issues.join(' '), /Returned item shape:sent-foreign has no matching configured recording document/)
  console.log('classroom-frontend-mark-export: both archives carry the frontend mark; a foreign one is refused')
} finally {
  for (const name of [REF(ADA), REF(BIKO), SOLUTIONS]) setProjectPathOverride(name)
  store.db.close(); rmSync(root, { recursive: true, force: true })
}
