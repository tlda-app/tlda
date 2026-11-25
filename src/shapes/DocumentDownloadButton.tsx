import { useState } from 'react'
import { stopEventPropagation } from 'tldraw'
import { useToasts } from './shapeToasts'
import { DownloadIcon } from '../DownloadIcon'
import { appendToken } from '../authToken'
import { documentDownloadTarget } from './document-download.mjs'
import './document-download.css'

type DownloadProps = {
  url?: string
  source?: string
  project?: string
  outputFile?: string
  markdownColumn?: Record<string, unknown>
  unavailable?: string
}

export function DocumentDownloadButton({ url = '', source = '', project = '', outputFile = '', markdownColumn, unavailable = '' }: DownloadProps) {
  const [busy, setBusy] = useState(false)
  const { addToast } = useToasts()
  if (!url && !project) return null
  const download = async () => {
    if (busy) return
    setBusy(true)
    try {
      if (unavailable) throw new Error(unavailable)
      const target = await documentDownloadTarget({ url, source, project, outputFile, markdownColumn }, window.location.href,
        href => fetch(appendToken(String(href))))
      const response = await fetch(appendToken(target.href))
      if (!response.ok) {
        const detail = await response.json().then(body => body?.error || body?.detail).catch(() => null)
        throw new Error(detail || `Download failed (${response.status}).`)
      }
      const objectUrl = URL.createObjectURL(await response.blob())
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
