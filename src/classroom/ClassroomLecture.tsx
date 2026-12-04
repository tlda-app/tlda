import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { getSnapshot, type Editor, type TLRecord } from 'tldraw'
import { DocViewSpacetimeBody, DocViewTimeControls } from '../shapes/DocViewSpacetime'
import { useDocViewPlayback } from '../recording/useDocViewPlayback'
import { getRecorderState, startRecording, stopRecording, subscribeRecorder } from '../recording/recorder'
import { ClassroomPlaybackIcon } from '../pills/ClassroomPlaybackIcon'
import '../pills/ClassroomPlaybackPill.css'

/** Existing recorder and interval/player controls, bound to the instructor's own room. */
export function ClassroomLecture({ doc, documentEditor, mine, mineRoom, instructor }: {
  doc: string; documentEditor: Editor; mine: Editor | null; mineRoom: string | null; instructor: boolean;
}) {
  const [open, setOpen] = useState(false)
  const [selected, select] = useState<string>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [activeToken, setActiveToken] = useState<string | null>(null)
  const token = useRef<string | null>(null)
  const recorder = useSyncExternalStore(subscribeRecorder, () => getRecorderState(activeToken))
  const playback = useDocViewPlayback(doc, selected)
  useEffect(() => () => { if (token.current) void stopRecording(token.current) }, [])
  const record = async () => {
    if (!mine || !mineRoom || busy) return
    setBusy(true); setError('')
    try {
      if (token.current) {
        const id = await stopRecording(token.current)
        token.current = null
        setActiveToken(null)
        if (!id) throw new Error('The lecture was not delivered; its pending recording was kept.')
        select(`draft:${id}`); setOpen(true)
      } else {
        const layer = getSnapshot(mine.store), document = getSnapshot(documentEditor.store)
        const background = Object.fromEntries(Object.entries(document.document.store)
          .filter(([, record]) => record.typeName === 'asset' || record.typeName === 'shape')
          .map(([id, record]) => [id, record.typeName === 'shape' ? { ...record, parentId: mine.getCurrentPageId() } : record]))
        const initialSnapshot = { ...layer, document: { ...layer.document,
          store: { ...layer.document.store, ...background } as Record<string, TLRecord> } }
        token.current = await startRecording(mine, doc, { userInitiated: true, room: mineRoom, initialSnapshot })
        setActiveToken(token.current)
        if (!token.current) throw new Error('The microphone did not start a lecture recording.')
      }
    } catch (failure) { setError((failure as Error).message) }
    finally { setBusy(false) }
  }
  return <div className="classroom-playback-pill-container">
    <button type="button" className="classroom-playback-pill-badge" title="Lecture recordings" aria-label="Lecture recordings"
      onClick={() => setOpen(value => !value)} aria-expanded={open}><ClassroomPlaybackIcon active={!!activeToken} /></button>
    {error && <span role="alert">{error}</span>}
    {open && <section className="classroom-lecture-player" aria-label="Lecture playback">
      {instructor && <button type="button" disabled={busy || !mine || recorder.status === 'saving'} onClick={() => void record()}>
        {busy ? 'Saving…' : activeToken ? 'Stop lecture' : 'Record lecture'}</button>}
      <button type="button" onClick={() => { playback.pause(); setOpen(false) }}>Close lecture</button>
      <DocViewSpacetimeBody playback={playback} height={360} />
      <DocViewTimeControls playback={playback} projectName={doc} mode="pinned" selected={selected} onSelect={select} publisher={instructor} />
      {playback.loadError && <span role="alert">{playback.loadError}</span>}
    </section>}
  </div>
}
