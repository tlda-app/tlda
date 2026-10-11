/**
 * The sticky layer: an ordinary layer, written on and then wrapped.
 *
 * Asked for from the audio button, it mounts one more layer over the document
 * and makes it the write target. Its store is local to this browser: a sticky
 * being written is the writer's own, and the recording is what persists it.
 * Everything written on the layer is the sticky's contents — there is no
 * selection to make, because the layer is the selection.
 *
 * Wrapping stops the recording and turns the layer into one `av-sticky` shape
 * in the document, placed over the work it was written on. The layer then goes.
 */

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createTLStore, type Editor, type TLShapeId } from 'tldraw'
import { createDocumentShapeUtils } from '../SvgDocument'
import { AnnotationLayerCanvas } from '../classroom/StudentAnnotationOverlay'
import type { BookLayer, BookLayerId } from '../classroom/bookLayers'
import {
  detachRecordingEditor,
  getRecorderState,
  pauseRecording,
  recordingElapsedMs,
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
} from './stickySession'
import './StickyLayer.css'

/** The layer a sticky is written on, until it is wrapped. One at a time, as the recorder is. */
export const STICKY_LAYER_ID: BookLayerId = 'sticky'

const STICKY_LAYER: BookLayer = {
  id: STICKY_LAYER_ID,
  label: 'Sticky',
  visible: true,
  targetable: true,
  // Its contents become a sticky when it is wrapped, so it is not somewhere
  // existing ink is moved to.
  movable: false,
  offerable: true,
}

interface StickyLayerProps {
  documentEditor: Editor | null
  isWriteTarget: boolean
  visible: boolean
  register: (layer: BookLayer) => void
  unregister: (id: BookLayerId) => void
  /** The layer's editor, so the layer control can see and move its selection. */
  onEditorMount?: (editor: Editor) => void
  onEditorRelease?: (editor: Editor) => void
}

export function StickyLayer({ documentEditor, ...layer }: StickyLayerProps) {
  const session = useSyncExternalStore(subscribeStickySession, getStickySession)
  const open = session.status !== 'idle' && !!documentEditor
  if (!open || !session.doc || !documentEditor) {
    if (!session.error) return null
    return (
      <div className="tlda-sticky-bar" role="alert" data-error="true">
        <span className="tlda-sticky-label">{session.error}</span>
        <button type="button" onClick={() => setStickySession({ error: null })} aria-label="Dismiss">✕</button>
      </div>
    )
  }
  return (
    <OpenStickyLayer doc={session.doc} documentEditor={documentEditor} {...layer} />
  )
}

