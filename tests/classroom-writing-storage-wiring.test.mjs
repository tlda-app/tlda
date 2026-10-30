import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { randomUUID, createHash } from 'node:crypto'
import Database from 'better-sqlite3'
import express from 'express'
import ts from 'typescript'
import { unzipSync } from 'fflate'
import { ClassroomStore } from '../server/lib/classroom-store.mjs'
import { createClassroomSubmissionFiles } from '../server/lib/classroom-submission-files.mjs'
import { canonicalizeDocsRequest } from '../server/lib/classroom-doc-assets.mjs'
import { initProjectStore, closeProjectStore, liveProjectDir } from '../server/lib/project-store.mjs'
import { createClassroomRouter, serveReceivedClassroomSubmission } from '../server/routes/classroom.mjs'

const snapshot = process.env.CLASSROOM_INTAKE_DB_SNAPSHOT
const builtZip = process.env.CLASSROOM_INTAKE_BUILT_ZIP
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

// Execute the actual writing composition's storage declaration and route
// mounts, without starting its unrelated fleet/build services. No storage is
// injected by the check: the production statements create and connect it.
test('writing assembly shares received storage between actual upload and document routes', {
  skip: !snapshot || !builtZip ? 'Requires a retained Classroom backup and real producer-built ZIP' : false,
}, async t => {
  const root = fs.mkdtempSync(join(os.tmpdir(), 'classroom-writing-storage-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const database = join(root, 'classroom.db')
  const original = new Database(snapshot, { readonly: true })
  await original.backup(database)
  original.close()
  const store = new ClassroomStore(database)
  t.after(() => store.close())
  await initProjectStore(join(root, 'documents'))
  t.after(() => closeProjectStore())
  const student = store.getStudent(store.db.prepare("SELECT id FROM students WHERE active=1 AND course_id LIKE 'preview-%' AND layer_scope='student' ORDER BY id LIMIT 1").get().id)
  const principal = { role: 'student', studentId: student.id, courseId: student.courseId }
  const app = express()
  app.use(express.json())
  app.locals.classroomStore = store
  app.locals.resolveClassroomPrincipal = () => principal
  app.locals.classroomReaderUrls = []
  app.use('/docs', canonicalizeDocsRequest)
  const source = fs.readFileSync(new URL('../server/unified-server.mjs', import.meta.url), 'utf8')
  const parsed = ts.createSourceFile('unified-server.mjs', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const statements = parsed.statements.map(node => node.getText(parsed))
  const declaration = statements.find(text => /^const classroomSubmissionFiles\s*=/.test(text))
  const local = statements.find(text => /^app\.locals\.classroomSubmissionFiles\s*=/.test(text))
  const apiMount = statements.find(text => text.startsWith("app.use('/api/classroom', createClassroomRouter("))
  const docsMount = statements.find(text => text === "app.use('/docs', serveReceivedClassroomSubmission)")
  assert.ok(declaration && local && apiMount && docsMount, 'Read the production storage wiring and mounts, not a duplicate assembly')
  let apiFiles
  const context = vm.createContext({ app, classroomStore: store, createClassroomSubmissionFiles, liveProjectDir,
    serveReceivedClassroomSubmission,
    // This seam selects an existing copied person only; it supplies no files,
    // root or storage local and cannot repair the composition under test.
    createClassroomRouter: options => {
      apiFiles = options.submissionFiles
      return createClassroomRouter({ ...options, resolvePrincipal: () => principal })
    },
  })
  vm.runInContext(`${declaration}\n${apiMount}\n${docsMount}`, context)
  assert.ok(apiFiles, 'The production upload mount must receive the declared storage')
  const server = await new Promise(resolve => { const running = app.listen(0, '127.0.0.1', () => resolve(running)) })
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  const base = `http://127.0.0.1:${server.address().port}`
  const archive = fs.readFileSync(builtZip), entries = unzipSync(archive)
  const entry = Object.keys(entries).find(name => !name.includes('/') && name.endsWith('.html'))
  assert.ok(entry)
  const upload = await fetch(`${base}/api/classroom/assignments/writing-wiring-${randomUUID()}/mine/upload?pagePath=${encodeURIComponent(entry)}`, {
    method: 'POST', headers: { 'content-type': 'application/zip' }, body: archive,
  })
  assert.equal(upload.status, 200, await upload.clone().text())
  const receipt = await upload.json()
  // The exact omitted-local state from the rejected candidate: accepted
  // upload, then a real received-page 500. This calibrates the repair check.
  assert.equal(app.locals.classroomSubmissionFiles, undefined)
  const failed = await fetch(base + receipt.pageUrl)
  assert.equal(failed.status, 500)
  assert.match((await failed.json()).error, /submission storage is not configured/)
  vm.runInContext(local, context)
  assert.equal(app.locals.classroomSubmissionFiles, apiFiles, 'The actual writing statements share one storage instance')
  const viewed = await fetch(base + receipt.pageUrl)
  assert.equal(viewed.status, 200, await viewed.clone().text())
  assert.match(await viewed.text(), /tlda-private-page-capture/)
  const member = Object.keys(entries).find(name => name.endsWith('.png'))
  assert.ok(member)
  const assetPath = apiFiles.pagePath(receipt.archiveFile, member)
  const resource = await fetch(`${base}/docs/${receipt.contentRef}/${assetPath}`)
  assert.equal(resource.status, 200)
  assert.equal(digest(Buffer.from(await resource.arrayBuffer())), digest(entries[member]))
  t.diagnostic(JSON.stringify({ upload: 200, omittedStoragePage: 500, productionWiringPage: 200, resourceBytesUnchanged: true }))
})
