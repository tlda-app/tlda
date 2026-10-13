export interface TranscriptWord {
  id: string
  text: string
  startMs: number
  endMs: number
}

export interface RecordingTranscript {
  source: 'deepgram'
  status: 'captured' | 'empty' | 'partial' | 'unavailable'
  segments: { startMs: number; endMs: number; text: string }[]
  error?: string
}

export interface TranscriptCapture {
  pause(at: number): void
  resume(at: number): void
  snapshot(): RecordingTranscript
  finish(at: number): Promise<RecordingTranscript>
  cancel(): void
}

export type TranscriptSource = (sink: {
  active: (capturedAt?: number) => boolean
  result: (event: { final: boolean; words: TranscriptWord[] }) => void
  error: (reason: string) => void
}) => { flush: () => boolean; release: () => void }

/** A recording owns its time windows; the voice session owns recognition. */
export function captureRecordingTranscript(start: number, subscribe: TranscriptSource, waitMs: number): TranscriptCapture {
  const windows = [{ start, end: Infinity }]
  const words = new Map<string, TranscriptWord>()
  let pending: TranscriptWord[] = []
  let error = ''
  let closed = false
  let cancelled = false
  const active = (capturedAt?: number) => !closed && windows.at(-1)?.end === Infinity
    && (capturedAt === undefined || capturedAt >= windows[windows.length - 1].start)
  const contains = (word: TranscriptWord) => windows.some(w => word.startMs >= w.start && word.endMs <= w.end)
  const elapsed = (at: number) => windows.reduce((sum, w) => sum + Math.max(0, Math.min(at, w.end) - w.start), 0)
  const snapshot = (): RecordingTranscript => ({
    source: 'deepgram',
    status: error ? (words.size ? 'partial' : 'unavailable') : words.size ? 'captured' : 'empty',
    segments: [...words.values()].sort((a, b) => a.startMs - b.startMs).map(word => ({
      startMs: Math.round(elapsed(word.startMs)), endMs: Math.round(elapsed(word.endMs)), text: word.text,
    })),
    ...(error ? { error } : {}),
  })
  const source = subscribe({
    active,
    error: reason => { error = reason },
    result: event => {
      if (cancelled) return
      const valid = event.words.filter(word => typeof word.id === 'string' && typeof word.text === 'string'
        && Number.isFinite(word.startMs) && Number.isFinite(word.endMs) && word.endMs >= word.startMs)
      if (!event.final) { pending = valid; return }
      const last = Math.max(...valid.map(word => word.endMs))
      pending = pending.filter(word => word.endMs > last)
      for (const word of valid) {
        if (contains(word) && !words.has(word.id)) words.set(word.id, word)
      }
    },
  })
  const pause = (at: number) => {
    if (active()) windows[windows.length - 1].end = at
  }
  return {
    pause,
    resume(at) { if (!closed && !active()) windows.push({ start: at, end: Infinity }) },
    snapshot,
    async finish(at) {
      pause(at)
      closed = true
      try {
        if (source.flush()) await new Promise(resolve => setTimeout(resolve, waitMs))
        if (pending.some(contains)) error ||= 'Some speech did not finish transcribing before the sticky was wrapped.'
      } catch {
        error = 'Transcription failed; the recording is still available.'
      } finally {
        source.release()
      }
      return snapshot()
    },
    cancel() { cancelled = true; closed = true; source.release() },
  }
}
