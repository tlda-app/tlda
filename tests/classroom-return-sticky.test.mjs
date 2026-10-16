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
const TRANSCRIPT = { source: 'deepgram', status: 'captured', segments: [{ startMs: 100, endMs: 800, text: 'Synthetic feedback.' }] }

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
    meta: { anchor: { exerciseId: 'exr-1', dy: -16, dx: -16 }, marks: { assignmentId: 'hw1', studentId: 'qtm285:ada', problemId: 'ans-exr-1', studentName: 'Ada', bookRoomId: BOOK_ROOM } },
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
  return { recordings, rooms, returnSticky, replySticky, status, close }
}

test('a student reply retains transcript and media through classroom delivery', async () => {
  const h = await harness()
  try {
    const response = await h.replySticky({ problemId: 'ans-exr-1', bookRoomId: BOOK_ROOM, sticky: stickyRecord('rec-sticky') })
    const body = await response.json()
    assert.equal(response.status, 200, JSON.stringify(body))
    const { recordingId, roomId, shapeId } = body.sentSticky
    assert.equal(h.rooms.get(roomId).get(shapeId).props.recordingId, recordingId)
    assert.deepEqual(h.rooms.get(roomId).get(shapeId).meta.anchor, { exerciseId: 'exr-1', dy: -16, dx: -16 })
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.recordings, `${recordingId}.json`))).transcript, TRANSCRIPT)
    assert.equal(fs.readFileSync(path.join(h.recordings, `${recordingId}.audio`), 'utf8'), 'opus bytes')
  } finally { await h.close() }
})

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
    assert.deepEqual(copy.meta.anchor, { exerciseId: 'exr-1', dy: -16, dx: -16 }, 'native solution placement survives delivery')

    assert.notEqual(recordingId, 'rec-sticky', 'the recording is a copy, not the original')
    const copied = JSON.parse(fs.readFileSync(path.join(h.recordings, `${recordingId}.json`), 'utf8'))
    assert.deepEqual(copied.transcript, TRANSCRIPT, 'the recipient keeps the durable transcript with the playable audio')
    assert.equal(copied.room, studentOverlayRoomId(BOOK_ROOM, 'qtm285:ada'),
      'the copy is in the student\'s own layer, which is what lets them, and only them, play it')
    assert.equal(fs.readFileSync(path.join(h.recordings, `${recordingId}.audio`), 'utf8'), 'opus bytes')
    const original = JSON.parse(fs.readFileSync(path.join(h.recordings, 'rec-sticky.json'), 'utf8'))
    assert.deepEqual(original.transcript, TRANSCRIPT, 'delivery does not rewrite the original transcript')
    assert.equal(original.room, undefined, 'the marker\'s recording is unchanged')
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

test('static feedback returns without audio, while an incomplete recording is refused', async () => {
  const h = await harness()
  try {
    const staticTake = { id: 'rec-ink', doc: SOLUTIONS, duration_ms: 0, audioMime: '',
      events: [{ t: 0, kind: 'stroke', put: [{ id: 'shape:check', typeName: 'shape', type: 'draw' }], remove: [] }] }
    fs.writeFileSync(path.join(h.recordings, 'rec-ink.json'), JSON.stringify(staticTake))
    const response = await h.returnSticky('instructor', { problemId: 'ans-exr-1', bookRoomId: BOOK_ROOM, sticky: stickyRecord('rec-ink') })
    const body = await response.json()
    assert.equal(response.status, 200, JSON.stringify(body))
    const { recordingId, roomId } = body.returnedSticky
    const copy = JSON.parse(fs.readFileSync(path.join(h.recordings, `${recordingId}.json`)))
    assert.deepEqual(copy.events, staticTake.events)
    assert.equal(copy.room, roomId)
    assert.equal(copy.duration_ms, 0)
    assert.equal(fs.existsSync(path.join(h.recordings, `${recordingId}.audio`)), false)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.recordings, 'rec-ink.json'))), staticTake)

    fs.writeFileSync(path.join(h.recordings, 'rec-incomplete.json'), JSON.stringify({ ...staticTake, id: 'rec-incomplete', audioMime: 'audio/webm' }))
    const incomplete = await h.returnSticky('instructor', { problemId: 'ans-exr-1', bookRoomId: BOOK_ROOM, sticky: stickyRecord('rec-incomplete') })
    assert.notEqual(incomplete.status, 200)
    assert.match(JSON.stringify(await incomplete.json()), /no audio yet/)
  } finally { await h.close() }
})

for (const direction of ['return', 'reply']) {
  test(`a ${direction} preserves nested transport and copies the referenced audio`, async () => {
    const h = await harness()
    try {
      const child = { ...stickyRecord('rec-sticky'), id: 'shape:inner' }
      const transport = { t: 200, kind: 'sticky-playback', shapeId: child.id, timeMs: 900, playing: true, muted: false }
      const outer = { id: 'rec-outer', doc: SOLUTIONS, duration_ms: 5000,
        events: [{ t: 100, kind: 'stroke', put: [child], remove: [] }, transport] }
      fs.writeFileSync(path.join(h.recordings, 'rec-outer.json'), JSON.stringify(outer))
      fs.writeFileSync(path.join(h.recordings, 'rec-outer.audio'), 'outer opus')
      const input = { problemId: 'ans-exr-1', bookRoomId: BOOK_ROOM, sticky: stickyRecord('rec-outer') }
      const response = direction === 'return' ? await h.returnSticky('instructor', input) : await h.replySticky(input)
      const body = await response.json()
      assert.equal(response.status, 200, JSON.stringify(body))
      const delivery = body.returnedSticky ?? body.sentSticky
      const copied = JSON.parse(fs.readFileSync(path.join(h.recordings, `${delivery.recordingId}.json`)))
      assert.deepEqual(copied.events[1], transport)
      const copiedChild = copied.events[0].put[0]
      assert.equal(copiedChild.id, transport.shapeId, 'the event still addresses its copied inner shape')
      assert.notEqual(copiedChild.props.recordingId, 'rec-sticky')
      const inner = JSON.parse(fs.readFileSync(path.join(h.recordings, `${copiedChild.props.recordingId}.json`)))
      assert.equal(inner.room, delivery.roomId)
      assert.deepEqual(inner.transcript, TRANSCRIPT)
      assert.equal(fs.readFileSync(path.join(h.recordings, `${copiedChild.props.recordingId}.audio`), 'utf8'), 'opus bytes')
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.recordings, 'rec-outer.json'))), outer)
    } finally { await h.close() }
  })
}
