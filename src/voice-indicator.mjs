export function pcmInputLevel(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 2) return 0
  const samples = new Int16Array(buffer)
  let sumSquares = 0
  for (const sample of samples) {
    const normalized = sample / 32768
    sumSquares += normalized * normalized
  }
  return Math.min(1, Math.sqrt(sumSquares / samples.length) * 4)
}

export function voiceIndicatorState(recording, healthLabel) {
  if (!recording) return 'off'
  const label = healthLabel || ''
  if (label.includes('holding speech') || label.includes('not sending')) return 'buffered'
  if (label.includes('mic failed') || label.includes('mic unavailable') ||
      label.includes('mic stopped') || label === 'no mic input') return 'mic dead'
  if (label.includes('reconnecting') || label.includes('restarting') || label.includes('recovering') ||
      label.includes('connection lost') || label.includes('connecting') ||
      label.includes('recognizer idle') || label.includes('recognizer unavailable') ||
      label.includes('waiting for recognizer') ||
      label === 'starting voice') return 'reconnecting'
  // These two strings are the steady states Skip sits in while dictating, and they are
  // rendered as visible text — showRecordingHud() builds `${voiceStatusLabel()} -> ${who}`
  // and centers it in a fixed-width row. So the WIDTH of these words is part of the
  // design, not a cosmetic detail: the ordinary states are 8 characters, which
  // is why the panel holds still while he works. "buffered" is the offline but
  // still-recording state: mic is alive, raw PCM is queued, and the socket is not
  // currently sending. "mic dead" is the same width, but means capture itself is
  // broken and talking would be lost.
  //
  // They were renamed to 'receiving audio' (15) and 'listening' (9) in b82f6e84 — a pure
  // rename riding inside a real reliability fix, states and logic untouched. Centered
  // text of different lengths shifts on every transition, so the panel strobed in his
  // face while he read. His words: "the persistent flickering between receiving and
  // listening, it's just nausea." 'listening' was invented; the app never had it.
  //
  // DO NOT "improve" this wording. If you change either string, match the other's
  // width, or the panel starts moving again.
  if (label === 'speech detected') return 'speaking'
  return 'mic live'
}

export function composeVoiceText(left, interim, right) {
  return `${left || ''}${interim || ''}${right || ''}`
}

export function isPriorFinalSuffixEcho(previousFinalNorm, finalNorm, hasSeenInterim) {
  return !hasSeenInterim && !!previousFinalNorm && !!finalNorm && previousFinalNorm.endsWith(finalNorm)
}

