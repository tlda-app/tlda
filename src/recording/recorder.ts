/**
 * recorder.ts — M1 of the voice-classroom feature.
 *
 * Captures a lecture as two synchronized layers:
 *   1. audio   — the lecturer's mic via MediaRecorder (webm/opus)
 *   2. events  — a timestamped stream of annotation-stroke diffs + camera moves,
 *                relative to the moment recording started.
 *
 * On stop, the bundle is POSTed to the server and stored per-project under
 * server/projects/{doc}/recordings/. Playback (M2) replays events against the
 * audio on one shared clock.
 *
 * Design notes:
 *  - Only annotation strokes are recorded (RECORDABLE set). Page shapes, fleet
 *    shapes, sentinels, etc. are excluded — they're not part of the lecture.
 *  - Updated shapes are stored as their full new record (not a delta), so replay
 *    is a pure function of currentMs: for each touched id, the last event <= t
 *    wins. This keeps M2's scrubber idempotent on scrub-back.
 *  - Camera is sampled (throttled) rather than on every frame; lecture playback
 *    doesn't need 60fps camera fidelity.
 */

import { getSnapshot } from 'tldraw'
import type { Editor, TLRecord, TLShapeId } from 'tldraw'
import { FLEET_SHAPE_TYPES } from '../shapes/fleet-panel-registry'
import { discardDraft, persistAndDeliverDraft, persistDraftCheckpoint, retryPendingDrafts } from './draftOutbox'
import { WarpRecorder } from '../../shared/annotation-thread.mjs'
import { cameraIsAppMade } from '../appCameraMoves'
import type { RecordingTranscript, TranscriptCapture } from './recordingTranscript'

// A Classroom recorder uses the console; the writing entry supplies its existing
// server logger without making playback import that logger's startup graph.
type RecordingLogger = Pick<typeof import('../logger').log, 'debug' | 'info' | 'warn' | 'error'>
let log: RecordingLogger = Object.fromEntries(['debug', 'info', 'warn', 'error'].map(level =>
  [level, (namespace: string, message: string, data?: unknown) =>
    console[level as 'debug' | 'info' | 'warn' | 'error'](`[${namespace}]`, message, ...(data === undefined ? [] : [data]))],
)) as RecordingLogger
export function setRecordingLogger(logger: RecordingLogger): void { log = logger }

export function isRecordable(rec: TLRecord | undefined): boolean {
  return !!rec && rec.typeName === 'shape' && !FLEET_SHAPE_TYPES.has(rec.type)
}

export interface StrokeEvent {
  t: number
  kind: 'stroke'
  /** Full records for added/updated shapes (replay puts these). */
  put: TLRecord[]
  /** Shape ids removed at this instant. */
  remove: string[]
}

export interface CameraEvent {
  t: number
  kind: 'camera'
  x: number
  y: number
  z: number
}

export interface BaseEvent {
  t: number
  kind: 'base'
  snapshot: ReturnType<typeof getSnapshot>
}

export interface StickyPlaybackEvent {
  t: number
  kind: 'sticky-playback'
  shapeId: TLShapeId
  timeMs: number
  playing: boolean
  muted: boolean
}

export type RecordingEvent = StrokeEvent | CameraEvent | BaseEvent | StickyPlaybackEvent

/**
 * Which student's answer to which problem a recording marks, when it marks one.
 *
 * The pair `shared/classroom-rooms.mjs` already names, so a thread hangs off the
 * same identity the marking layer does. A lecture has no answer and carries
 * neither this nor a parent.
 */
export interface AnswerRef {
  submissionRoomId: string
  problemId: string
}

/** The layer this one replies to, and how its time maps onto that one's. */
export interface ParentRef {
  layerId: string
  warp: { samples: { t: number; pt: number }[] }
}

export interface RecordingMeta {
  id: string
  title: string
  doc: string
  created: string
  duration_ms: number
  audioMime: string
  /** Final recognized words on this recording's clock, saved with its media. */
  transcript?: RecordingTranscript
  events: RecordingEvent[]
  baseSnapshot: ReturnType<typeof getSnapshot> | null
  /** Set when this recording is a layer in an answer's thread. */
  answer?: AnswerRef
  /** Set when it replies to an earlier layer. A thread root has none. */
  parent?: ParentRef
  /**
   * The sync room of the layer it was made in, when it was made in one: a
   * sticky's. The recording is as visible as that room.
   */
  room?: string
  /**
   * The take this one continues, and where it was cut: an unwrapped sticky's
   * new take. The player splices the two (`prelude.ts`); on disk each stays
   * whole.
   */
  prelude?: { recordingId: string; untilMs: number }
}

/**
 * What `startRecording` needs to capture a reply layer rather than a lecture.
 *
 * `parentTime` reads the parent's playhead wherever it actually sits — the
 * `currentMs` a doc-view's playback is showing. The warp is sampled against it
 * while this layer records, because nothing recovers it afterwards: the ink and
 * the audio do not say that the playhead sat still for nine seconds.
 */
export interface LayerOptions {
  answer: AnswerRef
  parentLayerId?: string
  parentTime?: () => number
}

/** How often the parent's playhead is read while a reply records. */
const WARP_SAMPLE_MS = 100

type StateListener = (state: RecorderState) => void

export interface RecorderState {
  status: 'idle' | 'starting' | 'recording' | 'saving'
  startedAt: number | null
  /** True while on the record but currently paused ("off the record"). */
  paused: boolean
  doc: string | null
  error: string | null
  /**
   * The toggle: whether anyone has asked for this session to be recorded. One
   * piece of state for "recording is on", which is what keeps the control, the
   * indicator and the microphone from disagreeing — `status` is what the
   * machine managed to do about it, and the two are deliberately not the same
   * fact. Requested with nothing captured yet is a real state (the platform
   * wants a gesture first), and the indicator says so rather than showing a
   * lecture being recorded that is not.
   */
  requested: boolean
}

const IDLE_STATE: RecorderState = { status: 'idle', startedAt: null, paused: false, doc: null, error: null, requested: false }

let state: RecorderState = IDLE_STATE
const listeners = new Set<StateListener>()

function notify() {
  for (const cb of listeners) cb(state)
}

function setState(patch: Partial<RecorderState>) {
  state = { ...state, ...patch }
  notify()
}

