/**
 * useDocViewPlayback — one doc-view's playback state.
 *
 * This was `RecordingViewer`'s local state, when there was one floating window
 * playing one recording. A doc-view can show a recording in its body and there
 * can be several doc-views, so it had to become something each shape holds its
 * own copy of.
 */

import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import type { Editor, TLStore } from 'tldraw'
import { PlaybackEngine } from './playbackEngine'
import { noteParentJump, type RecordingMeta } from './recorder'
import { getRecording, recordingAudioUrl, type RecordingSummary } from './recordingApi'
import { FLEET_SHAPE_TYPES } from '../shapes/fleet-panel-registry'
import { documentShapeUtils, frozenPlaybackStore, parseRecordingRef } from './docViewPlayback'
import { syncNestedAudio, type PlaybackClock } from './nestedPlayback'
import { segmentAt, splicePrelude, type AudioSegment } from './prelude'
import { syncSegmentAudio } from './segmentAudio'
import { privateCredentials } from '../classroom/privateTransport'
import { ExportPlayback } from './exportPlayback'
import type { RecordingPageContext } from './RecordingDocumentContext'

/**
 * `HTMLMediaElement.HAVE_METADATA` — enough of the track has loaded for
 * `currentTime` to mean something. Named rather than written as `1` because the
 * whole reconcile below turns on it, and a bare `>= 1` reads as arbitrary.
 */
const HAVE_METADATA = 1

export type LoadedRecording = RecordingMeta & {
  privateDraft?: boolean
  publication?: RecordingSummary['publication']
}

export interface DocViewPlayback {
  recordingContext: RecordingPageContext | null
  loadError: string | null
  reload: () => void
  meta: LoadedRecording | null
  store: TLStore | null
  currentMs: number
  duration: number
  playing: boolean
  muted: boolean
  hasAudio: boolean
  /** Callback ref for the transport's `<audio>`; the hook owns the element. */
  attachAudio: (el: HTMLAudioElement | null) => void
  audioSrc: string | null
  play: () => void
  pause: () => void
  scrub: (ms: number) => void
  setMuted: (muted: boolean) => void
  noteAudioMissing: () => void
  onEditorMount: (editor: Editor) => void
}

/**
 * How a player that is not a doc-view shows its recording.
 *
 * A doc-view follows the recorded camera and rests at the start, with the whole
 * lecture ghosted ahead. A sticky is a fixed region of its own recording and
 * rests on what was finally written, so it holds a camera and rests at the end.
 */
export interface PlaybackView {
  /** Hold this camera instead of following the recorded one. */
  camera?: { x: number; y: number; z: number }
  /** Rest on the recording's final state rather than its start. */
  restAtEnd?: boolean
  /** Nested playback follows the recording that captured its transport. */
  controlled?: PlaybackClock
}

/**
 * Fetch a recording, freeze a store for it, and run a clock over it.
 *
 * The clock is `performance.now()` rather than the audio element's
 * `currentTime`, which is what `RecordingViewer` used. Audio drove the clock
 * there, so a recording with no audio track could not advance at all — and mute
 * has to keep the drawing playing, which an audio-driven clock cannot do. Audio
 * is now a sound source that gets seeked alongside, and playback survives it
 * being absent, muted, or refused by autoplay.
 */