export function normalizeTranscriptText(text) {
  return String(text || '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[.!?,;:]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function transcriptWordTokens(text) {
  const tokens = []
  for (const match of String(text || '').matchAll(/[A-Za-z0-9]+(?:'[A-Za-z0-9]+)?/g)) {
    tokens.push({ norm: normalizeTranscriptText(match[0]), start: match.index, end: match.index + match[0].length })
  }
  return tokens.filter(token => token.norm)
}

export function trimSubmittedPrefixFromDeepgramText(text, submittedNorm) {
  const submitted = normalizeTranscriptText(submittedNorm)
  if (!submitted) return { text, droppedWords: 0 }
  const incomingWords = transcriptWordTokens(text)
  const submittedWords = submitted.split(' ')
  // A carried final can prepend a corrected word to text already submitted.
  // Keep that correction and remove the repeated submitted suffix.
  for (let start = 0; start < incomingWords.length; start++) {
    const suffix = incomingWords.slice(start).map(token => token.norm)
    if (suffix.length > submittedWords.length) continue
    if (submittedWords.slice(-suffix.length).join(' ') !== suffix.join(' ')) continue
    if (start === 0) return { text: '', droppedWords: suffix.length }
    return {
      text: String(text || '').slice(0, incomingWords[start].start).trimEnd().replace(/[\s,;:!?-]+$/, ''),
      droppedWords: suffix.length,
    }
  }
  // Or it can begin by repeating the submitted tail before continuing with new
  // words. Remove that leading overlap and keep the continuation.
  for (let length = incomingWords.length; length > 0; length--) {
    const prefix = incomingWords.slice(0, length).map(token => token.norm)
    if (prefix.length > submittedWords.length) continue
    if (submittedWords.slice(-prefix.length).join(' ') !== prefix.join(' ')) continue
    if (length === incomingWords.length) return { text: '', droppedWords: length }
    return {
      text: String(text || '').slice(incomingWords[length - 1].end).replace(/^[\s,.;:!?-]+/, ''),
      droppedWords: length,
    }
  }
  return { text, droppedWords: 0 }
}

export function partitionAtCursor(value, selectionStart, selectionEnd = selectionStart) {
  const text = typeof value === 'string' ? value : ''
  const start = Number.isFinite(selectionStart) ? Math.max(0, Math.min(text.length, selectionStart)) : text.length
  const end = Number.isFinite(selectionEnd) ? Math.max(start, Math.min(text.length, selectionEnd)) : start
  return { left: text.slice(0, start), interim: '', right: text.slice(end), cursor: start }
}

export function deliverVoiceComposition(textarea, composition, write) {
  const beforeLength = typeof textarea?.value === 'string' ? textarea.value.length : 0
  const connectedBefore = textarea?.isConnected === true
  const text = composeVoiceText(composition?.left, composition?.interim, composition?.right)
  if (!connectedBefore) {
    return { connectedBefore, connectedAfter: false, beforeLength, afterLength: beforeLength, written: false }
  }
  write(textarea, text)
  const connectedAfter = textarea.isConnected === true
  const afterLength = typeof textarea.value === 'string' ? textarea.value.length : 0
  return {
    connectedBefore,
    connectedAfter,
    beforeLength,
    afterLength,
    written: connectedAfter && textarea.value === text,
  }
}

export const PCM_BYTES_PER_SECOND = 16000 * 2
// 64 MiB / 32,000 bytes per second is about 2,097 seconds, roughly 35
// minutes, of raw 16 kHz, 16-bit mono PCM. A time cap discards the only copy of
// what was said while offline; the byte cap is the real device-safety bound.
export const DEFAULT_PCM_BACKLOG_MAX_BYTES = 64 * 1024 * 1024

export class PcmBacklog {
  constructor({ maxBytes = DEFAULT_PCM_BACKLOG_MAX_BYTES } = {}) {
    this.chunks = []
    this.maxBytes = maxBytes
    this.bytes = 0
    this.dropped = 0
    this.droppedBytes = 0
    this.flushed = 0
    this.clears = 0
    this.clearedFrames = 0
    this.clearedBytes = 0
  }
  _dropAt(index) {
    const [chunk] = this.chunks.splice(index, 1)
    if (!chunk) return null
    this.bytes = Math.max(0, this.bytes - chunk.buffer.byteLength)
    this.dropped++
    this.droppedBytes += chunk.buffer.byteLength
    return chunk
  }
  _prune() {
    while (this.maxBytes > 0 && this.bytes > this.maxBytes && this.chunks.length) {
      this._dropAt(0)
    }
  }
  push(epoch, buffer) {
    if (Number.isInteger(epoch) && buffer instanceof ArrayBuffer && buffer.byteLength) {
      this.chunks.push({ epoch, buffer, queuedAt: Date.now() })
      this.bytes += buffer.byteLength
      this._prune()
    }
  }
  drain(epoch, send) {
    this._prune()
    const pending = this.chunks.filter(chunk => chunk.epoch === epoch)
    // Anything from another epoch is stale and can never be replayed.
    const stale = this.chunks.filter(chunk => chunk.epoch !== epoch)
    this.dropped += stale.length
    for (const chunk of stale) this.droppedBytes += chunk.buffer.byteLength
    this.chunks = []
    this.bytes = 0
    for (let i = 0; i < pending.length; i++) {
      if (!send(pending[i].buffer)) {
        this.chunks.unshift(...pending.slice(i))
        this.bytes = this.chunks.reduce((sum, chunk) => sum + chunk.buffer.byteLength, 0)
        return false
      }
      this.flushed++
    }
    return true
  }
  // Held audio is speech he has already spoken and not yet seen as text. A message
  // boundary (send, retarget, editor focus) does not make it someone else's speech,
  // so it moves to the new epoch and is transcribed there instead of being thrown
  // away. Only an explicit discard (his own edit, which accepts the transcript as is,
  // or a hard reset) calls clear(). Returns what was carried, for the log.
  restamp(epoch) {
    if (!Number.isInteger(epoch)) return { frames: 0, bytes: 0 }
    for (const chunk of this.chunks) chunk.epoch = epoch
    return { frames: this.chunks.length, bytes: this.bytes }
  }
  // Returns what was discarded, so the caller can say how much speech its
  // boundary threw away and why. Counted here so the totals cannot depend on
  // every caller remembering to add them up.
  clear() {
    const discarded = { frames: this.chunks.length, bytes: this.bytes }
    this.chunks = []
    this.bytes = 0
    this.clears++
    this.clearedFrames += discarded.frames
    this.clearedBytes += discarded.bytes
    return discarded
  }
  snapshot(now = Date.now()) {
    this._prune(now)
    return {
      frames: this.chunks.length,
      bytes: this.bytes,
      oldestAgeMs: this.chunks.length ? Math.max(0, now - this.chunks[0].queuedAt) : null,
      droppedFrames: this.dropped,
      droppedBytes: this.droppedBytes,
      flushedFrames: this.flushed,
      clears: this.clears,
      clearedFrames: this.clearedFrames,
      clearedBytes: this.clearedBytes,
      maxBytes: this.maxBytes,
    }
  }
  get length() { return this.chunks.length }
}