/**
 * The state of one recording.
 *
 * With no token, the main recording's: the lecture, or a reply layer — the one
 * the app's indicator shows. With a token, that recording's, main or alongside;
 * a finished alongside recording reads as idle, with the reason it ended badly
 * if it did.
 */
export function getRecorderState(token?: string | null): RecorderState {
  if (!token) return state
  const capture = captures.get(token)
  if (capture) return stateOf(capture)
  return endedAlongside.get(token) ?? IDLE_STATE
}

export interface ActiveLayerRecording {
  token: string
  doc: string
  answer: AnswerRef
}

/**
 * The active thread-layer session, if this recorder is currently making one.
 *
 * A reply control is rendered through an answer iframe portal. Moving that
 * answer offscreen can rebuild the portal while the recorder itself correctly
 * remains alive. The rebuilt control therefore asks the recorder for the
 * session it already owns instead of treating a remount as a new recording.
 */
export function getActiveLayerRecording(): ActiveLayerRecording | null {
  const capture = mainCapture()
  if (state.status !== 'recording' || !capture || !capture.answer) return null
  return { token: capture.token, doc: capture.doc, answer: { ...capture.answer } }
}

export function subscribeRecorder(cb: StateListener): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

// --- Recordings in progress ---

/**
 * One recording: its own microphone tap, clock, events and upload.
 *
 * Several can run at once. The main one is the lecture or a reply layer, and
 * its state is the module's `state` that the app's indicator shows. Any other
 * runs alongside it — a sticky written while the class is being recorded —
 * with state of its own, and nothing it captures reaches the main recording:
 * a sticky in someone's own layer is theirs, and a lecture is everyone's.
 */
interface Capture {
  main: boolean
  token: string
  recordingId: string
  doc: string
  /** An alongside recording's state; the main one's is the module's `state`. */
  own: RecorderState
  mediaRecorder: MediaRecorder | null
  mediaStream: MediaStream | null
  mediaStopped: Promise<Blob> | null
  completion: Promise<string | null> | null
  onInterrupted?: (interruption: RecordingInterruption) => void
  audioChunks: Blob[]
  transcript: TranscriptCapture | null
  transcriptError: string | null
  playedStickies: Map<TLShapeId, number>
  playbackBounds: { x: number; y: number; w: number; h: number } | null
  events: RecordingEvent[]
  t0: number
  unlistenStore: (() => void) | null
  unlistenPage: (() => void) | null
  lastPageId: string | null
  cameraInterval: ReturnType<typeof setInterval> | null
  editor: Editor | null
  checkpointQueue: Promise<void>
  /** Set once the lecture is being delivered: queued checkpoints stop writing. */
  checkpointsClosed: boolean
  lastCamera: { x: number; y: number; z: number } | null
  // Off-the-record bookkeeping: paused stretches are subtracted from the clock so
  // the recorded timeline (and the paused audio) contain only on-record time.
  paused: boolean
  pauseStart: number
  pausedAccum: number
  /** The room of the layer this records, once it is attached to one. */
  room: string | null
  // The thread layer being recorded, when this is a reply rather than a lecture.
  answer: AnswerRef | null
  parentLayerId: string | null
  warpRecorder: WarpRecorder | null
  warpInterval: ReturnType<typeof setInterval> | null
  /** The take this one continues, if it continues one. */
  prelude: { recordingId: string; untilMs: number } | null
}

const captures = new Map<string, Capture>()
let mainToken: string | null = null
/** Terminal snapshots stay stable between changes for external-store readers. */
const endedAlongside = new Map<string, RecorderState>()

/** The existing finalization, handed to the private sticky that owns this take. */
export interface RecordingInterruption {
  token: string
  recordingId: string
  reason: string
  playbackBounds: Capture['playbackBounds']
  completion: Promise<string | null>
}

export function recordingIdFor(token: string): string | null {
  return captures.get(token)?.recordingId ?? null
}

function mainCapture(): Capture | null {
  return mainToken ? captures.get(mainToken) ?? null : null
}

function stateOf(capture: Capture): RecorderState {
  return capture.main ? state : capture.own
}

function setCaptureState(capture: Capture, patch: Partial<RecorderState>) {
  if (capture.main) {
    setState(patch)
    return
  }
  capture.own = { ...capture.own, ...patch }
  notify()
}

/** The recording a token names, or the main one when there is no token. */
function captureFor(token?: string | null): Capture | null {
  return token ? captures.get(token) ?? null : mainCapture()
}

let appSessionGeneration = 0
let appSessionDoc: string | null = null
let appSessionEditor: Editor | null = null
let appSessionToken: string | null = null

const CAMERA_SAMPLE_MS = 120
/**
 * How finely a stroke's growth is kept. Within one window the newest record for
 * a shape replaces the older one, so a stroke replays in steps of this size
 * instead of one step per pointer move. Its finished form is unaffected.
 */
const STROKE_SAMPLE_MS = 100
/**
 * How long the final upload waits for an outstanding checkpoint write before
 * going ahead without it. Long enough that an ordinary slow write still settles
 * first; short enough that a hung one cannot hold the lecture hostage.
 */
const CHECKPOINT_SETTLE_MS = 2000

/** Elapsed on-record ms — excludes any time spent off the record. */
function now(capture: Capture): number {
  return performance.now() - capture.t0 - capture.pausedAccum
}

/**
 * Where something made right now sits in the recording, in on-record ms, or
 * `null` when nothing is being recorded. With no token, the main recording.
 *
 * Exported so a mark can carry its position in the marking session without
 * computing a clock of its own. The recording is the timeline — Skip: the audio
 * track "is the like, marking timeline" — so this is the only thing entitled to
 * say when a mark happened, and a second clock beside it would be a second
 * answer to the same question.
 *
 * FROZEN WHILE PAUSED, which is why this cannot just be `now()`. Marking off the
 * record is marking "on 'pause'", and it happens "instantaneously wrt the
 * timeline": every mark made during one paused stretch belongs at the instant
 * the pause began. `now()` keeps advancing through a pause, because the stretch
 * is only added to `pausedAccum` on resume, so using it here would spread marks
 * across time the recording does not contain.
 *
 * `null` rather than a wall time when no recording has run: there is no timeline
 * for the mark to have a position in, and inventing one would put two meanings
 * in one field.
 */
