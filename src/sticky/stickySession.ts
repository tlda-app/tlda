/**
 * The one sticky being written, shared by what starts it and what holds it.
 *
 * The audio button starts a sticky and the document's layers hold it, and those
 * live in different parts of the tree. One sticky at a time.
 * A sticky is written in a layer that already exists — the write target, or
 * the reader's own when it asks for that — and wrapped there.
 *
 *   idle → writing → (optional starting → recording) → wrapping → idle
 *
 * A requested recording starts here, inside the press that asked for it: the
 * microphone is granted to a gesture, and a recording started later from an
 * effect would be outside one. The sticky bar attaches the layer's canvas to
 * the recording once it exists, and answers `wrapping` by turning what was
 * written into a sticky.
 */

import type { Editor, TLShapePartial } from 'tldraw'
import { discardRecording, startRecording, type RecordingInterruption } from '../recording/recorder'
import type { TranscriptCapture } from '../recording/recordingTranscript'

let transcribe: ((start: number) => TranscriptCapture) | undefined
/** The writing entry supplies its existing voice service; Classroom needs no fleet voice startup. */
export function setStickyTranscriber(source: typeof transcribe): void { transcribe = source }

export type StickyStatus = 'idle' | 'writing' | 'starting' | 'recording' | 'wrapping'

export interface StickySession {
  status: StickyStatus
  /** The project the recording is stored under. */
  doc: string | null
  /** The recorder's token for this sticky's recording, once it has one. */
  token: string | null
  /** Why the last sticky did not happen, in the words of what refused it. */
  error: string | null
  /**
   * What the sticky opens holding, if anything, in the document's page
   * coordinates: a marking sticky opens with the solution and the answer.
   * These are wrapped with the ink.
   */
  seed: TLShapePartial[]
  /** Written in the reader's own layer rather than the current write target. */
  inMine: boolean
  /** The answer a marking sticky marks, which is who it can be returned to. */
  marks: StickyMarks | null
  /** The conversation a reply belongs to: who it goes back to when wrapped. */
  thread: StickyThread | null
  /** The canvas whose page coordinates `seed` is in, when not the document's. */
  seedFrom: Editor | null
  /**
   * The sticky this one continues (an unwrap). It stays on the layer, hidden,
   * until Wrap replaces it, so a session that is discarded or lost leaves the
   * sticky as it was.
   */
  replaces: string | null
  /**
   * The solution the sticky will sit beside, when the layer already knows it:
   * a reply inherits its parent's exercise, with the parent's own position
   * giving where that solution's top edge is in this layer. A marking sticky
   * reads it from its solution copy at wrap instead (`src/classroom/stickyAnchor.ts`).
   */
  anchorFrom: { exerciseId: string; solutionTop: number } | null
  /** The same in-flight finalization when the microphone ended unexpectedly. */
  interruption: RecordingInterruption | null
  prelude: { recordingId: string; untilMs: number } | null
  saveAttempt: number
  saveFailed: boolean
  discardInk: (() => void) | null
}

/**
 * A marking conversation: one student's answer to one problem, between that
 * student and the instructor who returned to them. A returned sticky carries
 * it, so whoever receives one can reply and send the reply back.
 */
export interface StickyThread {
  assignmentId: string
  problemId: string
  studentId: string
  studentName: string
  instructorId: string
  instructorName: string
  bookRoomId: string
}

/** The answer a marking sticky marks. */
export interface StickyMarks {
  assignmentId: string
  studentId: string
  problemId: string
  studentName: string
}

const IDLE: StickySession = { status: 'idle', doc: null, token: null, error: null, seed: [], inMine: false, marks: null, thread: null, seedFrom: null, replaces: null, anchorFrom: null, interruption: null, prelude: null, saveAttempt: 0, saveFailed: false, discardInk: null }

let session: StickySession = IDLE
const listeners = new Set<() => void>()
let finishSave: ((saved: boolean) => void) | null = null

