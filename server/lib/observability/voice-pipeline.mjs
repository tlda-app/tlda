import { VOICE_TRANSITION_RING_CAPACITY, voiceTransitionKind } from '../../../shared/voice-transition-vocabulary.mjs'

export function buildVoicePipelineSnapshot({ livePerfSamples = [], now = Date.now() } = {}) {
  const browser = livePerfSamples.slice(-100).map(sample => ({
    timestamp: sample.ts || null,
    // The tab that sent the sample, as live-perf records it; rows of
    // different tabs are never merged (see `sessions` below).
    session_id: sample.sessionId ?? sample.data?.sessionId ?? null,
    backend: sample.data?.voice?.backend || 'none',
    recording: !!sample.data?.voice?.recording,
    liveness: sample.data?.voice?.liveness || 'unknown',
    health: sample.data?.voice?.healthLabel || 'quiet',
    relay_connected: !!sample.data?.voice?.deepgram?.relayConnected,
    recognizer_status: sample.data?.voice?.deepgram?.recognizerStatus || null,
    recognizer_connected: !!sample.data?.voice?.deepgram?.recognizerConnected,
    common_state: sample.data?.voice?.deepgram?.commonState || null,
    mic_stream: !!sample.data?.voice?.deepgram?.hasMicStream,
    mic_frame_cadence_ms: sample.data?.voice?.deepgram?.micFrameCadenceMs ?? null,
    last_mic_frame_ms: sample.data?.voice?.deepgram?.lastMicFrameAgoMs ?? null,
    audio_chunk_cadence_ms: sample.data?.voice?.deepgram?.audioChunkCadenceMs ?? null,
    last_audio_chunk_ms: sample.data?.voice?.deepgram?.lastAudioChunkAgoMs ?? null,
    bufferedAmount: sample.data?.voice?.deepgram?.wsBufferedAmount ?? null,
    audioBacklogFrames: sample.data?.voice?.deepgram?.audioBacklogFrames ?? null,
    audioBacklogBytes: sample.data?.voice?.deepgram?.audioBacklogBytes ?? null,
    audioBacklogOldestAgeMs: sample.data?.voice?.deepgram?.audioBacklogOldestAgeMs ?? null,
    droppedAudioFrames: sample.data?.voice?.deepgram?.droppedAudioFrames ?? null,
    flushedAudioFrames: sample.data?.voice?.deepgram?.flushedAudioFrames ?? null,
    proxy_pendingFrames: sample.data?.voice?.deepgram?.proxy?.pendingFrames ?? null,
    proxy_pendingBytes: sample.data?.voice?.deepgram?.proxy?.pendingBytes ?? null,
    proxy_oldestAgeMs: sample.data?.voice?.deepgram?.proxy?.oldestAgeMs ?? null,
    proxy_droppedFrames: sample.data?.voice?.deepgram?.proxy?.droppedFrames ?? null,
    proxy_flushedFrames: sample.data?.voice?.deepgram?.proxy?.flushedFrames ?? null,
    bridge_upstreamConnected: !!sample.data?.voice?.deepgram?.bridge?.upstreamConnected,
    bridge_lastUpstreamAudioAgoMs: sample.data?.voice?.deepgram?.bridge?.lastUpstreamAudioAgoMs ?? null,
    bridge_transcriptLatencyMs: sample.data?.voice?.deepgram?.bridge?.transcriptLatencyMs ?? null,
    bridge_pendingFinalAgeMs: sample.data?.voice?.deepgram?.bridge?.pendingFinalAgeMs ?? null,
    bridge_reconnectCount: sample.data?.voice?.deepgram?.bridge?.reconnectCount ?? null,
    bridge_droppedChunks: sample.data?.voice?.deepgram?.bridge?.droppedChunks ?? null,
    bridge_flushedChunks: sample.data?.voice?.deepgram?.bridge?.flushedChunks ?? null,
    // Session-scoped state voiceDebugSnapshot already sends in live-perf.
    track_muted: sample.data?.voice?.deepgram?.trackMuted ?? null,
    zero_pcm_ms: sample.data?.voice?.deepgram?.zeroPcmMs ?? null,
    ever_saw_nonzero_pcm: sample.data?.voice?.deepgram?.everSawNonZeroPcm ?? null,
    last_nonzero_mic_frame_ms: sample.data?.voice?.deepgram?.lastNonZeroMicFrameAgoMs ?? null,
    audio_context_state: sample.data?.voice?.deepgram?.audioContextState ?? null,
    upstream_paused: sample.data?.voice?.deepgram?.upstreamPaused ?? null,
    last_result_ms: sample.data?.voice?.lastResultAgoMs ?? null,
    has_textarea: sample.data?.voice?.hasTextarea ?? null,
    span_open: sample.data?.voice?.spanOpen ?? null,
    span_committed_len: sample.data?.voice?.spanCommittedLen ?? null,
    span_interim_len: sample.data?.voice?.spanInterimLen ?? null,
    document_hidden: sample.data?.voice?.documentHidden ?? null,
    frames_sent: sample.data?.voice?.frames?.sent ?? null,
    last_frame_sent_ms: sample.data?.voice?.frames?.lastSentAgoMs ?? null,
    bridge_audio_reports: sample.data?.voice?.frames?.bridgeAudioReports ?? null,
    bridge_last_audio_ms: sample.data?.voice?.frames?.bridgeLastAudioAgoMs ?? null,
    transcript_results: sample.data?.voice?.frames?.results ?? null,
    transitions: transitionsOf(sample.data?.voice?.transitions),
  }))
  const latestBrowser = browser.at(-1) || null
  const latestNumber = key => {
    for (let i = browser.length - 1; i >= 0; i--) {
      const value = browser[i][key]
      if (Number.isFinite(value)) return value
    }
    return null
  }
  return {
    generated_at: new Date(now).toISOString(),
    source: {
      browser_samples_scanned: Math.min(livePerfSamples.length, 100),
      read_only: true,
    },
    latest_browser: latestBrowser,
    // One entry per tab, its latest row: counters of different tabs are not
    // comparable, and a merged latest value would mix them. Only tabs with a
    // row among the last 100 samples appear.
    sessions: latestBySession(browser),
    latest_counters: {
      bufferedAmount: latestNumber('bufferedAmount'),
      audioBacklogFrames: latestNumber('audioBacklogFrames'),
      audioBacklogBytes: latestNumber('audioBacklogBytes'),
      droppedAudioFrames: latestNumber('droppedAudioFrames'),
      flushedAudioFrames: latestNumber('flushedAudioFrames'),
      proxy_pendingFrames: latestNumber('proxy_pendingFrames'),
      proxy_pendingBytes: latestNumber('proxy_pendingBytes'),
      proxy_droppedFrames: latestNumber('proxy_droppedFrames'),
      proxy_flushedFrames: latestNumber('proxy_flushedFrames'),
      bridge_reconnectCount: latestNumber('bridge_reconnectCount'),
      bridge_droppedChunks: latestNumber('bridge_droppedChunks'),
      bridge_flushedChunks: latestNumber('bridge_flushedChunks'),
    },
    browser,
  }
}