export function recordingElapsedMs(token?: string | null): number | null {
  const capture = captureFor(token)
  if (!capture || stateOf(capture).status !== 'recording') return null
  return capture.paused ? capture.pauseStart - capture.t0 - capture.pausedAccum : now(capture)
}

/**
 * Start reading the parent's playhead against this layer's clock.
 *
 * Off the record, no reading is taken: `now()` does not advance while paused, so
 * a sample then would land on a `t` already spoken for and claim the reader was
 * somewhere they were not.
 */
function startWarpSampling(capture: Capture, parentTime: () => number): void {
  capture.warpRecorder = new WarpRecorder({ layerTime: () => now(capture), parentTime })
  capture.warpRecorder.tick()
  capture.warpInterval = setInterval(() => {
    if (!capture.paused) capture.warpRecorder?.tick()
  }, WARP_SAMPLE_MS)
}

function stopWarpSampling(capture: Capture): void {
  if (capture.warpInterval) clearInterval(capture.warpInterval)
  capture.warpInterval = null
}

/**
 * The parent's playhead was moved rather than allowed to run.
 *
 * Called by whatever moved it, after the move has landed. Between two samples a
 * move is indistinguishable from fast playback, and reading it back as playback
 * would walk this layer through a stretch of the answer that was never on
 * screen; this is what makes it a step instead.
 */
export function noteParentJump(): void {
  const capture = mainCapture()
  if (!capture || state.status !== 'recording' || capture.paused) return
  capture.warpRecorder?.jump()
}

/**
 * Safari answers `getUserMedia` called outside a user gesture with
 * `NotAllowedError` — the same error name a real permission denial carries.
 * The app-owned capture starts from an effect on load (`openAppRecordingSession`),
 * so on iOS that refusal is the expected answer to a request we made at the
 * wrong moment, not a fact about the device's microphone. Reported, it puts a
 * permanent "Microphone unavailable" warning in front of someone whose mic
 * works.
 *
 * Two things separate the speculative refusal from a genuine one, and either is
 * enough to claim the fault:
 *
 *  - `permissions.query({name:'microphone'})` answering `denied`. Authoritative
 *    where it is implemented, and absent on Safari, which is why it cannot be
 *    the only test.
 *  - The request having been made *inside* a user gesture. Refused then, we
 *    asked at a moment we were entitled to ask, so the answer is about the
 *    microphone. `startRecording(..., { userInitiated })` carries that from the
 *    gesture retry below; `navigator.userActivation` supplies it where the
 *    browser has it.
 *
 * So a speculative refusal is silent and arms the next gesture; the retry that
 * gesture triggers is user-initiated, and if the microphone is genuinely denied
 * that attempt warns. One tap later, not never.
 */
async function refusedForWantOfGesture(err: unknown, userInitiated = false): Promise<boolean> {
  if ((err as { name?: string } | null)?.name !== 'NotAllowedError') return false
  if (userInitiated) return false
  if (navigator.userActivation?.isActive) return false
  try {
    const permission = await navigator.permissions?.query({ name: 'microphone' as PermissionName })
    if (permission?.state === 'denied') return false
  } catch {
    /* Permissions API unavailable (Safari) — the gesture test above is the one
       that decides there, which is why this is not treated as a denial. */
  }
  return true
}

/** Forget a recording that has ended, however it ended. */
function release(capture: Capture): void {
  captures.delete(capture.token)
  if (mainToken === capture.token) mainToken = null
}

/**
 * Begin recording. Requests mic permission (throws if denied), starts the
 * MediaRecorder, and attaches the store + camera listeners.
 *
 * `alongside` starts a recording of its own beside whatever else is recording,
 * rather than being refused while the main recording runs: its own microphone
 * tap, clock, state and upload. A sticky records this way.
 *
 * Returns null without recording an error when the platform refused a request
 * we made outside a user gesture — see `refusedForWantOfGesture`.
 */
