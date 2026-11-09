import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import Database from 'better-sqlite3'
import WebSocket from 'ws'
import { createClassroomBackend } from '../server/classroom-app.mjs'
import { classroomCommonRoomCourse, publicationCourseDeclaration } from '../server/lib/classroom-publication-course.mjs'
import { classroomRecordingCourse, classroomRecordingAccess } from '../server/lib/classroom-recording-access.mjs'
import { previewManifest, swapPreviewCopyIntoPlace } from '../server/lib/publish-copy.mjs'
import { sendPreviewCopy } from '../server/lib/publish-copy.mjs'
import { createPreviewCopyReceiver } from '../server/routes/preview-copy.mjs'
import express from 'express'
import { classroomPrincipal } from '../server/routes/classroom-api.mjs'

const declaration = (courseId = 'course', name = 'book') => ({ documents: { [name]: { name, classroomCourseId: courseId } } })
const scratch = t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'classroom-publication-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

test('the installed declaration is exact, optional, read-only and cannot pick among documents', t => {
  const root = scratch(t), path = join(root, 'manifest.json')
  const store = { submissionDocumentOwner: () => null, assignmentsForSolutionBearingDoc: () => [],
    assignmentsForHandoutDoc: () => [], getCourse: id => id === 'course' ? { id } : null }
  const resolve = () => classroomCommonRoomCourse(store, 'book', path)
  assert.equal(classroomCommonRoomCourse(store, 'book', null).courseId, null)
  assert.match(resolve().reason, /could not be read/)
  for (const invalid of [null, {}, [], { documents: [] }, { documents: {} },
    { documents: { book: null } }, { documents: { book: { name: 'other', classroomCourseId: 'course' } } },
    declaration(''), declaration(' course '), declaration('course', 'other'),
    { documents: { ...declaration().documents, ...declaration('course', 'other').documents } }]) {
    fs.writeFileSync(path, JSON.stringify(invalid))
    assert.equal(resolve().courseId, null, JSON.stringify(invalid))
  }
  fs.writeFileSync(path, '{broken')
  assert.match(resolve().reason, /could not be read/)
  fs.writeFileSync(path, JSON.stringify(declaration('absent')))
  assert.match(resolve().reason, /does not exist/)
  fs.writeFileSync(path, JSON.stringify(declaration()))
  const bytes = fs.readFileSync(path)
  assert.deepEqual(resolve(), { courseId: 'course', declared: true, reason: null })
  assert.deepEqual(fs.readFileSync(path), bytes)
  for (const carrier of ['submissionDocumentOwner', 'assignmentsForSolutionBearingDoc', 'assignmentsForHandoutDoc']) {
    const original = store[carrier]
    store[carrier] = () => carrier === 'submissionDocumentOwner' ? { courseId: 'different' } : [{ courseId: 'different' }]
    assert.match(resolve().reason, /conflicts/)
    store[carrier] = original
  }
  store.assignmentsForSolutionBearingDoc = () => [{ courseId: 'course' }, { courseId: 'different' }]
  assert.match(resolve().reason, /multiple courses/)
  store.assignmentsForSolutionBearingDoc = () => [{ courseId: 'course' }]
  assert.equal(resolve().courseId, 'course')
  assert.equal(classroomCommonRoomCourse(store, 'book', null).courseId, 'course', 'Existing stored association remains available without a declaration')
})

test('Preview swaps keep declarations and refuse changed or removed courses before any filesystem mutation', async t => {
  const root = scratch(t), staticDir = join(root, 'site')
  fs.mkdirSync(staticDir)
  fs.writeFileSync(join(staticDir, 'manifest.json'), JSON.stringify(declaration()))
  fs.writeFileSync(join(staticDir, 'retained.html'), 'retained bytes')
  fs.mkdirSync(`${staticDir}.previous`)
  fs.writeFileSync(join(`${staticDir}.previous`, 'sentinel'), 'unfinished previous tree')
  const before = await previewManifest(staticDir)
  for (const next of [declaration('different'), { documents: { book: { name: 'book' } } }, { documents: {} }, null]) {
    const incoming = fs.mkdtempSync(join(root, 'incoming-'))
    if (next) fs.writeFileSync(join(incoming, 'manifest.json'), JSON.stringify(next))
    await assert.rejects(swapPreviewCopyIntoPlace({ staticDir, incoming, renameImpl: () => { throw new Error('rename must not run') } }), /Nothing was replaced/)
    assert.deepEqual(await previewManifest(staticDir), before)
    assert.equal(fs.readFileSync(join(`${staticDir}.previous`, 'sentinel'), 'utf8'), 'unfinished previous tree')
    assert.ok(fs.existsSync(incoming))
  }
  const incoming = join(root, 'unchanged')
  fs.cpSync(staticDir, incoming, { recursive: true })
  fs.writeFileSync(join(incoming, 'retained.html'), 'normal refreshed bytes')
  await swapPreviewCopyIntoPlace({ staticDir, incoming })
  assert.equal(fs.readFileSync(join(staticDir, 'retained.html'), 'utf8'), 'normal refreshed bytes')
  assert.equal(publicationCourseDeclaration(join(staticDir, 'manifest.json'), 'book').courseId, 'course')
})

