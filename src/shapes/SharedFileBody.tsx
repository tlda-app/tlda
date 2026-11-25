import { useEffect, useState } from 'react'
import type { PaperLink } from '../leanReading'
import { LeanSourceBody } from './LeanSourceBody'
import { stopEventPropagation } from 'tldraw'

/**
 * A shared file's card shows what the browser cannot frame itself: a PDF's
 * pages (a sandboxed frame refuses the browser's PDF viewer, and WebKit frames
 * only its first page) and a source or data file's text, which the server sends
 * as a download. Pages, images and anything else go in the card's frame.
 */
function sharedFileKind(url: unknown): 'pdf' | 'text' | null {
  let name = ''
  try {
    const address = new URL(String(url || ''), window.location.origin)
    name = address.pathname === '/api/file' ? address.searchParams.get('path') || '' : address.pathname
  } catch { return null }
  if (/\.pdf$/i.test(name)) return 'pdf'
  if (/\.(?:qmd|rmd|tex|bib|csv|tsv|txt|json|ya?ml|r|py|js|mjs|ts|tsx|sh|log)$/i.test(name)) return 'text'
  return null
}

function isUploadedFileUrl(url: unknown) {
  try { return new URL(String(url || ''), window.location.origin).pathname === '/api/file' } catch { return false }
}

function PdfFileBody({ url, width, height }: { url: string; width: number; height: number }) {
  const [pages, setPages] = useState<{ src: string; height: number }[]>([])
  const [problem, setProblem] = useState('')
  useEffect(() => {
    // Keyed by url and width: a new document or width is a new body.
    const abort = new AbortController()
    void (async () => {
      const response = await fetch(url, { signal: abort.signal })
      if (!response.ok) throw new Error(`The PDF could not be read (${response.status}).`)
      // The classroom's PDF display: the same pages, drawn in the browser.
      const { pdfPages } = await import('../classroom/pdfPages')
      for await (const page of pdfPages(new Uint8Array(await response.arrayBuffer()), width, abort.signal)) {
        setPages(previous => [...previous, { src: page.src, height: page.height }])
      }
    })().catch(error => { if (!abort.signal.aborted) setProblem(error instanceof Error ? error.message : String(error)) })
    return () => abort.abort()
  }, [url, width])
  return (
    <div style={{ height, overflowY: 'auto', background: '#fff', pointerEvents: 'all' }} onWheel={stopEventPropagation}>
      {pages.map((page, index) => <img key={index} src={page.src} alt="" style={{ display: 'block', width: '100%', height: page.height }} />)}
      {problem && <div style={{ padding: 12, fontSize: 13 }}>{problem}</div>}
    </div>
  )
}

function TextFileBody({ url, height }: { url: string; height: number }) {
  const [text, setText] = useState<string | null>(null)
  useEffect(() => {
    const abort = new AbortController()
    fetch(url, { signal: abort.signal })
      .then(response => response.ok ? response.text() : `The file could not be read (${response.status}).`)
      .then(setText, error => { if (!abort.signal.aborted) setText(error instanceof Error ? error.message : String(error)) })
    return () => abort.abort()
  }, [url])
  return (
    <pre style={{ height, margin: 0, padding: 8, overflow: 'auto', background: '#fff', fontSize: 12, whiteSpace: 'pre-wrap', pointerEvents: 'all' }} onWheel={stopEventPropagation}>
      {text ?? ''}
    </pre>
  )
}

/** A card's view of a page or shared file, framed or drawn by its kind. */
export function SharedFileBody({ url, src, width, height, reading }: { url: string; src: string; width: number; height: number; reading?: PaperLink }) {
  if (reading) return <LeanSourceBody key={JSON.stringify(reading)} link={reading} height={height} />
  const kind = sharedFileKind(url)
  if (kind === 'pdf') return <PdfFileBody key={`${src} ${width}`} url={src} width={width} height={height} />
  if (kind === 'text') return <TextFileBody key={src} url={src} height={height} />
  return (
    <iframe
      src={src}
      style={{
        width: '100%',
        height,
        border: 'none',
        display: 'block',
        pointerEvents: 'all',
      }}
      // An uploaded file is whatever its sender wrote; it gets the hover
      // preview's sandbox, never this origin's scripts.
      sandbox={isUploadedFileUrl(url) ? '' : 'allow-scripts allow-same-origin allow-forms allow-pointer-lock'}
    />
  )
}
