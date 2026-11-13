import { useEffect, useState } from 'react'
import { DATABASE_HTTP } from '../activeConfig'
import { searchFleet, sendMessage } from '../fleet-data-adapter'
import { chatTranscriptMarkdown, readChatRange } from '../fleet/chat-transcript.mjs'
import {
  getProjectTranscriptRecording,
  startProjectTranscriptRecording,
  stopProjectTranscriptRecording,
  subscribeProjectTranscriptRecording,
} from '../recording/transcriptDocument'

const localTime = (date: Date) => new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 19)

// Dump a chat range to a markdown file, file it into the open project as a
// project document when inside a project, and share it in this chat as an
// ordinary file chip.
export function ChatToFile({ recipients, project }: { recipients: string[]; project?: string }) {
  const [filter, setFilter] = useState(() => recipients.length ? `me <> (${recipients.join(' | ')})` : 'from:me')
  const [since, setSince] = useState(() => localTime(new Date(Date.now() - 3600000)))
  const [until, setUntil] = useState(() => localTime(new Date()))
  const [file, setFile] = useState('chat.md')
  const [recordFile, setRecordFile] = useState(() => getProjectTranscriptRecording(project)?.file || 'transcript.md')
  const [recording, setRecording] = useState(() => Boolean(getProjectTranscriptRecording(project)))
  const [status, setStatus] = useState('')
  useEffect(() => {
    const sync = () => {
      const active = getProjectTranscriptRecording(project)
      setRecording(Boolean(active))
      if (active) setRecordFile(active.file)
    }
    sync()
    return subscribeProjectTranscriptRecording(sync)
  }, [project])
  const toggleRecordingFile = async () => {
    if (!project) return
    try {
      if (recording) {
        const stoppedFile = await stopProjectTranscriptRecording(project)
        setStatus(`Stopped recording ${stoppedFile || recordFile}`)
        return
      }
      setStatus(`Starting ${recordFile}…`)
      const session = await startProjectTranscriptRecording(project, recordFile)
      setRecordFile(session.file)
      setStatus(`Recording voice to ${session.file}`)
    } catch (error) {
      setRecording(Boolean(getProjectTranscriptRecording(project)))
      setStatus(error instanceof Error ? error.message : String(error))
    }
  }
  const save = async () => {
    try {
      if (!/^[^.][^\\]*\.md$/i.test(file)) throw new Error('Use a Markdown filename, such as chat.md')
      setStatus('Reading the chat range…')
      const events = []
      for (const row of await readChatRange(searchFleet, { filter, since, until, project })) {
        // Search locates a row; the canonical event supplies all of its text.
        const response = await fetch(`${DATABASE_HTTP}/api/events/${row.type}/${row.id}`)
        const payload = await response.json()
        if (!response.ok || !payload.event) throw new Error(`Could not read message ${row.id}`)
        events.push({ ...row, ...payload.event, fromName: row.fromName, toNames: row.toNames })
      }
      if (!events.length) throw new Error('No chat messages in this range')
      const form = new FormData()
      form.append('file', new File([chatTranscriptMarkdown(events)], file, { type: 'text/markdown' }), file)
      const upload = await fetch(`${DATABASE_HTTP}/api/upload`, { method: 'POST', body: form })
      const stored = await upload.json()
      if (!upload.ok) throw new Error(stored.error || `Upload failed: ${upload.status}`)
      let savedPath = file
      if (project) {
        const partResponse = await fetch(`${DATABASE_HTTP}/api/projects/${encodeURIComponent(project)}/parts`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sourcePath: file, title: file, sourceUrl: stored.url }),
        })
        const filed = await partResponse.json().catch(() => null)
        if (!partResponse.ok || !filed?.ok) {
          throw new Error(filed?.error || `Could not save ${file} into ${project} (${partResponse.status})`)
        }
        savedPath = filed.render?.projectPath || filed.branchAdd?.projectPath || file
      }
      if (recipients.length) {
        const sent = await sendMessage(recipients.join('|'), '{{att:0}}', {
          inlineAttachments: [{ type: 'file', id: 0, name: savedPath, path: savedPath, url: stored.url }],
        })
        if (!sent.ok) throw new Error('The file was saved but the chat message was not sent')
      }
      setStatus(`${project ? 'Saved' : 'Shared'} ${savedPath} (${events.length} messages)`)
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error))
    }
  }
  return <details className="fleet-chat-to-file" onKeyDown={e => e.stopPropagation()}>
    <summary>Save chat to file</summary>
    <input aria-label="Conversation" value={filter} onChange={e => setFilter(e.target.value)} />
    <input aria-label="From" type="datetime-local" step="1" value={since} onChange={e => setSince(e.target.value)} />
    <input aria-label="Until" type="datetime-local" step="1" value={until} onChange={e => setUntil(e.target.value)} />
    <input aria-label="Filename" value={file} onChange={e => setFile(e.target.value)} />
    <button type="button" disabled={!recipients.length && !project} onClick={save}>Save and share</button>
    {project && <>
      <input aria-label="Recording filename" disabled={recording} value={recordFile} onChange={e => setRecordFile(e.target.value)} />
      <button type="button" onClick={toggleRecordingFile}>{recording ? 'Stop recording' : 'Record to file'}</button>
    </>}
    {status && <span role="status">{status}</span>}
  </details>
}
