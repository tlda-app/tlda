// One student's work for one assignment, read by the instructor.
//
// The gradebook builds a marked PDF from the same archive a student's own
// download builds it from. These tests pin the three things that decide
// whether that is safe and whether it is the same document: who may ask, that
// the answer is exactly one student's, and that what comes back agrees with the
// student's own export on everything the PDF is built from.
//
// Every refusal below is paired with the instructor succeeding on the same URL
// in the same fixture, so a route that refuses everybody cannot pass.

import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strFromU8, unzipSync } from 'fflate'
import { ClassroomStore } from '../lib/classroom-store.mjs'
import { setProjectPathOverride } from '../lib/project-store.mjs'
import { createClassroomRouter } from './classroom.mjs'

const COURSE = 'qtm285'
const ASSIGNMENT = 'hw1'
const SOLUTIONS = 'sol-doc'
const ADA = `${COURSE}:ada`
const BIKO = `${COURSE}:biko`
const ROOM = `doc-book::student::${ADA}`
// The instructor's own layer over the same book: a student-overlay room whose owner is the marker.
const PROF = `${COURSE}:prof`
const PROF_ROOM = `doc-book::student::${PROF}`
// A room owned by someone who is neither this student nor an instructor of the course.
const STRANGER_ROOM = `doc-book::student::${COURSE}:cy`
const REF = student => `submission-${ASSIGNMENT}-${student}`

const principals = {
  prof: { role: 'instructor', instructorId: `${COURSE}:prof`, courseId: COURSE },
  otherProf: { role: 'instructor', instructorId: 'other285:prof', courseId: 'other285' },
  ada: { role: 'student', studentId: ADA, courseId: COURSE, layerScope: 'student' },
  biko: { role: 'student', studentId: BIKO, courseId: COURSE, layerScope: 'student' },
}

function writeProject(root, name, files) {
  const dir = join(root, name)
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  setProjectPathOverride(name, dir)
  return dir
}

const sticky = (id, recordingId, meta) => ({
  id, typeName: 'shape', type: 'av-sticky', parentId: 'page:page', index: 'a1', x: 10, y: 20, rotation: 0, isLocked: false, opacity: 1,
  props: { doc: SOLUTIONS, recordingId, w: 300, h: 240 }, meta,
})
const identity = { assignmentId: ASSIGNMENT, studentId: ADA, problemId: 'p1' }

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'tlda-instructor-student-export-'))
  const store = new ClassroomStore(join(root, 'classroom.db'))
  store.upsertCourse({ id: COURSE, title: 'QTM 285', preferredName: 'Prof' })
  store.upsertCourse({ id: 'other285', title: 'Other', preferredName: 'Other' })
  store.registerStudent({ courseId: COURSE, preferredName: 'Ada', universityLogin: 'ada', enrollmentToken: 'tok-ada' })
  store.registerStudent({ courseId: COURSE, preferredName: 'Biko', universityLogin: 'biko', enrollmentToken: 'tok-biko' })
  store.registerStudent({ courseId: COURSE, preferredName: 'Cy', universityLogin: 'cy', enrollmentToken: 'tok-cy' })
  store.registerStudent({ courseId: 'other285', preferredName: 'Zed', universityLogin: 'zed', enrollmentToken: 'tok-zed' })
  store.registerInstructor({ courseId: COURSE, displayName: 'Prof', universityLogin: 'prof', token: 'tok-prof' })
  store.registerInstructor({ courseId: 'other285', displayName: 'Other Prof', universityLogin: 'prof', token: 'tok-other' })
  store.upsertAssignment({ id: ASSIGNMENT, courseId: COURSE, title: 'Homework 1', dueAt: '2026-09-01T00:00:00.000Z', solutionsDocKey: SOLUTIONS })
  for (const student of [ADA, BIKO]) {
    store.submit({ assignmentId: ASSIGNMENT, studentId: student, contentRef: REF(student) })
    const who = student.split(':')[1]
    writeProject(root, REF(student), {
      'source/main.qmd': `${who} source\n`,
      'output/page-info.json': JSON.stringify([{ file: 'index.html', width: 800, height: 900, title: 'Homework 1' }]),
      'output/index.html': `<html><body>${who} answer</body></html>`,
    })
  }
  // Ada's feedback: one note already returned, one marked since and not returned.
  store.addFeedback({ assignmentId: ASSIGNMENT, studentId: ADA, title: 'Returned note', text: 'Well done on part (a).' })
  store.returnFeedback(ASSIGNMENT, ADA)
  store.addFeedback({ assignmentId: ASSIGNMENT, studentId: ADA, title: 'Draft note', text: 'Still marking part (b).' })
  // Her feedback layer: a returned sticky (a received copy carries `thread`) and
  // a draft sticky (still only `marks`), each with its own recording.
  const recording = (id, text, room) => JSON.stringify({ id, room, title: text, duration_ms: 100, events: [] })
  writeProject(root, SOLUTIONS, {
    'recordings/rec-returned.json': recording('rec-returned', 'returned', ROOM),
    'recordings/rec-draft.json': recording('rec-draft', 'draft', PROF_ROOM),
    'recordings/rec-reply-unsent.json': recording('rec-reply-unsent', 'unsent reply', ROOM),
    'recordings/rec-reply-sent.json': recording('rec-reply-sent', 'delivered reply', PROF_ROOM),
    'recordings/rec-stranger.json': recording('rec-stranger', 'stranger', STRANGER_ROOM),
  })
  // Each sticky sits in the layer it really lives in: the returned copy and an unsent reply in
  // the student's, the working draft and a delivered reply in the instructor's.
  const shapesByRoom = {
    [ROOM]: [sticky('shape:returned', 'rec-returned', { thread: identity }), sticky('shape:reply-unsent', 'rec-reply-unsent', { sendTo: identity })],
    [PROF_ROOM]: [sticky('shape:draft', 'rec-draft', { marks: identity }), sticky('shape:reply-sent', 'rec-reply-sent', { thread: identity })],
    [STRANGER_ROOM]: [sticky('shape:stranger', 'rec-stranger', { marks: identity })],
  }
  return { root, store, shapesByRoom, close() { for (const name of [REF(ADA), REF(BIKO), SOLUTIONS]) setProjectPathOverride(name); store.db.close(); rmSync(root, { recursive: true, force: true }) } }
}