/** Resolve a switch only after Wrap has actually placed its acknowledged take. */
export function saveSticky(): Promise<boolean> {
  if (session.status === 'idle') return Promise.resolve(true)
  if (session.status === 'starting' || (session.status === 'wrapping' && !session.saveFailed)) return Promise.resolve(false)
  return new Promise(resolve => {
    finishSave = resolve
    setStickySession({ status: 'wrapping', error: null, saveFailed: false, saveAttempt: session.saveAttempt + 1 })
  })
}

export function stickySaveFailed(error: string): void {
  setStickySession({ error, saveFailed: true })
  finishSave?.(false)
  finishSave = null
}

export function getStickySession(): StickySession {
  return session
}

export function subscribeStickySession(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function setStickySession(next: Partial<StickySession>): void {
  session = { ...session, ...next }
  for (const listener of listeners) listener()
}

/** End the session, leaving `error` on screen if there is one. */
export function endStickySession(error: string | null = null, saved = false): void {
  const finish = finishSave
  finishSave = null
  setStickySession({ ...IDLE, error })
  finish?.(saved)
}

/**
 * Start a sticky on `doc`: start its recording, for the bar to attach to a layer.
 *
 * Ignored while one is already being written. The recording runs alongside
 * whatever else is recording — a lecture goes on, and neither hears the
 * other's ink. A refusal ends the session with the recorder's own reason.
 */
export async function startSticky(
  doc: string,
  { seed = [], inMine = false, marks = null, thread = null, seedFrom = null, prelude = null, replaces = null, anchorFrom = null, record = true }: {
    /** Marking opens writable without requesting a microphone. */
    record?: boolean
    seed?: TLShapePartial[]
    inMine?: boolean
    marks?: StickyMarks | null
    thread?: StickyThread | null
    seedFrom?: Editor | null
    /** The take this sticky continues, from where it was cut (an unwrap). */
    prelude?: { recordingId: string; untilMs: number } | null
    /** The sticky being continued, which Wrap replaces. */
    replaces?: string | null
    /** The solution this sticky sits beside, where the layer already knows it (a reply). */
    anchorFrom?: { exerciseId: string; solutionTop: number } | null
  } = {},
): Promise<void> {
  if (session.status !== 'idle') {
    setStickySession({ error: 'A sticky is already being written; wrap or discard it before opening another.' })
    return
  }
  setStickySession({ ...IDLE, status: 'writing', doc, seed, inMine, marks, thread, seedFrom, replaces, anchorFrom, prelude })
  if (record) await recordSticky()
}

/** Upgrade the current canvas in the Record press, keeping its existing ink. */
export async function recordSticky(): Promise<void> {
  if (session.status !== 'writing' || !session.doc) return
  const { doc, prelude, seed } = session
  const retainInk = !!session.marks
  setStickySession({ status: 'starting', error: null })
  let token: string | null = null
  try {
    token = await startRecording(null, doc, {
      userInitiated: true, alongside: true, prelude,
      transcribe,
      onInterrupted: interruption => {
        if (getStickySession().token !== interruption.token) return
        setStickySession({ status: 'wrapping', interruption, error: interruption.reason })
      },
    })
  } catch (error) {
    if (retainInk) setStickySession({ status: 'writing', error: (error as Error).message })
    else endStickySession((error as Error).message)
    return
  }
  // Discarded while the microphone was being asked for.
  const now = getStickySession()
  if (now.status !== 'starting' || now.doc !== doc || now.seed !== seed) {
    if (token) discardRecording(token)
    return
  }
  if (!token) {
    if (retainInk) setStickySession({ status: 'writing', error: 'The microphone was not granted. Your ink is kept; press Record to try again, or save without recording.' })
    else endStickySession('The microphone was not granted to this press; press again to start the sticky.')
    return
  }
  setStickySession({ status: 'recording', token })
}

/** Ask for the sticky being written to be wrapped. */
export function requestStickyWrap(): void {
  if (session.status !== 'recording' && session.status !== 'writing') return
  setStickySession({ status: 'wrapping' })
}

/** Drop the sticky being written: its recording. */
export function discardSticky(): void {
  if (session.status === 'idle') return
  session.discardInk?.()
  if (session.token) discardRecording(session.token)
  endStickySession()
}
