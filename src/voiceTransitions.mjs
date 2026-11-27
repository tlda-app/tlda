// Voice transitions in this tab: a small bounded ring of what changed, when.
//
// Intermittent mic on/off and buffering are reported on Mac, iPhone and
// Android, and the live-perf samples show only the state at each 10-second
// sample. Whatever flipped between two samples, and how often, was lost. This
// ring keeps the recent transitions themselves, timing and kind only, and
// counts every transition since the tab loaded. It travels in the voice
// runtime summary that live-perf already sends.
//
// Only a fixed vocabulary is recorded: no device label or id, no transcript
// text, no server-supplied reason. A reason outside a type's vocabulary is
// counted as 'other'.

import { VOICE_TRANSITION_RING_CAPACITY, voiceTransitionKind } from '../shared/voice-transition-vocabulary.mjs'

export { VOICE_TRANSITION_REASONS } from '../shared/voice-transition-vocabulary.mjs'

export function createVoiceTransitionRing({ capacity = VOICE_TRANSITION_RING_CAPACITY, now = () => Date.now() } = {}) {
  const entries = []
  const counts = {}
  let total = 0
  return {
    record(type, reason) {
      const known = voiceTransitionKind(type, reason)
      if (!known) return
      const kind = known[1]
      entries.push({ at: now(), type, reason: kind })
      if (entries.length > capacity) entries.shift()
      const key = `${type}:${kind}`
      counts[key] = (counts[key] || 0) + 1
      total += 1
    },
    reset() {
      entries.length = 0
      for (const key of Object.keys(counts)) delete counts[key]
      total = 0
    },
    snapshot(at = now()) {
      return {
        capacity,
        total,
        counts: { ...counts },
        recent: entries.map(entry => ({ agoMs: Math.max(0, at - entry.at), type: entry.type, reason: entry.reason })),
      }
    },
  }
}
