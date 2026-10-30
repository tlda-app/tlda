import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import Database from 'better-sqlite3'
import express from 'express'
import { unzipSync } from 'fflate'
import { ClassroomStore } from '../server/lib/classroom-store.mjs'
import { inspectBuiltSubmissionArchive } from '../server/lib/classroom-submission.mjs'
import { createClassroomRouter, serveReceivedClassroomSubmission } from '../server/routes/classroom.mjs'
import { canonicalizeDocsRequest } from '../server/lib/classroom-doc-assets.mjs'
import { createClassroomSubmissionFiles } from '../server/lib/classroom-submission-files.mjs'
import { submittedPageIdentities, buildClassroomExport } from '../server/lib/classroom-export.mjs'
import { PRIVATE_PAGE_IDENTITY_HEADER } from '../shared/private-page-capture.mjs'

// Inputs are a SQLite backup of retained Classroom data and a real hand-in
// built by the producer. No authored page or generated classroom fixture is a
// substitute. This is candidate integration coverage, not live UI acceptance.
const snapshot = process.env.CLASSROOM_INTAKE_DB_SNAPSHOT
const builtZip = process.env.CLASSROOM_INTAKE_BUILT_ZIP
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const quote = value => `"${value.replaceAll('"', '""')}"`
const { renderSubmission } = createRequire(import.meta.url)('../extensions/tlda-classroom-positron/src/render-submission.js')

test('a failed local build cannot hand in the earlier real HTML', {
  skip: !builtZip ? 'Supply the real producer-built ZIP for the stale-output control' : false,
}, async () => {
  const files = unzipSync(fs.readFileSync(builtZip))
  const file = Object.keys(files).find(name => /\.qmd$/i.test(name) && !name.includes('/'))
  assert.ok(file)
  assert.ok(files[file.replace(/\.qmd$/i, '.html')], 'This control needs an existing real earlier render')
  await assert.rejects(renderSubmission({ file, files, quartoPath: '/usr/bin/false' }), /local Quarto build failed/)
  await assert.rejects(renderSubmission({ file, files, quartoPath: '/usr/bin/true' }), /without producing/)
})

