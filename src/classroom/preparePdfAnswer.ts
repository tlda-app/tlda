import { snapshotResources } from '../../shared/html-snapshot-resources.mjs'
import { assertRecordedPdfResources } from '../sticky/pdfAssets'
import type { HtmlSnapshot } from '../sticky/htmlSnapshot'

interface CarriedPdf { id: string; data: string }

/** Expand carried PDF pages only in the inert marking copy, before any ink. */
export async function preparePdfAnswer(snapshot: HtmlSnapshot, pdfs: CarriedPdf[] | undefined, signal: AbortSignal): Promise<HtmlSnapshot> {
  if (pdfs === undefined) return snapshot
  if (!Array.isArray(pdfs) || !pdfs.length) throw new Error('The answer returned incomplete PDF inputs.')
  const parsed = new DOMParser().parseFromString(snapshot.html, 'text/html')
  const { pdfPages } = await import('./pdfPages')
  const seen = new Set<string>()
  for (const pdf of pdfs) {
    signal.throwIfAborted()
    if (typeof pdf.id !== 'string' || !/^tlda-carried-pdf-[\da-f-]{36}$/i.test(pdf.id) || seen.has(pdf.id)
      || typeof pdf.data !== 'string' || !pdf.data.startsWith('data:application/pdf;base64,')) throw new Error('The answer returned invalid carried PDF bytes.')
    seen.add(pdf.id)
    const nodes = [...parsed.querySelectorAll('[id]')].filter(element => element.id === pdf.id)
    if (nodes.length !== 1 || nodes[0].tagName !== 'SPAN') throw new Error('The carried PDF no longer matches its answer.')
    const bytes = Uint8Array.from(atob(pdf.data.slice(pdf.data.indexOf(',') + 1)), character => character.charCodeAt(0))
    let pages = 0
    for await (const page of pdfPages(bytes, snapshot.cssW, signal)) {
      const image = parsed.createElement('img')
      image.src = page.src
      image.alt = `PDF page ${page.index + 1} of ${page.total}`
      image.width = page.width; image.height = page.height
      image.style.cssText = 'display:block;width:100%;height:auto'
      nodes[0].append(image)
      pages++
    }
    if (!pages) throw new Error('The submitted PDF has no rendered pages.')
  }
  const html = '<!doctype html>' + parsed.documentElement.outerHTML
  assertRecordedPdfResources(html)
  const tools = snapshotResources(window, () => { throw new Error('A carried PDF answer must not fetch external resources.') })
  const size = await tools.withDocument(document, html, { cssW: snapshot.cssW, signal }, async (doc: Document) => {
    await Promise.all([...doc.images].map(async image => {
      await image.decode()
      if (!image.naturalWidth || !image.naturalHeight) throw new Error('A carried PDF page failed to render.')
    }))
    signal.throwIfAborted()
    return { cssW: snapshot.cssW, cssH: Math.ceil(Math.max(doc.documentElement.scrollHeight, doc.body.scrollHeight)) }
  })
  return { html, ...size, linked: [] }
}
