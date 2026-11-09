import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import Database from 'better-sqlite3'
import { unzipSync } from 'fflate'
import WebSocket from 'ws'
import { getTlsyncProtocolVersion } from '@tldraw/sync-core'
import { createClassroomBackend } from '../server/classroom-app.mjs'
import { syncSchema, flushAllRooms } from '../server/lib/sync-rooms.mjs'
import { studentOverlayRoomId } from '../shared/classroom-rooms.mjs'
import { transitionMacRoleConfig } from '../cli/lib/config-apply-mac-role.mjs'
import { classroomFfmpegBinary } from '../server/lib/recording-audio-clip.mjs'

const snapshot = process.env.CLASSROOM_INTAKE_DB_SNAPSHOT
const builtZip = process.env.CLASSROOM_INTAKE_BUILT_ZIP
const retainedFiles = process.env.CLASSROOM_BACKEND_RETAINED_FILES
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

// Real stored persons and producer output, never authored HTML or new courses.
// The principal seam measures admission in this isolated integration check;
// deployed acceptance must additionally use an existing real browser session.
test('independent Classroom receives a real hand-in and refuses other persons without writer services', {
  skip: !snapshot || !builtZip ? 'Requires a retained Classroom backup and real producer-built ZIP' : false,
}, async t => {
  const root = fs.mkdtempSync(join(os.tmpdir(), 'classroom-backend-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const database = join(root, 'classroom.db')
  const original = new Database(snapshot, { readonly: true })
  await original.backup(database)
  original.close()
  const filesRoot = join(root, 'documents')
  fs.mkdirSync(filesRoot)
  if (retainedFiles) fs.cpSync(retainedFiles, filesRoot, { recursive: true })
  const previousToken = process.env.TLDA_TOKEN_AGENT
  process.env.TLDA_TOKEN_AGENT = randomUUID()
  t.after(() => { if (previousToken == null) delete process.env.TLDA_TOKEN_AGENT; else process.env.TLDA_TOKEN_AGENT = previousToken })
  const backend = createClassroomBackend({ database, filesRoot, roomsRoot: filesRoot, clientLogFile: join(root, 'client.log'),
    readerUrls: ['https://reader.example/'],
    buildInfoPath: join(root, 'missing-build-info.json') })
  t.after(() => backend.close())
  const { store, app, server } = backend
  const owner = store.getStudent(store.db.prepare("SELECT id FROM students WHERE active=1 AND course_id LIKE 'preview-%' AND layer_scope='student' ORDER BY id LIMIT 1").get().id)
  const peer = store.listStudents(owner.courseId).find(row => row.id !== owner.id)
  const teacher = store.listInstructors(owner.courseId)[0]
  const foreign = store.db.prepare('SELECT id,course_id AS courseId FROM instructors WHERE active=1 AND course_id<>? ORDER BY id LIMIT 1').get(owner.courseId)
  assert.ok(peer && teacher && foreign, 'The retained data needs existing peer and cross-course instructor controls')
  const principals = {
    owner: { role: 'student', studentId: owner.id, courseId: owner.courseId },
    peer: { role: 'student', studentId: peer.id, courseId: owner.courseId },
    teacher: { role: 'instructor', instructorId: teacher.id, courseId: owner.courseId },
    foreign: { role: 'instructor', instructorId: foreign.id, courseId: foreign.courseId },
  }
  app.locals.resolveClassroomPrincipal = req => principals[req.headers['x-check-principal']] || null
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const request = (path, who = 'owner', init = {}) => fetch(base + path, { ...init,
    headers: { 'x-check-principal': who, ...init.headers } })
  const archive = fs.readFileSync(builtZip), entries = unzipSync(archive)
  const entry = Object.keys(entries).find(name => !name.includes('/') && name.endsWith('.html'))
  assert.ok(entry)
  const assignment = `backend-intake-${randomUUID()}`
  const response = await request(`/api/classroom/assignments/${assignment}/mine/upload?pagePath=${encodeURIComponent(entry)}`, 'owner', {
    method: 'POST', headers: { 'content-type': 'application/zip' }, body: archive,
  })
  assert.equal(response.status, 200, await response.clone().text())
  const receipt = await response.json()
  assert.equal(store.getAssignment(assignment), null)
  assert.equal(digest(await backend.app.locals.classroomSubmissionFiles.read(receipt.contentRef, receipt.archiveFile)), digest(archive))
  for (const who of ['owner', 'teacher']) {
    const page = await request(receipt.pageUrl, who)
    assert.equal(page.status, 200, await page.clone().text())
    assert.match(await page.text(), /tlda-private-page-capture/)
    const metadata = await request(`/api/projects/${receipt.contentRef}`, who)
    assert.equal(metadata.status, 200)
    assert.equal((await metadata.json()).pageInfo[0].file, receipt.pagePath)
  }
  for (const who of ['peer', 'foreign', 'anonymous']) {
    for (const path of [receipt.pageUrl, `/api/projects/${receipt.contentRef}`, receipt.archiveUrl]) {
      const denied = await request(path, who)
      assert.ok([401, 403, 404].includes(denied.status), `${who} ${path}: ${denied.status}`)
      await denied.arrayBuffer()
    }
  }
  const asset = Object.keys(entries).find(name => name.endsWith('.png'))
  assert.ok(asset)
  const assetResponse = await request(`/docs/${receipt.contentRef}/${backend.app.locals.classroomSubmissionFiles.pagePath(receipt.archiveFile, asset)}`)
  assert.equal(assetResponse.status, 200)
  assert.equal(digest(Buffer.from(await assetResponse.arrayBuffer())), digest(entries[asset]))
  const upgrade = (room, who) => new Promise((resolve, reject) => {
    const ws = new WebSocket(base.replace(/^http/, 'ws') + `/sync/${encodeURIComponent(room)}?sessionId=${randomUUID()}`, { headers: { 'x-check-principal': who } })
    ws.once('open', () => { ws.close(); resolve(101) })
    ws.once('unexpected-response', (_req, res) => { res.resume(); ws.terminate(); resolve(res.statusCode) })
    ws.once('error', error => { if (!/before the connection was established/.test(error.message)) reject(error) })
  })
  const room = `doc-${receipt.contentRef}`
  assert.equal(await upgrade(room, 'owner'), 101)
  assert.equal(await upgrade(room, 'teacher'), 101)
  for (const who of ['peer', 'foreign', 'anonymous']) assert.equal(await upgrade(room, who), 403, `${who} submission room`)
  const privateRoom = studentOverlayRoomId(room, owner.id)
  assert.equal(await upgrade(privateRoom, 'owner'), 101)
  assert.equal(await upgrade(privateRoom, 'teacher'), 101)
  assert.equal(await upgrade(privateRoom, 'foreign'), 403, 'another course instructor cannot enter the private overlay')
  assert.equal(await upgrade(privateRoom, 'peer'), 403)
  if (retainedFiles) {
    const returned = store.db.prepare(`SELECT s.content_ref AS contentRef,s.student_id AS studentId,a.solutions_doc_key AS solutionsDocKey
      FROM submissions s JOIN students st ON st.id=s.student_id JOIN assignments a ON a.id=s.assignment_id
      WHERE st.course_id=? AND s.grading_status='returned' ORDER BY s.student_id LIMIT 1`).get(owner.courseId)
    assert.ok(returned)
    principals.returned = { role: 'student', studentId: returned.studentId, courseId: owner.courseId }
    const pages = backend.files.readPages(returned.contentRef)
    assert.ok(pages.length)
    const oldPage = await request(`/docs/${returned.contentRef}/${pages[0].file}`, 'returned')
    assert.equal(oldPage.status, 200, await oldPage.clone().text())
    assert.match(await oldPage.text(), /tlda-private-page-capture/)
    const manifestPath = `/docs/${returned.solutionsDocKey}/document-manifest.json`
    const manifestResponse = await request(manifestPath, 'returned')
    assert.equal(manifestResponse.status, 200, 'The normal returned reader requires its private manifest')
    const manifest = await manifestResponse.json()
    const storedManifest = JSON.parse(fs.readFileSync(join(filesRoot, returned.solutionsDocKey, 'output', 'document-manifest.json')))
    assert.deepEqual(manifest.pages.map(page => page.file), backend.files.readPages(returned.solutionsDocKey).map(page => page.file))
    assert.equal(manifest.view.kind, storedManifest.view.kind)
    assert.equal(manifest.source.root, undefined)
    assert.equal(manifest.view.capabilities.sourceMapping, false)
    assert.deepEqual(manifest.assets, [])
    assert.equal(manifestResponse.headers.get('cache-control'), 'private, no-store')
    const indexPath = join(filesRoot, returned.solutionsDocKey, 'output', 'page-info.json')
    const originalIndex = fs.readFileSync(indexPath)
    try {
      // Another actual retained document is not an entitled solution page.
      // Changing only the copied index tests filtering, not an authored page.
      fs.writeFileSync(indexPath, JSON.stringify([...JSON.parse(originalIndex), pages[0]]))
      const filtered = await request(manifestPath, 'returned')
      assert.equal(filtered.status, 200)
      assert.deepEqual((await filtered.json()).pages, manifest.pages)
    } finally { fs.writeFileSync(indexPath, originalIndex) }
    const teacherManifest = await request(manifestPath, 'teacher')
    assert.equal(teacherManifest.status, 200)
    await teacherManifest.arrayBuffer()
    for (const who of ['foreign', 'anonymous']) {
      const denied = await request(manifestPath, who)
      assert.equal(denied.status, 403, `${who}: retained reader manifest`)
      await denied.arrayBuffer()
    }
    const rawSnapshot = fs.readFileSync(join(filesRoot, `${returned.solutionsDocKey}::student::${returned.studentId}`, 'sync-snapshot.json'))
    const snapshot = JSON.parse(rawSnapshot)
    const sticky = snapshot.documents.map(row => row.state).find(row => row.type === 'av-sticky')
    assert.ok(sticky, 'Use the actual saved returned recording sticky')
    const recordingUrl = `/api/projects/${sticky.props.doc}/recording-draft/${sticky.props.recordingId}`
    const meta = await request(recordingUrl, 'returned')
    assert.equal(meta.status, 200, await meta.clone().text())
    const originalMeta = fs.readFileSync(join(filesRoot, sticky.props.doc, 'recordings', `${sticky.props.recordingId}.json`))
    const got = await meta.json()
    const stored = JSON.parse(originalMeta)
    for (const key of Object.keys(stored)) assert.deepEqual(got[key], stored[key], `retained recording ${key}`)
    // This actual retained take has HTML snapshots, not a versioned SVG.
    // It must refuse a requested SVG identity instead of reading today's page.
    const svgUrl = recordingUrl + `/svg-page?shape=${encodeURIComponent(sticky.id)}&version=1234567`
    const absentSvg = await request(svgUrl, 'returned')
    assert.equal(absentSvg.status, 404)
    assert.match((await absentSvg.json()).error, /not present in the readable saved recording/)
    for (const who of ['foreign', 'anonymous']) {
      const denied = await request(svgUrl, who)
      assert.equal(denied.status, 403, `${who}: retained SVG recording gate`)
      await denied.arrayBuffer()
    }
    const audio = await request(recordingUrl + '/audio', 'returned')
    assert.equal(audio.status, 200)
    const audioBytes = fs.readFileSync(join(filesRoot, sticky.props.doc, 'recordings', `${sticky.props.recordingId}.audio`))
    assert.equal(digest(Buffer.from(await audio.arrayBuffer())), digest(audioBytes))
    const range = await request(recordingUrl + '/audio', 'returned', { headers: { range: 'bytes=0-31' } })
    assert.equal(range.status, 206)
    assert.equal(digest(Buffer.from(await range.arrayBuffer())), digest(audioBytes.subarray(0, 32)))
    for (const who of ['foreign', 'anonymous']) {
      const denied = await request(recordingUrl, who)
      assert.equal(denied.status, 403, `${who}: retained recording`)
      await denied.arrayBuffer()
    }
    const oldRoom = studentOverlayRoomId(`doc-${returned.solutionsDocKey}`, returned.studentId)
    assert.equal(await upgrade(oldRoom, 'returned'), 101)
    assert.equal(await upgrade(oldRoom, 'foreign'), 403)
    const hydrated = await new Promise((resolve, reject) => {
      const ws = new WebSocket(base.replace(/^http/, 'ws') + `/sync/${encodeURIComponent(oldRoom)}?sessionId=${randomUUID()}`, { headers: { 'x-check-principal': 'returned' } })
      const timeout = setTimeout(() => { ws.terminate(); reject(new Error('Retained room handshake did not return its saved records')) }, 5000)
      ws.once('open', () => ws.send(JSON.stringify({ type: 'connect', connectRequestId: randomUUID(), lastServerClock: 0,
        protocolVersion: getTlsyncProtocolVersion(), schema: syncSchema.serialize() })))
      ws.on('message', bytes => {
        const message = JSON.parse(bytes.toString())
        if (message.type !== 'connect') return
        clearTimeout(timeout); ws.close(); resolve(message)
      })
      ws.once('error', error => { clearTimeout(timeout); reject(error) })
    })
    assert.equal(hydrated.isReadonly, false)
    assert.deepEqual(hydrated.diff[sticky.id][1], sticky, 'The real sync protocol hydrates the stored returned sticky unchanged')
    assert.deepEqual(fs.readFileSync(join(filesRoot, `${returned.solutionsDocKey}::student::${returned.studentId}`, 'sync-snapshot.json')), rawSnapshot)
    assert.deepEqual(fs.readFileSync(join(filesRoot, sticky.props.doc, 'recordings', `${sticky.props.recordingId}.json`)), originalMeta)
    const thread = sticky.meta.thread
    assert.ok(thread.assignmentId && thread.problemId && thread.bookRoomId)
    const send = await request(`/api/classroom/assignments/${thread.assignmentId}/submissions/${encodeURIComponent(returned.studentId)}/return-sticky`, 'teacher', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ problemId: thread.problemId, bookRoomId: thread.bookRoomId, sticky }),
    })
    assert.equal(send.status, 200, await send.clone().text())
    const sent = (await send.json()).returnedSticky
    flushAllRooms()
    const saved = JSON.parse(fs.readFileSync(join(backend.files.roomDirectory(sent.roomId), 'sync-snapshot.json')))
    assert.ok(saved.documents.some(row => row.state.id === sent.shapeId && row.state.props.recordingId === sent.recordingId), 'The verified return is in the durable room snapshot')
    const copiedAudio = await request(`/api/projects/${sticky.props.doc}/recording-draft/${sent.recordingId}/audio`, 'returned')
    assert.equal(copiedAudio.status, 200)
    assert.equal(digest(Buffer.from(await copiedAudio.arrayBuffer())), digest(audioBytes))
    // Reuse the actual retained take and its nested/prelude bytes on the real
    // newly received archive, without creating a registered assignment row.
    const newRecordings = join(filesRoot, receipt.contentRef, 'recordings')
    fs.mkdirSync(newRecordings, { recursive: true })
    for (const file of fs.readdirSync(join(filesRoot, sticky.props.doc, 'recordings'))) {
      const bytes = fs.readFileSync(join(filesRoot, sticky.props.doc, 'recordings', file))
      if (file.endsWith('.json')) {
        const metadata = JSON.parse(bytes.toString().replaceAll(sticky.props.doc, receipt.contentRef))
        metadata.room = studentOverlayRoomId(room, teacher.id)
        fs.writeFileSync(join(newRecordings, file), JSON.stringify(metadata))
      } else fs.writeFileSync(join(newRecordings, file), bytes)
    }
    const receivedSticky = { ...sticky, props: { ...sticky.props, doc: receipt.contentRef } }
    const returnBody = { problemId: receipt.answerIds[0], bookRoomId: room, sticky: receivedSticky }
    const returnPath = `/api/classroom/assignments/${assignment}/submissions/${encodeURIComponent(owner.id)}/return-sticky`
    for (const who of ['owner', 'peer', 'foreign', 'anonymous']) {
      const refused = await request(returnPath, who, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(returnBody) })
      assert.ok([401, 403].includes(refused.status), `${who} cannot return another person's marking`)
      await refused.arrayBuffer()
    }
    const unrelated = await request(returnPath, 'teacher', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...returnBody, bookRoomId: `doc-${returned.solutionsDocKey}` }) })
    assert.equal(unrelated.status, 409); await unrelated.arrayBuffer()
    assert.equal(store.getSubmission(assignment, owner.id, { includeDrafts: true }).gradingStatus, 'ungraded')
    const returnedFile = await request(returnPath, 'teacher', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(returnBody) })
    assert.equal(returnedFile.status, 200, await returnedFile.clone().text())
    const receivedCopy = (await returnedFile.json()).returnedSticky
    assert.equal(receivedCopy.roomId, privateRoom)
    assert.equal(store.getAssignment(assignment), null)
    const copyPath = `/api/projects/${receipt.contentRef}/recording-draft/${receivedCopy.recordingId}`
    const receivedAudio = await request(copyPath + '/audio', 'owner')
    assert.equal(receivedAudio.status, 200)
    assert.equal(digest(Buffer.from(await receivedAudio.arrayBuffer())), digest(audioBytes))
    const copiedMeta = await (await request(copyPath, 'owner')).json()
    if (stored.prelude) {
      assert.notEqual(copiedMeta.prelude.recordingId, stored.prelude.recordingId)
      const beforePrelude = fs.readFileSync(join(newRecordings, `${stored.prelude.recordingId}.audio`))
      const afterPrelude = await request(`/api/projects/${receipt.contentRef}/recording-draft/${copiedMeta.prelude.recordingId}/audio`, 'owner')
      assert.equal(afterPrelude.status, 200)
      assert.equal(digest(Buffer.from(await afterPrelude.arrayBuffer())), digest(beforePrelude))
    }
    const peerAudio = await request(copyPath + '/audio', 'peer')
    assert.equal(peerAudio.status, 403); await peerAudio.arrayBuffer()
    // A public-file lecture keeps the existing instructor-private-layer
    // carrier. It has storage, not a registered project or a new course row.
    const publicDocument = 'published-lecture-admission-control'
    const lectureRoom = studentOverlayRoomId(`doc-${publicDocument}`, teacher.id)
    assert.equal(backend.files.knownDocument(publicDocument), false)
    assert.equal(await upgrade(lectureRoom, 'teacher'), 101)
    for (const who of ['owner', 'foreign', 'anonymous']) assert.equal(await upgrade(lectureRoom, who), 403)
    assert.equal(await upgrade(studentOverlayRoomId(`doc-${publicDocument}`, owner.id), 'owner'), 101)
    assert.equal(await upgrade(`doc-${publicDocument}`, 'owner'), 403, 'An unowned public Class room has no stored course carrier')
    const lectureId = `rec-${randomUUID()}`
    const lecture = { ...stored, id: lectureId, doc: publicDocument, room: lectureRoom }
    delete lecture.answer; delete lecture.parent; delete lecture.prelude
    const lecturePath = `/api/projects/${publicDocument}/recording/${lectureId}`
    const createLecture = await request(`/api/projects/${publicDocument}/recording`, 'teacher', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(lecture),
    })
    assert.equal(createLecture.status, 200, await createLecture.clone().text()); await createLecture.arrayBuffer()
    const uploadAudio = await request(lecturePath + '/audio', 'teacher', { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: audioBytes })
    assert.equal(uploadAudio.status, 200, await uploadAudio.clone().text()); await uploadAudio.arrayBuffer()
    const interval = { startMs: 0, endMs: Math.min(1000, stored.duration_ms) }
    assert.ok(interval.endMs > 0)
    for (const who of ['owner', 'peer', 'foreign', 'anonymous']) {
      for (const path of [`/api/projects/${publicDocument}/recording-draft/${lectureId}`, `/api/projects/${publicDocument}/recording-draft/${lectureId}/audio`]) {
        const denied = await request(path, who); assert.equal(denied.status, 403, `${who}: private lecture bytes`); await denied.arrayBuffer()
      }
      const denied = await request(lecturePath + '/propose-interval', who, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...interval, role: 'instructor', courseId: owner.courseId }) })
      assert.equal(denied.status, 403); await denied.arrayBuffer()
    }
    const propose = await request(lecturePath + '/propose-interval', 'teacher', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(interval) })
    assert.equal(propose.status, 200, await propose.clone().text())
    assert.equal((await propose.json()).proposedBy, `classroom:${teacher.id}`)
    const premature = await request(lecturePath + '/publish', 'teacher', { method: 'POST' })
    assert.equal(premature.status, 409); await premature.arrayBuffer()
    const unpublished = await request(lecturePath, 'owner')
    assert.equal(unpublished.status, 404); await unpublished.arrayBuffer()
    const confirm = await request(lecturePath + '/owner-interval', 'teacher', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(interval) })
    assert.equal(confirm.status, 200); await confirm.arrayBuffer()
    const rawLecturePath = join(filesRoot, publicDocument, 'recordings', `${lectureId}.audio`)
    const rawBeforePublish = digest(fs.readFileSync(rawLecturePath))
    const publish = await request(lecturePath + '/publish', 'teacher', { method: 'POST' })
    assert.equal(publish.status, 200, await publish.clone().text())
    assert.equal((await publish.json()).committedBy, `classroom:${teacher.id}`)
    const published = await request(lecturePath, 'owner')
    assert.equal(published.status, 200, await published.clone().text())
    assert.equal((await published.json()).duration_ms, interval.endMs)
    const publishedAudio = await request(lecturePath + '/audio', 'owner', { headers: { range: 'bytes=0-31' } })
    assert.equal(publishedAudio.status, 206); assert.ok((await publishedAudio.arrayBuffer()).byteLength)
    const intervalAudio = join(filesRoot, publicDocument, 'recordings', 'publication', `${lectureId}.audio`)
    const ffmpeg = classroomFfmpegBinary()
    const decoded = execFileSync(ffmpeg, ['-v', 'error', '-i', intervalAudio,
      '-f', 's16le', '-ac', '1', '-ar', '16000', 'pipe:1'], { maxBuffer: 16 * 1024 * 1024 })
    const decodedMs = decoded.length / (16000 * 2) * 1000
    assert.ok(decodedMs > 0 && decodedMs <= interval.endMs + 100, `Decoded interval duration ${decodedMs} ms`)
    const ffprobe = dirname(ffmpeg) === '.' ? 'ffprobe' : join(dirname(ffmpeg), 'ffprobe')
    const packets = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-show_packets', '-show_entries',
      'packet=pts_time,duration_time', '-of', 'json', rawLecturePath], { encoding: 'utf8' })).packets
    const selectedPackets = packets.map(packet => ({ start: Number(packet.pts_time) * 1000,
      end: (Number(packet.pts_time) + Number(packet.duration_time)) * 1000 }))
      .filter(packet => Number.isFinite(packet.start) && Number.isFinite(packet.end)
        && packet.start < interval.endMs && packet.end > interval.startMs)
    assert.ok(selectedPackets.length > 0, 'The selected source interval contains actual audio packets')
    const availableTimelineMs = Math.min(interval.endMs, Math.max(...selectedPackets.map(packet => packet.end))) - interval.startMs
    const format = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', intervalAudio], { encoding: 'utf8' })).format
    const outputTimelineMs = Number(format.duration) * 1000
    assert.ok(Number.isFinite(outputTimelineMs) && Math.abs(outputTimelineMs - availableTimelineMs) <= 80,
      `The clip timeline ${outputTimelineMs} ms must preserve the source packet span ${availableTimelineMs} ms, including its gaps`)
    assert.equal(digest(fs.readFileSync(rawLecturePath)), rawBeforePublish, 'Publication never replaces the raw audio')
    assert.equal(digest(fs.readFileSync(join(filesRoot, sticky.props.doc, 'recordings', `${sticky.props.recordingId}.json`))), digest(originalMeta))
    assert.equal(digest(fs.readFileSync(join(filesRoot, sticky.props.doc, 'recordings', `${sticky.props.recordingId}.audio`))), digest(audioBytes))
    t.diagnostic(JSON.stringify({ intervalMs: interval.endMs, decodedMs, availableTimelineMs, outputTimelineMs, originalAudioSha256: rawBeforePublish,
      publishedAudioSha256: digest(fs.readFileSync(intervalAudio)), rawUnchanged: true }))
    for (const who of ['foreign', 'anonymous']) {
      const denied = await request(lecturePath, who); assert.equal(denied.status, 403); await denied.arrayBuffer()
    }
    assert.equal(backend.files.readProject(publicDocument), null, 'Recording did not register a project')
    t.diagnostic(JSON.stringify({ retainedPage: pages[0].file, retainedShapeId: sticky.id, recordingSha256: digest(originalMeta), audioSha256: digest(audioBytes), rangedAudio: true }))
  } else t.diagnostic('Retained output/snapshot/recording bytes not supplied; that proof remains open')
  const studentRowsBeforeTransfer = store.db.prepare('SELECT * FROM students ORDER BY id').all()
  const transferResponse = await request(`/api/classroom/courses/${encodeURIComponent(owner.courseId)}/device-transfer`, 'owner', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ returnPath: `/?assignment=${assignment}` }),
  })
  assert.equal(transferResponse.status, 201, await transferResponse.clone().text())
  const transfer = await transferResponse.json(), transferUrl = new URL(transfer.transferUrl)
  assert.equal(transferUrl.origin, 'https://reader.example')
  assert.equal(transferUrl.pathname, '/app.html')
  assert.equal(transferUrl.searchParams.get('assignment'), assignment)
  const redeemPath = `/api/classroom/courses/${encodeURIComponent(owner.courseId)}/device-transfer/redeem`
  const redeem = await request(redeemPath, 'anonymous', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ transferCode: transferUrl.searchParams.get('transfer') }) })
  assert.equal(redeem.status, 200, await redeem.clone().text()); await redeem.arrayBuffer()
  assert.deepEqual(store.db.prepare('SELECT * FROM students ORDER BY id').all(), studentRowsBeforeTransfer)
  for (const path of ['/api/fleet', '/api/projects', '/source-sync', '/api/projects/x/source', '/nats']) {
    const absent = await request(path)
    assert.equal(absent.status, 404, path)
    await absent.arrayBuffer()
  }
  assert.equal((await (await request('/api/health')).json()).service, 'classroom')
  // Exercise the normal configuration transition's recovery ordering with
  // this accepted real hand-in still in the copied database. It must restore
  // only the declaration; a database rewind would destroy newer received work.
  const declaration = join(root, 'preview-server.json')
  const priorDeclaration = JSON.stringify({ tokenGating: true })
  fs.writeFileSync(declaration, priorDeclaration)
  const recovery = []
  await assert.rejects(transitionMacRoleConfig({
    install: async () => fs.writeFileSync(declaration, JSON.stringify({ tokenGating: true, serverEntry: 'classroom' })),
    stop: async () => { recovery.push('stop') },
    start: async () => {
      const selected = JSON.parse(fs.readFileSync(declaration)).serverEntry || 'unified'
      recovery.push(`start:${selected}`)
      assert.equal(store.getSubmission(assignment, owner.id).contentRef, receipt.contentRef, 'Newly received data survives both starts')
      assert.equal(digest(await app.locals.classroomSubmissionFiles.read(receipt.contentRef, receipt.archiveFile)), digest(archive))
    },
    verify: async rollback => { if (!rollback) throw new Error('Controlled Classroom entry acceptance failure') },
    restore: async () => { recovery.push('restore'); fs.writeFileSync(declaration, priorDeclaration) },
  }), /previous role configuration restored and verified/)
  assert.deepEqual(recovery, ['stop', 'start:classroom', 'stop', 'restore', 'start:unified'])
  assert.equal(fs.readFileSync(declaration, 'utf8'), priorDeclaration)
  t.diagnostic(JSON.stringify({ realBuiltMembers: Object.keys(entries).length, archiveSha256: digest(archive),
    proof: 'isolated backend integration with retained persons; deployed user-path proof remains required' }))
})
