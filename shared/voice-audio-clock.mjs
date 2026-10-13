/** Map Deepgram's PCM offsets back to the browser capture clock. No wall-clock sync. */
export class VoiceAudioClock {
  constructor(id) {
    this.id = id
    this.durationMs = 0
    this.spans = []
  }

  append(bytes, clock) {
    const start = this.durationMs
    this.durationMs += bytes / 32 // 16kHz, mono linear16
    if (Number.isFinite(clock?.endMs)) {
      this.spans.push({ start, end: this.durationMs, at: clock.endMs - bytes / 32 })
    }
  }

  words(words = []) {
    return words.flatMap(word => {
      const start = word.start * 1000
      const end = word.end * 1000
      if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return []
      const first = this.spans.find(span => start >= span.start && start < span.end)
      const last = this.spans.find(span => end > span.start && end <= span.end)
      if (!first || !last) return []
      return [{
        id: `${this.id}:${word.start}:${word.end}`,
        text: word.punctuated_word || word.word,
        startMs: first.at + start - first.start,
        endMs: last.at + end - last.start,
      }]
    })
  }

  prune(beforeMs) {
    // Finals may be repeated. Keep the final's frames until a later segment
    // closes, but never keep the PCM clock for an entire lecture.
    this.spans = this.spans.filter(span => span.end >= beforeMs)
  }
}