export async function startRecording(
  editor: Editor | null,
  doc: string,
  { userInitiated = false, layer, alongside = false, transcribe, prelude = null, onInterrupted, initialSnapshot, room }: {
    userInitiated?: boolean; layer?: LayerOptions; alongside?: boolean
    transcribe?: (start: number) => TranscriptCapture
    /** The take this recording continues, from where it was cut. */
    prelude?: { recordingId: string; untilMs: number } | null
    onInterrupted?: (interruption: RecordingInterruption) => void
    /** A reader composites its document background with the layer being recorded. */
    initialSnapshot?: ReturnType<typeof getSnapshot>
    room?: string
  } = {},
): Promise<string | null> {
  if (!alongside && state.status !== 'idle') return null
  const token = crypto.randomUUID()
  const capture: Capture = {
    main: !alongside,
    token,
    recordingId: `rec-${Date.now().toString(36)}-${token.slice(0, 4)}`,
    doc,
    own: { ...IDLE_STATE },
    mediaRecorder: null,
    mediaStream: null,
    mediaStopped: null,
    completion: null,
    onInterrupted,
    audioChunks: [],
    transcript: null,
    transcriptError: null,
    playedStickies: new Map(),
    playbackBounds: null,
    events: [],
    t0: 0,
    unlistenStore: null,
    unlistenPage: null,
    lastPageId: null,
    cameraInterval: null,
    editor,
    checkpointQueue: Promise.resolve(),
    checkpointsClosed: false,
    lastCamera: null,
    paused: false,
    pauseStart: 0,
    pausedAccum: 0,
    room: room ?? null,
    answer: layer?.answer ?? null,
    parentLayerId: layer?.parentLayerId ?? null,
    warpRecorder: null,
    warpInterval: null,
    prelude,
  }
  captures.set(token, capture)
  if (capture.main) mainToken = token
  setCaptureState(capture, { status: 'starting', startedAt: null, paused: false, doc, error: null })

  // 1. Mic — a dedicated capture for the file recorder. We deliberately do NOT
  // clone the Deepgram transcription track: a clone of a track that's already
  // wired into Deepgram's AudioContext graph goes silent after the first take
  // (MediaRecorder ends up with a header-only, frameless webm). Opening our own
  // getUserMedia is the same physical device with permission already granted —
  // no new prompt — but a clean, independent tap that records reliably and has
  // its own stop lifecycle (stopping the lecture never touches the live voice mic).
  // A recording alongside the lecture opens its own tap for the same reasons.
  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    })
    if (capture.main) micNeedsGesture = false
  } catch (err: unknown) {
    const detail = err as { message?: string; name?: string } | null
    const msg = `Microphone unavailable — ${detail?.message ?? 'grant mic access'}`
    const speculative = await refusedForWantOfGesture(err, userInitiated)
    if (captures.get(token) === capture) {
      release(capture)
      if (speculative) {
        if (capture.main) {
          micNeedsGesture = true
          log.info('recording', 'mic-awaiting-gesture', { doc, error: detail?.name ?? 'NotAllowedError' })
          setState({ status: 'idle', doc: null, error: null })
        }
        return null
      }
      if (capture.main) setState({ status: 'idle', doc: null, error: msg })
      else endedAlongside.set(token, { ...IDLE_STATE, error: msg })
    }
    if (speculative) return null
    throw new Error(msg)
  }

  if (captures.get(token) !== capture) {
    stream.getTracks().forEach((track) => track.stop())
    return null
  }

  capture.mediaStream = stream

  const mime = pickAudioMime()
  const mediaRecorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined)
  capture.mediaRecorder = mediaRecorder
  // Listen before capture starts: all tracks ending can stop MediaRecorder
  // automatically. Calling stop() again must not wait for a second stop event.
  capture.mediaStopped = new Promise(resolve => {
    mediaRecorder.onstop = () => {
      resolve(new Blob(capture.audioChunks, { type: mediaRecorder.mimeType || 'audio/webm' }))
      if (!capture.checkpointsClosed && stateOf(capture).status === 'recording') {
        captureLost(token, 'Recording stopped — the media recorder ended')
      }
    }
  })
  mediaRecorder.ondataavailable = (e) => {
    if (!e.data || e.data.size <= 0) return
    capture.audioChunks.push(e.data)
    if (captures.get(token) !== capture) return
    const checkpointMeta = recordingMeta(capture, mediaRecorder.mimeType || 'audio/webm', Math.max(1, now(capture)))
    const checkpointAudio = new Blob([...capture.audioChunks], { type: checkpointMeta.audioMime })
    capture.checkpointQueue = capture.checkpointQueue
      // Once the lecture is being delivered, a checkpoint still sitting in this
      // queue must not run: it would write a SHORTER draft back under the same
      // key after delivery removed it, and the retry path would then re-POST it
      // over the finished recording — the server stores by id, so a stale
      // checkpoint overwrites a complete lecture with a partial one.
      .then(() => (capture.checkpointsClosed ? undefined : persistDraftCheckpoint(capture.doc, capture.recordingId, checkpointMeta, checkpointAudio)))
      .catch((error) => log.error('recording', 'checkpoint-failed', { error: String(error) }))
  }

  // If the microphone goes away mid-lecture — unplugged, permission revoked,
  // the device taken by something else — the track ends and MediaRecorder goes
  // quiet, but nothing here noticed: status stayed 'recording' for the rest of
  // the lab and the lecturer had no reason to doubt it. Finalize instead, so
  // what was captured is saved, and say so where the pill can show it.
  //
  // `track.stop()` does not fire 'ended', so stopping normally cannot come
  // through here.
  for (const track of stream.getAudioTracks()) {
    track.addEventListener('ended', () => {
      captureLost(token, 'Recording stopped — the microphone became unavailable')
    })
  }
  mediaRecorder.onerror = (event) => {
    const reason = (event as unknown as { error?: { message?: string } })?.error?.message
    captureLost(token, `Recording stopped — ${reason ?? 'the recorder failed'}`)
  }

  // Clock zero is set the instant audio capture begins, so events and audio
  // share an origin.
  capture.t0 = performance.now()
  mediaRecorder.start(1000) // gather a chunk per second so a crash loses <=1s
  if (transcribe) {
    try { capture.transcript = transcribe(capture.t0) }
    catch { capture.transcriptError = 'Transcription could not start; the recording is still available.' }
  }

  // The warp shares that origin too: it is this layer's time on one axis, so a
  // reading taken before `t0` would be at a negative moment of a layer that had
  // not started.
  if (layer?.parentLayerId && layer.parentTime) startWarpSampling(capture, layer.parentTime)

  // 2. Frozen document base + store events. Book member switches append another
  // base event on this same clock; playback therefore changes member without
  // consulting whichever live document happens to be open later.
  if (editor) {
    const baseSnapshot = initialSnapshot ?? getSnapshot(editor.store)
    capture.events.push({ t: 0, kind: 'base', snapshot: baseSnapshot })
    attachEditor(capture, editor)
  }

  setCaptureState(capture, { status: 'recording', startedAt: Date.now(), paused: false, doc, error: null })
  log.info('recording', 'started', { doc, alongside })
  return token
}

/**
 * Capture has failed under us: finalize what exists and leave the reason on
 * screen.
 *
 * Deliberately not a reconnect. Choosing another device, or resuming onto a mic
 * that came back, is a product decision about whose audio ends up in the
 * lecture; this only stops pretending to record. `stopRecording` clears `error`
 * on its way to idle, so the reason is set after it settles rather than before.
 */
function captureLost(token: string, reason: string): void {
  const capture = captures.get(token)
  if (!capture || stateOf(capture).status !== 'recording') return
  log.error('recording', 'capture-lost', { reason, doc: capture.doc })
  const completion = stopRecording(token)
  capture.onInterrupted?.({ token, recordingId: capture.recordingId, reason,
    playbackBounds: capture.playbackBounds, completion })
  void completion.then(id => {
    // Preserve a more specific delivery error when interruption could not save.
    const error = id ? reason : getRecorderState(token).error ?? reason
    if (capture.main) setState({ error })
    else {
      endedAlongside.set(token, { ...IDLE_STATE, error })
      notify()
    }
  })
}

