import { useState } from 'react'
import { stopEventPropagation } from 'tldraw'
import { useToasts } from './shapeToasts'
import { DownloadIcon } from '../DownloadIcon'
import { appendToken } from '../authToken'
import { displayedMarkdownSource, documentDownloadTarget } from './document-download.mjs'
import './document-download.css'

type DownloadProps = {
  url?: string
  source?: string
  project?: string
  outputFile?: string
  markdownColumn?: Record<string, unknown>
  visibleFrame?: () => HTMLIFrameElement | null
  unavailable?: string
}

export function DocumentDownloadButton({ url = '', source = '', project = '', outputFile = '', markdownColumn, visibleFrame, unavailable = '' }: DownloadProps) {
  const [busy, setBusy] = useState(false)
  const { addToast } = useToasts()
  if (!url && !project) return null
  const download = async () => {
    if (busy) return
    setBusy(true)
    try {
      if (unavailable) throw new Error(unavailable)
      const reader = visibleFrame?.()?.contentDocument
      const displayed = visibleFrame ? displayedMarkdownSource(reader) : undefined
      const target = await documentDownloadTarget({ url, source, project, outputFile, markdownColumn, displayed }, window.location.href,
        href => fetch(appendToken(String(href))))
      const requested = new URL(url, window.location.href)
      if (!displayed && visibleFrame && requested.pathname.startsWith('/docs/') && /\.(md|markdown)$/i.test(target.filename)) {
        const loaded = reader && new URL(reader.URL)
        if (!loaded || loaded.origin !== requested.origin || loaded.pathname !== requested.pathname) {
          throw new Error('The requested Markdown page is not the page currently displayed.')
        }
      }
      const response = await fetch(appendToken(target.href))
      if (!response.ok) {
        const detail = await response.json().then(body => body?.error || body?.detail).catch(() => null)
        throw new Error(detail || `Download failed (${response.status}).`)
      }
      const blob = await response.blob()
      if ('sha256' in target && target.sha256) {
        if (!crypto.subtle) throw new Error('A secure connection is required to verify this Markdown download.')
        const hash = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
        const digest = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('')
        if (digest !== target.sha256) throw new Error('The source bytes have changed since this Markdown was displayed. Reload it before downloading.')
        if (reader !== visibleFrame?.()?.contentDocument) throw new Error('The displayed page changed during the download. Download the current page again.')
      }
      const objectUrl = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = objectUrl
      link.download = target.filename
      document.body.appendChild(link)
      link.click()
      link.remove()
      requestAnimationFrame(() => URL.revokeObjectURL(objectUrl))
    } catch (error) {
      addToast({ title: error instanceof Error ? error.message : 'The document could not be downloaded.', severity: 'error' })
    } finally { setBusy(false) }
  }
  return <button type="button" className="document-download-button" title="Download source file" aria-label="Download source file" disabled={busy}
    onPointerDown={stopEventPropagation} onPointerUp={stopEventPropagation} onClick={event => { stopEventPropagation(event); void download() }}>
    <DownloadIcon />
  </button>
}
