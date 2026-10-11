/**
 * The one sticky being written, shared by what starts it and what holds it.
 *
 * The audio button starts a sticky and the document's layers hold it, and those
 * live in different parts of the tree. One at a time, because the recorder is.
 *
 *   idle → starting → recording → wrapping → idle
 *
 * The recording starts here, inside the press that asked for it: the
 * microphone is granted to a gesture, and a recording started later from an
 * effect would be outside one. The layer attaches its canvas to the recording
 * once it exists, and answers `wrapping` by turning what is on it into a sticky.
 */

import { discardRecording, getRecorderState, startRecording } from '../recording/recorder'

export type StickyStatus = 'idle' | 'starting' | 'recording' | 'wrapping'

export interface StickySession {
  status: StickyStatus
  /** The project the recording is stored under. */
  doc: string | null
  /** The recorder's token for this sticky's recording, once it has one. */
  token: string | null
  /** Why the last sticky did not happen, in the words of what refused it. */
  error: string | null
}

const IDLE: StickySession = { status: 'idle', doc: null, token: null, error: null }

let session: StickySession = IDLE
const listeners = new Set<() => void>()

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
export function endStickySession(error: string | null = null): void {
  setStickySession({ ...IDLE, error })
}

/**
 * Start a sticky on `doc`: open the layer and start its recording.
 *
 * Ignored while one is already being written. A refusal ends the session with
 * the recorder's own reason, or with what was running when there is no reason.
 */
export async function startSticky(doc: string): Promise<void> {
  if (session.status !== 'idle') return
  setStickySession({ ...IDLE, status: 'starting', doc })
  const before = getRecorderState()
  let token: string | null = null
  try {
    token = await startRecording(null, doc, { userInitiated: true })
  } catch (error) {
    endStickySession((error as Error).message)
    return
  }
  // Discarded while the microphone was being asked for.
  const now = getStickySession()
  if (now.status !== 'starting' || now.doc !== doc) {
    if (token) discardRecording(token)
    return
  }
  if (!token) {
    const state = getRecorderState()
    endStickySession(state.error
      ?? (before.status !== 'idle'
        ? `The recorder was already ${before.status} on ${before.doc ?? 'another document'} when the sticky asked for it; a sticky records on its own clock and can start once that stops.`
        : 'The microphone was not granted to this press; press again to start the sticky.'))
    return
  }
  setStickySession({ status: 'recording', token })
}

/** Ask for the sticky being written to be wrapped. */
export function requestStickyWrap(): void {
  if (session.status !== 'recording') return
  setStickySession({ status: 'wrapping' })
}

/** Drop the sticky being written: its recording and its layer. */
export function discardSticky(): void {
  if (session.status === 'idle') return
  if (session.token) discardRecording(session.token)
  endStickySession()
}
