import type { RecordingEvent, StickyPlaybackEvent } from './recorder'

export interface PlaybackClock {
  timeMs: number
  playing: boolean
  muted: boolean
}

/** An inner player's clock is a piecewise function of its outer recording. */
export function nestedPlaybackAt(events: RecordingEvent[], shapeId: string, outerMs: number, outerPlaying: boolean): PlaybackClock {
  let last: StickyPlaybackEvent | undefined
  for (const event of events) {
    if (event.t > outerMs) break
    if (event.kind === 'sticky-playback' && event.shapeId === shapeId) last = event
  }
  // Before the first interaction, the seed is the resting sticky the writer
  // saw. Infinity is clamped to the child's duration once its metadata loads.
  if (!last) return { timeMs: Infinity, playing: false, muted: false }
  return {
    timeMs: last.timeMs + (last.playing ? outerMs - last.t : 0),
    playing: outerPlaying && last.playing,
    muted: last.muted,
  }
}

// Avoid seeking on every animation frame; correct audible drift beyond 80 ms.
const AUDIO_SYNC_TOLERANCE_SECONDS = 0.08

export function syncNestedAudio(audio: HTMLAudioElement, clock: PlaybackClock, duration: number): void {
  const time = Math.max(0, Math.min(duration, clock.timeMs)) / 1000
  audio.muted = clock.muted
  if (Math.abs(audio.currentTime - time) > AUDIO_SYNC_TOLERANCE_SECONDS || audio.paused) audio.currentTime = time
  if (clock.playing && time * 1000 < duration) {
    if (audio.paused) void audio.play().catch(() => {})
  } else audio.pause()
}
