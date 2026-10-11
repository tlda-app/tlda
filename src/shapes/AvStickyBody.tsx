/**
 * The body of an AV sticky: its ink, replayed in a read-only player, and the
 * transport under it. Separate from the shape util so this file exports only a
 * component.
 */

import { useMemo, useState } from 'react'
import { HTMLContainer, Tldraw, stopEventPropagation, useEditor, type TLAnyShapeUtilConstructor, type TLShapeId } from 'tldraw'
import { classroomApi } from '../classroom/api'
import type { StickyMarks } from '../sticky/stickySession'
import { LICENSE_KEY } from '../activeConfig'
import { useDocViewPlayback } from '../recording/useDocViewPlayback'
import { documentShapeUtils } from '../recording/docViewPlayback'
import { formatTimecode } from '../recording/timeControls'
import { STICKY_TRANSPORT_H } from '../sticky/stickyGeometry'
import type { AvStickyShape } from './AvStickyShape'
import './AvStickyShape.css'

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

interface StickyMarksMeta extends StickyMarks {
  bookRoomId: string
  returned?: { recordingId: string; at: string }
}

/**
 * Return, on a marking sticky: the server copies the sticky and its recording
 * into the student's own layer and marks their submission returned. The
 * sticky here stays the marker's and remembers that it went.
 */
function ReturnSticky({ shape, marks }: { shape: AvStickyShape; marks: StickyMarksMeta }) {
  const editor = useEditor()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  if (marks.returned) {
    return <span className="tlda-av-sticky-returned" title={`Returned ${new Date(marks.returned.at).toLocaleString()}`}>returned to {marks.studentName}</span>
  }
  const send = async () => {
    setBusy(true)
    setError('')
    try {
      const sticky = editor.getShape(shape.id as TLShapeId)
      const { returnedSticky } = await classroomApi.returnSticky(marks.assignmentId, marks.studentId, {
        problemId: marks.problemId,
        bookRoomId: marks.bookRoomId,
        sticky,
      })
      // Through the store: the layer may not be the write target by now, and a
      // read-only editor ignores updates.
      editor.store.update(shape.id as TLShapeId, record => ({
        ...record,
        meta: { ...record.meta, marks: { ...marks, returned: { recordingId: returnedSticky.recordingId, at: new Date().toISOString() } } },
      }))
    } catch (failure) {
      setError(`Not returned: ${(failure as Error).message}`)
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <button type="button" onClick={send} disabled={busy}>{busy ? 'Returning…' : `Return to ${marks.studentName}`}</button>
      {error && <span className="tlda-av-sticky-error" role="alert">{error}</span>}
    </>
  )
}

export function AvStickyBody({ shape }: { shape: AvStickyShape }) {
  const { w, h, doc, recordingId, originX, originY } = shape.props
  const inkH = Math.max(0, h - STICKY_TRANSPORT_H)
  // The recording's own coordinates are the page the ink was written on, so
  // the player looks at the region the sticky was cut from, wherever it is now.
  const camera = useMemo(() => ({ x: -originX, y: -originY, z: 1 }), [originX, originY])
  const playback = useDocViewPlayback(doc, recordingId ? `draft:${recordingId}` : undefined, {
    camera,
    restAtEnd: true,
  })
  const shapeUtils = useMemo(() => {
    const utils = documentShapeUtils()
    return utils ? uncullable(utils) : null
  }, [])
  const { store, meta, currentMs, duration, playing, play, pause, scrub, attachAudio, audioSrc, hasAudio, noteAudioMissing } = playback

  return (
    <HTMLContainer className="tlda-av-sticky" style={{ width: w, height: h }}>
      <div className="tlda-av-sticky-ink" style={{ height: inkH }}>
        {store && shapeUtils ? (
          <Tldraw
            store={store}
            shapeUtils={shapeUtils}
            licenseKey={LICENSE_KEY}
            hideUi
            components={PLAYER_COMPONENTS}
            onMount={playback.onEditorMount}
          />
        ) : (
          <span className="tlda-av-sticky-status">{meta ? 'loading…' : 'loading recording…'}</span>
        )}
      </div>
      <div
        className="tlda-av-sticky-transport"
        style={{ height: STICKY_TRANSPORT_H }}
        onPointerDown={stopEventPropagation}
        onPointerUp={stopEventPropagation}
        onDoubleClick={stopEventPropagation}
      >
        <button
          type="button"
          onClick={() => (playing ? pause() : play())}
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
          onChange={event => scrub(Number(event.target.value))}
          aria-label="Playhead"
        />
        <span className="tlda-av-sticky-time">
          {formatTimecode(currentMs)} / {formatTimecode(duration)}{hasAudio ? '' : ' · no audio'}
        </span>
        {(shape.meta as { marks?: StickyMarksMeta }).marks && (
          <ReturnSticky shape={shape} marks={(shape.meta as { marks: StickyMarksMeta }).marks} />
        )}
        {audioSrc && <audio ref={attachAudio} src={audioSrc} preload="metadata" onError={noteAudioMissing} />}
      </div>
    </HTMLContainer>
  )
}