test('the trusted copy receiver enforces the same installed association after archive validation', async t => {
  const root = scratch(t), staticDir = join(root, 'site'), from = join(root, 'from')
  fs.mkdirSync(staticDir); fs.mkdirSync(from)
  fs.writeFileSync(join(staticDir, 'manifest.json'), JSON.stringify(declaration()))
  fs.writeFileSync(join(from, 'manifest.json'), JSON.stringify(declaration('different')))
  const app = express()
  app.use(createPreviewCopyReceiver({ staticDir, secret: 'test-secret', isPeer: () => true, log: { log() {}, warn() {} } }))
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)) })
  t.after(() => new Promise(resolve => server.close(resolve)))
  const url = `http://127.0.0.1:${server.address().port}/api/preview-copy`
  const before = await previewManifest(staticDir)
  await assert.rejects(sendPreviewCopy({ from, url, secret: 'test-secret' }), /Nothing was replaced/)
  assert.deepEqual(await previewManifest(staticDir), before)
  fs.writeFileSync(join(from, 'manifest.json'), JSON.stringify(declaration()))
  await sendPreviewCopy({ from, url, secret: 'test-secret' })
  assert.deepEqual(await previewManifest(staticDir), await previewManifest(from))
})

const snapshot = process.env.CLASSROOM_INTAKE_DB_SNAPSHOT
const retainedManifest = process.env.CLASSROOM_PUBLICATION_MANIFEST_SNAPSHOT
test('retained membership authorizes one published common room without registering the document or granting private/recording access', {
  skip: !snapshot || !retainedManifest ? 'Requires retained Classroom database and installed publication manifest' : false,
}, async t => {
  const root = scratch(t), database = join(root, 'classroom.db'), filesRoot = join(root, 'files')
  fs.mkdirSync(filesRoot)
  const original = new Database(snapshot, { readonly: true })
  await original.backup(database); original.close()
  const path = join(root, 'manifest.json')
  fs.copyFileSync(retainedManifest, path)
  const manifest = JSON.parse(fs.readFileSync(path)), names = Object.keys(manifest.documents)
  assert.equal(names.length, 1)
  const documentKey = names[0], courseId = manifest.documents[documentKey].classroomCourseId
  const previousToken = process.env.TLDA_TOKEN_AGENT
  process.env.TLDA_TOKEN_AGENT = randomUUID()
  t.after(() => { if (previousToken === undefined) delete process.env.TLDA_TOKEN_AGENT; else process.env.TLDA_TOKEN_AGENT = previousToken })
  const backend = createClassroomBackend({ database, filesRoot, roomsRoot: filesRoot, clientLogFile: join(root, 'client.log'),
    readerUrls: ['https://reader.example/'], publicationManifestPath: path })
  t.after(() => backend.close())
  const { store, app, server, files } = backend
  const owner = store.listStudents(courseId)[0]
  const teacher = store.listInstructors(courseId)[0]
  const foreign = store.db.prepare('SELECT id,course_id AS courseId FROM students WHERE active=1 AND course_id<>? LIMIT 1').get(courseId)
  assert.ok(owner && teacher && foreign, 'Retained rows must supply member, instructor and other-course controls')
  assert.equal(files.knownDocument(documentKey), false, 'Positive control must measure the missing published carrier')
  const principals = {
    owner: { role: 'student', studentId: owner.id, courseId },
    teacher: { role: 'instructor', instructorId: teacher.id, courseId },
    foreign: { role: 'student', studentId: foreign.id, courseId: foreign.courseId },
    forged: { role: 'student', studentId: foreign.id, courseId },
  }
  app.locals.resolveClassroomPrincipal = req => principals[req.headers['x-check-principal']] || classroomPrincipal(req, store)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const request = (url, who = 'owner') => fetch(base + url, { headers: { 'x-check-principal': who } })
  const capability = `/api/classroom/documents/${encodeURIComponent(documentKey)}/class-room`
  const roomId = `doc-${documentKey}`
  const bearer = await fetch(base + capability + `?course=${encodeURIComponent(courseId)}`, { headers: { authorization: `Bearer ${process.env.TLDA_TOKEN_AGENT}` } })
  assert.equal(bearer.status, 401, 'The valid operator bearer does not supply a Classroom identity')
  const upgrade = (room, who) => new Promise((resolve, reject) => {
    const ws = new WebSocket(base.replace(/^http/, 'ws') + `/sync/${encodeURIComponent(room)}?sessionId=${randomUUID()}`, {
      headers: { origin: 'https://reader.example', 'x-check-principal': who },
    })
    ws.once('open', () => { ws.close(); resolve(101) })
    ws.once('unexpected-response', (_req, response) => { response.resume(); resolve(response.statusCode) })
    ws.once('error', reject)
  })
  assert.equal(classroomRecordingCourse(store, documentKey, { room: roomId }), null)
  assert.equal(classroomRecordingAccess({ store, principal: principals.teacher, documentKey, recording: { room: roomId } }), false)
  for (const who of ['owner', 'teacher']) {
    const response = await request(capability, who)
    assert.equal(response.status, 200, await response.clone().text())
    assert.deepEqual(await response.json(), { roomId, access: 'write' })
    assert.equal(await upgrade(roomId, who), 101)
    for (const suffix of ['/shapes', `/shapes/at/${Date.now()}`]) {
      const read = await request(`/api/projects/${encodeURIComponent(documentKey)}${suffix}`, who)
      assert.equal(read.status, 200, await read.clone().text()); await read.arrayBuffer()
    }
  }
  for (const who of ['anonymous', 'foreign', 'forged']) {
    assert.equal((await request(capability + `?course=${encodeURIComponent(courseId)}`, who)).status, who === 'anonymous' ? 401 : 403)
    assert.equal(await upgrade(roomId, who), 403)
    assert.equal((await request(`/api/projects/${encodeURIComponent(documentKey)}/shapes`, who)).status, 403)
  }
  store.db.prepare('UPDATE students SET active=0 WHERE id=?').run(owner.id)
  assert.equal((await request(capability)).status, 403)
  assert.equal(await upgrade(roomId, 'owner'), 403)
  store.db.prepare('UPDATE students SET active=1 WHERE id=?').run(owner.id)
  for (const suffix of ['', '/source', '/output/page-info.json']) {
    assert.equal((await request(`/api/projects/${encodeURIComponent(documentKey)}${suffix}`)).status, 404)
  }
  assert.equal(files.readProject(documentKey), null)
  const privateRoom = `${roomId}::student::${owner.id}`
  assert.equal(await upgrade(privateRoom, 'owner'), 101)
  assert.equal(await upgrade(privateRoom, 'foreign'), 403)
  for (const invalid of [null, {}, declaration('missing-course', documentKey),
    { documents: { ...manifest.documents, other: { name: 'other', classroomCourseId: courseId } } }]) {
    if (invalid) fs.writeFileSync(path, JSON.stringify(invalid)); else fs.rmSync(path)
    assert.equal((await request(capability)).status, 403)
    assert.equal(await upgrade(roomId, 'owner'), 403)
    assert.equal(await upgrade(privateRoom, 'owner'), 101, 'Personal ownership does not depend on the publication grant')
  }
  fs.writeFileSync(path, JSON.stringify(manifest))
  const otherAssignment = store.db.prepare('SELECT id,solutions_doc_key FROM assignments WHERE course_id<>? LIMIT 1').get(courseId)
  assert.ok(otherAssignment, 'Retained data must supply an actual cross-course assignment reference')
  store.db.prepare('UPDATE assignments SET solutions_doc_key=? WHERE id=?').run(documentKey, otherAssignment.id)
  assert.equal((await request(capability)).status, 403, 'A conflicting real stored course refuses the declaration')
  assert.equal(await upgrade(roomId, 'owner'), 403)
  store.db.prepare('UPDATE assignments SET solutions_doc_key=? WHERE id=?').run(otherAssignment.solutions_doc_key, otherAssignment.id)
  assert.equal((await request(`/api/classroom/documents/${encodeURIComponent(`${documentKey}::student::${owner.id}`)}/class-room`)).status, 400)
  assert.equal(files.knownDocument(documentKey), false)
})