function recordingMeta(capture: Capture, audioMime: string, duration: number): RecordingMeta {
  return {
    id: capture.recordingId,
    title: new Date().toLocaleString(),
    doc: capture.doc,
    created: new Date().toISOString(),
    duration_ms: Math.round(duration),
    audioMime,
    ...(capture.transcript ? { transcript: capture.transcript.snapshot() } : {}),
    ...(capture.transcriptError ? { transcript: {
      source: 'deepgram' as const, status: 'unavailable' as const, segments: [], error: capture.transcriptError,
    } } : {}),
    events: [...capture.events],
    baseSnapshot: capture.events.find((event): event is BaseEvent => event.kind === 'base')?.snapshot ?? null,
    // A lecture has neither, and stays the shape it has always been on disk.
    ...(capture.answer ? { answer: capture.answer } : {}),
    ...(capture.room ? { room: capture.room } : {}),
    ...(capture.prelude ? { prelude: capture.prelude } : {}),
    ...(capture.parentLayerId && capture.warpRecorder
      ? { parent: { layerId: capture.parentLayerId, warp: capture.warpRecorder.warp } }
      : {}),
  }
}

/**
 * A capture that is already ON and was refused for want of a gesture asks again
 * inside the next one.
 *
 * This never decides to record. It only arms while `requested` is true, which
 * is to say after a classroom instructor's default-on toggle or after someone
 * pressed it — and pressing it is itself a gesture, so outside classroom this
 * does not arm at all. A tap on the canvas is not consent to capture; it is the
 * platform's price for a capture already consented to, and turning the toggle
 * off disarms it (`setAppRecording`).
 *
 * Without it, default-on recording does not work on an iPad: iOS refuses the
 * load-time request, and an instructor who relies on the class being captured
 * because he forgets to start it would have nothing recorded and no gesture
 * path back. One listener, removed as soon as it fires, and the retry is marked
 * user-initiated so a genuine denial reports itself there.
 */
let micNeedsGesture = false
let gestureRetry: (() => void) | null = null

function armGestureRetry() {
  if (gestureRetry) return
  const retry = () => {
    window.removeEventListener('pointerdown', retry, true)
    gestureRetry = null
    if (!micNeedsGesture) return
    // The generation is read here rather than captured at arming time: if the
    // session has moved on, the current one is the session this gesture belongs
    // to, and a stale capture would only start a recording we then stop.
    void startConfiguredAppSession(appSessionGeneration, { userInitiated: true }).catch((error) =>
      log.error('recording', 'gesture-retry-failed', { doc: appSessionDoc, error: String(error) }))
  }
  gestureRetry = retry
  window.addEventListener('pointerdown', retry, true)
}

function disarmGestureRetry() {
  if (!gestureRetry) return
  window.removeEventListener('pointerdown', gestureRetry, true)
  gestureRetry = null
}

async function startConfiguredAppSession(generation: number, { userInitiated = false } = {}) {
  if (!appSessionDoc || appSessionToken || state.status !== 'idle') return
  const token = await startRecording(appSessionEditor, appSessionDoc, { userInitiated })
  if (!token) {
    if (micNeedsGesture) armGestureRetry()
    return
  }
  if (generation !== appSessionGeneration || !appSessionDoc) {
    await stopRecording(token)
    return
  }
  appSessionToken = token
  if (captures.get(token)?.editor !== appSessionEditor) switchRecordingEditor(token, appSessionEditor)
}

function requestConfiguredAppSession(generation: number, { userInitiated = false } = {}) {
  void startConfiguredAppSession(generation, { userInitiated }).catch((error) => {
    log.error('recording', 'automatic-start-failed', { doc: appSessionDoc, error: String(error) })
  })
}

/**
 * The recording toggle, and the only thing that starts or stops capture.
 *
 * Skip, 2026-09-12: *"you can keep the toggle — the question is just does it
 * start on by default"*, and, on why classroom differs: instructors are
 * recorded by default *"since i forget all the time"*. So context decides the
 * INITIAL value and nothing else: classroom instructors come up on, everywhere
 * else comes up off, and from then on capture follows this and no other path.
 *
 * One holder of the session handle, deliberately. Two — an owner object in the
 * app and a control somewhere else — would each believe they knew whether
 * recording was on, and the drift between them is invisible: capture running
 * after the control says off, or a control that cannot stop what it started.
 */
let appSessionClose: (() => void) | null = null
/**
 * The toggle's initial value, and the only thing context decides.
 *
 * A classroom instructor is recorded by default. Everyone else, everywhere
 * else, comes up off — including Skip on his own documents, which is where the
 * app used to reach for his microphone on page load for no reason he had given.
 *
 * Both classroom identity and project publish authority are required. The
 * solution chapter carries project access for playback, so publish authority
 * alone cannot distinguish the student reading returned work from the
 * instructor recording a class.
 */
export function recordsByDefault(
  { classroom, classroomRole, marking, permissionKnown, canPublish }:
  {
    classroom: boolean
    classroomRole: 'instructor' | 'student' | null
    marking?: boolean
    permissionKnown: boolean
    canPublish: boolean
  },
): boolean {
  return classroom && classroomRole === 'instructor' && !marking && permissionKnown && canPublish
}

export function isAppRecordingOn(): boolean {
  return appSessionClose !== null
}

export function setAppRecording(on: boolean, doc: string | null, { userInitiated = false } = {}): void {
  if (on) {
    if (appSessionClose || !doc) return
    setState({ requested: true, error: null })
    appSessionClose = openAppRecordingSession(doc, { userInitiated })
    return
  }
  // `finalize` inside the session is what disarms a pending gesture retry and
  // clears `requested` — so this is one line rather than a second copy of that
  // teardown, and the same teardown runs whether the toggle or `pagehide` ends
  // the session.
  appSessionClose?.()
}

/** Own one raw capture envelope for the app lifecycle. */
export function openAppRecordingSession(doc: string, { userInitiated = false } = {}): () => void {
  const generation = ++appSessionGeneration
  appSessionDoc = doc
  void retryPendingDrafts().catch((error) => log.error('recording', 'draft-retry-failed', { error: String(error) }))
  requestConfiguredAppSession(generation, { userInitiated })
  let finalized = false
  const finalize = () => {
    if (finalized) return
    finalized = true
    // Whatever ends the session — this handle, or the page going away — the
    // toggle stops reading as on. Left set, `pagehide` would finalize the
    // capture and leave a control claiming to be recording.
    appSessionClose = null
    disarmGestureRetry()
    micNeedsGesture = false
    setState({ requested: false })
    if (generation !== appSessionGeneration) return
    appSessionGeneration += 1
    appSessionDoc = null
    appSessionEditor = null
    const token = appSessionToken
    const recorder = token ? captures.get(token)?.mediaRecorder : null
    if (recorder?.state === 'recording') recorder.requestData()
    appSessionToken = null
    if (token) void stopRecording(token)
  }
  window.addEventListener('pagehide', finalize, { once: true })
  return () => {
    window.removeEventListener('pagehide', finalize)
    finalize()
  }
}

