import * as Y from 'yjs'
// @ts-expect-error — sync-core exports this at runtime but omits its internal API from declarations.
import { ReconnectManager } from '@tldraw/sync-core'
import { STORE_HTTP } from '../activeConfig'
import { appendToken } from '../authToken'
import { getHumanId } from '../fleet/fleet-data.mjs'
import { getBackend, isRecording, onRecordingChange, setRecordingDocumentTarget, stopRecording, toggleRecording } from '../voice.mjs'

const api = (project: string, path: string) => `${STORE_HTTP}/api/projects/${encodeURIComponent(project)}${path}`

export async function createTranscriptDocument(project: string, file: string, content: string, reuse = false) {
  if (!/^[^/\\.][^/\\]*\.md$/i.test(file)) throw new Error('Use a Markdown filename, such as transcript.md')
  const current = await fetch(api(project, '/source-files'))
  const state = await current.json()
  if (!current.ok) throw new Error(state.error || 'Could not read the project files')
  if ((state.files || []).some((entry: any) => (typeof entry === 'string' ? entry : entry.path) === file)) {
    if (reuse) return file
    throw new Error(`${file} already exists. Choose another filename.`)
  }
  const response = await fetch(api(project, '/source-room/files'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ files: [{ path: file, content }], expectedRevision: state.sourceRevision, editedBy: getHumanId() }),
  })
  const result = await response.json()
  if (!response.ok || !result.ok) throw new Error(result.error || 'Could not add the transcript')
  // The transaction queues a revision. Opening a room is not evidence that
  // the project accepted it: wait for the file's bytes in accepted source.
  const deadline = Date.now() + 60000
  while (Date.now() < deadline) {
    const saved = await fetch(api(project, `/source/${encodeURIComponent(file)}`), { cache: 'no-store' })
    if (saved.ok && saved.headers.get('X-TLDA-Source-Revision') && await saved.text() === content) return file
    if (!saved.ok && saved.status !== 404) throw new Error(`Could not confirm saving ${file}: ${saved.status}`)
    await new Promise(resolve => window.setTimeout(resolve, 1000))
  }
  throw new Error(`${file} was submitted but has not reached the project's saved source`)
}

