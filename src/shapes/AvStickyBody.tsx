/**
 * The body of an AV sticky: its ink, replayed in a read-only player, and the
 * transport under it. Separate from the shape util so this file exports only a
 * component.
 */

import { createContext, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { isMarkingSelectionEnabled, markingControlsHost, markingSelectionVersion, shownMarkingStudent, subscribeMarkingSelection } from '../classroom/markingSelection'
import { HTMLContainer, Tldraw, atom, createShapeId, createTLCurrentUser, stopEventPropagation, useEditor, type Editor, type TLAnyShapeUtilConstructor, type TLShape, type TLShapeId, type TLShapePartial, type TLUserPreferences } from 'tldraw'
import { classroomApi } from '../classroom/api'
import { getStickySession, setStickySession, startSticky, subscribeStickySession, type StickyMarks, type StickyThread } from '../sticky/stickySession'
import { LICENSE_KEY } from '../activeConfig'
import { useDocViewPlayback } from '../recording/useDocViewPlayback'
import { documentShapeUtils } from '../recording/docViewPlayback'
import { formatTimecode } from '../recording/timeControls'
import { STICKY_TRANSPORT_H } from '../sticky/stickyGeometry'
import type { AvStickyShape } from './AvStickyShape'
import './AvStickyShape.css'
import { noteStickyPlayback, subscribeRecorder, type RecordingEvent } from '../recording/recorder'
import { nestedPlaybackAt } from '../recording/nestedPlayback'
import { shapesAt } from '../recording/prelude'
import type { LoadedRecording } from '../recording/useDocViewPlayback'
import { solutionOffsetForSavedMarking } from '../classroom/markingSnapshot'
import type { StickyAnchor } from '../classroom/stickyAnchor'
import { PDF_EXPORT_OPTIONS, STICKY_PLAYER_OVERRIDES, registerStickyPlayer, stickyPlayerBackground } from '../sticky/playerEditors'
import { ExportPlayback } from '../recording/exportPlayback'
import { RecordingDocumentContext } from '../recording/RecordingDocumentContext'

/**
 * The document's utils with culling off.
 *
 * The player sits inside a shape, so the rectangle it measures for its viewport
 * is the on-screen one, scaled by the document's zoom, while it draws at its
 * own scale. Away from zoom 1 the two disagree and tldraw would cull ink near
 * the edges as off-screen. A sticky's whole content is meant to be visible, so
 * nothing in its player is culled.
 */
function uncullable(utils: TLAnyShapeUtilConstructor[]): TLAnyShapeUtilConstructor[] {
  return utils.map(Util => {
    const Base = Util as unknown as new (...args: never[]) => { canCull(shape: unknown): boolean }
    return class extends Base {
      override canCull() { return false }
    } as unknown as TLAnyShapeUtilConstructor
  })
}

const PLAYER_COMPONENTS = { Background: null, Grid: null }

/** Match the ink palette to the appearance already carried by its backgrounds. */
function capturedPlayerScheme(recording: LoadedRecording): 'dark' | 'light' | undefined {
  const records = [
    ...Object.values(recording.baseSnapshot?.document.store ?? {}),
    ...recording.events.flatMap(event => event.kind === 'base'
      ? Object.values(event.snapshot.document.store)
      : event.kind === 'stroke' ? event.put : []),
  ]
  const schemes = new Set<'dark' | 'light'>()
  for (const record of records) {
    const snapshot = record as unknown as { type?: string; props?: { html?: string } }
    const html = snapshot.type === 'html-snapshot' ? snapshot.props?.html : undefined
    if (!html || !/<html[\s>]/i.test(html)) continue
    const doc = new DOMParser().parseFromString(html, 'text/html')
    schemes.add(doc.documentElement.classList.contains('tlda-dark') ? 'dark' : 'light')
  }
  // Without one consistent captured appearance, leave existing playback alone.
  return schemes.size === 1 ? schemes.values().next().value : undefined
}

interface Sent {
  sent?: { recordingId: string; at: string }
}

interface StickyMeta {
  /** A marking sticky, or an instructor's reply: Return to the student. */
  marks?: StickyMarks & { bookRoomId: string } & { returned?: Sent['sent'] }
  /** A student's reply: Send to the instructor. */
  sendTo?: StickyThread & Sent
  /** A sticky that came to its reader in a conversation, which they can answer. */
  thread?: StickyThread
}

/** Inside another sticky's player: played, not acted on. */
const InPlayer = createContext<{ events: RecordingEvent[]; currentMs: number; playing: boolean } | null>(null)

/**
 * Send this sticky to the other side of its conversation: the server copies it,
 * and every sticky inside it, into their own layer. The sticky here stays its
 * writer's and remembers that it went.
 */
function SendSticky({ shape, label, sentLabel, sentAt, send, remember }: {
  shape: AvStickyShape
  label: string
  sentLabel: string
  sentAt: string | undefined
  send: (sticky: unknown) => Promise<{ recordingId: string }>
  remember: (meta: StickyMeta, sent: { recordingId: string; at: string }) => StickyMeta
}) {
  const editor = useEditor()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  if (sentAt) {
    return <span className="tlda-av-sticky-returned" title={new Date(sentAt).toLocaleString()}>{sentLabel}</span>
  }
  const go = async () => {
    setBusy(true)
    setError('')
    try {
      const { recordingId } = await send(editor.getShape(shape.id as TLShapeId))
      // Through the store: the layer may not be the write target by now, and a
      // read-only editor ignores updates.
      editor.store.update(shape.id as TLShapeId, record => ({
        ...record,
        meta: remember(record.meta as StickyMeta, { recordingId, at: new Date().toISOString() }) as typeof record.meta,
      }))
    } catch (failure) {
      setError(`Not sent: ${(failure as Error).message}`)
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <button type="button" onClick={go} disabled={busy} aria-busy={busy}>{busy ? `${label}…` : label}</button>
      {error && <span className="tlda-av-sticky-error" role="alert">{error}</span>}
    </>
  )
}

/**
 * Reply: a new sticky with this one inside it, written the way any sticky is
 * and wrapped around both. In a marking conversation it is written in the
 * reader's own layer and goes back to the other side; elsewhere it is written
 * in the layer the reader is writing in, for whoever reads that layer.
 */
function ReplyToSticky({ shape, thread }: { shape: AvStickyShape; thread: StickyThread | null }) {
  const editor = useEditor()
  const reply = () => {
    const held = editor.getShape(shape.id as TLShapeId)
    if (!held) return
    // The reply sits beside the same solution as the sticky it answers; where
    // that solution's top is in this layer follows from where the parent sits.
    const anchor = (held.meta as { anchor?: { exerciseId: string; dy: number } }).anchor
    void startSticky(shape.props.doc, {
      seed: [{ ...held, id: createShapeId(), meta: {} }],
      seedFrom: editor,
      inMine: !!thread,
      thread,
      anchorFrom: anchor ? { exerciseId: anchor.exerciseId, solutionTop: held.y - anchor.dy } : null,
    })
  }
  return <button type="button" onClick={reply}>Reply</button>
}

/**
 * Unwrap: continue a marking sticky from where the scrubber is.
 *
 * Skip, 2026-10-14: "making sure im able to swap between, unwrap, and revise
 * students comments", then "it could discard the tail and continue from where
 * you are in the scrubber." So: the strokes as they stood at the playhead come
 * back onto the marker's layer as editable strokes over the locked solution
 * and answer copies, under their recorded ids; a fresh take starts in the same
 * press, naming this recording and the cut as its prelude; the tail after the
 * cut is dropped. Wrap replaces this sticky with one whose playback runs the
 * old take to the cut and then the new one, ink and voice (`prelude.ts`),
 * with Return available again.
 *
 * The old sticky stays on the layer, hidden, until Wrap replaces it
 * (`replaces` in the sticky session), so a refused microphone, a discarded
 * session or a closed tab leaves it as it was.
 */
function UnwrapSticky({ shape, recording, atMs }: { shape: AvStickyShape; recording: LoadedRecording | null; atMs: number }) {
  const editor = useEditor()
  const marks = (shape.meta as StickyMeta).marks
  if (!marks || !recording) return null
  const unwrap = async () => {
    if (getStickySession().status !== 'idle') {
      setStickySession({ error: 'A sticky is already being written; wrap or discard it before unwrapping another.' })
      return
    }
    // The ink goes back where it was written: the recording's own page
    // coordinates. Where the sticky rests (beside the column, or wherever it
    // was dragged) says nothing about that; shifting by it walked the ink
    // sideways on every unwrap (measured on preview, 2026-10-14).
    const untilMs = Math.max(0, Math.min(recording.duration_ms, Math.round(atMs)))
    const seed: TLShapePartial[] = [...shapesAt(recording.events, untilMs).values()].map(record => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { parentId, index, meta: recorded, ...rest } = record as unknown as TLShape
      // `html-snapshot` is this app's own shape, outside tldraw's shape union.
      const copy = (rest as { type: string }).type === 'html-snapshot'
      // The recorded id is kept: the new take re-places the same shape, so
      // the spliced playback carries it across the cut.
      return { ...rest, meta: {}, isLocked: copy } as TLShapePartial
    })
    if (!seed.length) return
    const { assignmentId, studentId, problemId, studentName } = marks
    // Continue writing first; optional Record keeps the same ink and prelude.
    await startSticky(shape.props.doc, {
      record: false,
      seed,
      seedFrom: editor,
      inMine: true,
      marks: { assignmentId, studentId, problemId, studentName },
      prelude: recording.duration_ms > 0 ? { recordingId: shape.props.recordingId, untilMs } : null,
      replaces: shape.id,
    })
  }
  return <button type="button" onClick={() => { void unwrap() }} title="Continue this sticky from the scrubber: what follows it is dropped; Wrap replaces it">Unwrap</button>
}

function StickyActions({ shape, recording, atMs }: { shape: AvStickyShape; recording: LoadedRecording | null; atMs: number }) {
  const meta = shape.meta as StickyMeta
  return (
    <>
      <ReplyToSticky shape={shape} thread={meta.thread ?? meta.sendTo ?? null} />
      <UnwrapSticky shape={shape} recording={recording} atMs={atMs} />
      {meta.marks && (
        <SendSticky
          shape={shape}
          label={`Return to ${meta.marks.studentName}`}
          sentLabel={`returned to ${meta.marks.studentName}`}
          sentAt={meta.marks.returned?.at}
          send={async sticky => (await classroomApi.returnSticky(meta.marks!.assignmentId, meta.marks!.studentId, {
            problemId: meta.marks!.problemId,
            bookRoomId: meta.marks!.bookRoomId,
            sticky,
          })).returnedSticky}
          remember={(current, sent) => ({ ...current, marks: { ...current.marks!, returned: sent } })}
        />
      )}
      {meta.sendTo && (
        <SendSticky
          shape={shape}
          label={`Send to ${meta.sendTo.instructorName}`}
          sentLabel={`sent to ${meta.sendTo.instructorName}`}
          sentAt={meta.sendTo.sent?.at}
          send={async sticky => (await classroomApi.replySticky(meta.sendTo!.assignmentId, meta.sendTo!.studentId, {
            problemId: meta.sendTo!.problemId,
            bookRoomId: meta.sendTo!.bookRoomId,
            instructorId: meta.sendTo!.instructorId,
            sticky,
          })).sentSticky}
          remember={(current, sent) => ({ ...current, sendTo: { ...current.sendTo!, sent } })}
        />
      )}
    </>
  )
}

/**
 * The shape's body, drawn only when the marking page shows this sticky's
 * student for its exercise (`markingSelection.ts`). A sticky inside another
 * sticky's player is part of what that player replays and always draws.
 */
export function AvStickyShapeBody({ shape }: { shape: AvStickyShape }) {
  const exporting = useContext(ExportPlayback)
  const inPlayer = useContext(InPlayer)
  useSyncExternalStore(subscribeMarkingSelection, markingSelectionVersion)
  const marks = (shape.meta as StickyMeta).marks
  const hidden = !inPlayer && !!marks && isMarkingSelectionEnabled() && shownMarkingStudent(marks.problemId) !== marks.studentId
  // Being continued: out of the way until Wrap replaces it.
  const continued = useSyncExternalStore(subscribeStickySession, getStickySession).replaces === shape.id
  if (!exporting && (hidden || continued)) return null
  return <AvStickyBody shape={shape} />
}

export function AvStickyBody({ shape }: { shape: AvStickyShape }) {
  const exporting = useContext(ExportPlayback)
  const editor = useEditor()
  const { w, h, doc, recordingId, originX, originY } = shape.props
  const inPlayer = useContext(InPlayer)
  const nested = !!inPlayer
  const [transcriptOpen, setTranscriptOpen] = useState(false)
  const [playerEditor, setPlayerEditor] = useState<Editor | null>(null)
  const inkH = Math.max(0, h - STICKY_TRANSPORT_H)
  // The recording's own coordinates are the page the ink was written on, so
  // the player looks at the region the sticky was cut from, wherever it is now.
  const camera = useMemo(() => ({ x: -originX, y: -originY, z: 1 }), [originX, originY])
  const playback = useDocViewPlayback(doc, recordingId ? `draft:${recordingId}` : undefined, {
    camera,
    restAtEnd: true,
    controlled: inPlayer ? nestedPlaybackAt(inPlayer.events, shape.id, inPlayer.currentMs, inPlayer.playing) : undefined,
  })
  const shapeUtils = useMemo(() => {
    const utils = documentShapeUtils()
    return utils ? uncullable(utils) : null
  }, [])
  const { store, meta, currentMs, duration, playing, play, pause, scrub, attachAudio, audioSrc, hasAudio, noteAudioMissing, loadError, reload } = playback
  const capturedScheme = useMemo(() => meta ? capturedPlayerScheme(meta) : undefined, [meta])
  const playerUser = useMemo(() => {
    if (!capturedScheme) return undefined
    // The default tldraw user writes shared browser preferences. This player
    // has its own preferences so the reader's theme and identity stay intact.
    const preferences = atom<TLUserPreferences>('recorded player preferences', { ...editor.user.getUserPreferences(), colorScheme: capturedScheme })
    return createTLCurrentUser({
      userPreferences: preferences,
      setUserPreferences: next => preferences.set({ ...next, colorScheme: capturedScheme }),
    })
  }, [editor, capturedScheme])
  const anchor = (shape.meta as { anchor?: StickyAnchor }).anchor
  const marked = !!((shape.meta as StickyMeta).marks || (shape.meta as StickyMeta).thread)
  const nativeMarking = !exporting && !nested && marked && typeof anchor?.dx === 'number'
  // Read the recorded pair in both native playback and export. A current book
  // callout can have a different width; substituting it under old ink changes
  // the reference geometry without moving the answer beside it.
  // Older wraps translated both columns to the answer's x. Recover only that
  // known placement from the recording, locally; leave a deliberate drag alone.
  useEffect(() => {
    if (exporting || nested || !marked || !anchor || anchor.dx !== undefined || !meta) return
    const current = editor.getShape(shape.id as TLShapeId)
    if (!current) return
    const dx = solutionOffsetForSavedMarking(current.x, originX, [...shapesAt(meta.events, meta.duration_ms).values()], anchor.exerciseId)
    if (dx === null) return
    editor.store.mergeRemoteChanges(() => {
      editor.store.update(shape.id as TLShapeId, record => ({
        ...record,
        meta: { ...record.meta, anchor: { ...anchor, dx } },
      }))
    })
  }, [exporting, nested, marked, anchor, meta, editor, shape.id, originX])
  const expectedMs = inPlayer ? Math.min(duration, nestedPlaybackAt(inPlayer.events, shape.id, inPlayer.currentMs, inPlayer.playing).timeMs) : duration
  const ready = !!meta && !playing && currentMs === expectedMs
  useEffect(() => playerEditor ? registerStickyPlayer(editor, shape.id, playerEditor, ready) : undefined, [editor, shape.id, playerEditor, ready])
  const transportRef = useRef({ currentMs, playing, muted: playback.muted })
  useEffect(() => {
    transportRef.current = { currentMs, playing, muted: playback.muted }
    // Keep actual media time, including startup/buffering delays, on the outer
    // clock. The recorder throttles these samples; button actions stay exact.
    if (!exporting && !nested && playing) noteStickyPlayback(editor, shape.id, currentMs, playing, playback.muted, true)
  }, [currentMs, playing, playback.muted, editor, shape.id, nested, exporting])
  useEffect(() => {
    if (nested || exporting) return
    // Starting or resuming the outer recorder also samples already-playing
    // children. Off-record inner seeks therefore become a jump on resume.
    return subscribeRecorder(() => {
      const state = transportRef.current
      noteStickyPlayback(editor, shape.id, state.currentMs, state.playing, state.muted)
    })
  }, [editor, shape.id, nested, exporting])

  const togglePlay = () => {
    const next = playing ? currentMs : currentMs >= duration ? 0 : currentMs
    if (!inPlayer) noteStickyPlayback(editor, shape.id, next, !playing, playback.muted)
    if (playing) pause(); else play()
  }
  const seek = (next: number) => {
    if (!inPlayer) noteStickyPlayback(editor, shape.id, next, playing, playback.muted)
    scrub(next)
  }
  const panel = !nested && !exporting && isMarkingSelectionEnabled() && (shape.meta as StickyMeta).marks
    ? markingControlsHost((shape.meta as StickyMeta).marks!.problemId)
    : null

  return (
    <HTMLContainer className="tlda-av-sticky" data-marking={(shape.meta as StickyMeta).marks ? 'true' : undefined}
      data-native-marking={nativeMarking ? 'true' : undefined} style={{ width: w, height: h }}>
      <div className="tlda-av-sticky-ink" style={{ height: inkH, background: marked && playerEditor ? stickyPlayerBackground(playerEditor) : undefined }}>
        {store && shapeUtils ? (
          <RecordingDocumentContext.Provider value={playback.recordingContext}><InPlayer.Provider value={{ events: meta?.events ?? [], currentMs, playing }}>
            <Tldraw
              store={store}
              user={playerUser}
              shapeUtils={shapeUtils}
              licenseKey={LICENSE_KEY}
              hideUi
              overrides={STICKY_PLAYER_OVERRIDES}
              options={PDF_EXPORT_OPTIONS}
              components={PLAYER_COMPONENTS}
              onMount={player => { playback.onEditorMount(player); setPlayerEditor(player) }}
            />
          </InPlayer.Provider></RecordingDocumentContext.Provider>
        ) : (
          <span className="tlda-av-sticky-status" role={loadError || !recordingId ? 'alert' : 'status'}>
            {loadError || (!recordingId ? 'This feedback has no recording reference.'
              : meta ? 'Preparing recorded drawing…' : 'Loading feedback recording…')}
          </span>
        )}
      </div>
      <div
        className="tlda-av-sticky-transport"
        style={{ height: STICKY_TRANSPORT_H }}
        onPointerDown={stopEventPropagation}
        onPointerUp={stopEventPropagation}
        onDoubleClick={stopEventPropagation}
      >
        {duration > 0 && <><button
          type="button"
          onClick={togglePlay}
          disabled={duration <= 0}
          aria-label={playing ? 'Pause' : 'Play'}
        >
          {playing ? '❙❙' : '▶'}
        </button>
        <input
          type="range"
          min={0}
          max={Math.max(1, duration)}
          value={Math.min(currentMs, duration)}
          onChange={event => seek(Number(event.target.value))}
          aria-label="Playhead"
        />
        <span className="tlda-av-sticky-time">
          {formatTimecode(currentMs)} / {formatTimecode(duration)}{hasAudio ? '' : ' · no audio'}
        </span></>}
        {loadError && <button type="button" onClick={reload}>Retry loading feedback</button>}
        {!inPlayer && !exporting && (panel
          ? createPortal(<StickyActions shape={shape} recording={meta} atMs={currentMs} />, panel)
          : !isMarkingSelectionEnabled() && <StickyActions shape={shape} recording={meta} atMs={currentMs} />)}
        {meta?.audioMime && audioSrc && <audio ref={attachAudio} src={audioSrc} preload="metadata" onError={noteAudioMissing} />}
      </div>
      {meta?.transcript && (
        <button className="tlda-av-sticky-transcript-toggle" type="button" aria-expanded={transcriptOpen}
          onPointerDown={stopEventPropagation} onPointerUp={stopEventPropagation}
          onDoubleClick={stopEventPropagation} onClick={() => setTranscriptOpen(!transcriptOpen)}>
          Transcript
        </button>
      )}
      {transcriptOpen && meta?.transcript && (
        <div className="tlda-av-sticky-transcript" role="region" aria-label="Sticky transcript"
          style={{ bottom: STICKY_TRANSPORT_H }}
          onPointerDown={stopEventPropagation} onPointerUp={stopEventPropagation}
          onDoubleClick={stopEventPropagation} onWheel={stopEventPropagation}>
          {meta.transcript.segments.length > 0 && <p>{meta.transcript.segments.map(segment => segment.text).join(' ')}</p>}
          {meta.transcript.error && <p role="status">{meta.transcript.error}</p>}
          {meta.transcript.status === 'empty' && <p>No speech transcribed.</p>}
        </div>
      )}
    </HTMLContainer>
  )
}
