import * as Y from 'yjs'
// @ts-expect-error — sync-core exports this at runtime but omits its internal API from declarations.
import { ReconnectManager } from '@tldraw/sync-core'
import { appendToken } from '../authToken'
import { getHumanId } from '../fleet/fleet-data.mjs'
import { resolveBrowserEditorActor } from '../../shared/browser-editor-actor.mjs'
import { setRecordingDocumentTarget } from '../voice.mjs'

function transcriptEditedBy() {
  return resolveBrowserEditorActor({
    search: typeof window !== 'undefined' ? window.location.search : '',
    fallback: getHumanId() || '',
  }) || undefined
}

function toBase64(bytes: Uint8Array) {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
}

function fromBase64(str: string) {
  const binary = atob(str)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function normalizeTranscriptFile(file: string) {
  const trimmed = file.trim()
  if (!trimmed || trimmed.startsWith('.') || /[/\\]/.test(trimmed)) {
    throw new Error('Transcript filename must be a plain .md file in the project root')
  }
  return /\.(md|markdown)$/i.test(trimmed) ? trimmed : `${trimmed}.md`
}

async function fileTranscriptDocument(project: string, target: string) {
  const res = await fetch(appendToken(`/api/projects/${encodeURIComponent(project)}/parts`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sourcePath: target,
      title: target,
    }),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok || !body?.ok) {
    throw new Error(body.error || 'Could not save transcript document into project')
  }
  return body
}

export async function createTranscriptDocument(
  project: string,
  file: string,
  content = '# Transcript\n',
  reuse = false,
) {
  const target = normalizeTranscriptFile(file)
  const filesRes = await fetch(appendToken(`/api/projects/${encodeURIComponent(project)}/source-files`))
  const state = await filesRes.json().catch(() => ({}))
  if (!filesRes.ok) throw new Error(state.error || 'Could not read project files')
  const exists = (state.files || []).some((entry: { path?: string }) => entry.path === target)
  if (exists && !reuse) throw new Error(`${target} already exists. Choose another filename.`)
  if (!exists) {
    const res = await fetch(appendToken(`/api/projects/${encodeURIComponent(project)}/source-room/files`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        files: [{ path: target, content }],
        expectedRevision: state.sourceRevision ?? null,
        editedBy: transcriptEditedBy(),
      }),
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(body.error || 'Could not create transcript document')
    const source = await fetch(
      appendToken(`/source/${encodeURIComponent(project)}/${target.split('/').map(encodeURIComponent).join('/')}`),
    )
    if (!source.ok || !source.headers.get('X-TLDA-Source-Revision')) {
      throw new Error('Transcript document was not written to the project revision')
    }
  }
  await fileTranscriptDocument(project, target)
  return target
}

export type TranscriptRecordingHandle = {
  file: string
  stop: () => Promise<string>
}