/** Supply whichever document/member editor is currently visible to the app-owned capture. */
export function attachAppRecordingEditor(editor: Editor | null): void {
  appSessionEditor = editor
  if (appSessionToken) {
    switchRecordingEditor(appSessionToken, editor)
  } else {
    requestConfiguredAppSession(appSessionGeneration)
  }
}

/**
 * Append a stroke event, folding it into the previous one when it lands inside
 * the same sample window.
 *
 * The draw tool rewrites the whole shape on every pointer move — a full record
 * carrying the whole re-encoded path, ~60 times a second (tldraw's
 * `Drawing.ts`, `editor.updateShapes` per move). Stored one event per move, a
 * single stroke costs the sum of all its prefixes, so the event log grows
 * quadratically in stroke length and a normal annotated lab ran past the
 * server's body limit and became unuploadable.
 *
 * Replay only ever reads the LAST record for an id at or before t
 * (`playbackEngine.reconstructAt`), so two records for one id inside a sample
 * window are redundant: nothing can observe the one that is superseded. Folding
 * them keeps the newer record, which is why the finished shape is unchanged —
 * what thins out is the number of intermediate frames the stroke is drawn over,
 * exactly as the camera has always been sampled rather than captured per frame.
 *
 * A removal, or a base event from a document switch, closes the window: those
 * reorder what replay sees and must keep their own position in the log.
 *
 * The folded event REPLACES its predecessor rather than being edited in place:
 * `recordingMeta` copies the events array shallowly, so a checkpoint already
 * taken goes on holding the event as it stood when it was taken.
 */
function appendStroke(capture: Capture, t: number, put: TLRecord[], remove: string[]): void {
  const events = capture.events
  const last = events[events.length - 1]
  const canFold = !remove.length && last?.kind === 'stroke' && !last.remove.length
    && t - last.t < STROKE_SAMPLE_MS
  if (!canFold) {
    events.push({ t, kind: 'stroke', put, remove })
    return
  }
  const folded = [...last.put]
  for (const record of put) {
    const at = folded.findIndex((held) => held.id === record.id)
    if (at === -1) folded.push(record)
    else folded[at] = record
  }
  events[events.length - 1] = { ...last, put: folded }
}

/**
 * A base event for the page the reader just turned to.
 *
 * A multipage HTML document is one editor holding a TLDraw page per chapter
 * (`loaders/createShapes.ts`), so turning to another homework changes
 * `currentPageId` and nothing else — no remount, no new editor. That field
 * lives on the `instance` record, which is SESSION scope, so the store listener
 * that captures strokes (document scope) never sees it, and a camera event
 * carries x/y/z but no page. Without this the student would hear the whole lab
 * while looking at whichever page capture started on.
 *
 * It reuses the base event a document switch already emits rather than adding a
 * kind: `playbackSegmentAt` takes the last base at or before t, and loading its
 * snapshot restores `currentPageId` with it
 * (`loadSessionStateSnapshotIntoStore` takes the page from the snapshot), so
 * replay turns the page by the same route it changes document.
 */
function watchPageChanges(capture: Capture, editor: Editor): void {
  capture.lastPageId = editor.getCurrentPageId()
  capture.unlistenPage = editor.store.listen(() => {
    if (capture.paused) return // off the record — the page we return on is picked up by the next change
    if (capture.editor !== editor) return
    const pageId = editor.getCurrentPageId()
    if (pageId === capture.lastPageId) return
    capture.lastPageId = pageId
    capture.events.push({ t: now(capture), kind: 'base', snapshot: getSnapshot(editor.store) })
  }, { source: 'user', scope: 'session' })
}

function detachListeners(capture: Capture): void {
  if (capture.unlistenStore) { capture.unlistenStore(); capture.unlistenStore = null }
  if (capture.unlistenPage) { capture.unlistenPage(); capture.unlistenPage = null }
  if (capture.cameraInterval) { clearInterval(capture.cameraInterval); capture.cameraInterval = null }
}

function attachEditor(capture: Capture, editor: Editor): void {
  detachListeners(capture)
  capture.editor = editor

  // Every local user change to a non-fleet document shape.
  // System/build reloads are excluded by source; fleet HUD shapes are excluded
  // because they are participant chrome rather than lecture content.
  capture.unlistenStore = editor.store.listen((entry) => {
    if (capture.paused) return // off the record — capture nothing
    const { added, updated, removed } = entry.changes
    const put: TLRecord[] = []
    const remove: string[] = []

    for (const rec of Object.values(added)) {
      if (isRecordable(rec)) {
        put.push(rec)
      }
    }
    for (const pair of Object.values(updated)) {
      const next = (pair as [TLRecord, TLRecord])[1]
      if (isRecordable(next)) put.push(next)
    }
    for (const rec of Object.values(removed)) {
      if (isRecordable(rec)) remove.push((rec as TLRecord).id as string)
    }

    if (put.length || remove.length) {
      appendStroke(capture, now(capture), put, remove)
    }
  }, { source: 'user', scope: 'document' })

  // 3. Camera — sampled. Only emit when it actually moved.
  capture.cameraInterval = setInterval(() => {
    if (!capture.editor || capture.paused) return
    const c = capture.editor.getCamera()
    const last = capture.lastCamera
    // A camera the app set (a deck holding its slide still while it re-lays
    // out) is not the lecturer moving; it is not recorded as their camera.
    if (cameraIsAppMade(capture.editor, c)) return
    if (!last || c.x !== last.x || c.y !== last.y || c.z !== last.z) {
      capture.events.push({ t: now(capture), kind: 'camera', x: c.x, y: c.y, z: c.z })
      capture.lastCamera = { x: c.x, y: c.y, z: c.z }
    }
  }, CAMERA_SAMPLE_MS)

  // Seed the initial camera so playback opens where the lecture began.
  const c0 = editor.getCamera()
  capture.events.push({ t: now(capture), kind: 'camera', x: c0.x, y: c0.y, z: c0.z })
  capture.lastCamera = { x: c0.x, y: c0.y, z: c0.z }

  // 4. Page — turning to another chapter of a multipage document.
  watchPageChanges(capture, editor)
}

