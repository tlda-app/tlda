// The mark voice writes into the composer where pending speech will land
// (src/voice.mjs, syncPendingMarker). Its own module so a composer can strip it
// from what it sends without loading the voice engine.
export const PENDING_SPEECH_MARK = '▁'
const PENDING_MARK_RE = /\s?▁+/g

/** The text a send carries: never the pending-speech mark. */
export function stripPendingSpeechMark(text) {
  return String(text ?? '').replace(PENDING_MARK_RE, '')
}