// The same Yjs source room as the browser editor. Appending to Y.Text leaves
// simultaneous edits intact; there is no whole-file transcript overwrite.
export async function recordTranscriptDocument(project: string, file: string, onStatus: (message: string) => void) {
  if (getBackend() === 'none') throw new Error('Choose a voice backend in Settings before recording')
  const doc = new Y.Doc()
  const text = doc.getText('source')
  const url = new URL(api(project, ''))
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = `/source-sync/${encodeURIComponent(project)}/${encodeURIComponent(file)}`
  const actor = getHumanId()
  if (actor) url.searchParams.set('editedBy', actor)
  let handleMessage: (event: MessageEvent) => void
  let handleClose: () => void
  let ready = false
  const socket = {
    _ws: null as WebSocket | null,
    get readyState() { return ready ? this._ws?.readyState ?? WebSocket.CLOSED : WebSocket.CONNECTING },
    send(data: string) { if (this.readyState === WebSocket.OPEN) this._ws!.send(data) },
    close() { reconnect.close(); this._ws?.close(); this._ws = null },
    _closeSocket() { this._ws?.close(); this._ws = null; ready = false; handleClose(); reconnect.disconnected() },
    _setNewSocket(ws: WebSocket) {
      this._ws = ws
      ready = false
      ws.addEventListener('open', () => reconnect.connected())
      ws.addEventListener('message', event => { if (this._ws === ws) handleMessage(event) })
      ws.addEventListener('close', () => {
        if (closed || this._ws !== ws) return
        ready = false
        handleClose()
        reconnect.disconnected()
      })
      ws.addEventListener('error', () => ws.close())
    },
  }
  const encode = (bytes: Uint8Array) => btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''))
  const decode = (value: string) => Uint8Array.from(atob(value), c => c.charCodeAt(0))
  let release: (() => void) | null = null
  let closed = false
  let stopping = false
  let started = false
  let pending = false
  let finish: (() => void) | null = null
  let unsubscribe: (() => void) | null = null
  const beforeUnload = (event: BeforeUnloadEvent) => {
    if (!closed && (pending || isRecording())) event.preventDefault()
  }
  const checkSaved = async () => {
    const response = await fetch(api(project, `/source/${encodeURIComponent(file)}`), { cache: 'no-store' })
    if (!response.ok || !response.headers.get('X-TLDA-Source-Revision') || await response.text() !== text.toString()) return
    pending = false
    onStatus(stopping ? 'Saved' : isRecording() ? 'Recording to ' + file : 'Saved; microphone paused')
    if (stopping) finish?.()
  }
  const initial = new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(() => reject(new Error('The transcript source room did not open')), 15000)
    handleMessage = event => {
      let message: any
      try { message = JSON.parse(String(event.data)) } catch { return }
      if (message.type === 'sync' || message.type === 'update') {
        const update = decode(message.update)
        const serverVector = Y.encodeStateVectorFromUpdate(update)
        Y.applyUpdate(doc, update, 'remote')
        if (message.type === 'sync') {
          ready = true
          window.clearTimeout(timeout)
          if (message.blocked) {
            const reason = `${file} has an unresolved source conflict`
            reject(new Error(reason))
            if (started) stopRecording()
            onStatus(reason)
          }
          else {
            if (started) {
              socket.send(JSON.stringify({ type: 'update', update: encode(Y.encodeStateAsUpdate(doc, serverVector)) }))
              socket.send(JSON.stringify({ type: 'flush' }))
              onStatus('Reconnected; transcript retained. Resume with the microphone control.')
            }
            resolve()
          }
        }
      } else if (message.type === 'error' || message.type === 'status' && ['error', 'conflict'].includes(message.status)) {
        const reason = message.message || message.error || `${file} has a source conflict`
        window.clearTimeout(timeout)
        reject(new Error(reason))
        if (started) stopRecording()
        onStatus(reason)
      } else if (message.type === 'status') {
        if (message.status === 'synced') {
          // A prior save's status can cross a newer local update in transit.
          // Confirm the current buffer against accepted source before closing.
          void checkSaved().catch(error => onStatus(`Could not confirm saving: ${error.message}`))
        } else if (message.status === 'queued') onStatus('Saving ' + file)
      }
    }
    handleClose = () => {
      if (closed) return
      if (started) stopRecording()
      onStatus('Recording paused: transcript connection lost. Reconnecting; keep this tab open.')
    }
  })
  // Use the source editor's existing reconnect policy and plain JSON protocol.
  const reconnect = new ReconnectManager(socket, () => appendToken(url.toString()))
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin === 'remote') return
    pending = true
    if (socket.readyState !== WebSocket.OPEN) {
      onStatus('Transcript disconnected; unsaved words remain in this tab')
      return
    }
    socket.send(JSON.stringify({ type: 'update', update: encode(update) }))
    socket.send(JSON.stringify({ type: 'flush' }))
  })
  try {
    await initial
    const prefix = `\n\n## ${new Date().toLocaleString()}\n\n`
    text.insert(text.length, prefix)
    release = setRecordingDocumentTarget({ label: file, append: (words: string) => text.insert(text.length, words) })
    started = true
    window.addEventListener('beforeunload', beforeUnload)
    unsubscribe = onRecordingChange((active: boolean) => onStatus(active ? 'Recording to ' + file : 'Microphone paused'))
    if (!isRecording()) toggleRecording()
    if (!isRecording()) throw new Error('The selected voice backend could not start')
    onStatus('Recording to ' + file)
  } catch (error) {
    unsubscribe?.()
    release?.()
    closed = true
    window.removeEventListener('beforeunload', beforeUnload)
    socket.close()
    doc.destroy()
    throw error
  }
  return {
    async stop() {
      if (closed) return
      stopping = true
      stopRecording()
      release?.()
      release = null
      if (pending) {
        await new Promise<void>((resolve, reject) => {
          const timeout = window.setTimeout(() => reject(new Error('Transcript saving is still pending; keep this tab open')), 15000)
          finish = () => { window.clearTimeout(timeout); resolve() }
          if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'flush' }))
          void checkSaved().catch(reject)
        })
      }
      closed = true
      window.removeEventListener('beforeunload', beforeUnload)
      unsubscribe?.()
      socket.close()
      doc.destroy()
      onStatus('Saved')
    },
  }
}
