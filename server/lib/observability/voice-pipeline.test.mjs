import assert from 'node:assert/strict'
import test from 'node:test'
import { buildVoicePipelineSnapshot } from './voice-pipeline.mjs'

const sample = (sessionId, ts, voice) => ({ ts, sessionId, data: { sessionId, voice } })

const voiceOf = ({ zeroPcmMs, sent, transitions }) => ({
  backend: 'deepgram', recording: true, hasTextarea: true, spanOpen: true, spanCommittedLen: 12, spanInterimLen: 3,
  documentHidden: false, lastResultAgoMs: 400,
  deepgram: {
    trackLabel: 'MacBook Air Microphone (Built-in)', trackMuted: false, zeroPcmMs, everSawNonZeroPcm: true,
    lastNonZeroMicFrameAgoMs: 30, audioContextState: 'running', upstreamPaused: false,
  },
  frames: { sent, lastSentAgoMs: 20, flushed: 0, bridgeAudioReports: 4, bridgeLastAudioAgoMs: 900, results: 7 },
  transitions,
})

test('each tab keeps its own latest row, with the session fields live-perf already carries', () => {
  const ring = { total: 2, counts: { 'track:mute': 1, 'track:unmute': 1 }, recent: [{ agoMs: 50, type: 'track', reason: 'mute' }, { agoMs: 10, type: 'track', reason: 'unmute' }] }
  const snapshot = buildVoicePipelineSnapshot({ now: 0, livePerfSamples: [
    sample('tab-a', 't1', voiceOf({ zeroPcmMs: 0, sent: 100, transitions: ring })),
    sample('tab-b', 't2', voiceOf({ zeroPcmMs: 5000, sent: 3, transitions: { total: 0, counts: {}, recent: [] } })),
    sample('tab-a', 't3', voiceOf({ zeroPcmMs: 0, sent: 150, transitions: ring })),
  ] })
  assert.deepEqual(Object.keys(snapshot.sessions).sort(), ['tab-a', 'tab-b'])
  assert.equal(snapshot.sessions['tab-a'].frames_sent, 150, 'the latest row of tab-a, not of the buffer')
  assert.equal(snapshot.sessions['tab-b'].frames_sent, 3)
  assert.equal(snapshot.sessions['tab-b'].zero_pcm_ms, 5000)
  const row = snapshot.sessions['tab-a']
  for (const [key, value] of Object.entries({
    session_id: 'tab-a', track_muted: false, zero_pcm_ms: 0, ever_saw_nonzero_pcm: true, last_nonzero_mic_frame_ms: 30,
    audio_context_state: 'running', upstream_paused: false, last_result_ms: 400, has_textarea: true, span_open: true,
    span_committed_len: 12, span_interim_len: 3, document_hidden: false, last_frame_sent_ms: 20,
    bridge_audio_reports: 4, bridge_last_audio_ms: 900, transcript_results: 7,
  })) assert.deepEqual(row[key], value, key)
  assert.deepEqual(row.transitions, ring)
  assert.ok(!JSON.stringify(snapshot).includes('MacBook'), 'the device label is not projected')
})

test('rows with no session stay in the buffer and out of sessions', () => {
  const snapshot = buildVoicePipelineSnapshot({ now: 0, livePerfSamples: [{ ts: 't', data: { voice: { recording: true } } }] })
  assert.equal(snapshot.browser.length, 1)
  assert.equal(snapshot.browser[0].session_id, null)
  assert.deepEqual(snapshot.sessions, {})
  assert.equal(snapshot.browser[0].transitions, null)
})

test('the projection holds any sender to the vocabulary and the 64-entry bound', () => {
  // A sender that is not the browser's ring: 5,000 entries, free-text reasons
  // and count keys, and an unknown type.
  const recent = Array.from({ length: 5000 }, (_, i) => ({ agoMs: 5000 - i, type: i % 2 ? 'bridge' : 'transcript',
    reason: i % 3 ? 'server said: upstream 1011 for MacBook Pro Microphone' : 'open' }))
  const snapshot = buildVoicePipelineSnapshot({ now: 0, livePerfSamples: [sample('tab-a', 't', { transitions: {
    total: 5000,
    counts: { 'bridge:server said: upstream 1011': 7, 'bridge:open': 2, 'free text key: hello world': 3, 'transcript:hello': 1, 'track:mute': 'x' },
    recent,
  } })] })
  const ring = snapshot.sessions['tab-a'].transitions
  assert.ok(ring.recent.length <= 64, `kept ${ring.recent.length} entries`)
  assert.deepEqual(ring.counts, { 'bridge:other': 7, 'bridge:open': 2 })
  assert.ok(ring.recent.every(entry => entry.type === 'bridge' && ['open', 'other'].includes(entry.reason)), JSON.stringify(ring.recent.slice(0, 3)))
  assert.equal(ring.recent.at(-1).agoMs, 1, 'the last entries are the ones kept')
  const text = JSON.stringify(snapshot)
  for (const leak of ['MacBook', '1011', 'hello', 'free text']) assert.ok(!text.includes(leak), `${leak} must not pass through`)
})
