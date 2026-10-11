import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// A recording is in the layer it was made in. Skip: "if you record in your
// private layer, then it's in your private layer. If you do a recording in the
// class layer, then it's there." So whoever may read the layer's room plays
// it, whoever may write the room records there — the same answer live sync
// gives for the room — and a returned sticky's copy is its student's because
// it is in their layer.
//
// GATING IS ON. With it off, a box with no class grants everybody every room,
// and every refusal below would pass for the wrong reason. With it on, a
// person here has only their classroom sign-in: no bearer token at all.

const root = mkdtempSync(join(tmpdir(), 'tlda-recording-rooms-'))
const configDir = join(root, 'config')
mkdirSync(configDir, { recursive: true })
writeFileSync(join(configDir, 'server.yaml'), 'tokenGating: true\ntokensFromEnvironmentOnly: true\n')
process.env.TLDA_CONFIG_DIR = configDir
process.env.TLDA_TOKEN_RW = 'operator-rw-token'

const { initAuth } = await import('../server/lib/auth.mjs')
const { default: projectRoutes } = await import('../server/routes/projects.mjs')
const { closeProjectStore, createProject, initProjectStore, projectDir } = await import('../server/lib/project-store.mjs')
const { ClassroomStore } = await import('../server/lib/classroom-store.mjs')
const { classroomPrincipal, createClassroomRouter } = await import('../server/routes/classroom.mjs')
const { studentOverlayRoomId } = await import('../shared/classroom-rooms.mjs')

const CHAPTER = 'hw1-solutions'
const BOOK_ROOM = 'doc-hw1-solutions'
const ADA_MINE = studentOverlayRoomId(BOOK_ROOM, 'c:ada')
const BO_MINE = studentOverlayRoomId(BOOK_ROOM, 'c:bo')