test('retained data survives migration and unregistered intake stays private and durable', {
  skip: !snapshot || !builtZip ? 'Supply an actual Classroom DB backup and producer-built ZIP' : false,
}, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'classroom-intake-check-'))
  const filename = path.join(directory, 'classroom.db')
  const original = new Database(snapshot, { readonly: true })
  const tables = original.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
  const before = tables.map(({ name }) => {
    const columns = original.pragma(`table_info(${quote(name)})`).map(column => column.name)
    const values = original.prepare(`SELECT ${columns.map(quote).join(',')} FROM ${quote(name)}`).all().map(row => JSON.stringify(row)).sort()
    return { name, columns, values }
  })
  await original.backup(filename)
  original.close()
  const store = new ClassroomStore(filename)
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }) })
  assert.equal(store.db.pragma('integrity_check', { simple: true }), 'ok')
  assert.deepEqual(store.db.pragma('foreign_key_check'), [])
  assert.equal(store.db.pragma('foreign_keys', { simple: true }), 1)
  assert.equal(store.db.pragma('foreign_key_list(submissions)').some(key => key.table === 'assignments'), false)
  for (const table of before) {
    const values = store.db.prepare(`SELECT ${table.columns.map(quote).join(',')} FROM ${quote(table.name)}`).all().map(row => JSON.stringify(row)).sort()
    assert.deepEqual(values, table.values, `${table.name} changed during migration`)
  }
  t.diagnostic(JSON.stringify({ preserved: before.map(table => ({ table: table.name, rows: table.values.length, sha256: digest(table.values.join('\n')) })) }))

  // Select existing disposable identities only; never mint a credential or a
  // student. The explicit principal seam is confined to this isolated check.
  const owner = store.db.prepare("SELECT id FROM students WHERE active=1 AND course_id LIKE 'preview-%' AND layer_scope='student' ORDER BY id LIMIT 1").get()
  assert.ok(owner, 'The copied data must contain an existing private preview student')
  const student = store.getStudent(owner.id)
  const peer = store.listStudents(student.courseId).find(item => item.id !== student.id)
  assert.ok(peer, 'The retained course needs a second student for the isolation control')
  const instructor = store.listInstructors(student.courseId)[0]
  assert.ok(instructor, 'The retained course needs its existing instructor')
  const principals = {
    owner: { role: 'student', studentId: student.id, courseId: student.courseId },
    peer: { role: 'student', studentId: peer.id, courseId: student.courseId },
    instructor: { role: 'instructor', instructorId: instructor.id, courseId: student.courseId },
  }
  const archive = fs.readFileSync(builtZip)
  const entries = unzipSync(archive)
  const pagePath = Object.keys(entries).find(name => /\.html$/i.test(name) && !name.includes('/'))
  assert.ok(pagePath, 'The producer must supply its root rendered entry page')
  const inspection = inspectBuiltSubmissionArchive(archive, { pagePath })
  assert.ok(inspection.ok, JSON.stringify(inspection.errors))
  assert.equal(inspection.qmdPath, pagePath.replace(/\.html$/i, '.qmd'))
  assert.ok(inspection.title, 'Keep the actual entry document title when included QMDs also travel')
  const assignmentId = `unregistered-intake-${randomUUID()}`
  assert.equal(store.getAssignment(assignmentId), null)

  const app = express()
  const storageRoot = path.join(directory, 'projects')
  const submissionFiles = createClassroomSubmissionFiles(ref => path.join(storageRoot, ref))
  app.use(express.json())
  app.locals.classroomStore = store
  app.locals.classroomSubmissionFiles = submissionFiles
  const resolvePrincipal = req => principals[req.headers['x-check-principal']] || null
  app.locals.resolveClassroomPrincipal = resolvePrincipal
  app.use('/docs', canonicalizeDocsRequest, serveReceivedClassroomSubmission)
  const buildReads = []
  app.use('/api/classroom', createClassroomRouter({ store, submissionFiles, resolvePrincipal,
    readIssuedTemplate: () => assert.fail('Intake asked for a frozen template'),
    resolveSubmissionBuild: async ref => { buildReads.push(ref); return { buildStatus: 'legacy' } },
  }))
  const server = await new Promise(resolve => { const listening = app.listen(0, '127.0.0.1', () => resolve(listening)) })
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  const base = `http://127.0.0.1:${server.address().port}`
  const request = (url, who = 'owner', init = {}) => fetch(base + url, {
    ...init, headers: { 'x-check-principal': who, ...init.headers },
  })
  const upload = `/api/classroom/assignments/${assignmentId}/mine/upload?pagePath=${encodeURIComponent(pagePath)}`
  const response = await request(upload, 'owner', { method: 'POST', body: archive, headers: { 'Content-Type': 'application/zip' } })
  assert.equal(response.status, 200, await response.clone().text())
  const receipt = await response.json()
  assert.equal(receipt.studentId, student.id)
  assert.equal(receipt.pagePath, submissionFiles.pagePath(receipt.archiveFile, pagePath))
  assert.equal(receipt.title, inspection.title)
  assert.equal(receipt.received, true)
  assert.ok(receipt.submittedAt)
  assert.equal(store.getAssignment(assignmentId), null, 'Intake manufactured a registration row')
  assert.equal(store.submissionDocumentOwner(receipt.contentRef).courseId, student.courseId)
  assert.equal(digest(await submissionFiles.read(receipt.contentRef, receipt.archiveFile)), digest(archive))
  const viewed = await request(receipt.pageUrl)
  assert.equal(JSON.parse(viewed.headers.get(PRIVATE_PAGE_IDENTITY_HEADER)).pageSha256, digest(entries[pagePath]))
  const viewedHtml = await viewed.text()
  assert.ok(viewedHtml.includes('tlda-private-page-capture'), 'Received HTML bypassed the existing viewer instrumentation')
  assert.ok(viewedHtml.includes(Buffer.from(entries[pagePath]).toString().split('<body')[1].split('</body>')[0]))
  const info = await (await request(`/docs/${receipt.contentRef}/page-info.json`)).json()
  assert.equal(info[0].file, receipt.pagePath)
  assert.equal(info[0].width, 1041)
  assert.equal(info[0].height, 1000)
  const resource = Object.keys(entries).find(name => /\.(?:png|svg|css)$/i.test(name))
  assert.ok(resource, 'Use a real built hand-in with a figure or stylesheet')
  const resourceUrl = `/docs/${receipt.contentRef}/${submissionFiles.pagePath(receipt.archiveFile, resource).split('/').map(encodeURIComponent).join('/')}`
  const assetResponse = await request(resourceUrl)
  assert.equal(assetResponse.status, 200)
  assert.equal(digest(Buffer.from(await assetResponse.arrayBuffer())), digest(entries[resource]))
  for (const [extension, mime] of [['js', /^(?:text|application)\/javascript\b/], ['css', /^text\/css\b/]]) {
    const member = Object.keys(entries).find(name => name.endsWith(`.${extension}`))
    assert.ok(member, `The real hand-in needs a ${extension} dependency for this check`)
    const url = `/docs/${receipt.contentRef}/${submissionFiles.pagePath(receipt.archiveFile, member).split('/').map(encodeURIComponent).join('/')}`
    const response = await request(url)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), mime)
    assert.equal(digest(Buffer.from(await response.arrayBuffer())), digest(entries[member]))
  }
  const downloaded = await request(receipt.archiveUrl)
  assert.equal(downloaded.status, 200)
  assert.equal(digest(Buffer.from(await downloaded.arrayBuffer())), digest(archive))
  assert.equal((await request(receipt.pageUrl, 'peer')).status, 403)
  assert.equal((await request(receipt.pageUrl, 'instructor')).status, 200)
  assert.equal((await request(receipt.pageUrl, 'nobody')).status, 403)
  const status = await (await request(`/api/classroom/courses/${encodeURIComponent(student.courseId)}/status`)).json()
  assert.ok(status.assignments.some(item => item.id === assignmentId && item.dueAt === null))
  assert.equal(buildReads.includes(receipt.contentRef), false)
  const peerStatus = await (await request(`/api/classroom/courses/${encodeURIComponent(student.courseId)}/status`, 'peer')).json()
  assert.equal(peerStatus.assignments.some(item => item.id === assignmentId), false, 'Another student learned private received metadata')
  const problems = await request(`/api/classroom/assignments/${assignmentId}/problems`, 'instructor')
  assert.equal(problems.status, 200)

  const second = await request(upload, 'owner', { method: 'POST', body: archive, headers: { 'Content-Type': 'application/zip' } })
  assert.equal(second.status, 200)
  const secondReceipt = await second.json()
  assert.equal(secondReceipt.contentRef, receipt.contentRef)
  assert.notEqual(secondReceipt.archiveFile, receipt.archiveFile)
  assert.equal(digest(Buffer.from(await (await request(receipt.archiveUrl)).arrayBuffer())), digest(archive), 'Earlier receipt lost its original archive')
  assert.equal(await (await request(receipt.pageUrl)).text(), viewedHtml, 'Earlier page receipt stopped working')
  const receivedDirectory = path.join(storageRoot, receipt.contentRef, 'received')
  const acceptedFiles = fs.readdirSync(receivedDirectory).sort()
  assert.equal(acceptedFiles.length, 2)
  const accepted = store.getSubmission(assignmentId, student.id)
  store.db.pragma('query_only = ON')
  const failed = await request(upload, 'owner', { method: 'POST', body: archive, headers: { 'Content-Type': 'application/zip' } })
  assert.equal(failed.status, 500)
  assert.match((await failed.json()).error, /readonly/i)
  store.db.pragma('query_only = OFF')
  assert.deepEqual(store.getSubmission(assignmentId, student.id), accepted)
  assert.equal(digest(await submissionFiles.read(receipt.contentRef, secondReceipt.archiveFile)), digest(archive))
  assert.deepEqual(fs.readdirSync(receivedDirectory).sort(), acceptedFiles, 'Unaccepted database-failure archive was not removed')
  fs.renameSync(receivedDirectory, `${receivedDirectory}-held`)
  fs.writeFileSync(receivedDirectory, 'A real filesystem obstruction for the write-failure control')
  const fileFailed = await request(upload, 'owner', { method: 'POST', body: archive, headers: { 'Content-Type': 'application/zip' } })
  assert.equal(fileFailed.status, 500)
  assert.match((await fileFailed.json()).error, /EEXIST|ENOTDIR/)
  assert.deepEqual(store.getSubmission(assignmentId, student.id), accepted)
  fs.unlinkSync(receivedDirectory)
  fs.renameSync(`${receivedDirectory}-held`, receivedDirectory)
  assert.equal((await request(secondReceipt.pageUrl)).status, 200)
  const pages = await submittedPageIdentities({ store, principal: principals.owner, contentRef: receipt.contentRef, submissionFiles })
  assert.equal(pages[0].pageSha256, digest(entries[pagePath]))
  assert.equal(pages[0].file, secondReceipt.pagePath)
  const exported = await buildClassroomExport({ store, principal: principals.owner,
    course: store.getCourse(student.courseId), students: [student],
    assignments: [store.workAssignment(assignmentId, student.courseId)], submissionFiles,
    projectDir: ref => path.join(storageRoot, ref),
    sourceDir: () => assert.fail('Received-file export asked for a project source'),
    readRoomRecords: async () => [], listFeedbackRooms: async () => [],
    resolveSubmissionBuild: () => assert.fail('Received-file export asked for a server build'),
  })
  for (const [name, bytes] of Object.entries(entries)) {
    if (!name.endsWith('/')) assert.equal(digest(exported.files[`${assignmentId}/${student.id}/${name}`]), digest(bytes))
  }
  store.db.prepare("UPDATE students SET layer_scope='common' WHERE id=?").run(student.id)
  assert.equal((await request(receipt.pageUrl, 'peer')).status, 200, 'The existing explicit common-layer opt-in was lost')
  assert.deepEqual(store.db.pragma('foreign_key_check'), [])
  t.diagnostic(JSON.stringify({ originalArchiveSha256: digest(archive), receivedMembers: Object.keys(entries).length,
    unregistered: true, receiptAfterStorage: true, privateIsolation: true, explicitCommonAccess: true,
    storageFailurePreservedAcceptedWork: true, proof: 'isolated retained-data integration; not live UI acceptance' }))
})