/** A store snapshot holding only the shapes `keep` accepts. */
function withShapes(snapshot: ReturnType<typeof getSnapshot>, keep: (shape: TLRecord) => boolean): ReturnType<typeof getSnapshot> {
  const store = Object.fromEntries(Object.entries(snapshot.document.store)
    .filter(([, record]) => (record as TLRecord).typeName !== 'shape' || keep(record as TLRecord)))
  return { ...snapshot, document: { ...snapshot.document, store } } as ReturnType<typeof getSnapshot>
}

/**
 * Point the recording at `editor`. `baseShapes` limits which of its shapes the
 * recording starts from, for a recording of what is written from now on
 * rather than of the whole canvas: a sticky written on a layer that already
 * holds ink. `room` is that layer's sync room, which the recording is filed in.
 */
export function switchRecordingEditor(
  token: string,
  editor: Editor | null,
  { baseShapes, room }: { baseShapes?: (shape: TLRecord) => boolean; room?: string } = {},
): boolean {
  const capture = captures.get(token)
  if (!capture || stateOf(capture).status !== 'recording') return false
  if (room) capture.room = room
  if (!editor) {
    detachListeners(capture)
    capture.editor = null
    return true
  }
  // The document switch's own base. attachEditor then re-arms the page watch
  // against the incoming editor, so the next page turn inside it is captured
  // and this base is not duplicated by one.
  const snapshot = getSnapshot(editor.store)
  capture.events.push({ t: now(capture), kind: 'base', snapshot: baseShapes ? withShapes(snapshot, baseShapes) : snapshot })
  if (baseShapes) capture.events.push({ t: now(capture), kind: 'stroke',
    put: Object.values(snapshot.document.store).filter(record => record.typeName === 'shape' && baseShapes(record)), remove: [] })
  attachEditor(capture, editor)
  notify() // sample any sticky already playing on the newly attached layer
  return true
}

/** Detach only the editor this caller attached; a stale portal cleanup must not
 * disconnect a newer mount that has already reclaimed the same session. */
export function detachRecordingEditor(token: string, editor: Editor): boolean {
  const capture = captures.get(token)
  if (!capture || stateOf(capture).status !== 'recording' || capture.editor !== editor) return false
  return switchRecordingEditor(token, null)
}

/** Keep a played sticky and its transport on this layer's recording clock. */
export function noteStickyPlayback(editor: Editor, shapeId: string, timeMs: number, playing: boolean, muted: boolean, sample = false): void {
  const shape = editor.getShape(shapeId as TLShapeId)
  if (!shape || (shape as { type: string }).type !== 'av-sticky') return
  for (const capture of captures.values()) {
    if (capture.editor !== editor || capture.paused || stateOf(capture).status !== 'recording') continue
    if (!playing && !capture.playedStickies.has(shape.id)) continue
    const t = now(capture)
    if (sample && t - (capture.playedStickies.get(shape.id) ?? -Infinity) < WARP_SAMPLE_MS) continue
    if (!capture.playedStickies.has(shape.id)) {
      // Existing material is normally outside the take. Explicitly playing it
      // makes this snapshot part of the recording, without editing the source
      // shape or adding it to the shapes Wrap deletes from the author's layer.
      capture.events.push({ kind: 'stroke', t, put: [structuredClone(shape)], remove: [] })
    }
    capture.playedStickies.set(shape.id, t)
    capture.events.push({ kind: 'sticky-playback', t, shapeId: shape.id, timeMs, playing, muted })
    const b = editor.getShapePageBounds(shape.id)
    if (b) {
      const a = capture.playbackBounds
      const x = Math.min(a?.x ?? b.x, b.x), y = Math.min(a?.y ?? b.y, b.y)
      capture.playbackBounds = { x, y,
        w: Math.max(a ? a.x + a.w : b.x + b.w, b.x + b.w) - x,
        h: Math.max(a ? a.y + a.h : b.y + b.h, b.y + b.h) - y }
    }
  }
}

export function recordedPlaybackBounds(token: string) {
  return captures.get(token)?.playbackBounds ?? null
}

/**
 * Go off the record: pause audio + event capture, and stop the clock advancing.
 * With no token, the main recording.
 */
export function pauseRecording(token?: string | null): void {
  const capture = captureFor(token)
  if (!capture || stateOf(capture).status !== 'recording' || capture.paused || !capture.mediaRecorder) return
  capture.paused = true
  capture.pauseStart = performance.now()
  capture.transcript?.pause(capture.pauseStart)
  if (capture.mediaRecorder.state === 'recording') capture.mediaRecorder.pause()
  setCaptureState(capture, { paused: true })
  log.info('recording', 'paused')
}

/** Back on the record: resume audio + capture; the off-record stretch is excluded. */
export function resumeRecording(token?: string | null): void {
  const capture = captureFor(token)
  if (!capture || stateOf(capture).status !== 'recording' || !capture.paused || !capture.mediaRecorder) return
  capture.pausedAccum += performance.now() - capture.pauseStart
  capture.paused = false
  capture.transcript?.resume(performance.now())
  if (capture.mediaRecorder.state === 'paused') capture.mediaRecorder.resume()
  // Pages can be turned while off the record, and the watch stays quiet through
  // it, so come back on the record by stating which page we are on. Without
  // this the first stroke after resuming lands in the outgoing page's segment
  // and replays on the wrong homework.
  const editor = capture.editor
  if (editor && editor.getCurrentPageId() !== capture.lastPageId) {
    capture.lastPageId = editor.getCurrentPageId()
    capture.events.push({ t: now(capture), kind: 'base', snapshot: getSnapshot(editor.store) })
  }
  setCaptureState(capture, { paused: false })
  log.info('recording', 'resumed')
}

/**
 * Stop recording, finalize the audio blob, and upload the bundle.
 * Returns the stored recording id, or null on failure.
 */
