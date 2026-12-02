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

export function pcmHasNonZeroSample(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 2) return false
  const samples = new Int16Array(buffer)
  for (let i = 0; i < samples.length; i++) {
    if (samples[i] !== 0) return true
  }
  return false
}

const BUILTIN_MIC_LABEL_RE = /\b(built-?in|macbook|imac|mac\s*(?:mini|studio|pro)|internal|iphone|ipad)\b/i
const GENERIC_MIC_LABEL_RE = /^(?:default|communications|microphone|audio input)$/i
const WIRELESS_RECEIVER_MIC_LABEL_RE = /\b(wireless|rx|receiver)\b/i

export function isExternalMicLabel(label) {
  if (typeof label !== 'string') return false
  const trimmed = label.trim()
  if (!trimmed) return false
  if (GENERIC_MIC_LABEL_RE.test(trimmed)) return false
  if (BUILTIN_MIC_LABEL_RE.test(trimmed)) return false
  return true
}

export function shortMicDeviceName(label, maxLength = 28) {
  if (typeof label !== 'string') return 'external mic'
  let cleaned = label
    .trim()
    .replace(/^(?:default|communications)\s*-\s*/i, '')
    .replace(/(?:\s*\((?:[0-9a-f]{4}:[0-9a-f]{4}|built-?in|virtual)\)\s*)+$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) cleaned = 'external mic'
  if (Number.isFinite(maxLength) && maxLength > 1 && cleaned.length > maxLength) {
    return `${cleaned.slice(0, maxLength - 1).trimEnd()}…`
  }
  return cleaned
}

export function externalMicSilentWarning({
  recording,
  backend,
  trackLabel,
  trackMuted = false,
  zeroPcmMs = 0,
  everSawNonZeroPcm = false,
  wirelessIdleZeroWarnMs = 15000,
  initialZeroWarnMs = 5000,
} = {}) {
  if (!recording || backend !== 'deepgram' || trackMuted) return null
  if (!isExternalMicLabel(trackLabel)) return null
  if (!Number.isFinite(zeroPcmMs) || zeroPcmMs <= 0) return null
  const initialSilent = !everSawNonZeroPcm && zeroPcmMs >= initialZeroWarnMs
  const wirelessSilent = WIRELESS_RECEIVER_MIC_LABEL_RE.test(trackLabel) && zeroPcmMs >= wirelessIdleZeroWarnMs
  if (!initialSilent && !wirelessSilent) return null
  return {
    statusWord: 'no sound',
    detail: `${shortMicDeviceName(trackLabel)} · 0 audio`,
  }
}

export function voiceIndicatorState(recording, healthLabel) {
  if (!recording) return 'off'
  const label = healthLabel || ''
  if (label.includes('holding speech') || label.includes('not sending')) return 'buffered'
  if (label.includes('mic failed') || label.includes('mic init failed') ||
      label.includes('mic unavailable') || label.includes('microphone unavailable') ||
      label.includes('mic denied') || label.includes('no microphone') ||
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

// The words of an interim already showing in the composer when he tapped, removed
// from the start of the same utterance's later result so they are not written twice.
// Only the leading words that match are removed; a revised word is kept.
export function trimShownInterimFromDeepgramText(text, shownNorm) {
  const shown = normalizeTranscriptText(shownNorm).split(' ').filter(Boolean)
  const tokens = transcriptWordTokens(text)
  let matched = 0
  while (matched < shown.length && matched < tokens.length && tokens[matched].norm === shown[matched]) matched++
  if (!matched) return { text, droppedWords: 0 }
  if (matched === tokens.length) return { text: '', droppedWords: matched }
  return { text: String(text || '').slice(tokens[matched].start), droppedWords: matched }
}

export function reclaimVoiceInterim(left, pendingInterim) {
  const value = String(left || '')
  const pending = normalizeTranscriptText(pendingInterim).split(' ').filter(Boolean)
  if (!pending.length) return { left: value, staleLen: 0 }
  const tokens = transcriptWordTokens(value)
  if (tokens.length < pending.length) return { left: value, staleLen: 0 }
  const start = tokens.length - pending.length
  for (let i = 0; i < pending.length; i++) {
    if (tokens[start + i].norm !== pending[i]) return { left: value, staleLen: 0 }
  }
  const cutAt = tokens[start].start
  return { left: value.slice(0, cutAt), staleLen: value.length - cutAt }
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
    // Anything from another epoch is stale and can never be replayed. What it
    // held is kept in lastStaleBytes so the caller can say it was lost.
    const stale = this.chunks.filter(chunk => chunk.epoch !== epoch)
    this.dropped += stale.length
    this.lastStaleBytes = stale.reduce((sum, chunk) => sum + chunk.buffer.byteLength, 0)
    this.chunks = []
    this.bytes = 0
    for (let i = 0; i < pending.length; i++) {
      if (!send(pending[i].buffer)) {
        // A queue below the byte cap can still exceed the call argument limit.
        // Restore it without spreading frames into arguments and losing audio.
        this.chunks = pending.slice(i).concat(this.chunks)
        this.bytes = this.chunks.reduce((sum, chunk) => sum + chunk.buffer.byteLength, 0)
        return false
      }
      this.flushed++
    }
    return true
  }
  // Carries everything queued into `epoch`, so it is delivered there rather
  // than dropped as stale. Returns how much was carried.
  retag(epoch) {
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
      flushedFrames: this.flushed,
      clears: this.clears,
      clearedFrames: this.clearedFrames,
      clearedBytes: this.clearedBytes,
      maxBytes: this.maxBytes,
    }
  }
  get length() { return this.chunks.length }
}