export function useDocViewPlayback(projectName: string, ref: string | undefined, view: PlaybackView = {}): DocViewPlayback {
  const exporting = useContext(ExportPlayback)
  const selection = parseRecordingRef(ref)
  const recordingId = selection?.id ?? null
  const privateDraft = !!selection?.privateDraft
  const restAtEnd = !!view.restAtEnd

  const [meta, setMeta] = useState<LoadedRecording | null>(null)
  const [recordingContext, setRecordingContext] = useState<RecordingPageContext | null>(null)
  const [store, setStore] = useState<TLStore | null>(null)
  const [currentMs, setCurrentMs] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [muted, setMutedState] = useState(false)
  const [hasAudio, setHasAudio] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)

  const engineRef = useRef<PlaybackEngine | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  // A take that continues earlier ones plays their audio first: one segment
  // per take on the spliced timeline, the last being this recording's own,
  // which is the transport's `<audio>`. The earlier segments get elements of
  // their own here. See `prelude.ts`.
  const segmentsRef = useRef<AudioSegment[]>([])
  const activeSegmentRef = useRef<AudioSegment | null>(null)
  const preludeAudioRef = useRef<HTMLAudioElement[]>([])
  const rafRef = useRef<number | null>(null)
  // Wall-clock origin: the moment that corresponds to t=0 of the recording.
  const originRef = useRef(0)
  const controlledRef = useRef(view.controlled)

  const duration = meta?.duration_ms ?? 0

  useEffect(() => {
    setLoadError(null)
    setMeta(null)
    setRecordingContext(null)
    setStore(null)
    if (!recordingId) {
      return
    }
    let cancelled = false
    const shapeUtils = documentShapeUtils()
    const originals: RecordingPageContext['recordings'] = []
    const load = async (id: string) => {
      const recording = await (exporting ? exporting.load(projectName, id) : getRecording(projectName, id, privateDraft))
      if (recording) originals.push({ id, recording })
      return recording
    }
    void load(recordingId)
      .then(recording => {
        if (!recording) throw new Error('The requested recording is missing (HTTP 404).')
        return splicePrelude(recording, load, id => exporting ? '' : recordingAudioUrl(projectName, id, privateDraft))
      })
      .then((spliced) => {
        if (cancelled) return
        if (!spliced) throw new Error('The recording could not be assembled for playback.')
        if (!shapeUtils) throw new Error('The document renderer is not ready to display this recording.')
        const recording = spliced.recording
        for (const el of preludeAudioRef.current) el.pause()
        segmentsRef.current = spliced.audio
        preludeAudioRef.current = (exporting ? [] : spliced.audio.slice(0, -1)).map(segment => {
          const el = new Audio()
          el.crossOrigin = privateCredentials(segment.src) === 'include' ? 'use-credentials' : null
          if (segment.src) el.src = segment.src
          el.preload = 'metadata'
          return el
        })
        setMeta(recording)
        setRecordingContext({ doc: projectName, privateDraft, recordings: originals })
        setStore(frozenPlaybackStore(recording, shapeUtils))
        setCurrentMs(restAtEnd ? recording.duration_ms : 0)
        setPlaying(false)
        setHasAudio(spliced.audio.some(segment => !!segment.src && segment.toMs > segment.fromMs))
      })
      .catch(error => {
        if (cancelled) return
        if (exporting) exporting.fail(`Recording ${recordingId}: ${(error as Error).message}`)
        else setLoadError((error as Error).message)
      })
    return () => {
      cancelled = true
      if (rafRef.current) cancelAnimationFrame(rafRef.current)
      rafRef.current = null
      engineRef.current?.exit()
      engineRef.current = null
      for (const el of preludeAudioRef.current) el.pause()
      preludeAudioRef.current = []
      segmentsRef.current = []
      activeSegmentRef.current = null
    }
  }, [projectName, recordingId, privateDraft, loadAttempt, exporting, restAtEnd])

  /**
   * Put every audio element where the timeline is: the segment under `t`
   * plays (or sits, when not playing) at its own offset, the others pause.
   * Seeking only on drift, since a seek every frame stutters.
   */
  const syncAudioAt = useCallback((t: number, shouldPlay: boolean, mute?: boolean, seek = false) => {
    const segments = segmentsRef.current
    const active = segmentAt(segments, t)
    const entering = active !== activeSegmentRef.current
    activeSegmentRef.current = active
    const place = (el: HTMLAudioElement, segment: AudioSegment | undefined) => {
      syncSegmentAudio(el, segment === active ? segment : undefined, t, shouldPlay, mute, seek || entering)
    }
    preludeAudioRef.current.forEach((el, index) => place(el, segments[index]))
    if (audioRef.current) place(audioRef.current, segments[segments.length - 1] ?? { src: '', fromMs: 0, toMs: Number.MAX_SAFE_INTEGER })
  }, [])

  /** The element carrying the timeline right now, and the segment it plays, if one is running. */
  const runningAudio = useCallback((t: number): { el: HTMLAudioElement; segment: AudioSegment } | null => {
    const segments = segmentsRef.current
    const active = segmentAt(segments, t)
    if (!active) return null
    const index = segments.indexOf(active)
    const el = index === segments.length - 1 ? audioRef.current : preludeAudioRef.current[index]
    return el ? { el, segment: active } : null
  }, [])

  const stopClock = useCallback(() => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current)
    rafRef.current = null
  }, [])

  useEffect(() => stopClock, [stopClock])

  const controlledTime = view.controlled?.timeMs
  const controlledPlaying = view.controlled?.playing ?? false
  const controlledMuted = view.controlled?.muted ?? false
  useEffect(() => {
    const controlled = controlledTime === undefined ? undefined : { timeMs: controlledTime, playing: controlledPlaying, muted: controlledMuted }
    const previous = controlledRef.current
    controlledRef.current = controlled
    if (!controlled || !meta) return
    stopClock()
    const next = Math.max(0, Math.min(duration, controlled.timeMs))
    engineRef.current?.seek(next)
    const seek = !!previous && (controlled.timeMs < previous.timeMs || (controlled.playing && !previous.playing))
    if (segmentsRef.current.length > 1) syncAudioAt(next, controlled.playing && next < duration, controlled.muted, seek)
    else if (audioRef.current) syncNestedAudio(audioRef.current, controlled, duration)
  }, [controlledTime, controlledPlaying, controlledMuted, meta, duration, stopClock, syncAudioAt])

  const pause = useCallback(() => {
    audioRef.current?.pause()
    for (const el of preludeAudioRef.current) el.pause()
    stopClock()
    setPlaying(false)
  }, [stopClock])

  const play = useCallback(() => {
    if (duration <= 0) return
    const from = currentMs >= duration ? 0 : currentMs
    originRef.current = performance.now() - from
    // A refused or missing track is not a reason not to play the drawing.
    syncAudioAt(from, true, undefined, true)
    setPlaying(true)
    const tick = () => {
      // Audio IS the recorded timeline whenever it is actually running, so the
      // origin is re-derived from it every frame. `RecordingViewer` drove the
      // drawing straight off `audio.currentTime`, which meant picture and sound
      // could not drift — a guarantee it had by construction and never wrote
      // down. Seeking once at `play()` and then free-running loses it: a
      // buffering stall or any rate difference desynchronises them permanently
      // for that playback.
      //
      // NOT gated on unmuted. A muted element still advances `currentTime` —
      // muting changes output, not the clock. Gating on it would hand clock
      // authority back and forth on a volume control, so pressing mute would
      // make the drawing free-run and unmuting would snap it, which is a worse
      // artifact than the drift. It also abandons sync for someone watching
      // muted, who is watching the picture and needs it most.
      //
      // The wall clock stays authoritative for exactly the three cases this
      // clock was changed for: no audio track, autoplay refused, and audio
      // errored. All three leave the element paused or without metadata.
      const sofar = Math.min(duration, performance.now() - originRef.current)
      const running = runningAudio(sofar)
      if (running && running.el.readyState >= HAVE_METADATA && !running.el.paused) {
        originRef.current = performance.now() - (running.el.currentTime * 1000 + running.segment.fromMs)
      }
      const next = Math.min(duration, performance.now() - originRef.current)
      setCurrentMs(next)
      engineRef.current?.seek(next)
      if (next >= duration) {
        audioRef.current?.pause()
        for (const el of preludeAudioRef.current) el.pause()
        rafRef.current = null
        setPlaying(false)
        return
      }
      // Crossing from one take into the next starts the next one's audio.
      syncAudioAt(next, true)
      rafRef.current = requestAnimationFrame(tick)
    }
    stopClock()
    rafRef.current = requestAnimationFrame(tick)
  }, [currentMs, duration, stopClock, syncAudioAt, runningAudio])

  const scrub = useCallback((ms: number) => {
    const clamped = Math.max(0, Math.min(duration, ms))
    originRef.current = performance.now() - clamped
    syncAudioAt(clamped, rafRef.current !== null, undefined, true)
    setCurrentMs(clamped)
    engineRef.current?.seek(clamped)
    // Moved, not played. A reply being recorded against this playhead has to
    // hear that as a step: sampled alone it is indistinguishable from playing
    // very fast, and would read back as a walk through a stretch of the answer
    // that was never on screen. No-op unless a reply is recording.
    noteParentJump()
  }, [duration, syncAudioAt])

  const setMuted = useCallback((next: boolean) => {
    setMutedState(next)
    if (audioRef.current) audioRef.current.muted = next
    for (const el of preludeAudioRef.current) el.muted = next
  }, [])

  const noteAudioMissing = useCallback(() => setHasAudio(false), [])

  const attachAudio = useCallback((el: HTMLAudioElement | null) => {
    if (!el) audioRef.current?.pause()
    audioRef.current = el
    if (el) {
      el.crossOrigin = privateCredentials(el.src) === 'include' ? 'use-credentials' : null
      el.muted = muted
      if (controlledRef.current) syncNestedAudio(el, controlledRef.current, duration)
    }
  }, [muted, duration])

  const viewCamera = view.camera
  const onEditorMount = useCallback((editor: Editor) => {
    if (!meta) return
    editor.updateInstanceState({ isReadonly: true })
    const engine = new PlaybackEngine(editor, meta.events, FLEET_SHAPE_TYPES)
    if (viewCamera) engine.followCamera = false
    engine.enter()
    // After `enter`, which loads the recording's base snapshot and with it the
    // camera the recording started under.
    if (viewCamera) editor.setCamera(viewCamera, { immediate: true })
    if (restAtEnd) {
      engine.seek(meta.duration_ms)
      setCurrentMs(meta.duration_ms)
    }
    engineRef.current = engine
    if (controlledRef.current) {
      const next = Math.max(0, Math.min(meta.duration_ms, controlledRef.current.timeMs))
      engine.seek(next)
      setCurrentMs(next)
    }
    // The camera's parts, not the object: a caller rebuilding it each render
    // must not remount the engine.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meta, viewCamera?.x, viewCamera?.y, viewCamera?.z, restAtEnd])

  return {
    recordingContext,
    loadError,
    reload: () => setLoadAttempt(attempt => attempt + 1),
    meta,
    store,
    currentMs: controlledTime === undefined ? currentMs : Math.max(0, Math.min(duration, controlledTime)),
    duration,
    playing: controlledTime === undefined ? playing : controlledPlaying && controlledTime < duration,
    muted,
    hasAudio,
    attachAudio,
    audioSrc: recordingId && meta?.audioMime && !exporting ? recordingAudioUrl(projectName, recordingId, privateDraft) : null,
    play,
    pause,
    scrub,
    setMuted,
    noteAudioMissing,
    onEditorMount,
  }
}