export function stopRecording(token: string): Promise<string | null> {
  const capture = captures.get(token)
  if (!capture) return Promise.resolve(null)
  if (capture.completion) return capture.completion
  if (stateOf(capture).status === 'starting') {
    stopWarpSampling(capture)
    release(capture)
    setCaptureState(capture, { status: 'idle', startedAt: null, paused: false, doc: null })
    return Promise.resolve(null)
  }
  const mediaRecorder = capture.mediaRecorder
  if (stateOf(capture).status !== 'recording' || !mediaRecorder) return Promise.resolve(null)
  capture.completion = finalizeRecording(capture, mediaRecorder)
  return capture.completion
}

async function finalizeRecording(capture: Capture, mediaRecorder: MediaRecorder): Promise<string | null> {
  try {
    setCaptureState(capture, { status: 'saving' })
    // From here the draft belongs to delivery: no queued checkpoint may write it
    // back underneath us.
    capture.checkpointsClosed = true
    // Stop accepting new speech now, but allow the recognizer's delayed finals
    // to land while audio finalizes. A transcription failure cannot lose media.
    const transcriptFinished = capture.transcript?.finish(performance.now()).catch(() => {
      capture.transcript?.cancel()
      capture.transcriptError = 'Transcription failed; the recording is still available.'
    })

    // If stopped while off the record, settle the final paused stretch first so the
    // duration reflects only on-record time.
    if (capture.paused) { capture.pausedAccum += performance.now() - capture.pauseStart; capture.paused = false }

    const duration = now(capture)

    // One last reading before the clock closes, so the warp reaches the end of the
    // layer rather than stopping up to a sample short of it.
    capture.warpRecorder?.tick()
    stopWarpSampling(capture)

    // Detach listeners first so nothing lands after the clock is closed.
    detachListeners(capture)

    const audioMime = mediaRecorder.mimeType || 'audio/webm'
    if (mediaRecorder.state !== 'inactive') mediaRecorder.stop()
    const blob = await capture.mediaStopped!

    // Release the mic.
    capture.mediaStream?.getTracks().forEach((tr) => tr.stop())
    capture.mediaStream = null
    capture.mediaRecorder = null

    const { doc, recordingId: id } = capture
    await transcriptFinished
    const meta = recordingMeta(capture, audioMime, duration)

    // Bounded, because a checkpoint can HANG rather than fail. `.catch()` on the
    // queue handles a rejected write; an IndexedDB transaction that never
    // settles — quota pressure, another tab, a slow disk — leaves this promise
    // permanently unresolved, and waiting on it unconditionally stranded the
    // whole lecture in 'saving' with nothing uploaded and nothing on screen.
    //
    // Waiting at all is about ordering: a checkpoint landing after delivery
    // would put the draft back. `checkpointsClosed` now stops queued writes, so
    // the remaining exposure is the single in-flight one, and the trade is
    // deliberate — a possible duplicate delivery is recoverable, a lost lecture
    // is not.
    await Promise.race([
      capture.checkpointQueue,
      new Promise<void>((resolve) => setTimeout(resolve, CHECKPOINT_SETTLE_MS)),
    ])
    await uploadRecording(doc, id, meta, blob)
    // Bounding the wait above means a checkpoint can still be in flight now. If
    // it lands it puts an older, shorter envelope back under this key, and the
    // retry path would re-POST it over the lecture we just delivered. So once it
    // has settled — however long that takes, and never if it never does — clear
    // the draft again.
    void capture.checkpointQueue
      .then(() => discardDraft(doc, id))
      .catch((error) => log.error('recording', 'draft-discard-failed', { error: String(error) }))
    log.info('recording', 'saved', { doc, id, events: capture.events.length, duration_ms: meta.duration_ms })

  } catch (e: unknown) {
    const error = `Save failed: ${e instanceof Error ? e.message : String(e)}`
    if (!capture.main) endedAlongside.set(capture.token, { ...IDLE_STATE, error })
    setCaptureState(capture, { status: 'idle', error })
    log.error('recording', 'save-failed', { error: String(e) })
    return null
  } finally {
    capture.mediaStream?.getTracks().forEach(track => track.stop())
    capture.mediaStream = null
    capture.mediaRecorder = null
    release(capture)
    capture.editor = null
    capture.events = []
    capture.audioChunks = []
    capture.warpRecorder = null
  }

  setCaptureState(capture, { status: 'idle', startedAt: null, paused: false, doc: null, error: null })
  return capture.recordingId
}

/**
 * Drop an in-progress recording without uploading it.
 *
 * Stops capture and releases the mic, and discards the events and audio
 * gathered so far. Draft ink is untouched: it was already in the room the
 * moment it was drawn, and discarding a take must never destroy marks a
 * return is about to copy. Returns true when a recording was dropped.
 */
export function discardRecording(token: string): boolean {
  const capture = captures.get(token)
  if (!capture) return false
  const status = stateOf(capture).status
  if (status !== 'recording' && status !== 'starting') return false
  capture.transcript?.cancel()
  capture.checkpointsClosed = true
  stopWarpSampling(capture)
  detachListeners(capture)
  try {
    if (capture.mediaRecorder && capture.mediaRecorder.state !== 'inactive') capture.mediaRecorder.stop()
  } catch { /* already stopped — teardown below is what matters */ }
  capture.mediaStream?.getTracks().forEach((track) => track.stop())
  capture.mediaStream = null
  capture.mediaRecorder = null
  // A checkpoint taken mid-take must not outlive the discard: the retry path
  // would re-POST it over nothing, resurrecting a take that was thrown away.
  void discardDraft(capture.doc, capture.recordingId).catch(() => {})
  release(capture)
  capture.editor = null
  capture.events = []
  capture.audioChunks = []
  capture.warpRecorder = null
  setCaptureState(capture, { status: 'idle', startedAt: null, paused: false, doc: null, error: null })
  return true
}

function pickAudioMime(): string | null {
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
  ]
  if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported) return null
  for (const c of candidates) {
    if (MediaRecorder.isTypeSupported(c)) return c
  }
  return null
}

async function uploadRecording(doc: string, id: string, meta: RecordingMeta, audio: Blob): Promise<void> {
  await persistAndDeliverDraft(doc, id, meta, audio)
}