test('a recording is as visible as the layer it was made in', async () => {
  initAuth()
  const store = new ClassroomStore(join(root, 'classroom.db'))
  store.upsertCourse({ id: 'c', title: 'C', preferredName: 'Instructor' })
  store.upsertStudent({ id: 'c:ada', courseId: 'c', displayName: 'Ada', enrollmentToken: 'ada-token' })
  store.upsertStudent({ id: 'c:bo', courseId: 'c', displayName: 'Bo', enrollmentToken: 'bo-token' })
  store.registerInstructor({ courseId: 'c', displayName: 'Prof', universityLogin: 'prof', token: 'prof-token' })
  store.upsertAssignment({ id: 'hw1', courseId: 'c', title: 'Homework 1', dueAt: '2026-09-01T20:00:00Z', solutionsDocKey: CHAPTER })
  store.submit({ assignmentId: 'hw1', studentId: 'c:ada', contentRef: 'submission-hw1-ada' })

  const app = express()
  app.use(express.json())
  app.locals.classroomStore = store
  app.locals.resolveClassroomPrincipal = (req, classroomStore) => classroomPrincipal(req, classroomStore)
  app.use('/api/projects', projectRoutes)
  app.use('/api/classroom', createClassroomRouter({ store, putRoomRecords: async (_room, records) => records.map(r => r.id) }))
  const server = createServer(app)
  try {
    await initProjectStore(join(root, 'projects'))
    createProject({ name: CHAPTER, title: 'Solutions', format: 'svg' })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}/api`
    const as = token => (token ? { 'x-tlda-student-token': token } : {})
    const file = (id, token, room) => fetch(`${base}/projects/${CHAPTER}/recording`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...as(token) },
      body: JSON.stringify({ id, title: id, created: new Date().toISOString(), duration_ms: 1000, events: [], ...(room ? { room } : {}) }),
    })
    const audio = (id, token) => fetch(`${base}/projects/${CHAPTER}/recording/${id}/audio`, {
      method: 'POST', headers: { 'content-type': 'audio/webm', ...as(token) }, body: 'opus',
    })
    const play = async (id, token) => (await fetch(`${base}/projects/${CHAPTER}/recording-draft/${id}`, { headers: as(token) })).status

    // In Ada's own layer: hers.
    assert.equal((await file('rec-ada-mine', 'ada-token', ADA_MINE)).status, 200, 'a student records in their own layer with only their sign-in')
    assert.equal((await audio('rec-ada-mine', 'ada-token')).status, 200)
    assert.equal(await play('rec-ada-mine', 'ada-token'), 200, 'and plays it')
    assert.equal(await play('rec-ada-mine', 'bo-token'), 403, 'a classmate cannot')
    assert.equal(await play('rec-ada-mine', null), 403, 'nor can the public')
    assert.equal((await audio('rec-ada-mine', 'bo-token')).status, 403, 'nor add to it')

    // Someone else's layer is not hers to record in.
    assert.equal((await file('rec-in-bos', 'ada-token', BO_MINE)).status, 403)

    // In the Class layer: the class's, the way the layer is.
    assert.equal((await file('rec-ada-class', 'ada-token', BOOK_ROOM)).status, 200, 'a student records in the Class layer')
    assert.equal(await play('rec-ada-class', 'bo-token'), 200, 'and a classmate plays it there')
    assert.equal(await play('rec-ada-class', null), 200, 'as does anyone who can read the book')
    assert.equal((await file('rec-public', null, BOOK_ROOM)).status, 403, 'but the public cannot record there')

    // A recording in no room keeps the old rule: the operator's.
    assert.equal((await file('rec-roomless', 'ada-token')).status, 401)

    // Return: the copy is in the student's layer, so it is hers.
    const recordings = join(projectDir(CHAPTER), 'recordings')
    writeFileSync(join(recordings, 'rec-marked.json'), JSON.stringify({ id: 'rec-marked', doc: CHAPTER, duration_ms: 1000, events: [], room: studentOverlayRoomId(BOOK_ROOM, 'c:prof') }))
    writeFileSync(join(recordings, 'rec-marked.audio'), 'opus')
    assert.equal(await play('rec-marked', 'ada-token'), 403, 'the marker\'s own sticky is not the student\'s')
    const returned = await fetch(`${base}/classroom/assignments/hw1/submissions/c%3Aada/return-sticky`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...as('prof-token') },
      body: JSON.stringify({
        problemId: 'ans-exr-1',
        bookRoomId: BOOK_ROOM,
        sticky: {
          id: 'shape:mine', typeName: 'shape', type: 'av-sticky', x: 0, y: 0, rotation: 0, isLocked: false, opacity: 1,
          parentId: 'page:page', index: 'a1', meta: {},
          props: { w: 100, h: 100, doc: CHAPTER, recordingId: 'rec-marked', originX: 0, originY: 0 },
        },
      }),
    })
    const body = await returned.json()
    assert.equal(returned.status, 200, JSON.stringify(body))
    const copy = body.returnedSticky.recordingId
    assert.equal(JSON.parse(readFileSync(join(recordings, `${copy}.json`), 'utf8')).room, ADA_MINE)
    assert.equal(await play(copy, 'ada-token'), 200, 'the student plays the copy returned to her')
    assert.equal(await play(copy, 'bo-token'), 403, 'a classmate does not')
    assert.equal(await play(copy, 'prof-token'), 200, 'and the course\'s instructor still can')

    // A conversation: Ada replies with a sticky holding the one returned to
    // her, and sends it; the instructor replies with a sticky holding hers, and
    // returns it. Each copy carries every sticky inside it into the receiver's
    // layer, so the whole thread plays for whoever has it, and for no one else.
    const PROF_MINE = studentOverlayRoomId(BOOK_ROOM, 'c:prof')
    const stickyShape = (recordingId, extra = {}) => ({
      id: `shape:${recordingId}`, typeName: 'shape', type: 'av-sticky', x: 0, y: 0, rotation: 0, isLocked: false, opacity: 1,
      parentId: 'page:page', index: 'a1', meta: {},
      props: { w: 100, h: 100, doc: CHAPTER, recordingId, originX: 0, originY: 0 }, ...extra,
    })
    const holding = (id, room, innerRecordingId) => {
      writeFileSync(join(recordings, `${id}.json`), JSON.stringify({
        id, doc: CHAPTER, duration_ms: 1000, room,
        events: [{ t: 0, kind: 'stroke', put: [stickyShape(innerRecordingId)], remove: [] }],
      }))
      writeFileSync(join(recordings, `${id}.audio`), 'opus')
    }
    const innerOf = id => JSON.parse(readFileSync(join(recordings, `${id}.json`), 'utf8')).events[0].put[0].props.recordingId
    const roomOf = id => JSON.parse(readFileSync(join(recordings, `${id}.json`), 'utf8')).room

    holding('rec-ada-reply', ADA_MINE, copy)
    const send = (path, token, body) => fetch(`${base}/classroom/assignments/hw1/submissions/c%3Aada/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...as(token) }, body: JSON.stringify(body),
    })
    const replyBody = { problemId: 'ans-exr-1', bookRoomId: BOOK_ROOM, instructorId: 'c:prof', sticky: stickyShape('rec-ada-reply') }
    assert.equal((await send('reply-sticky', 'bo-token', replyBody)).status, 403, 'a classmate cannot send in Ada\'s thread')
    assert.equal((await send('reply-sticky', 'ada-token', { ...replyBody, instructorId: 'c:nobody' })).status, 404, 'nor to someone who is not an instructor of the course')
    const sentReply = await send('reply-sticky', 'ada-token', replyBody)
    const sentBody = await sentReply.json()
    assert.equal(sentReply.status, 200, JSON.stringify(sentBody))
    const atProf = sentBody.sentSticky.recordingId
    assert.equal(roomOf(atProf), PROF_MINE, 'the reply lands in the instructor\'s own layer')
    assert.equal(roomOf(innerOf(atProf)), PROF_MINE, 'with the sticky it answers copied there too')
    assert.notEqual(innerOf(atProf), copy)
    assert.equal(await play(atProf, 'prof-token'), 200)
    assert.equal(await play(innerOf(atProf), 'prof-token'), 200)

    holding('rec-prof-reply', PROF_MINE, atProf)
    const back = await send('return-sticky', 'prof-token', { problemId: 'ans-exr-1', bookRoomId: BOOK_ROOM, sticky: stickyShape('rec-prof-reply') })
    const backBody = await back.json()
    assert.equal(back.status, 200, JSON.stringify(backBody))
    const atAda = backBody.returnedSticky.recordingId
    const level1 = innerOf(atAda)
    const level2 = innerOf(level1)
    for (const [id, what] of [[atAda, 'the instructor\'s reply'], [level1, 'her reply inside it'], [level2, 'the first sticky inside that']]) {
      assert.equal(roomOf(id), ADA_MINE, `${what} is in Ada's layer`)
      assert.equal(await play(id, 'ada-token'), 200, `Ada plays ${what}`)
      assert.equal(await play(id, 'bo-token'), 403, `Bo does not play ${what}`)
    }
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await closeProjectStore()
    store.db.close()
    rmSync(root, { recursive: true, force: true })
  }
})
