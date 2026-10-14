/**
 * The sticky being written: its controls, and what wrapping does.
 *
 * A sticky is written in a layer the reader already has — the write target, or
 * their own layer when it asks for that, as marking does — in that layer's
 * coordinates. Nothing is mounted for it. The recording attaches to that
 * layer's canvas starting from none of its shapes, so it holds only what is
 * written while it runs; the ink already on the layer is not the sticky's.
 *
 * Wrapping stops the recording and replaces what was written with one
 * `av-sticky` shape in the same layer, at the bounding box of it all, erased
 * strokes included. It is as private as the layer it is in.
 */

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { Editor, JsonObject, TLRecord, TLShapeId, TLShapePartial } from 'tldraw'
import {
  detachRecordingEditor,
  getRecorderState,
  pauseRecording,
  recordingElapsedMs,
  recordedPlaybackBounds,
  resumeRecording,
  stopRecording,
  subscribeRecorder,
  switchRecordingEditor,
} from '../recording/recorder'
import { formatTimecode } from '../recording/timeControls'
import { stickyFrame, unionBox, type Box } from './stickyGeometry'
import {
  discardSticky,
  endStickySession,
  getStickySession,
  requestStickyWrap,
  setStickySession,
  subscribeStickySession,
  type StickyMarks,
  type StickyThread,
} from './stickySession'
import './StickyBar.css'

interface StickyBarProps {
  /** The document's room, which a returned sticky's copy is placed over. */
  roomId: string
  documentEditor: Editor | null
  /** The write target's canvas, and the sync room it holds. */
  targetEditor: Editor | null
  targetRoomId: string | null
  /** The reader's own layer's canvas and room, if they have one. */
  mineEditor: Editor | null
  mineRoomId: string | null
  /** Make the reader's own layer the write target. */
  targetMine: () => void
  /** Which side of a marking conversation the reader is on, if any. */
  readerRole: 'student' | 'instructor' | null
}

export function StickyBar({ documentEditor, ...props }: StickyBarProps) {
  const session = useSyncExternalStore(subscribeStickySession, getStickySession)
  if (session.status === 'idle' || !session.doc) {
    if (!session.error) return null
    return (
      <div className="tlda-sticky-bar" role="alert" data-error="true">
        <span className="tlda-sticky-label">{session.error}</span>
        <button type="button" onClick={() => setStickySession({ error: null })} aria-label="Dismiss">✕</button>
      </div>
    )
  }
  return <OpenSticky doc={session.doc} documentEditor={documentEditor} {...props} />
}

/**
 * A shape placed in `from`'s page coordinates, moved into `editor`'s. Layers
 * can sit offset from each other, so the move goes through the screen both are
 * drawn on.
 */
function intoLayer(shape: TLShapePartial, from: Editor, editor: Editor): TLShapePartial {
  if (editor === from) return shape
  const at = editor.screenToPage(from.pageToScreen({ x: shape.x ?? 0, y: shape.y ?? 0 }))
  const scale = from.getZoomLevel() / editor.getZoomLevel()
  const props = shape.props as { w?: number; h?: number } | undefined
  return {
    ...shape,
    x: at.x,
    y: at.y,
    ...(props && typeof props.w === 'number' && typeof props.h === 'number'
      ? { props: { ...props, w: props.w * scale, h: props.h * scale } }
      : {}),
  } as TLShapePartial
}

/**
 * What a wrapped sticky remembers about where it can go. A marking sticky
 * knows whose answer it marks, so it can be returned; a reply in a marking
 * conversation goes back to the other side of it — the instructor returns
 * theirs to the student, the student sends theirs to the instructor.
 */
function wrappedMeta({ marks, thread, readerRole, roomId }: {
  marks: StickyMarks | null
  thread: StickyThread | null
  readerRole: 'student' | 'instructor' | null
  roomId: string
}): JsonObject {
  if (marks) return { marks: { ...marks, bookRoomId: roomId } }
  if (!thread) return {}
  if (readerRole === 'instructor') {
    const { assignmentId, studentId, problemId, studentName, bookRoomId } = thread
    return { marks: { assignmentId, studentId, problemId, studentName, bookRoomId } }
  }
  return { sendTo: { ...thread } }
}

