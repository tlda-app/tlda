import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist'
import workerAsset from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { ACTIVE_CONFIG } from '../activeConfig'
import { blobToDataUrl } from '../loaders/imageLoader'

/** Browser display of finished PDF bytes; no backend renderer or project lifecycle. */
export async function* pdfPages(bytes: Uint8Array, width: number, signal: AbortSignal) {
  const assets = new URL('assets/', new URL(ACTIVE_CONFIG.basePath || '/', window.location.origin))
  GlobalWorkerOptions.workerSrc = new URL(workerAsset.slice(workerAsset.lastIndexOf('/') + 1), assets).href
  const loading = getDocument({ data: bytes, isOffscreenCanvasSupported: false,
    cMapUrl: new URL('pdfjs/cmaps/', assets).href, cMapPacked: true,
    standardFontDataUrl: new URL('pdfjs/standard_fonts/', assets).href, wasmUrl: new URL('pdfjs/wasm/', assets).href })
  const cancel = () => { void loading.destroy() }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    const pdf = await loading.promise
    for (let index = 0; index < pdf.numPages; index++) {
      signal.throwIfAborted()
      const page = await pdf.getPage(index + 1)
      const original = page.getViewport({ scale: 1 })
      const scale = width / original.width
      const viewport = page.getViewport({ scale: scale * 2 })
      const canvas = document.createElement('canvas')
      canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height)
      try {
        const render = page.render({ canvas, viewport })
        const abortRender = () => render.cancel()
        signal.addEventListener('abort', abortRender, { once: true })
        try { await render.promise } finally { signal.removeEventListener('abort', abortRender) }
        signal.throwIfAborted()
        const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('The PDF page could not be displayed.')), 'image/png'))
        yield { src: await blobToDataUrl(blob), width, height: original.height * scale, index, total: pdf.numPages }
      } finally { canvas.width = canvas.height = 0; page.cleanup() }
    }
  } finally { signal.removeEventListener('abort', cancel); await loading.destroy() }
}