async function call(world, path, who) {
  const app = express()
  app.use('/api/classroom', createClassroomRouter({
    store: world.store,
    resolvePrincipal: req => principals[req.headers['x-test-principal']] || null,
    listFeedbackRooms: async studentId => (studentId === ADA ? [ROOM, PROF_ROOM, STRANGER_ROOM] : []),
    readRoomRecords: async room => world.shapesByRoom[room] || [],
    resolveSubmissionBuild: async () => ({ buildStatus: 'success', buildAt: null }),
  }))
  const server = createServer(app)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/classroom${path}`, { headers: who ? { 'x-test-principal': who } : {} })
    const type = response.headers.get('content-type') || ''
    if (type.includes('application/zip')) {
      const files = unzipSync(new Uint8Array(await response.arrayBuffer()))
      return { status: response.status, files, manifest: JSON.parse(strFromU8(files['export.json'])) }
    }
    return { status: response.status, body: await response.json().catch(() => ({})) }
  } finally { await new Promise(resolve => server.close(resolve)) }
}

const instructorPath = (student = ADA, assignment = ASSIGNMENT) => `/assignments/${assignment}/students/${encodeURIComponent(student)}/export`
const ownPath = `/assignments/${ASSIGNMENT}/mine/export`

test('only an instructor of the assignment\'s course is answered, and a student never is', async () => {
  const world = fixture()
  try {
    assert.equal((await call(world, instructorPath(), null)).status, 401, 'no identity at all')
    assert.equal((await call(world, instructorPath(), 'ada')).status, 403, 'the student asking for their own work here')
    assert.equal((await call(world, instructorPath(), 'biko')).status, 403, 'a classmate asking for her work')
    assert.equal((await call(world, instructorPath(), 'otherProf')).status, 403, 'an instructor of another course')
    // The paired control: the same URL, the same fixture, the right instructor.
    const allowed = await call(world, instructorPath(), 'prof')
    assert.equal(allowed.status, 200)
    assert.equal(allowed.manifest.submissions.length, 1)
  } finally { world.close() }
})

test('an unknown assignment, a student outside the course, or a student with no submission is a 404', async () => {
  const world = fixture()
  try {
    assert.equal((await call(world, instructorPath(ADA, 'no-such-assignment'), 'prof')).status, 404)
    assert.equal((await call(world, instructorPath('other285:zed'), 'prof')).status, 404, 'a student of another course')
    assert.equal((await call(world, instructorPath('nobody:at-all'), 'prof')).status, 404, 'a student that does not exist')
    assert.equal((await call(world, instructorPath(`${COURSE}:cy`), 'prof')).status, 404, 'enrolled but nothing handed in')
  } finally { world.close() }
})

test('the instructor gets exactly the named student, and nothing of anyone else', async () => {
  const world = fixture()
  try {
    const ada = await call(world, instructorPath(ADA), 'prof')
    assert.deepEqual(ada.manifest.submissions.map(row => row.studentId), [ADA])
    assert.equal(ada.manifest.scope, 'instructor (includes draft feedback)')
    const paths = Object.keys(ada.files)
    assert.ok(paths.some(path => path === `${ASSIGNMENT}/${ADA}/main.qmd`), 'her source is there')
    assert.ok(paths.every(path => !path.includes('biko')), `no path names her classmate: ${paths.join(', ')}`)
    assert.ok(Object.values(ada.files).every(bytes => !strFromU8(bytes).includes('biko source')), 'no byte of her classmate\'s work')
    // And the other student's own request returns the other student: the route
    // follows the id it is given, it does not return "the first row".
    const biko = await call(world, instructorPath(BIKO), 'prof')
    assert.deepEqual(biko.manifest.submissions.map(row => row.studentId), [BIKO])
    assert.ok(Object.keys(biko.files).every(path => !path.includes('ada')))
  } finally { world.close() }
})

test('the instructor archive carries the draft mark and note the student\'s own archive does not', async () => {
  const world = fixture()
  try {
    const instructorRow = (await call(world, instructorPath(), 'prof')).manifest.submissions[0]
    const ownRow = (await call(world, ownPath, 'ada')).manifest.submissions[0]
    assert.deepEqual(instructorRow.feedback.map(note => `${note.title}:${note.visibility}`).sort(), ['Draft note:instructor-draft', 'Returned note:returned'])
    assert.deepEqual(ownRow.feedback.map(note => `${note.title}:${note.visibility}`), ['Returned note:returned'])
    assert.deepEqual(instructorRow.stickyRoots.map(root => root.shapeId).sort(), ['shape:draft', 'shape:reply-sent', 'shape:reply-unsent', 'shape:returned', 'shape:stranger'])
    assert.deepEqual(ownRow.stickyRoots.map(root => root.shapeId), ['shape:returned'])
  } finally { world.close() }
})

test('each sticky says which layer it was read from, and nothing else about whose layer it was', async () => {
  const world = fixture()
  try {
    const sides = row => Object.fromEntries(row.stickyRoots.map(root => [root.shapeId, root.side]))
    const instructorRow = (await call(world, instructorPath(), 'prof')).manifest.submissions[0]
    assert.deepEqual(sides(instructorRow), { 'shape:returned': 'student', 'shape:reply-unsent': 'student', 'shape:draft': 'instructor', 'shape:reply-sent': 'instructor', 'shape:stranger': undefined })
    // A room owned by someone who is neither the student nor an instructor of the course carries no side at all.
    assert.ok(!('side' in instructorRow.stickyRoots.find(root => root.shapeId === 'shape:stranger')), 'no side key for a stranger\'s room')
    assert.ok(instructorRow.stickyRoots.filter(root => root.shapeId !== 'shape:stranger').every(root => Object.keys(root).sort().join() === 'documentKey,problemId,recordingId,shapeId,shapePath,side'), 'the side is the only field added')
    const ownRow = (await call(world, ownPath, 'ada')).manifest.submissions[0]
    assert.deepEqual(sides(ownRow), { 'shape:returned': 'student' })
  } finally { world.close() }
})

test('what the PDF is built from is the same as in the student\'s own export', async () => {
  const world = fixture()
  try {
    const instructor = await call(world, instructorPath(), 'prof')
    const own = await call(world, ownPath, 'ada')
    const a = instructor.manifest.submissions[0], b = own.manifest.submissions[0]
    for (const key of ['assignmentId', 'studentId', 'contentRef', 'pages', 'feedbackDirectory', 'sourceFiles', 'buildStatus']) {
      assert.deepEqual(a[key], b[key], `${key} agrees`)
    }
    assert.deepEqual(a.issues, [], 'the instructor row is complete')
    assert.deepEqual(b.issues, [], 'the student row is complete')
    assert.ok(a.pages.length > 0 && /^[0-9a-f]{64}$/.test(a.pages[0].pageSha256), 'the pages are pinned by byte identity')
    // The returned item, as the student's PDF would draw it, is identical.
    const returned = root => root.stickyRoots.find(item => item.shapeId === 'shape:returned')
    assert.deepEqual(returned(a), returned(b))
    const dir = a.feedbackDirectory
    for (const path of [`${dir}/stickies/${encodeURIComponent('shape:returned')}.json`, `${dir}/recordings/rec-returned.json`, `${ASSIGNMENT}/${ADA}/main.qmd`]) {
      assert.ok(instructor.files[path] && own.files[path], `${path} is in both`)
      assert.deepEqual(Buffer.from(instructor.files[path]), Buffer.from(own.files[path]), `${path} is byte-identical`)
    }
    // The extra material is only the draft: recordings and stickies that exist
    // in one archive and not the other are exactly the draft's.
    const only = (x, y) => Object.keys(x.files).filter(path => !(path in y.files)).sort()
    assert.deepEqual(only(own, instructor), [], 'the student\'s archive holds nothing the instructor\'s lacks')
    assert.deepEqual(only(instructor, own).filter(path => !path.endsWith('feedback.md')), [
      `${dir}/recordings/rec-draft.json`, `${dir}/stickies/${encodeURIComponent('shape:draft')}.json`,
      `${dir}/recordings/rec-reply-sent.json`, `${dir}/stickies/${encodeURIComponent('shape:reply-sent')}.json`,
      `${dir}/recordings/rec-reply-unsent.json`, `${dir}/stickies/${encodeURIComponent('shape:reply-unsent')}.json`,
      `${dir}/recordings/rec-stranger.json`, `${dir}/stickies/${encodeURIComponent('shape:stranger')}.json`,
    ].sort())
  } finally { world.close() }
})