/**
 * Where the answer copy's left edge sits, in the layer's page units: just
 * right of the solution column. Null when the sticky did not open holding
 * both copies, or the answer copy has already gone.
 */
function besideSolution(editor: Editor, seed: TLShapePartial[]): number | null {
  const [solution, answer] = seed
  if (!solution || !answer) return null
  return editor.getShapePageBounds(answer.id as TLShapeId)?.x ?? null
}

/**
 * The top edge of the solution copy the sticky opened holding, in the layer's
 * page units, so the wrapped sticky can record its offset from the solution
 * (`src/classroom/stickyAnchor.ts`). The copy is known by its label, since an
 * unwrapped sticky's seeds come back in recording order.
 */
function solutionCopyTop(editor: Editor, seed: TLShapePartial[]): number | null {
  const copy = seed.find(shape => String((shape.props as { label?: unknown } | undefined)?.label ?? '').startsWith('Solution '))
  if (!copy) return null
  return editor.getShapePageBounds(copy.id as TLShapeId)?.y ?? null
}

function OpenSticky({
  roomId,
  doc,
  documentEditor,
  targetEditor,
  targetRoomId,
  mineEditor,
  mineRoomId,
  targetMine,
  readerRole,
}: Omit<StickyBarProps, 'documentEditor'> & { doc: string; documentEditor: Editor | null }) {
  const session = useSyncExternalStore(subscribeStickySession, getStickySession)
  const { token, status, seed, inMine, marks, thread, seedFrom, replaces, anchorFrom } = session
  // The sticky's own recording, beside any other that is running.
  const recorder = useSyncExternalStore(subscribeRecorder, () => getRecorderState(token))
  const [elapsed, setElapsed] = useState(0)

  // The layer this sticky is written in, chosen once its recording exists and
  // kept: changing the write target afterwards does not move the sticky.
  // Taken during render, as soon as there is one to take, with the room it
  // holds: the recording is filed in that room and is as visible as it.
  const [placement, setPlacement] = useState<{ editor: Editor; room: string | null } | null>(null)
  const candidate = token ? (inMine ? mineEditor : targetEditor) : null
  if (!placement && candidate) setPlacement({ editor: candidate, room: inMine ? mineRoomId : targetRoomId })
  const editor = placement?.editor ?? null
  const room = placement?.room ?? null
  // Written in, it is written on: the reader's own layer becomes the target.
  useEffect(() => {
    if (editor && inMine) targetMine()
  }, [editor, inMine, targetMine])

  // What this sticky wrote, by id, and everywhere any of it ever was: erased
  // strokes still play, so they count toward the frame.
  const writtenIds = useRef(new Set<string>())
  const writtenRef = useRef<Box | null>(null)
  const stopListening = useRef<(() => void) | null>(null)

  useEffect(() => {
    if (!token || !editor) return
    const note = (record: TLRecord) => {
      if (record.typeName !== 'shape' || !writtenIds.current.has(record.id)) return
      const bounds = editor.getShapePageBounds(record.id as TLShapeId)
      if (bounds) writtenRef.current = unionBox(writtenRef.current, { x: bounds.x, y: bounds.y, w: bounds.w, h: bounds.h })
    }
    const unlisten = editor.store.listen(({ changes }) => {
      for (const record of Object.values(changes.added)) {
        if (record.typeName === 'shape') writtenIds.current.add(record.id)
        note(record)
      }
      for (const [, next] of Object.values(changes.updated)) note(next)
    }, { source: 'user', scope: 'document' })
    stopListening.current = unlisten
    // Starts from what this sticky has written — nothing, the first time — so
    // the layer's earlier ink is not in it.
    switchRecordingEditor(token, editor, { baseShapes: shape => writtenIds.current.has(shape.id), room: room ?? undefined })
    return () => {
      unlisten()
      if (stopListening.current === unlisten) stopListening.current = null
      detachRecordingEditor(token, editor)
    }
  }, [token, editor, room])

  // What the sticky opens holding goes on as soon as it is known, recorded as
  // written. Locked: it is what is being marked, not ink to erase. By id, so a
  // second pass does not place it twice. Its own effect, after the listener
  // above: a marking sticky starts inside the pick, before the answer has
  // loaded, and its copies arrive a moment later.
  useEffect(() => {
    if (!token || !editor) return
    const missing = seed.filter(shape => !editor.getShape(shape.id))
    if (!missing.length) return
    const from = seedFrom && !seedFrom.isDisposed ? seedFrom : documentEditor
    // Locked unless the seed says otherwise: an unwrapped sticky's ink is a seed meant to be revised.
    if (from) editor.createShapes(missing.map(shape => ({ ...intoLayer(shape, from, editor), isLocked: shape.isLocked ?? true })))
  }, [token, editor, seed, seedFrom, documentEditor])

  // A document that closes while its sticky is still being written takes the
  // sticky with it, rather than leaving a recording running with nothing on
  // screen to stop it. Deferred, because a development build unmounts and
  // remounts every component once on purpose, and that is not the document
  // closing.
  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      setTimeout(() => { if (!aliveRef.current) discardSticky() }, 0)
    }
  }, [])

  // Undo is the layer's while you write on it. The document's editor holds the
  // keyboard otherwise, and Ctrl+Z on a sticky was measured undoing the
  // document's last change — in a room other people share — while the stroke
  // it was meant for stayed. Routed here, an undo is recorded like any other
  // erase, which is what playback shows.
  useEffect(() => {
    if (!editor || editor === documentEditor || editor !== targetEditor) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return
      const key = event.key.toLowerCase()
      if (key !== 'z' && key !== 'y') return
      const target = event.target as HTMLElement | null
      if (target && (target.isContentEditable || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (key === 'y' || event.shiftKey) editor.redo()
      else editor.undo()
    }
    window.addEventListener('keydown', onKeyDown, { capture: true })
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true })
  }, [editor, documentEditor, targetEditor])

  useEffect(() => {
    if (status !== 'recording') return
    const id = setInterval(() => setElapsed(recordingElapsedMs(token) ?? 0), 250)
    return () => clearInterval(id)
  }, [status, token])

  /** What this sticky wrote that is still on the layer. */
  const stillWritten = (on: Editor) => [...writtenIds.current]
    .filter(id => on.getShape(id as TLShapeId)) as TLShapeId[]

  const discard = () => {
    if (editor && !editor.isDisposed) {
      stopListening.current?.()
      editor.run(() => editor.deleteShapes(stillWritten(editor)), { ignoreShapeLock: true })
    }
    discardSticky()
  }

  // Wrap: stop the clock, then replace what was written with the sticky.
  // Once: stopping a recording twice reports the second stop as a failure.
  const wrapStartedRef = useRef(false)
  useEffect(() => {
    if (status !== 'wrapping' || !token || wrapStartedRef.current) return
    wrapStartedRef.current = true
    const playbackBounds = recordedPlaybackBounds(token)
    void (async () => {
      let recordingId: string | null = null
      let failure: string | null = null
      try {
        recordingId = await stopRecording(token)
      } catch (error) {
        failure = `The sticky's recording could not be saved: ${(error as Error).message}`
      }
      if (!recordingId) {
        endStickySession(failure ?? getRecorderState(token).error ?? 'The recorder returned no recording id for this sticky, so nothing was placed.')
        return
      }
      if (!editor || editor.isDisposed) {
        endStickySession(`The sticky's recording ${recordingId} was saved, but the layer it was written in had closed, so no sticky was placed.`)
        return
      }
      stopListening.current?.()
      const written = stillWritten(editor)
      let box = playbackBounds ? unionBox(writtenRef.current, playbackBounds) : writtenRef.current
      for (const id of written) {
        const bounds = editor.getShapePageBounds(id)
        if (bounds) box = unionBox(box, { x: bounds.x, y: bounds.y, w: bounds.w, h: bounds.h })
      }
      const viewport = editor.getViewportPageBounds()
      const frame = stickyFrame(box, { x: viewport.x, y: viewport.y, w: viewport.w, h: viewport.h })
      // A MARKING STICKY RESTS BESIDE THE SOLUTION, NOT OVER IT.
      //
      // Its copies were laid exactly over the solution callout, so the wrapped
      // sticky's natural resting place covers that callout and the ✎ list on
      // its header — measured 2026-10-14: the press that should open the list
      // for the next student selected the sticky instead. The sticky is an
      // object that starts next to what it was written over
      // (docs/layer-to-frame.md), so its left edge goes where the answer copy
      // was: just right of the solution column. Measured as the column's own
      // edge rather than as a shift of the frame, because ink left of the
      // solution widens the frame leftwards and a shifted frame still covered
      // the ✎ of the exercises below. `originX` stays where the recording was
      // made, so it shows exactly what was written.
      const beside = marks ? besideSolution(editor, seed) : null
      // Which solution it sits beside, and how far below that solution's top:
      // a reply's from its parent, a marking sticky's from its solution copy.
      const solutionTop = anchorFrom?.solutionTop ?? (marks ? solutionCopyTop(editor, seed) : null)
      const exerciseId = anchorFrom?.exerciseId ?? (marks ? marks.problemId.replace(/^ans-/, '') : null)
      const anchor = solutionTop !== null && exerciseId ? { exerciseId, dy: frame.y - solutionTop } : null
      editor.run(() => {
        editor.deleteShapes(written)
        // An unwrapped sticky is replaced by the one that continues it.
        if (replaces && editor.getShape(replaces as TLShapeId)) editor.deleteShape(replaces as TLShapeId)
        editor.createShape({
          // Custom shape types are not in tldraw's shape union; every custom
          // shape this app creates is named the same way.
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          type: 'av-sticky' as any,
          x: beside ?? frame.x,
          y: frame.y,
          props: { w: frame.w, h: frame.h, doc, recordingId, originX: frame.x, originY: frame.y },
          meta: { ...wrappedMeta({ marks, thread, readerRole, roomId }), ...(anchor ? { anchor } : {}) },
        })
      }, { ignoreShapeLock: true })
      endStickySession()
    })()
  }, [status, token, editor, doc, marks, thread, readerRole, roomId, replaces, anchorFrom])

  return (
    <div className="tlda-sticky-bar" role="toolbar" aria-label="Sticky">
      <span className="tlda-sticky-dot" data-paused={recorder.paused ? 'true' : 'false'} />
      <span className="tlda-sticky-label">
        {status === 'starting' || !editor ? 'Starting sticky…'
          : status === 'wrapping' ? 'Wrapping…'
          : `Sticky ${formatTimecode(elapsed)}`}
      </span>
      <button
        type="button"
        disabled={status !== 'recording' || !editor}
        onClick={() => (recorder.paused ? resumeRecording(token) : pauseRecording(token))}
      >
        {recorder.paused ? 'Resume' : 'Pause'}
      </button>
      <button type="button" disabled={status !== 'recording'} onClick={requestStickyWrap} title="Stop recording and save this sticky">
        Wrap
      </button>
      <button type="button" disabled={status === 'wrapping'} onClick={discard} aria-label="Discard sticky">
        ✕
      </button>
      {session.error && (
        <span className="tlda-sticky-label" data-error="true" role="alert">
          {session.error}
          <button type="button" onClick={() => setStickySession({ error: null })} aria-label="Dismiss">✕</button>
        </span>
      )}
    </div>
  )
}
