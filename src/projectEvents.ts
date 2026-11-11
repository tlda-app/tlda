/**
 * The server's project event stream (`/api/projects/events/stream`), one
 * connection per tab however many readers listen. A reader is told each event
 * and each time the stream (re)opens: a dropped stream misses events, so a
 * reader that keeps state from them re-reads it on open rather than trusting
 * what it held. The browser reconnects a dropped EventSource by itself; this
 * only adds a retry when it gives up (a closed stream after a server restart).
 */
import { appendToken } from './authToken'
import { STORE_HTTP } from './activeConfig'
import { privateCredentials } from './classroom/privateTransport'

type ProjectEvent = { type?: string; name?: string; [key: string]: unknown }
type Listener = { onEvent?: (event: ProjectEvent) => void; onOpen?: () => void }

const listeners = new Set<Listener>()
let source: EventSource | null = null
let retry: ReturnType<typeof setTimeout> | null = null

function connect() {
  retry = null
  const url = appendToken(`${STORE_HTTP}/api/projects/events/stream`)
  source = new EventSource(url, { withCredentials: privateCredentials(url) === 'include' })
  source.onopen = () => { for (const listener of listeners) listener.onOpen?.() }
  source.onmessage = message => {
    let event: ProjectEvent
    try { event = JSON.parse(message.data) } catch { return }
    for (const listener of listeners) listener.onEvent?.(event)
  }
  source.onerror = () => {
    if (source?.readyState !== EventSource.CLOSED) return
    source = null
    if (listeners.size) retry = setTimeout(connect, 5000)
  }
}

export function listenToProjectEvents(listener: Listener): () => void {
  listeners.add(listener)
  if (!source && !retry) connect()
  return () => {
    listeners.delete(listener)
    if (listeners.size) return
    source?.close()
    source = null
    if (retry) clearTimeout(retry)
    retry = null
  }
}
