// The only transitions the voice instrumentation records, by type. The browser's
// ring records only these, and /api/diagnostics/voice-pipeline accepts only
// these: a reason outside its type's list is 'other', and an unknown type is
// dropped. No device label or id, transcript text or server-supplied reason.
//   bridge upstream-connect-failed: the bridge's reconnectCount rose. It counts
//   consecutive failed upstream connect attempts and resets to 0 on success, so
//   a rise is a failed attempt; a failure then success between two reports is missed.
export const VOICE_TRANSITION_REASONS = {
  track: ['mute', 'unmute', 'ended'],
  device: ['change'],
  bridge: ['open', 'close', 'handshake-timeout', 'superseded', 'replaced', 'upstream-connect-failed'],
  recording: ['on', 'off'],
  composer: ['attached', 'detached'],
}

export const VOICE_TRANSITION_RING_CAPACITY = 64

/** `[type, reason]` in the vocabulary, or null for an unknown type. */
export function voiceTransitionKind(type, reason) {
  const allowed = Object.hasOwn(VOICE_TRANSITION_REASONS, type) ? VOICE_TRANSITION_REASONS[type] : null
  if (!allowed) return null
  return [type, allowed.includes(reason) ? reason : 'other']
}
