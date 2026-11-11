import { useEffect, useRef, useState } from 'react'
import { stopEventPropagation, type Editor, type TLShapePartial } from 'tldraw'
import { DATABASE_HTTP } from '../activeConfig'
import { searchFleet } from '../fleet-data-adapter'
import { chatTranscriptMarkdown, readChatRange } from '../fleet/chat-transcript.mjs'
import { createTranscriptDocument, recordTranscriptDocument } from '../recording/transcriptDocument'
import { createFleetShape, isMyFleetShape } from './fleet-utils'
import { dispatchFleetHudToggle } from '../wm/editor-host-bridge'
import { writeFleetHudExpanded } from '../wm/fleet-hud-state'
import './TranscriptControls.css'

function localTime(date: Date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 19)
}

export function TranscriptControls({ editor, shape, project, recipients }: {
  editor: Editor; shape: any; project?: string; recipients: string[]
}) {
  const [open, setOpen] = useState(false)
  const [file, setFile] = useState('transcript.md')
  const [filter, setFilter] = useState('')
  const [since, setSince] = useState(() => localTime(new Date(Date.now() - 3600000)))
  const [until, setUntil] = useState(() => localTime(new Date()))
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const [recording, setRecording] = useState(false)
  const session = useRef<Awaited<ReturnType<typeof recordTranscriptDocument>> | null>(null)

  useEffect(() => () => {
    void session.current?.stop().catch(error => window.alert(String(error.message)))
  }, [project])

  const openSource = async (path: string) => {
    const source = editor.getCurrentPageShapes().find((s: any) => s.type === 'fleet-source-editor' && isMyFleetShape(s))
    // Fleet shapes use the runtime schema but are not in tldraw's built-in type map.
    if (source) editor.updateShape({ id: source.id, type: source.type, props: { file: path, title: path, line: 1 } } as TLShapePartial)
    else await createFleetShape(editor, 'fleet-source-editor', shape.x + shape.props.w + 20, shape.y, { file: path, title: path, line: 1 })
    writeFleetHudExpanded(true)
    dispatchFleetHudToggle({ expanded: true })
  }

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    try { await action() } catch (error) { setStatus(error instanceof Error ? error.message : String(error)) }
    finally { setBusy(false) }
  }

  const exportChat = () => run(async () => {
    if (!project) return
    setStatus('Reading the chat range…')
    const rows = await readChatRange(searchFleet, { filter, since, until, project })
    if (!rows.length) throw new Error('No chat messages in this range')
    const events = []
    for (const row of rows) {
      // Search locates a row; the canonical event supplies all of its text.
      const response = await fetch(`${DATABASE_HTTP}/api/events/${row.type}/${row.id}`)
      const payload = await response.json()
      if (!response.ok || !payload.event) throw new Error(`Could not read message ${row.id}`)
      events.push({ ...row, ...payload.event, fromName: row.fromName, toNames: row.toNames })
    }
    await createTranscriptDocument(project, file, chatTranscriptMarkdown(events))
    setStatus(`Added ${events.length} messages to ${file}`)
    await openSource(file)
  })

  const toggleTranscript = () => run(async () => {
    if (!project) return
    if (session.current) {
      await session.current.stop()
      session.current = null
      setRecording(false)
      return
    }
    setStatus('Opening transcript…')
    await createTranscriptDocument(project, file, '# Transcript\n', true)
    session.current = await recordTranscriptDocument(project, file, setStatus)
    setRecording(true)
    await openSource(file)
  })

  if (!project) return null
  return <div className="transcript-control" onPointerDown={stopEventPropagation}>
    <button type="button" title={recording ? `Recording to ${file}` : 'Transcript'} aria-label="Transcript" aria-expanded={open}
      aria-pressed={recording} onPointerUp={e => {
        stopEventPropagation(e)
        if (!open && !filter) {
          setFilter(recipients.length ? `me <> (${recipients.join(' | ')})` : 'from:me')
          setSince(localTime(new Date(Date.now() - 3600000)))
          setUntil(localTime(new Date()))
        }
        setOpen(!open)
      }}>{recording ? '●' : '▤'}</button>
    {open && <div className="transcript-menu" role="dialog" aria-label="Transcript" onKeyDown={e => e.stopPropagation()}>
      <label>Document <input aria-label="Transcript filename" value={file} disabled={recording || busy} onChange={e => setFile(e.target.value)} /></label>
      <button type="button" disabled={busy} onClick={toggleTranscript}>{recording ? 'Stop recording' : 'Record to document'}</button>
      <details>
        <summary>Extract chat range</summary>
        <label>Conversation <input aria-label="Transcript conversation" value={filter} onChange={e => setFilter(e.target.value)} /></label>
        <label>From <input aria-label="Transcript from" type="datetime-local" step="1" value={since} onChange={e => setSince(e.target.value)} /></label>
        <label>Until <input aria-label="Transcript until" type="datetime-local" step="1" value={until} onChange={e => setUntil(e.target.value)} /></label>
        <button type="button" disabled={busy || recording} onClick={exportChat}>Add chat to project</button>
      </details>
      {status && <p role="status">{status}</p>}
      <button type="button" onClick={() => setOpen(false)}>Close</button>
    </div>}
  </div>
}