function OpenStickyLayer({
  doc,
  documentEditor,
  isWriteTarget,
  visible,
  register,
  unregister,
  onEditorMount,
  onEditorRelease,
}: StickyLayerProps & { doc: string; documentEditor: Editor }) {
  const store = useMemo(() => createTLStore({ shapeUtils: createDocumentShapeUtils() }), [])
  const [layerEditor, setLayerEditor] = useState<Editor | null>(null)
  // Everything that was ever on the layer, erased strokes included: they play.
  const writtenRef = useRef<Box | null>(null)
  const session = useSyncExternalStore(subscribeStickySession, getStickySession)
  const recorder = useSyncExternalStore(subscribeRecorder, getRecorderState)
  const [elapsed, setElapsed] = useState(0)
  const { token, status, seed } = session

  // What the layer opens holding goes on before the recording attaches, so it
  // is in the recording's starting snapshot rather than drawn partway in.
  // Locked: it is what is being marked, not ink to erase. Created by id, so a
  // second mount of the same store does not create it twice.
  const placeSeed = (editor: Editor) => {
    const missing = seed.filter(shape => !editor.getShape(shape.id))
    if (missing.length) editor.createShapes(missing.map(shape => ({ ...shape, isLocked: true })))
  }

  useEffect(() => {
    register(STICKY_LAYER)
    return () => unregister(STICKY_LAYER_ID)
  }, [register, unregister])

  // A layer that goes while its sticky is still being written — the document
  // closed under it — takes the sticky with it, rather than leaving a recording
  // running with nothing on screen to stop it. Deferred, because a development
  // build unmounts and remounts every component once on purpose, and that is
  // not the layer going.
  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      setTimeout(() => { if (!aliveRef.current) discardSticky() }, 0)
    }
  }, [])

  // The recording captures this layer's canvas, and nothing else: its store
  // holds this layer only.
  useEffect(() => {
    if (!token || !layerEditor) return
    switchRecordingEditor(token, layerEditor)
    return () => { detachRecordingEditor(token, layerEditor) }
  }, [token, layerEditor])

  // Undo is the layer's while you write on it. The document's editor holds the
  // keyboard otherwise, and Ctrl+Z on a sticky was measured undoing the
  // document's last change — in a room other people share — while the stroke
  // it was meant for stayed. Routed here, an undo is recorded like any other
  // erase, which is what playback shows.
  useEffect(() => {
    if (!layerEditor || !isWriteTarget) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return
      const key = event.key.toLowerCase()
      if (key !== 'z' && key !== 'y') return
      const target = event.target as HTMLElement | null
      if (target && (target.isContentEditable || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (key === 'y' || event.shiftKey) layerEditor.redo()
      else layerEditor.undo()
    }
    window.addEventListener('keydown', onKeyDown, { capture: true })
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true })
  }, [layerEditor, isWriteTarget])

  useEffect(() => {
    if (!layerEditor) return
    return layerEditor.store.listen(({ changes }) => {
      const touched = [
        ...Object.values(changes.added),
        ...Object.values(changes.updated).map(([, next]) => next),
      ]
      for (const record of touched) {
        if (record.typeName !== 'shape') continue
        const bounds = layerEditor.getShapePageBounds(record.id as TLShapeId)
        if (bounds) writtenRef.current = unionBox(writtenRef.current, { x: bounds.x, y: bounds.y, w: bounds.w, h: bounds.h })
      }
    }, { scope: 'document' })
  }, [layerEditor])

  useEffect(() => {
    if (status !== 'recording') return
    const id = setInterval(() => setElapsed(recordingElapsedMs() ?? 0), 250)
    return () => clearInterval(id)
  }, [status])

  // Wrap: stop the clock, then put the sticky in the document where the ink was.
  // Once: stopping a recording twice reports the second stop as a failure.
  const wrapStartedRef = useRef(false)
  useEffect(() => {
    if (status !== 'wrapping' || !token || wrapStartedRef.current) return
    wrapStartedRef.current = true
    void (async () => {
      let recordingId: string | null = null
      let failure: string | null = null
      try {
        recordingId = await stopRecording(token)
      } catch (error) {
        failure = `The sticky's recording could not be saved: ${(error as Error).message}`
      }
      if (!recordingId) {
        endStickySession(failure ?? getRecorderState().error ?? 'The recorder returned no recording id for this sticky, so nothing was placed.')
        return
      }
      // Everything on the layer, and everything that ever was: the seed, the
      // ink left at the end, and strokes since erased, which still play.
      let written = writtenRef.current
      if (layerEditor) {
        for (const shape of layerEditor.getCurrentPageShapes()) {
          const bounds = layerEditor.getShapePageBounds(shape.id)
          if (bounds) written = unionBox(written, { x: bounds.x, y: bounds.y, w: bounds.w, h: bounds.h })
        }
      }
      const viewport = documentEditor.getViewportPageBounds()
      const frame = stickyFrame(written, { x: viewport.x, y: viewport.y, w: viewport.w, h: viewport.h })
      documentEditor.createShape({
        // Custom shape types are not in tldraw's shape union; every custom
        // shape this app creates is named the same way.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        type: 'av-sticky' as any,
        x: frame.x,
        y: frame.y,
        props: { w: frame.w, h: frame.h, doc, recordingId, originX: frame.x, originY: frame.y },
      })
      endStickySession()
    })()
  }, [status, token, documentEditor, doc, layerEditor])

  return (
    <>
      <AnnotationLayerCanvas
        store={store}
        bookEditor={documentEditor}
        visible={visible}
        isWriteTarget={isWriteTarget}
        onEditorMount={editor => { placeSeed(editor); setLayerEditor(editor); onEditorMount?.(editor) }}
        onEditorRelease={released => {
          setLayerEditor(current => current === released ? null : current)
          onEditorRelease?.(released)
        }}
      />
      <div className="tlda-sticky-bar" role="toolbar" aria-label="Sticky">
        <span className="tlda-sticky-dot" data-paused={recorder.paused ? 'true' : 'false'} />
        <span className="tlda-sticky-label">
          {status === 'starting' ? 'Starting sticky…'
            : status === 'wrapping' ? 'Wrapping…'
            : `Sticky ${formatTimecode(elapsed)}`}
        </span>
        <button
          type="button"
          disabled={status !== 'recording'}
          onClick={() => (recorder.paused ? resumeRecording() : pauseRecording())}
        >
          {recorder.paused ? 'Resume' : 'Pause'}
        </button>
        <button type="button" disabled={status !== 'recording'} onClick={requestStickyWrap}>
          Wrap
        </button>
        <button type="button" disabled={status === 'wrapping'} onClick={discardSticky} aria-label="Discard sticky">
          ✕
        </button>
        {session.error && (
          <span className="tlda-sticky-label" data-error="true" role="alert">
            {session.error}
            <button type="button" onClick={() => setStickySession({ error: null })} aria-label="Dismiss">✕</button>
          </span>
        )}
      </div>
    </>
  )
}
