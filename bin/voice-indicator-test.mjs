import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  DEFAULT_PCM_BACKLOG_MAX_BYTES,
  PcmBacklog,
  composeVoiceText,
  deliverVoiceComposition,
  externalMicSilentWarning,
  isExternalMicLabel,
  partitionAtCursor,
  pcmHasNonZeroSample,
  pcmInputLevel,
  shortMicDeviceName,
  voiceIndicatorState,
} from '../src/voice-indicator.mjs'

assert.equal(voiceIndicatorState(false, 'speech detected'), 'off')
// The two steady states are rendered as visible text in a centered, fixed-width row,
// so their equal width (8 chars each) is load-bearing — unequal lengths make the panel
// shift on every transition. Asserted here so a future rename has to notice.
assert.equal(voiceIndicatorState(true, 'mic live'), 'mic live')
assert.equal(voiceIndicatorState(true, 'speech detected'), 'speaking')
assert.equal(
  voiceIndicatorState(true, 'mic live').length,
  voiceIndicatorState(true, 'speech detected').length,
  'steady-state labels must be equal width or the voice panel strobes while dictating',
)
assert.equal(voiceIndicatorState(true, 'connection lost; reconnecting'), 'reconnecting')
assert.equal(voiceIndicatorState(true, 'speech lost; recognizer recovering'), 'reconnecting')
assert.equal(voiceIndicatorState(true, 'waiting for recognizer'), 'reconnecting')
assert.equal(voiceIndicatorState(true, 'holding speech; not sending'), 'buffered')
assert.equal(voiceIndicatorState(true, 'holding speech; not sending').length, 8)
assert.equal(voiceIndicatorState(true, 'no mic input'), 'mic dead')
assert.equal(voiceIndicatorState(true, 'mic failed — tap to retry'), 'mic dead')
assert.equal(voiceIndicatorState(true, 'mic init failed — tap to retry'), 'mic dead')
assert.equal(voiceIndicatorState(true, 'mic unavailable; tap to retry'), 'mic dead')
assert.equal(voiceIndicatorState(true, 'mic denied — check permissions'), 'mic dead')
assert.equal(voiceIndicatorState(true, 'no microphone found'), 'mic dead')
assert.equal(voiceIndicatorState(true, 'microphone unavailable or busy'), 'mic dead')
assert.equal(voiceIndicatorState(true, 'microphone unavailable'), 'mic dead')
assert.equal(voiceIndicatorState(true, 'mic stopped; restarting'), 'mic dead')
assert.equal(voiceIndicatorState(true, 'mic dead').length, 8)
assert.equal(pcmInputLevel(new Int16Array(128).buffer), 0)
assert.ok(pcmInputLevel(new Int16Array(128).fill(8192).buffer) > 0.9)
assert.equal(pcmInputLevel(new ArrayBuffer(0)), 0)
assert.equal(pcmHasNonZeroSample(new Int16Array(128).buffer), false)
assert.equal(pcmHasNonZeroSample(new Int16Array([0, 0, -1, 0]).buffer), true)
assert.equal(pcmHasNonZeroSample(new ArrayBuffer(0)), false)
assert.equal(isExternalMicLabel(null), false)
assert.equal(isExternalMicLabel(''), false)
assert.equal(isExternalMicLabel('Default'), false)
assert.equal(isExternalMicLabel('MacBook Air Microphone (Built-in)'), false)
assert.equal(isExternalMicLabel('MacBook Pro Microphone'), false)
assert.equal(isExternalMicLabel('Internal Microphone'), false)
assert.equal(isExternalMicLabel('iPhone Microphone'), false)
assert.equal(isExternalMicLabel('iPad Microphone'), false)
assert.equal(isExternalMicLabel('Wireless Mic Rx (2ca3:4011)'), true)
assert.equal(isExternalMicLabel('AirPods Pro Hands-Free'), true)
assert.equal(isExternalMicLabel('USB Audio CODEC (08bb:2902)'), true)
assert.equal(shortMicDeviceName('Wireless Mic Rx (2ca3:4011)'), 'Wireless Mic Rx')
assert.equal(shortMicDeviceName('Default - Wireless Mic Rx (2ca3:4011)'), 'Wireless Mic Rx')
assert.equal(shortMicDeviceName('Very Long External Wireless Microphone Receiver Name (2ca3:4011)').length <= 28, true)
assert.equal(externalMicSilentWarning({
  recording: true,
  backend: 'deepgram',
  trackLabel: 'MacBook Air Microphone (Built-in)',
  zeroPcmMs: 60000,
  everSawNonZeroPcm: false,
}), null)
assert.equal(externalMicSilentWarning({
  recording: true,
  backend: 'deepgram',
  trackLabel: 'Wireless Mic Rx (2ca3:4011)',
  zeroPcmMs: 4999,
  everSawNonZeroPcm: false,
}), null)
const wirelessInitialWarn = externalMicSilentWarning({
  recording: true,
  backend: 'deepgram',
  trackLabel: 'Wireless Mic Rx (2ca3:4011)',
  zeroPcmMs: 5000,
  everSawNonZeroPcm: false,
})
assert.deepEqual(wirelessInitialWarn, {
  statusWord: 'no sound',
  detail: 'Wireless Mic Rx · 0 audio',
})
assert.equal(wirelessInitialWarn.statusWord.length, 8)
assert.equal(externalMicSilentWarning({
  recording: true,
  backend: 'deepgram',
  trackLabel: 'AirPods Pro Hands-Free',
  zeroPcmMs: 20000,
  everSawNonZeroPcm: true,
}), null)
assert.deepEqual(externalMicSilentWarning({
  recording: true,
  backend: 'deepgram',
  trackLabel: 'Wireless Mic Rx (2ca3:4011)',
  zeroPcmMs: 15000,
  everSawNonZeroPcm: true,
}), {
  statusWord: 'no sound',
  detail: 'Wireless Mic Rx · 0 audio',
})
const detachedTextarea = { value: 'kept', isConnected: false }
const detachedReceipt = deliverVoiceComposition(detachedTextarea, { left: '', interim: 'lost', right: '' }, () => { throw new Error('detached target must not be written') })
assert.deepEqual(detachedReceipt, {
  connectedBefore: false, connectedAfter: false, beforeLength: 4, afterLength: 4, written: false,
})
assert.equal(detachedTextarea.value, 'kept')
const connectedTextarea = { value: 'before', isConnected: true, selectionStart: 6, selectionEnd: 6 }
const connectedReceipt = deliverVoiceComposition(connectedTextarea, { left: 'a ', interim: 'live ', right: 'cursor' }, (textarea, text) => { textarea.value = text })
assert.deepEqual(connectedReceipt, {
  connectedBefore: true, connectedAfter: true, beforeLength: 6, afterLength: 13, written: true,
})
assert.equal(connectedTextarea.value, 'a live cursor')
assert.deepEqual(partitionAtCursor('abcXYZdef', 3), { left: 'abc', interim: '', right: 'XYZdef', cursor: 3 })
assert.deepEqual(partitionAtCursor('abcXYZdef', 3, 6), { left: 'abc', interim: '', right: 'def', cursor: 3 })
assert.equal(composeVoiceText('hello ', 'new ', 'world'), 'hello new world')
const chatComposerSource = readFileSync(new URL('../src/shapes/ComposerField.tsx', import.meta.url), 'utf8')
assert.match(chatComposerSource, /const textarea = inputRef\.current\s+return \(\) => \{ if \(textarea\) clearVoiceTarget\(textarea\) \}/)
assert.match(chatComposerSource, /completeMessageSend\(submittedText \?\? text\)/)
const voiceSource = readFileSync(new URL('../src/voice.mjs', import.meta.url), 'utf8')
const micStartPhases = [
  'get-user-media-request',
  'get-user-media-resolved',
  'track-ended-handler-attached',
  'audio-context-create',
  'audio-context-created',
  'audio-context-resume',
  'audio-context-resumed',
  'media-stream-source-create',
  'media-stream-source-created',
  'audio-worklet-module-load',
  'audio-worklet-module-loaded',
  'audio-worklet-node-create',
  'audio-worklet-node-created',
  'audio-worklet-source-connect',
  'audio-worklet-source-connected',
]
let previousMicStartPhaseOffset = -1
for (const phase of micStartPhases) {
  const offset = voiceSource.indexOf(`micStartPhase('${phase}'`)
  assert.ok(offset > previousMicStartPhaseOffset, `${phase} must be logged at its native mic-start boundary`)
  previousMicStartPhaseOffset = offset
}
assert.match(voiceSource, /vlog\('mic native start phase', \{\s+micAttempt,\s+phase,/)
assert.doesNotMatch(voiceSource, /micStartPhase\([^\n]*deviceId|micStartPhase\([^\n]*label/)
assert.doesNotMatch(voiceSource, /micStartPhase\([^\n]*String\(err\)/)
assert.match(voiceSource, /if \(track\) \{[\s\S]*?track\.onended = \(\) => \{[\s\S]*?\n    \}\n    micStartPhase\('track-ended-handler-attached'\)\n  \}/)
assert.doesNotMatch(voiceSource, /retainVoiceTextareaValue|retention-check/)
assert.doesNotMatch(voiceSource, /hardResetVoice\(\{ keepDeepgramMic: true \}\)/)
assert.match(voiceSource, /if \(msg\.type === 'utterance_end'\) \{[\s\S]*?_dgLastFinalAt = 0\s+return\s+\}/)
assert.doesNotMatch(voiceSource, /if \(msg\.is_final && !_dgHasSeenInterim && _state === 'edit'\) return/)
assert.match(voiceSource, /const partition = partitionAtCursor\(ta\?\.value, ta\?\.selectionStart, ta\?\.selectionEnd\)/)
assert.match(voiceSource, /function afterSend\(submittedTextOverride\) \{\s+const submittedText = submittedTextOverride \?\? currentSubmittedVoiceText\(\)/)
assert.match(voiceSource, /closeVoiceSpanBoundary\('message-send', submittedText\)/)
assert.match(voiceSource, /closeVoiceSpanBoundary\('line-break', composerText\)/)
assert.match(voiceSource, /spanOpenAfter: !!_span/)
assert.match(voiceSource, /boundaryTelemetry: \{ \.\.\._voiceBoundaryTelemetry \}/)
// Cross-epoch messages must still be dropped, never applied — this is the guard that
// fixed the cross-message leak. It now records the discard before returning (a dropped
// transcript is speech that vanished), so pin the condition and the `return`, and pin
// that the discard is recorded so it can't silently regress to a bare return again.
assert.match(voiceSource, /if \(!isCarriedTail &&\s*\(msg\.type === 'transcript' \|\| msg\.type === 'speech_started' \|\| msg\.type === 'utterance_end'\) && msg\.epoch !== _speechEpoch\) \{[\s\S]*?DROPPED transcript \(epoch mismatch\)[\s\S]*?return\s+\}/)
// The carried-tail exception must stay NARROW. The bridge stamps the in-flight tail with
// the previous epoch on purpose and expects the client's content guard to judge it; this
// exception exists only to let that guard run. Widening any of these four conditions
// re-opens the cross-message leak the epoch mechanism exists to prevent.
assert.match(voiceSource, /const isCarriedTail = msg\.type === 'transcript' && !!msg\.text && !!msg\.is_final &&\s*_dgIgnoreUntilUtteranceEnd && msg\.epoch === _speechEpoch - 1/)
assert.match(voiceSource, /let _dgCarriedSubmittedText = null/)
assert.match(voiceSource, /trimmed submitted message carryover from transcript/)
assert.match(voiceSource, /DROPPED transcript \(submitted message carryover\)/)
// Committed text disappearing is Skip's reported symptom; it must never be rate-limited.
assert.match(voiceSource, /vlog\('COMMITTED TEXT LOST/)
// All THREE message types the epoch check can drop must leave a record. Each carries
// state, not just information: a transcript is words, utterance_end releases the echo
// guard, and speech_started resets the liveness clock and the final-dedup state. Any one
// of them returning silently is the bug class this whole branch exists to close.
assert.match(voiceSource, /DROPPED transcript \(epoch mismatch\)/)
assert.match(voiceSource, /DROPPED utterance_end \(epoch mismatch\)/)
assert.match(voiceSource, /DROPPED speech_started \(epoch mismatch\)/)
// A dropped FINAL is a candidate spec violation and must never be rate-limited — the
// shared limiter already suppressed one and we could not tell whether it was a final.
assert.match(voiceSource, /if \(msg\.is_final\) vlog\('DROPPED transcript \(epoch mismatch\)'/)
// The verdict that turns "a transcript was discarded" into "words were or were not lost".
// Compared against the submitted text, NOT _left — afterSend has already cleared _left by
// the time a stale transcript arrives, so _left would always read as a loss.
assert.match(voiceSource, /const submitted = _dgIgnoredSubmittedText/)
assert.match(voiceSource, /lost: alreadySent === false/)
assert.doesNotMatch(voiceSource, /onaudioprocess[\s\S]*?fillTextarea|process =[\s\S]*?fillTextarea/)
// Assembly instrument. `speech_final` is recorded on every transcript. The commit itself
// still branches on `is_final` alone; speech_final is read only after the commit, to keep
// a shown continuation and to hold a pending send (see the comment at the final branch).
assert.match(voiceSource, /speechFinal: !!msg\.speech_final/)
// Programmatic textarea input generated downstream of voice writes must not be classified
// by comparing DOM text to the voice buffers. Only browser-trusted input events are user
// edits; untrusted ones are downstream echoes and leave speech state intact.
assert.match(voiceSource, /function isDownstreamInputDuringSpeech\(trigger\) \{[\s\S]*?trigger\.type === 'input'[\s\S]*?trigger\.isTrusted === false/)
assert.match(voiceSource, /if \(isDownstreamInputDuringSpeech\(trigger\) \|\| isEventlessVoiceEchoDuringSpeech\(trigger\)\) \{\s+return\s+\}/)
assert.doesNotMatch(voiceSource, /origin === 'input' && _state === 'speech' && _activeTextarea\?\.value === currentVoiceCompositionText\(\)/)
// The duplicate-append detector is the discriminator the whole instrument exists for.
assert.match(voiceSource, /_asmLeftNorm\.endsWith\(normalizedFinal\)/)
assert.match(voiceSource, /assembly: re-partitioned from textarea/)
const backlog = new PcmBacklog()
backlog.push(7, new Uint8Array([1]).buffer)
backlog.push(7, new Uint8Array([2]).buffer)
const delivered = []
assert.equal(backlog.drain(7, chunk => { delivered.push(new Uint8Array(chunk)[0]); return true }), true)
assert.deepEqual(delivered, [1, 2])
assert.equal(backlog.length, 0)
backlog.push(7, new Uint8Array([3]).buffer)
backlog.push(7, new Uint8Array([4]).buffer)
assert.equal(backlog.drain(7, chunk => new Uint8Array(chunk)[0] !== 3), false)
assert.equal(backlog.length, 2)

// afterSend()/hard reset advance the speech epoch. Old PCM must not cross that
// boundary even if a caller missed the eager clear; current-epoch PCM still
// drains in capture order.
backlog.clear()
backlog.push(8, new Uint8Array([8]).buffer)
backlog.push(9, new Uint8Array([9]).buffer)
const nextEpochDelivered = []
assert.equal(backlog.drain(9, chunk => { nextEpochDelivered.push(new Uint8Array(chunk)[0]); return true }), true)
assert.deepEqual(nextEpochDelivered, [9])
assert.equal(backlog.length, 0)

// hardResetVoice() eagerly clears the epoch-owned queue before reconnecting.
backlog.push(10, new Uint8Array([10]).buffer)
backlog.clear()
const afterResetDelivered = []
assert.equal(backlog.drain(10, chunk => { afterResetDelivered.push(new Uint8Array(chunk)[0]); return true }), true)
assert.deepEqual(afterResetDelivered, [])

assert.equal(backlog.snapshot().maxBytes, 67108864)
assert.equal(DEFAULT_PCM_BACKLOG_MAX_BYTES, 67108864)

const originalNow = Date.now
try {
  Date.now = () => 0
  const deployBacklog = new PcmBacklog()
  deployBacklog.push(12, new Uint8Array([12]).buffer)
  assert.equal(deployBacklog.snapshot(180001).frames, 1)
  assert.equal(deployBacklog.snapshot(3600000).frames, 1)
  assert.equal(deployBacklog.snapshot(3600000).droppedFrames, 0)

  const epochBacklog = new PcmBacklog()
  epochBacklog.push(20, new Uint8Array([20]).buffer)
  Date.now = () => 179999
  epochBacklog.push(21, new Uint8Array([21]).buffer)
  const epochDelivered = []
  assert.equal(epochBacklog.drain(21, chunk => { epochDelivered.push(new Uint8Array(chunk)[0]); return true }), true)
  assert.deepEqual(epochDelivered, [21])
  assert.equal(epochBacklog.snapshot(179999).droppedFrames, 1)
  assert.equal(epochBacklog.length, 0)
} finally {
  Date.now = originalNow
}

const boundedBacklog = new PcmBacklog({ maxBytes: 2 })
boundedBacklog.push(11, new Uint8Array([1]).buffer)
boundedBacklog.push(11, new Uint8Array([2]).buffer)
boundedBacklog.push(11, new Uint8Array([3]).buffer)
const boundedSnapshot = boundedBacklog.snapshot()
assert.equal(boundedSnapshot.frames, 2)
assert.equal(boundedSnapshot.bytes, 2)
assert.equal(boundedSnapshot.droppedFrames, 1)
assert.equal(boundedSnapshot.flushedFrames, 0)
assert.equal(boundedSnapshot.maxBytes, 2)
assert.ok(Number.isFinite(boundedSnapshot.oldestAgeMs))
assert.deepEqual({
  ...boundedSnapshot,
  oldestAgeMs: 0,
}, {
  frames: 2,
  bytes: 2,
  oldestAgeMs: 0,
  droppedFrames: 1,
  flushedFrames: 0,
  clears: 0,
  clearedFrames: 0,
  clearedBytes: 0,
  maxBytes: 2,
})
const boundedDelivered = []
assert.equal(boundedBacklog.drain(11, chunk => { boundedDelivered.push(new Uint8Array(chunk)[0]); return true }), true)
assert.deepEqual(boundedDelivered, [2, 3])
assert.equal(boundedBacklog.snapshot().flushedFrames, 2)
console.log('voice indicator tests passed')
