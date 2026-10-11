import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { strFromU8, unzipSync, zipSync } from 'fflate'
import { ClassroomStore } from '../server/lib/classroom-store.mjs'
import { closeProjectStore, initProjectStore, projectDir, readProject, sourceDir, updateProject, writeSourceFileAsync } from '../server/lib/project-store.mjs'
import { createClassroomRouter } from '../server/routes/classroom.mjs'

test('a common-layer student uses the real hand-in, gradebook, marking, return, and export wire', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-classroom-handin-return-'))
  const store = new ClassroomStore(path.join(dir, 'classroom.db'))
  const projects = path.join(dir, 'projects')
  await initProjectStore(projects)

  store.upsertCourse({ id: 'qtm285', title: 'QTM 285', preferredName: 'Instructor' })
  store.registerInstructor({ courseId: 'qtm285', displayName: 'Instructor', universityLogin: 'instructor', token: 'instructor-secret' })
  store.upsertStudent({ id: 'ada', courseId: 'qtm285', displayName: 'Ada', enrollmentToken: 'ada-secret', layerScope: 'common' })
  store.upsertStudent({ id: 'grace', courseId: 'qtm285', displayName: 'Grace', enrollmentToken: 'grace-secret' })
  store.upsertAssignment({ id: 'hw1', courseId: 'qtm285', title: 'Homework 1', dueAt: '2026-09-01T20:00:00Z', solutionsDocKey: 'hw1-solutions' })

  const builds = []
  const roomPuts = []
  let buildError = null
  const app = express()
  app.use(express.json())
  app.use('/api/classroom', createClassroomRouter({
    store,
    resolvePrincipal(req) {
      if (req.headers['x-test-role'] === 'instructor') {
        const instructor = store.instructorForToken('instructor-secret')
        return instructor ? { role: 'instructor', instructorId: instructor.id, courseId: instructor.courseId, displayName: instructor.displayName } : null
      }
      return req.headers['x-test-role'] === 'ada'
        ? { role: 'student', studentId: 'ada', courseId: 'qtm285', layerScope: 'common' }
        : req.headers['x-test-role'] === 'grace'
          ? { role: 'student', studentId: 'grace', courseId: 'qtm285', layerScope: 'student' }
          : null
    },
    // ACCEPTS THE SNAPSHOT AND MATERIALISES NOTHING, because that is what the
    // real `sourceRoomDaemon.submitFiles` does: it writes the room's own tree
    // and queues a revision, and it never touches `sourceDir(project)`.
    //
    // This stub used to call `writeSourceFileAsync` itself — the exact call
    // production had dropped in `83cd0b0d6`. So the export assertion below could
    // not fail: the double was supplying the missing behaviour, and the suite
    // stayed green while a real submission exported as nothing but a README.
    // A stub more capable than the collaborator it stands in for is not a test.
    submitSubmissionSource: async (contentRef) => {
      builds.push(contentRef)
      if (buildError) setImmediate(() => updateProject(contentRef, { buildStatus: 'error' }))
      return { status: 200, body: { ok: true } }
    },
    // ANSWERS WITH WHAT IT READS BACK, as the real `putRoomRecords` in
    // `unified-server.mjs` does, so the route's read-back check is exercised
    // against a store that kept what it was given.
    putRoomRecords: async (roomId, records) => {
      roomPuts.push({ roomId, records })
      return records.map(record => record.id)
    },
  }))
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
  })
  const base = `http://127.0.0.1:${server.address().port}/api/classroom`
  const request = (route, role, init = {}) => fetch(base + route, {
    ...init,
    headers: { 'x-test-role': role, ...(init.headers || {}) },
  })

  try {
    const qmdWithPhoto = [
      '---',
      'title: Homework 1',
      '---',
      '',
      '## Problem 1 {#exr-one}',
      '',
      '::: {.answer #ans-exr-one}',
      'My answer.',
      ':::',
      '',
      '![My written work](written-work.jpg)',
      '',
    ].join('\n')
    const qmd = qmdWithPhoto.replace('\n![My written work](written-work.jpg)\n', '\n')
    const writtenWork = new Uint8Array([0xff, 0xd8, 0xff, 0xdb])
    const retained = new Uint8Array([0x00, 0x11, 0x22, 0x33, 0xff])
    const archiveWithPhoto = zipSync({
      'homework.qmd': new Uint8Array(Buffer.from(qmdWithPhoto)),
      'written-work.jpg': writtenWork,
      'retained.dat': retained,
    })
    const uploaded = await request('/assignments/hw1/mine/upload', 'ada', {
      method: 'POST',
      headers: { 'content-type': 'application/zip' },
      body: archiveWithPhoto,
    })
    const uploadedBody = await uploaded.text()
    assert.equal(uploaded.status, 200, uploadedBody)
    const submission = JSON.parse(uploadedBody)
    assert.equal(submission.contentRef, 'submission-hw1-ada')
    assert.deepEqual(submission.answerIds, ['ans-exr-one'])
    assert.equal((await readProject(submission.contentRef)).mainFile, 'homework.qmd')
    assert.equal(fs.readFileSync(path.join(sourceDir(submission.contentRef), 'homework.qmd'), 'utf8'), qmdWithPhoto)
    assert.deepEqual(fs.readFileSync(path.join(sourceDir(submission.contentRef), 'written-work.jpg')), Buffer.from(writtenWork))
    assert.deepEqual(fs.readFileSync(path.join(sourceDir(submission.contentRef), 'retained.dat')), Buffer.from(retained))

    const archive = zipSync({
      'homework.qmd': new Uint8Array(Buffer.from(qmd)),
      'retained.dat': retained,
    })
    const resubmitted = await request('/assignments/hw1/mine/upload', 'ada', {
      method: 'POST',
      headers: { 'content-type': 'application/zip' },
      body: archive,
    })
    assert.equal(resubmitted.status, 200, await resubmitted.text())
    assert.equal(fs.readFileSync(path.join(sourceDir(submission.contentRef), 'homework.qmd'), 'utf8'), qmd)
    assert.equal(fs.existsSync(path.join(sourceDir(submission.contentRef), 'written-work.jpg')), false)
    assert.deepEqual(fs.readFileSync(path.join(sourceDir(submission.contentRef), 'retained.dat')), Buffer.from(retained))

    const slowEntries = {
      'homework.qmd': new Uint8Array(Buffer.from(qmd)),
      'retained.dat': retained,
    }
    for (let index = 0; index < 512; index++) {
      slowEntries[`superseded-${String(index).padStart(3, '0')}.bin`] = new Uint8Array(4 * 1024)
    }
    const supersededUpload = request('/assignments/hw1/mine/upload', 'ada', {
      method: 'POST',
      headers: { 'content-type': 'application/zip' },
      body: zipSync(slowEntries),
    })
    const deadline = Date.now() + 5_000
    while (true) {
      const transaction = fs.readdirSync(projectDir(submission.contentRef))
        .find(entry => entry.startsWith('.source-replace-'))
      let staged = 0
      try {
        staged = transaction
          ? fs.readdirSync(path.join(projectDir(submission.contentRef), transaction, 'source')).length
          : 0
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
      if (staged > 0 && staged < Object.keys(slowEntries).length) break
      assert.ok(Date.now() < deadline, 'superseded submission did not expose its in-progress materialisation')
      await new Promise(resolve => setImmediate(resolve))
    }
    const latestUpload = request('/assignments/hw1/mine/upload', 'ada', {
      method: 'POST',
      headers: { 'content-type': 'application/zip' },
      body: archive,
    })
    for (const response of await Promise.all([supersededUpload, latestUpload])) {
      assert.equal(response.status, 200, await response.text())
    }
    assert.equal(fs.existsSync(path.join(sourceDir(submission.contentRef), 'superseded-000.bin')), false)
    assert.equal(fs.readFileSync(path.join(sourceDir(submission.contentRef), 'homework.qmd'), 'utf8'), qmd)
    assert.deepEqual(fs.readFileSync(path.join(sourceDir(submission.contentRef), 'retained.dat')), Buffer.from(retained))
    assert.deepEqual(builds, Array(4).fill('submission-hw1-ada'))

    const gradebook = await request('/courses/qtm285/status', 'instructor')
    assert.equal(gradebook.status, 200)
    const gradebookBody = await gradebook.json()
    assert.equal(gradebookBody.rows[0].layerScope, 'common')
    assert.equal(gradebookBody.rows[0].assignments[0].state, 'ungraded')

    const problems = await request('/assignments/hw1/problems', 'instructor')
    assert.equal(problems.status, 200)
    assert.equal((await problems.json()).problems[0].answers[0].layerScope, 'common')

    const feedback = await request('/assignments/hw1/submissions/ada/feedback', 'instructor', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Problem 1', text: 'Show the last step.' }),
    })
    assert.equal(feedback.status, 201)
    assert.equal((await request('/assignments/hw1/submissions/ada/grade', 'instructor', { method: 'POST' })).status, 200)
    // Return is a marking sticky, sent to the student whose answer it marks:
    // its recording is filed under the solutions chapter, and its copy lands in
    // the student's own layer there.
    const stickyRecordings = path.join(projectDir('hw1-solutions'), 'recordings')
    fs.mkdirSync(stickyRecordings, { recursive: true })
    fs.writeFileSync(path.join(stickyRecordings, 'rec-mark.json'), JSON.stringify({ id: 'rec-mark', doc: 'hw1-solutions', duration_ms: 1000, events: [] }))
    fs.writeFileSync(path.join(stickyRecordings, 'rec-mark.audio'), 'audio')
    const returned = await request('/assignments/hw1/submissions/ada/return-sticky', 'instructor', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        problemId: 'ans-exr-one',
        bookRoomId: 'doc-hw1-solutions',
        sticky: {
          id: 'shape:mark', typeName: 'shape', type: 'av-sticky', x: 0, y: 0, rotation: 0, isLocked: false, opacity: 1,
          parentId: 'page:page', index: 'a1', meta: {},
          props: { w: 100, h: 100, doc: 'hw1-solutions', recordingId: 'rec-mark', originX: 0, originY: 0 },
        },
      }),
    })
    assert.equal(returned.status, 200)
    const returnedBody = await returned.json()
    assert.equal(returnedBody.gradingStatus, 'returned')
    assert.deepEqual(roomPuts.map(put => put.roomId), ['doc-hw1-solutions::student::ada'])
    assert.equal(returnedBody.returnedSticky.shapeId, roomPuts[0].records[0].id)

    const mine = await request('/assignments/hw1/mine', 'ada')
    assert.equal(mine.status, 200)
    const visible = await mine.json()
    assert.equal(visible.gradingStatus, 'returned')
    assert.equal(visible.feedback.length, 1)
    assert.equal(visible.feedback[0].text, 'Show the last step.')
    assert.equal(visible.feedback[0].visibility, 'returned')

    const publicView = await request('/assignments/hw1/submissions/ada', 'grace')
    assert.equal(publicView.status, 200)
    assert.equal((await publicView.json()).contentRef, 'submission-hw1-ada')

    const exported = await request('/courses/qtm285/export', 'instructor')
    assert.equal(exported.status, 200)
    const files = unzipSync(new Uint8Array(await exported.arrayBuffer()))
    assert.match(strFromU8(files['README.md']), /Ada \(ada\) — returned/)
    assert.equal(strFromU8(files['hw1/ada/homework.qmd']), qmd)
    assert.equal(files['hw1/ada/written-work.jpg'], undefined)
    assert.equal(files['hw1/ada/superseded-000.bin'], undefined)
    assert.deepEqual(Buffer.from(files['hw1/ada/retained.dat']), Buffer.from(retained))

    store.upsertAssignment({ id: 'hw2', courseId: 'qtm285', title: 'Homework 2', dueAt: '2026-09-08T20:00:00Z' })
    buildError = new Error('R package missing')
    const failedRender = await request('/assignments/hw2/mine/upload', 'ada', {
      method: 'POST',
      headers: { 'content-type': 'application/zip' },
      body: archive,
    })
    assert.equal(failedRender.status, 200, await failedRender.text())
    await new Promise(resolve => setImmediate(resolve))
    assert.equal((await readProject('submission-hw2-ada')).buildStatus, 'error')
  } finally {
    await new Promise(resolve => server.close(resolve))
    store.close()
    await closeProjectStore()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