export async function recordTranscriptDocument(
  project: string,
  file: string,
  options?: { reuse?: boolean; initialContent?: string },
): Promise<TranscriptRecordingHandle> {
  const target = await createTranscriptDocument(
    project,
    file,
    options?.initialContent ?? '# Transcript\n',
    options?.reuse ?? false,
  )
  const doc = new Y.Doc()
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
  const syncUrl = appendToken(
    `${proto}//${location.host}/source-sync/${encodeURIComponent(project)}/${target.split('/').map(encodeURIComponent).join('/')}`,
  )

  let synced = false
  let initialized = false
  let resolveInitial!: () => void
  let rejectInitial!: (err: Error) => void
  const initialSync = new Promise<void>((resolve, reject) => {
    resolveInitial = resolve
    rejectInitial = reject
  })
  const timer = setTimeout(() => {
    if (!initialized) rejectInitial(new Error('Timed out connecting transcript document'))
  }, 10000)

  const socket = {
    _ws: null as WebSocket | null,
    send(data: string) {
      if (!synced || this._ws?.readyState !== WebSocket.OPEN) return false
      this._ws.send(data)
      return true
    },
    close() {
      clearTimeout(timer)
      reconnect.close()
      this._ws?.close()
      this._ws = null
      if (!initialized) rejectInitial(new Error('Transcript document connection closed'))
    },
    _closeSocket() {
      synced = false
      this._ws?.close()
      this._ws = null
      reconnect.disconnected()
    },
    _setNewSocket(ws: WebSocket) {
      this._ws = ws
      synced = false
      ws.addEventListener('open', () => {
        reconnect.connected()
      })
      ws.addEventListener('close', () => {
        if (this._ws !== ws) return
        synced = false
        if (!initialized) {
          clearTimeout(timer)
          rejectInitial(new Error('Transcript document connection closed'))
        }
        reconnect.disconnected()
      })
      ws.addEventListener('error', () => {
        if (this._ws !== ws) return
        synced = false
        ws.close()
        if (!initialized) {
          clearTimeout(timer)
          rejectInitial(new Error('Could not connect transcript document'))
        }
        reconnect.disconnected()
      })
      ws.addEventListener('message', (event: MessageEvent) => {
        if (this._ws !== ws) return
        let msg: any
        try {
          msg = JSON.parse(String(event.data))
        } catch {
          return
        }
        if (msg?.type === 'sync' || msg?.type === 'update') {
          const raw = msg.state || msg.update
          if (typeof raw === 'string') {
            const update = fromBase64(raw)
            const serverVector = msg.type === 'sync' ? Y.encodeStateVectorFromUpdate(update) : null
            Y.applyUpdate(doc, update, 'remote')
            if (msg.type === 'sync') {
              synced = true
              if (!initialized) {
                initialized = true
                clearTimeout(timer)
                resolveInitial()
              } else if (serverVector) {
                socket.send(JSON.stringify({ type: 'update', update: toBase64(Y.encodeStateAsUpdate(doc, serverVector)) }))
                socket.send(JSON.stringify({ type: 'flush', editedBy: transcriptEditedBy() }))
              }
            }
          }
        }
      })
    },
  }
  const reconnect = new ReconnectManager(socket, () => syncUrl)

  try {
    await initialSync
  } catch (err) {
    socket.close()
    doc.destroy()
    throw err
  }

  const ytext = doc.getText('source')
  const sendUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === 'remote') return
    socket.send(JSON.stringify({ type: 'update', update: toBase64(update) }))
    socket.send(JSON.stringify({ type: 'flush', editedBy: transcriptEditedBy() }))
  }
  doc.on('update', sendUpdate)

  const voice = setRecordingDocumentTarget({
    label: target,
    append: (segment: string) => {
      const trimmed = segment.trim()
      if (!trimmed) return
      const current = ytext.toString()
      const prefix = !current || current.endsWith('\n') ? '' : '\n'
      doc.transact(() => {
        ytext.insert(ytext.length, `${prefix}${trimmed}\n`)
      }, 'voice-recording')
    },
  })

  return {
    file: target,
    async stop() {
      voice.stop()
      const expected = ytext.toString()
      socket.send(JSON.stringify({ type: 'flush', editedBy: transcriptEditedBy() }))
      const url = appendToken(
        `/source/${encodeURIComponent(project)}/${target.split('/').map(encodeURIComponent).join('/')}`,
      )
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        const res = await fetch(url)
        if (res.ok && (await res.text()) === expected) break
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      doc.off('update', sendUpdate)
      socket.close()
      doc.destroy()
      return target
    },
  }
}

const activeSessions = new Map<string, TranscriptRecordingHandle>()
const sessionListeners = new Set<() => void>()

function notifySessionListeners() {
  for (const listener of sessionListeners) listener()
}

export function getProjectTranscriptRecording(project: string | null | undefined): TranscriptRecordingHandle | null {
  if (!project) return null
  return activeSessions.get(project) ?? null
}

export function subscribeProjectTranscriptRecording(listener: () => void): () => void {
  sessionListeners.add(listener)
  return () => {
    sessionListeners.delete(listener)
  }
}

export async function startProjectTranscriptRecording(
  project: string,
  file: string,
  options?: { reuse?: boolean; initialContent?: string },
): Promise<TranscriptRecordingHandle> {
  const existing = activeSessions.get(project)
  if (existing) return existing
  const session = await recordTranscriptDocument(project, file, options)
  activeSessions.set(project, session)
  notifySessionListeners()
  return session
}

export async function stopProjectTranscriptRecording(project: string): Promise<string | null> {
  const session = activeSessions.get(project)
  if (!session) return null
  activeSessions.delete(project)
  notifySessionListeners()
  return await session.stop()
}