// The transition ring as sent, held to the same vocabulary and bound as the
// browser's ring: any sender's free text becomes 'other', an unknown type is
// dropped, and only the last VOICE_TRANSITION_RING_CAPACITY entries are kept.
function transitionsOf(value) {
  if (!value || typeof value !== 'object') return null
  const counts = {}
  for (const [key, count] of Object.entries(value.counts && typeof value.counts === 'object' ? value.counts : {})) {
    if (!Number.isFinite(count)) continue
    const split = key.indexOf(':')
    const known = split > 0 ? voiceTransitionKind(key.slice(0, split), key.slice(split + 1)) : null
    if (!known) continue
    const kept = known.join(':')
    counts[kept] = (counts[kept] || 0) + count
  }
  const recent = []
  for (const entry of Array.isArray(value.recent) ? value.recent.slice(-VOICE_TRANSITION_RING_CAPACITY) : []) {
    const known = voiceTransitionKind(entry?.type, entry?.reason)
    if (!known) continue
    recent.push({ agoMs: Number.isFinite(entry.agoMs) ? entry.agoMs : null, type: known[0], reason: known[1] })
  }
  return { total: Number.isFinite(value.total) ? value.total : null, counts, recent }
}

function latestBySession(rows) {
  const sessions = {}
  for (const row of rows) {
    if (!row.session_id) continue
    sessions[row.session_id] = row
  }
  return sessions
}
