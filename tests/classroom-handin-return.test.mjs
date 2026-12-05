import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { strFromU8, unzipSync, zipSync } from 'fflate'
import { ClassroomStore } from '../server/lib/classroom-store.mjs'
import { closeProjectStore, createProject, initProjectStore, projectDir, readProject, sourceDir, writeSourceFileAsync } from '../server/lib/project-store.mjs'
import { createClassroomRouter } from '../server/routes/classroom.mjs'

test('retained project-backed common-layer work keeps gradebook, return, and export behavior', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-classroom-handin-return-'))
  const store = new ClassroomStore(path.join(dir, 'classroom.db'))
  const projects = path.join(dir, 'projects')
  await initProjectStore(projects)

  store.upsertCourse({ id: 'qtm285', title: 'QTM 285', preferredName: 'Instructor' })
  store.registerInstructor({ courseId: 'qtm285', displayName: 'Instructor', universityLogin: 'instructor', token: 'instructor-secret' })
  store.upsertStudent({ id: 'ada', courseId: 'qtm285', displayName: 'Ada', enrollmentToken: 'ada-secret', layerScope: 'common' })
  store.upsertStudent({ id: 'grace', courseId: 'qtm285', displayName: 'Grace', enrollmentToken: 'grace-secret' })
  store.upsertAssignment({ id: 'hw1', courseId: 'qtm285', title: 'Homework 1', dueAt: '2026-09-01T20:00:00Z', solutionsDocKey: 'hw1-solutions' })

  const roomPuts = []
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
    // ANSWERS WITH WHAT IT READS BACK, as the real `putRoomRecords` in
    // `unified-server.mjs` does, so the route's read-back check is exercised
    // against a store that kept what it was given.
    putRoomRecords: async (roomId, records) => {
      roomPuts.push({ roomId, records })
      return records.map(record => record.id)
    },
    readRoomRecords: async roomId => roomPuts.filter(put => put.roomId === roomId).flatMap(put => put.records),
    listFeedbackRooms: async () => [...new Set(roomPuts.map(put => put.roomId))],
    resolveSubmissionBuild: async () => ({ buildStatus: 'success' }),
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
    const retained = new Uint8Array([0x00, 0x11, 0x22, 0x33, 0xff])
    const archive = zipSync({
      'homework.qmd': new Uint8Array(Buffer.from(qmd)),
      'retained.dat': retained,
    })
    // A retained record predates file intake. Preserve this legacy regression
    // coverage without recreating the removed upload-to-project/build path.
    createProject({ name: 'submission-hw1-ada', title: 'Retained work', documentRoots: [{ path: 'homework.qmd', format: 'qmd' }] })
    await writeSourceFileAsync('submission-hw1-ada', 'homework.qmd', qmd)
    await writeSourceFileAsync('submission-hw1-ada', 'retained.dat', Buffer.from(retained))
    const submission = store.submit({ assignmentId: 'hw1', studentId: 'ada', contentRef: 'submission-hw1-ada', answerIds: ['ans-exr-one'] })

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
    fs.writeFileSync(path.join(stickyRecordings, 'rec-mark.json'), JSON.stringify({ id: 'rec-mark', doc: 'hw1-solutions', room: 'doc-hw1-solutions::student::qtm285:instructor', audioMime: 'audio/webm', duration_ms: 1000, events: [] }))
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

    // Export the actual copy made by Return, rather than manufacturing a second
    // interpretation of which recording the recipient should receive.
    const returnedId = returnedBody.returnedSticky.recordingId
    const ownExport = await request('/assignments/hw1/mine/export', 'ada')
    assert.equal(ownExport.status, 200)
    const ownFiles = unzipSync(new Uint8Array(await ownExport.arrayBuffer()))
    const manifest = JSON.parse(strFromU8(ownFiles['export.json']))
    assert.deepEqual(manifest.submissions.map(row => row.studentId), ['ada'])
    assert.deepEqual(manifest.submissions[0].recordings, [returnedId])
    assert.equal(manifest.submissions[0].stickyRoots.length, 1)
    assert.equal(manifest.submissions[0].stickyRoots[0].problemId, 'ans-exr-one')
    assert.equal(manifest.submissions[0].feedback[0].text, 'Show the last step.')
    assert.equal(strFromU8(ownFiles[`hw1/ada/_tlda-export/recordings/${returnedId}.audio`]), 'audio')
    // Wire diagnostics only: absent output is explicit, while native build
    // absence must not prevent pinning actual legacy output bytes.
    assert.deepEqual(manifest.submissions[0].pages, [])
    assert.match(manifest.submissions[0].issues.join(' '), /no rendered page inventory/)
    const output = path.join(projectDir(submission.contentRef), 'output')
    fs.mkdirSync(output, { recursive: true })
    const pageBytes = Buffer.from('<html><head><title>Actual byte pin control</title></head><body>Submitted work</body></html>')
    fs.writeFileSync(path.join(output, 'homework.html'), pageBytes)
    fs.writeFileSync(path.join(output, 'page-info.json'), JSON.stringify([{ file: 'homework.html', width: 800, height: 1200 }]))
    const pinnedExport = await request('/assignments/hw1/mine/export', 'ada')
    const pinnedFiles = unzipSync(new Uint8Array(await pinnedExport.arrayBuffer()))
    const pinnedRow = JSON.parse(strFromU8(pinnedFiles['export.json'])).submissions[0]
    assert.deepEqual(pinnedRow.issues, [])
    assert.equal(pinnedRow.pages[0].documentKey, submission.contentRef)
    assert.equal(pinnedRow.pages[0].resolvedFile, 'homework.html')
    assert.equal(pinnedRow.pages[0].build, null)
    assert.equal(pinnedRow.pages[0].pageSha256, createHash('sha256').update(pageBytes).digest('hex'))
    // Changing bytes changes the pin; an absent page cannot keep the old pin.
    fs.writeFileSync(path.join(output, 'homework.html'), Buffer.concat([pageBytes, Buffer.from('changed')]))
    const movedExport = await request('/assignments/hw1/mine/export', 'ada')
    const movedFiles = unzipSync(new Uint8Array(await movedExport.arrayBuffer()))
    assert.notEqual(JSON.parse(strFromU8(movedFiles['export.json'])).submissions[0].pages[0].pageSha256, pinnedRow.pages[0].pageSha256)
    fs.unlinkSync(path.join(output, 'homework.html'))
    const missingPage = await request('/assignments/hw1/mine/export', 'ada')
    const missingPageFiles = unzipSync(new Uint8Array(await missingPage.arrayBuffer()))
    const missingPageRow = JSON.parse(strFromU8(missingPageFiles['export.json'])).submissions[0]
    assert.deepEqual(missingPageRow.pages, [])
    assert.match(missingPageRow.issues.join(' '), /no rendered output bytes/)
    fs.writeFileSync(path.join(output, 'homework.html'), pageBytes)
    assert.ok(!Object.keys(ownFiles).some(name => name.includes('rec-mark.json')))
    assert.equal((await request('/assignments/hw1/mine/export', 'grace')).status, 404)
    assert.equal((await request('/assignments/hw1/mine/export', 'instructor')).status, 403)
    assert.equal((await request('/courses/qtm285/export', 'ada')).status, 403)

    // Two returned roots for one exercise remain two items, even when they
    // share the same recording graph. Missing metadata must not silently turn
    // either root into an apparently complete text-only export.
    roomPuts[0].records.push({ ...roomPuts[0].records[0], id: 'shape:second-return' })
    const twoRoots = await request('/assignments/hw1/mine/export', 'ada')
    const twoRootFiles = unzipSync(new Uint8Array(await twoRoots.arrayBuffer()))
    const twoRootRow = JSON.parse(strFromU8(twoRootFiles['export.json'])).submissions[0]
    assert.equal(twoRootRow.stickyRoots.length, 2)
    assert.deepEqual(twoRootRow.stickyRoots.map(root => root.problemId), ['ans-exr-one', 'ans-exr-one'])
    assert.equal(new Set(twoRootRow.stickyRoots.map(root => root.shapePath)).size, 2)
    const originalReturnedMetadata = fs.readFileSync(path.join(stickyRecordings, `${returnedId}.json`))
    fs.unlinkSync(path.join(stickyRecordings, `${returnedId}.json`))
    const missingMetadata = await request('/assignments/hw1/mine/export', 'ada')
    const missingMetadataFiles = unzipSync(new Uint8Array(await missingMetadata.arrayBuffer()))
    const missingMetadataRow = JSON.parse(strFromU8(missingMetadataFiles['export.json'])).submissions[0]
    assert.equal(missingMetadataRow.feedback.length, 1)
    assert.equal(missingMetadataRow.stickyRoots.length, 0)
    assert.match(missingMetadataRow.issues.join(' '), /Feedback recording .* is missing/)
    fs.writeFileSync(path.join(stickyRecordings, `${returnedId}.json`), originalReturnedMetadata)

    store.addFeedback({ assignmentId: 'hw1', studentId: 'ada', title: 'Still private', text: 'PRIVATE-DRAFT-CONTROL' })
    await writeSourceFileAsync(submission.contentRef, 'feedback.md', 'STUDENT-ORIGINAL-CONTROL')
    const afterDraft = await request('/assignments/hw1/mine/export', 'ada')
    const afterDraftFiles = unzipSync(new Uint8Array(await afterDraft.arrayBuffer()))
    assert.equal(strFromU8(afterDraftFiles['hw1/ada/feedback.md']), 'STUDENT-ORIGINAL-CONTROL')
    assert.ok(!Object.values(afterDraftFiles).some(bytes => strFromU8(bytes).includes('PRIVATE-DRAFT-CONTROL')))

    // A nested/prelude edge must not turn a returned root into access to a
    // sibling student's private layer. Refuse that whole root, visibly.
    fs.writeFileSync(path.join(stickyRecordings, 'sibling-private.json'), JSON.stringify({ id: 'sibling-private', room: 'doc-hw1-solutions::student::grace', events: [], privateText: 'SIBLING-PRIVATE-CONTROL' }))
    const returnedPath = path.join(stickyRecordings, `${returnedId}.json`)
    const returnedMeta = JSON.parse(fs.readFileSync(returnedPath, 'utf8'))
    fs.writeFileSync(returnedPath, JSON.stringify({ ...returnedMeta, prelude: { recordingId: 'sibling-private', untilMs: 1000 } }))
    const refusedGraph = await request('/assignments/hw1/mine/export', 'ada')
    const refusedFiles = unzipSync(new Uint8Array(await refusedGraph.arrayBuffer()))
    const refusedManifest = JSON.parse(strFromU8(refusedFiles['export.json']))
    assert.deepEqual(refusedManifest.submissions[0].recordings, [])
    assert.match(refusedManifest.submissions[0].issues.join(' '), /outside the returned layer/)
    assert.ok(!Object.values(refusedFiles).some(bytes => strFromU8(bytes).includes('SIBLING-PRIVATE-CONTROL')))
    assert.ok(!Object.keys(refusedFiles).some(name => name.includes('/recordings/')))

    store.upsertAssignment({ id: 'hw2', courseId: 'qtm285', title: 'Homework 2', dueAt: '2026-09-08T20:00:00Z' })
    const failedRender = await request('/assignments/hw2/mine/upload', 'ada', {
      method: 'POST',
      headers: { 'content-type': 'application/zip' },
      body: archive,
    })
    assert.equal(failedRender.status, 422, await failedRender.text())
    assert.equal(await readProject('submission-hw2-ada'), null)
  } finally {
    await new Promise(resolve => server.close(resolve))
    store.close()
    await closeProjectStore()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
