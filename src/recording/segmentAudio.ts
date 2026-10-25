import type { AudioSegment } from './prelude'

/** Keep one take's audio on its part of the recording's timeline. */
export function syncSegmentAudio(audio: HTMLAudioElement, segment: AudioSegment | undefined, timeMs: number, playing: boolean, muted?: boolean, seek = false): void {
  if (muted !== undefined) audio.muted = muted
  if (!segment) { audio.pause(); return }
  // A take can end before its ink interval. Animation frames must leave it
  // spent: playing it again restarts its media clock and rewinds the drawing.
  // Only a user seek/replay or entering another segment re-arms its audio.
  if (audio.ended && !seek) return
  const want = (timeMs - segment.fromMs) / 1000
  if (seek || Math.abs(audio.currentTime - want) > 0.3) audio.currentTime = want
  if (playing) { if (audio.paused) void audio.play().catch(() => {}) } else audio.pause()
}
