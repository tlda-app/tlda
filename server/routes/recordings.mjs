import express, { Router } from 'express'
import { existsSync, readFileSync, readdirSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { join, basename, dirname } from 'node:path'
import { requireRead, requireOperatorWrite } from '../lib/auth.mjs'
import { answerThreadAccess } from '../../shared/classroom-rooms.mjs'
import { roomAccessFor } from '../lib/room-access.mjs'
import { threadAuthorBelongsToAnswer, threadLayerAuthor } from '../../shared/thread-layer-author.mjs'
import { classroomPrincipal } from './classroom-api.mjs'
import { clipRecordingData, readRecordingPublication, writeCandidateClip, writeOwnerInterval, writePublishedRecording } from '../lib/recording-publication.mjs'
import { classroomRecordingAccess } from '../lib/classroom-recording-access.mjs'

export function recordingDecidesByRoom(req) {
  if (req.method === 'POST') return /^\/recording(\/[^/]+\/audio)?$/.test(req.path)
  if (req.method === 'GET' || req.method === 'HEAD') return /^\/recording-draft\/[^/]+(\/audio)?$/.test(req.path)
  return false
}

export function sendRecordingAudio(res, audioPath, metaPath) {
  let mime = 'audio/webm'
  if (existsSync(metaPath)) {
    try {
      mime = (JSON.parse(readFileSync(metaPath, 'utf8')).audioMime || mime).split(';')[0]
    } catch { /* a corrupt meta file must not make the audio unplayable */ }
  }
  res.type(mime)
  return res.sendFile(basename(audioPath), { root: dirname(audioPath), acceptRanges: true, dotfiles: 'deny' }, (error) => {
    if (!error || res.headersSent) return
    // Carry sendFile's OWN status. A first version of this returned 500 for
    // everything, which turned a client asking for a range past the end of the
    // file -- an ordinary, correct thing for a player to do while seeking --
    // into a server error. Caught only once the test stopped exercising a copy
    // of this handler and imported the real one.
    const status = error.status || error.statusCode || 500
    if (status === 416) return res.status(416).end()
    res.status(status).json({ error: `Audio read failed: ${error.message}` })
  })
}

export function createRecordingRouter({ projectDir, readProject, materializeAudioClip, standaloneClassroom = false, sendRecordedSvg = null } = {}) {
  if (typeof projectDir !== 'function' || typeof readProject !== 'function') throw new Error('Recording storage requires an explicit document directory and reader')
  const router = Router()
  // --- Lecture recordings (voice-classroom M1) ---
  // Stored under server/projects/{name}/recordings/:
  //   {id}.json   — metadata + timestamped stroke/camera events
  //   {id}.audio  — raw audio blob (webm/opus or mp4)

  function recordingsDir(name) {
    return join(projectDir(name), 'recordings')
  }

  /** The resolved identity, through whatever resolver the app installed. */
  function classroomPrincipalFor(req, store) {
    const resolve = req.app?.locals?.resolveClassroomPrincipal || classroomPrincipal
    return resolve(req, store)
  }

  /**
   * May this caller take part in the thread on `answer`?
   *
   * A lecture keeps `requireOperatorWrite`, which is right for it — a lecture belongs to the
   * person who gave it. A thread layer does not: Skip, *"its a thread anyone can
   * reply to anything"*, so the student whose answer it is has to be able to read
   * the instructor's layer and add one of their own. Reading it is not optional,
   * because replying to a layer means warping against its playhead.
   *
   * `null` means "not a thread layer", so the caller falls back to the rw rule
   * and nothing about lectures changes.
   */
  function answerThreadWriteAccess(req, answer) {
    if (!answer?.submissionRoomId) return null
    const store = req.app?.locals?.classroomStore
    if (!store) return 'deny'
    const room = String(answer.submissionRoomId)
    // Same two spellings the sync gate resolves, for the same reason: the room
    // carries a `doc-` prefix the submissions record does not.
    const submission = store.submissionDocumentOwner(room)
      || store.submissionDocumentOwner(room.replace(/^doc-/, ''))
    const principal = classroomPrincipalFor(req, store)
    if (principal?.role === 'instructor' && (!submission || !store.isInstructorOf(principal, submission.courseId))) return 'deny'
    return answerThreadAccess({
      principal,
      submissionOwnerId: submission?.studentId ?? null,
    })
  }

  /**
   * Lectures admit any caller the bearer admitted. A thread layer admits only a
   * thread participant by identity — never the bearer alone. A bearer that could
   * file an answer layer would store a row no participant could have written
   * (`answerThreadWriteAccess` denies it; the store names no owner for it), and
   * the stamping below would then have to either refuse what the gate admitted
   * or store an authorless layer that answers nothing about who said it.
   */
  function allowRwOrAnswerThread(req, answer) {
    const thread = answerThreadWriteAccess(req, answer)
    if (thread !== null) return thread === 'write'
    return !!req.identity
  }

  function readRecordingMeta(dir, id) {
    const metaPath = join(dir, `${id}.json`)
    if (!existsSync(metaPath)) return null
    try {
      return JSON.parse(readFileSync(metaPath, 'utf8'))
    } catch {
      return null
    }
  }

  function standaloneAccess(req, recording, options = {}) {
    const store = req.app?.locals?.classroomStore
    return !!store && classroomRecordingAccess({ store, principal: classroomPrincipalFor(req, store),
      documentKey: req.params.name, recording, ...options })
  }

  function publicationWrite(req, res, next) {
    if (!standaloneClassroom) return requireOperatorWrite(req, res, next)
    const recording = readRecordingMeta(recordingsDir(req.params.name), req.params.id)
    if (!recording) return res.status(404).json({ error: 'Recording not found' })
    return standaloneAccess(req, recording, { publication: true, write: true }) ? next()
      : res.status(403).json({ error: 'Publishing requires an instructor of this recording’s stored course' })
  }

  function publicationRead(req, res, next) {
    if (!standaloneClassroom) return requireRead(req, res, next)
    const recording = readRecordingMeta(recordingsDir(req.params.name), req.params.id)
    return recording && standaloneAccess(req, recording, { publication: true }) ? next()
      : res.status(403).json({ error: 'This recording is not published to your course and document layer' })
  }

  function recordingListRead(req, res, next) {
    if (!standaloneClassroom) return requireRead(req, res, next)
    const principal = classroomPrincipalFor(req, req.app?.locals?.classroomStore)
    return principal ? next() : res.status(403).json({ error: 'An enrolled Classroom identity is required' })
  }

  const publicationActor = req => standaloneClassroom
    ? `classroom:${classroomPrincipalFor(req, req.app.locals.classroomStore).instructorId}` : 'classroom:rw'

  function sameAnswerRef(left, right) {
    if (!left && !right) return true
    return left?.submissionRoomId === right?.submissionRoomId
      && left?.problemId === right?.problemId
  }

  function sameLayerAuthor(left, right) {
    if (!left && !right) return true
    if (left?.role !== right?.role) return false
    return left?.role === 'instructor'
      || (left?.role === 'student' && left.studentId === right?.studentId)
  }

  const notAParticipant = (res) =>
    res.status(403).json({ error: 'This answer\'s thread is open to the student whose answer it is and to the instructor' })

  /**
   * A recording made in a layer is in that layer's room, and is as visible as the
   * room: whoever may read the room plays it, whoever may write the room records
   * there. Skip: "recordings are in the layer they're in ... if you record in
   * your private layer, then it's in your private layer. If you do a recording
   * in the class layer, then it's there." So a sticky in someone's Mine is
   * theirs, one in the Class layer is the class's, and a returned sticky's copy
   * is in its student's Mine. No second rule: the room's (`roomAccessFor`), the
   * same answer live sync gives.
   */
  function recordingRoomAccess(req, room) {
    const store = req.app?.locals?.classroomStore
    return roomAccessFor({ roomId: String(room), principal: store ? classroomPrincipalFor(req, store) : null, classroomStore: store })
  }

  const notInRoom = (res, room, wanted) =>
    res.status(403).json({ error: `This recording is in ${room}, which you may not ${wanted}` })

  /**
   * A stored recording: its room's readers to play it and its writers to add to
   * it; for one with no room, its answer's participants if it is a thread layer,
   * else the operator.
   */
  function requireRecordingAccess(req, res, next) {
    const meta = readRecordingMeta(recordingsDir(req.params.name), req.params.id)
    if (standaloneClassroom) return standaloneAccess(req, meta, { write: !['GET', 'HEAD'].includes(req.method) })
      ? next() : res.status(403).json({ error: 'The raw recording belongs to its private Classroom layer' })
    if (meta?.room) {
      const access = recordingRoomAccess(req, meta.room)
      const wanted = req.method === 'GET' || req.method === 'HEAD' ? 'read' : 'write'
      return access === 'write' || (wanted === 'read' && access === 'read') ? next() : notInRoom(res, meta.room, wanted)
    }
    if (!meta?.answer) return requireOperatorWrite(req, res, next)
    return answerThreadWriteAccess(req, meta.answer) === 'write' ? next() : notAParticipant(res)
  }

  /** Creating one. The room or answer is in the body, since nothing is stored yet. */
  function requireRecordingCreate(req, res, next) {
    if (standaloneClassroom) return standaloneAccess(req, req.body, { write: true }) ? next()
      : res.status(403).json({ error: 'Recording requires the stored course and writable document layer' })
    const room = req.body?.room
    if (room) return recordingRoomAccess(req, room) === 'write' ? next() : notInRoom(res, room, 'write')
    const answer = req.body?.answer
    if (!answer) return requireOperatorWrite(req, res, next)
    return allowRwOrAnswerThread(req, answer) ? next() : notAParticipant(res)
  }

  router.post('/:name/recording', requireRecordingCreate, (req, res) => {
    const project = readProject(req.params.name)
    if (!project && !standaloneClassroom) return res.status(404).json({ error: 'Not found' })
    const meta = req.body
    if (standaloneClassroom && meta?.doc !== req.params.name) return res.status(409).json({ error: 'The recording document does not match its storage path' })
    if (!meta?.id || !Array.isArray(meta.events)) {
      return res.status(400).json({ error: 'Recording needs id and events[]' })
    }
    // Who said this layer, stamped from the resolved identity — never from the
    // client's body, where a caller could speak as the other side of the thread.
    // The client's `author`, if any, is deleted first and unconditionally: a body
    // with no answer would otherwise keep whatever it claimed. The create gate
    // above (`requireRecordingCreate`) admitted an answer layer only as a thread
    // participant; `answerThreadWriteAccess` said so from the identity, and the
    // stamping re-derives from the same identity, so a stored layer always names
    // a participant the gate could have admitted. The 409 below is the belt: if
    // the re-derivation ever disagrees with the gate, the layer is refused
    // rather than stored authorless. A lecture (no answer) stores nothing:
    // stamping one would change every existing row's shape for a thread it does
    // not belong to.
    delete meta.author
    if (meta.answer?.submissionRoomId) {
      const store = req.app?.locals?.classroomStore
      const submission = store ? (store.submissionDocumentOwner(String(meta.answer.submissionRoomId))
        || store.submissionDocumentOwner(String(meta.answer.submissionRoomId).replace(/^doc-/, ''))) : null
      const author = store ? threadLayerAuthor({ principal: classroomPrincipalFor(req, store), answer: meta.answer }) : null
      if (!threadAuthorBelongsToAnswer({ author, answer: meta.answer, submissionOwnerId: submission?.studentId ?? null })) {
        return res.status(409).json({ error: 'Recording author does not belong to this answer' })
      }
      if (author) meta.author = author
    }
    const dir = recordingsDir(req.params.name)
    mkdirSync(dir, { recursive: true })
    const metaPath = join(dir, `${meta.id}.json`)
    if (existsSync(metaPath)) {
      try {
        const existing = JSON.parse(readFileSync(metaPath, 'utf8'))
        // A checkpoint may extend only the layer that this id already names.
        // Both answer participants can read each other's layer, so accepting the
        // same id from the other participant would relabel the existing audio.
        // Legacy thread rows have no author and therefore fail closed here: a
        // retry cannot establish who made audio that is already stored.
        if ((existing.room ?? null) !== (meta.room ?? null) || !sameAnswerRef(existing.answer, meta.answer) || !sameLayerAuthor(existing.author, meta.author)) {
          return res.status(409).json({
            error: 'This recording id already belongs to another thread layer',
            code: 'RECORDING_IDENTITY_MISMATCH',
          })
        }
        if (Number(existing.duration_ms) > Number(meta.duration_ms)) {
          return res.status(409).json({
            error: 'A newer recording checkpoint is already stored',
            code: 'STALE_RECORDING_CHECKPOINT',
          })
        }
      } catch { /* the recordings listing exposes corrupt metadata; do not hide it here */ }
    }
    writeFileSync(metaPath, JSON.stringify(meta))
    res.json({ ok: true, id: meta.id })
  })

  // POST /:name/recording/:id/audio — store the raw audio blob (binary body)
  router.post('/:name/recording/:id/audio', requireRecordingAccess, express.raw({ type: () => true, limit: '500mb' }), (req, res) => {
    const project = readProject(req.params.name)
    if (!project && !standaloneClassroom) return res.status(404).json({ error: 'Not found' })
    const dir = recordingsDir(req.params.name)
    const metaPath = join(dir, `${req.params.id}.json`)
    if (!existsSync(metaPath)) return res.status(404).json({ error: 'Record metadata first' })
    if (!req.body || !req.body.length) return res.status(400).json({ error: 'Empty audio body' })
    const audioPath = join(dir, `${req.params.id}.audio`)
    // Delivery is idempotent by recording id. A checkpoint whose metadata was
    // acknowledged before finalization can retry audio without another metadata
    // request; never let that late, shorter blob replace the completed lecture.
    if (existsSync(audioPath)) {
      return res.json({ ok: true, id: req.params.id, bytes: statSync(audioPath).size, state: 'private-draft', existing: true })
    }
    writeFileSync(audioPath, req.body)
    res.json({ ok: true, id: req.params.id, bytes: req.body.length, state: 'private-draft' })
  })

  // Raw captures and their review state are private to the teaching token.
  /**
   * The private drafts this caller may see.
   *
   * This route used to be `rw` and therefore meant one thing: the instructor's
   * unpublished lectures. It now also holds the layers of answer threads, which
   * the student whose answer it is has to be able to find — so the gate moved
   * from the route to each row, and **a row a caller is not entitled to must not
   * appear here at all.**
   *
   * The asymmetry is deliberate and is the whole of the rule: rw sees everything
   * it saw before, and **anyone else sees only thread layers on their own
   * answers, never a lecture.** Widening the route without narrowing the rows
   * would have published the instructor's unpublished lectures to every enrolled
   * student, which is the failure this function exists to prevent.
   */
  router.get('/:name/recording-drafts', recordingListRead, (req, res) => {
    const dir = recordingsDir(req.params.name)
    if (!existsSync(dir)) return res.json({ recordings: [] })
    const isInstructor = classroomPrincipalFor(req, req.app?.locals?.classroomStore)?.role === 'instructor'
    const recordings = readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        try {
          const m = JSON.parse(readFileSync(join(dir, f), 'utf8'))
          if (standaloneClassroom && !standaloneAccess(req, m)) return null
          if (!existsSync(join(dir, `${m.id}.audio`))) return null
          // A lecture is never anyone else's; a layer is, if the answer is theirs.
          if (!isInstructor && (!m.answer || answerThreadWriteAccess(req, m.answer) !== 'write')) return null
          const publication = readRecordingPublication(dir, m.id)
          if (publication?.state === 'published') return null
          // `answer`, the parent's id, and who said the layer, so a thread's
          // shape and speakers can be read off the listing. The warp itself is
          // not here: composing a path needs every ancestor's events and audio
          // anyway, and those come with the recording.
          return {
            id: m.id,
            title: m.title,
            created: m.created,
            duration_ms: m.duration_ms,
            publication,
            ...(m.answer ? { answer: m.answer } : {}),
            ...(m.parent?.layerId ? { parentLayerId: m.parent.layerId } : {}),
            ...(m.author ? { author: m.author } : {}),
          }
        } catch (error) {
          // A recording that will not parse is NOT the same as no recording, and
          // this used to answer 200 {"recordings":[]} for both. Nothing is slow
          // and nothing throws outward, so no profiler and no guard can see it --
          // the only thing that finds it is a person noticing their lecture is
          // missing. Say so instead.
          console.error(`[recordings] unreadable recording metadata ${f}: ${error.message}`)
          // Reported to the instructor, whose lecture it may be. To anyone else
          // this row is the one thing we could not check entitlement on, so it is
          // dropped rather than announced -- the fallback must not be the leak.
          return isInstructor && !standaloneClassroom ? { id: f.replace(/\.json$/, ''), unreadable: true, error: error.message } : null
        }
      })
      .filter(Boolean)
      .sort((a, b) => String(b.created).localeCompare(String(a.created)))
    res.json({ recordings })
  })

  router.get('/:name/recording-draft/:id', requireRecordingAccess, (req, res) => {
    const dir = recordingsDir(req.params.name)
    const metaPath = join(dir, `${req.params.id}.json`)
    if (!existsSync(metaPath)) return res.status(404).json({ error: 'Recording not found' })
    const recording = JSON.parse(readFileSync(metaPath, 'utf8'))
    res.json({ ...recording, publication: readRecordingPublication(dir, recording.id), privateDraft: true })
  })

  if (standaloneClassroom && sendRecordedSvg) {
    router.get('/:name/recording-draft/:id/svg-page', requireRecordingAccess, (req, res, next) => {
      const recording = readRecordingMeta(recordingsDir(req.params.name), req.params.id)
      return sendRecordedSvg(req, res, recording, next)
    })
    router.get('/:name/recording/:id/svg-page', publicationRead, (req, res, next) => {
      const dir = recordingsDir(req.params.name)
      const publication = readRecordingPublication(dir, req.params.id)
      if (publication?.state !== 'published') return res.status(404).json({ error: 'Recording not found' })
      return sendRecordedSvg(req, res, clipRecordingData(readRecordingMeta(dir, req.params.id), publication), next)
    })
  }

  // Serve a recording's audio without reading it into memory.
  //
  // Both audio routes used to do `readFileSync(audioPath)` and `.send(buf)` with
  // `Accept-Ranges: none`, against an upload limit of 500mb. That is a synchronous
  // read of the whole file on the event loop: one student opening one lecture
  // blocks every other request, every socket message and every daemon RPC for the
  // length of that read. It is the same shape as the 809ms edit-log stall, on a
  // bigger file.
  //
  // res.sendFile streams it and handles Range, ETag and Last-Modified — so seeking
  // in a lecture fetches the bytes around the seek instead of the whole recording,
  // which is also what `Accept-Ranges: none` was denying. Using express's own
  // implementation rather than hand-rolling range parsing, because that is a
  // solved problem with edge cases (suffix ranges, unsatisfiable ranges, HEAD)
  // that a hand-rolled version gets wrong quietly.

  router.get('/:name/recording-draft/:id/audio', requireRecordingAccess, (req, res) => {
    const dir = recordingsDir(req.params.name)
    const audioPath = join(dir, `${req.params.id}.audio`)
    const metaPath = join(dir, `${req.params.id}.json`)
    if (!existsSync(audioPath) || !existsSync(metaPath)) return res.status(404).json({ error: 'Audio not found' })
    return sendRecordingAudio(res, audioPath, metaPath)
  })

  // POST /:name/recording/:id/propose-interval — the owner proposes the class
  // interval themselves.
  //
  // The proposal used to be reachable only over the fleet websocket, whose handler
  // refuses anything that is not an authenticated fleet agent
  // (`lecture-recording-proposal` in unified-server.mjs). That made publication a
  // three-step path across two parties, and the owner's first step -- Save my
  // boundaries -- failed with "Recording needs an agent proposal before owner
  // review" until an agent had run an MCP call that has no UI anywhere. A teacher
  // with a recorded lecture could not publish it to a student alone.
  //
  // This is the same `writeCandidateClip` the agent path calls, with the owner as
  // the actor rather than a fleet id. It does not relax who may publish: the route
  // is `requireOperatorWrite` exactly like owner-interval and publish, and `proposedBy` still
  // records which actor proposed, so an owner self-proposal and an agent proposal
  // stay distinguishable in the record. No new lifecycle state, because nothing
  // consumes a distinction beyond that actor.
  router.post('/:name/recording/:id/propose-interval', publicationWrite, (req, res) => {
    const dir = recordingsDir(req.params.name)
    const metaPath = join(dir, `${req.params.id}.json`)
    if (!existsSync(metaPath)) return res.status(404).json({ error: 'Recording not found' })
    try {
      res.json(writeCandidateClip(dir, JSON.parse(readFileSync(metaPath, 'utf8')), req.body, publicationActor(req)))
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) return res.status(400).json({ error: error.message })
      return res.status(409).json({ error: error.message })
    }
  })

  router.put('/:name/recording/:id/owner-interval', publicationWrite, (req, res) => {
    const dir = recordingsDir(req.params.name)
    const metaPath = join(dir, `${req.params.id}.json`)
    if (!existsSync(metaPath)) return res.status(404).json({ error: 'Recording not found' })
    try {
      res.json(writeOwnerInterval(dir, JSON.parse(readFileSync(metaPath, 'utf8')), req.body, publicationActor(req)))
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) return res.status(400).json({ error: error.message })
      return res.status(409).json({ error: error.message })
    }
  })

  if (materializeAudioClip) router.post('/:name/recording/:id/publish', publicationWrite, async (req, res) => {
    const dir = recordingsDir(req.params.name)
    const metaPath = join(dir, `${req.params.id}.json`)
    if (!existsSync(metaPath)) return res.status(404).json({ error: 'Recording not found' })
    const recording = JSON.parse(readFileSync(metaPath, 'utf8'))
    const candidate = readRecordingPublication(dir, recording.id)
    if (candidate?.state !== 'candidate-clip') return res.status(409).json({ error: 'Review and save the class interval before publication' })
    if (standaloneClassroom && !candidate.ownerEditedBy) return res.status(409).json({ error: 'Save the class interval before materializing its audio' })
    try {
      await materializeAudioClip(dir, recording.id, candidate)
      res.json(writePublishedRecording(dir, recording, publicationActor(req)))
    } catch (error) {
      return res.status(500).json({ error: `Recording publication failed: ${error.message}` })
    }
  })

  // GET /:name/recordings — list recordings (newest first)
  router.get('/:name/recordings', recordingListRead, (req, res) => {
    const dir = recordingsDir(req.params.name)
    if (!existsSync(dir)) return res.json({ recordings: [] })
    const recordings = readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        try {
          const m = JSON.parse(readFileSync(join(dir, f), 'utf8'))
          if (readRecordingPublication(dir, m.id)?.state !== 'published') return null
          if (standaloneClassroom && !standaloneAccess(req, m, { publication: true })) return null
          return { id: m.id, title: m.title, created: m.created, duration_ms: m.duration_ms }
        } catch (error) {
          // Same as the drafts listing above: unreadable is not absent.
          console.error(`[recordings] unreadable recording metadata ${f}: ${error.message}`)
          return standaloneClassroom ? null : { id: f.replace(/\.json$/, ''), unreadable: true, error: error.message }
        }
      })
      .filter(Boolean)
      .sort((a, b) => String(b.created).localeCompare(String(a.created)))
    res.json({ recordings })
  })

  // GET /:name/recording/:id — full metadata + events
  router.get('/:name/recording/:id', publicationRead, (req, res) => {
    const dir = recordingsDir(req.params.name)
    const metaPath = join(recordingsDir(req.params.name), `${req.params.id}.json`)
    if (!existsSync(metaPath)) return res.status(404).json({ error: 'Recording not found' })
    const publication = readRecordingPublication(dir, req.params.id)
    if (publication?.state !== 'published') return res.status(404).json({ error: 'Recording not found' })
    const recording = JSON.parse(readFileSync(metaPath, 'utf8'))
    res.json(clipRecordingData(recording, publication))
  })

  // GET /:name/recording/:id/audio — stream the audio blob
  router.get('/:name/recording/:id/audio', publicationRead, (req, res) => {
    const dir = recordingsDir(req.params.name)
    const publication = readRecordingPublication(dir, req.params.id)
    if (publication?.state !== 'published') return res.status(404).json({ error: 'Audio not found' })
    const audioPath = join(dir, 'publication', `${req.params.id}.audio`)
    const metaPath = join(dir, `${req.params.id}.json`)
    if (!existsSync(audioPath)) return res.status(404).json({ error: 'Audio not found' })
    return sendRecordingAudio(res, audioPath, metaPath)
  })

  return router
}
