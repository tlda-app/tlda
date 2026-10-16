/**
 * A recording that continues another.
 *
 * Unwrapping a marking sticky at the scrubber starts a new take whose
 * recording names the old one and the cut: `prelude = { recordingId,
 * untilMs }`. The tail of the old take after the cut is dropped; the new take
 * follows. Skip, 2026-10-14: "it could discard the tail and continue from
 * where you are in the scrubber."
 *
 * Nothing is spliced on disk. The two recordings stay as they were saved, and
 * the player splices them when it loads: the prelude's events up to the cut,
 * then the new take's events shifted by the cut; the prelude's audio up to the
 * cut, then the new take's audio. A prelude may itself have a prelude; the
 * chain resolves to one timeline.
 *
 * Shapes carry across the cut by id. The new take starts by placing the old
 * strokes as they stood at the cut, under their old ids, so after the cut the
 * player's segment holds the same strokes the prelude drew and anything done
 * to them since.
 */
import type { RecordingMeta, RecordingEvent } from './recorder'

export interface PreludeRef {
  recordingId: string
  untilMs: number
}

/** One stretch of the spliced timeline and the audio that plays over it. */
export interface AudioSegment {
  src: string
  fromMs: number
  toMs: number
}

export interface SplicedRecording<R extends RecordingMeta = RecordingMeta> {
  recording: R
  audio: AudioSegment[]
}

/**
 * Resolve a recording's prelude chain into one timeline.
 *
 * `load` fetches a recording by id; `audioSrc` names its audio. A prelude that
 * cannot be loaded leaves the recording as it is, from its own t=0: the new
 * take still plays, without what it continued.
 */
export async function splicePrelude<R extends RecordingMeta>(
  recording: R,
  load: (recordingId: string) => Promise<R | null>,
  audioSrc: (recordingId: string) => string,
  depth = 0,
): Promise<SplicedRecording<R>> {
  const own: AudioSegment = { src: recording.audioMime === '' ? '' : audioSrc(recording.id), fromMs: 0, toMs: recording.duration_ms }
  const prelude = recording.prelude
  if (!prelude || depth > 20) return { recording, audio: [own] }
  const earlier = await load(prelude.recordingId).catch(() => null)
  if (!earlier) return { recording, audio: [own] }
  const before = await splicePrelude(earlier, load, audioSrc, depth + 1)
  const until = Math.max(0, Math.min(prelude.untilMs, before.recording.duration_ms))
  const shift = (event: RecordingEvent): RecordingEvent => ({ ...event, t: event.t + until })
  const events = [
    ...before.recording.events.filter(event => event.t <= until),
    ...recording.events.map(shift),
  ]
  const transcript = recording.transcript || before.recording.transcript
    ? {
      source: (recording.transcript ?? before.recording.transcript)!.source,
      status: (recording.transcript ?? before.recording.transcript)!.status,
      segments: [
        ...(before.recording.transcript?.segments ?? []).filter(segment => segment.startMs < until)
          .map(segment => ({ ...segment, endMs: Math.min(segment.endMs, until) })),
        ...(recording.transcript?.segments ?? []).map(segment => ({ ...segment, startMs: segment.startMs + until, endMs: segment.endMs + until })),
      ],
      ...(recording.transcript?.error ? { error: recording.transcript.error } : {}),
    }
    : undefined
  const audio = [
    ...before.audio.filter(segment => segment.fromMs < until).map(segment => ({ ...segment, toMs: Math.min(segment.toMs, until) })),
    { ...own, fromMs: until, toMs: until + recording.duration_ms },
  ]
  return {
    recording: {
      ...recording,
      events,
      duration_ms: until + recording.duration_ms,
      baseSnapshot: before.recording.baseSnapshot ?? recording.baseSnapshot,
      ...(transcript ? { transcript } : {}),
    },
    audio,
  }
}

/** The audio segment that plays at `t`, if any. */
export function segmentAt(segments: AudioSegment[], t: number): AudioSegment | null {
  for (let index = segments.length - 1; index >= 0; index--) {
    const segment = segments[index]
    if (t >= segment.fromMs && t < segment.toMs) return segment
  }
  return null
}

/**
 * The recorded shapes as they stood at `t`: for each id the last put at or
 * before `t`, unless removed since; a base event at or before `t` starts the
 * reckoning over. The player's own store at `t` also holds ghosts of strokes
 * still to come, which is why this reads the events rather than the store.
 */
export function shapesAt(events: RecordingEvent[], t: number): Map<string, Record<string, unknown>> {
  const visible = new Map<string, Record<string, unknown>>()
  for (const event of events) {
    if (event.t > t) break
    if (event.kind === 'base') { visible.clear(); continue }
    if (event.kind !== 'stroke') continue
    for (const record of event.put) visible.set(record.id as string, record as unknown as Record<string, unknown>)
    for (const id of event.remove) visible.delete(id as string)
  }
  return visible
}
