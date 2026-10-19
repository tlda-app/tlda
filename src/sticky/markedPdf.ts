import { Box, type Editor } from 'tldraw'
import { PDFDocument } from 'pdf-lib'
import { requireReadyPlayers } from './playerEditors'
import { withEmbedCache } from './exportEmbedCache'
import { warmSnapshotEmbeds } from './warmExport'
import { drawMarkedPixels, markedSectionPixels } from './markedPdfPixels'

export type PdfBounds = { x: number; y: number; w: number; h: number }

/** Download the actual player's final work and ink, using its shape renderer. */
export async function appendMarkedPages(pdf: PDFDocument, editor: Editor, bounds: PdfBounds, signal?: AbortSignal): Promise<number> {
  if (![bounds.x, bounds.y, bounds.w, bounds.h].every(Number.isFinite) || bounds.w <= 0 || bounds.h <= 0) throw new Error('The PDF section has invalid page dimensions.')
  const shapes = editor.getCurrentPageShapes()
  requireReadyPlayers(editor)
  const before = pdf.getPageCount()
  // Keep the marked layout at its recorded size; reflowing the answer would
  // detach ink from the words it marks. Long answers continue on later pages.
  const pointsPerPixel = 0.75, margin = 18, pageHeight = 792
  const tileHeight = (pageHeight - 2 * margin) / pointsPerPixel
  // Every tile renders the same shapes, so a snapshot is embedded once for all
  // of this section's tiles and the cache is dropped when the section is done.
  await withEmbedCache(editor, async () => {
    await warmSnapshotEmbeds(editor, shapes, signal)
    if (typeof CompressionStream !== 'undefined') {
      for await (const { height, pixels } of markedSectionPixels(editor, shapes, new Box(bounds.x, bounds.y, bounds.w, bounds.h), tileHeight, signal)) {
        const pageIndex = pdf.getPageCount()
        const page = pdf.addPage([bounds.w * pointsPerPixel + 2 * margin, height * pointsPerPixel + 2 * margin])
        try {
          await drawMarkedPixels(pdf, page, pixels, { x: margin, y: margin, width: bounds.w * pointsPerPixel, height: height * pointsPerPixel }, signal, editor.options.maxExportDelayMs)
        } catch (error) {
          pdf.removePage(pageIndex)
          throw error
        }
      }
      return
    }
    for (let top = 0; top < bounds.h; top += tileHeight) {
      signal?.throwIfAborted()
      const height = Math.min(tileHeight, bounds.h - top)
      const tile = new Box(bounds.x, bounds.y + top, bounds.w, height)
      const placement = { x: margin, y: margin, width: bounds.w * pointsPerPixel, height: height * pointsPerPixel }
      const image = await editor.toImage(shapes, { bounds: tile, format: 'png', background: true, strict: true, signal, padding: 0, scale: 1, pixelRatio: 2 })
      signal?.throwIfAborted()
      const png = await pdf.embedPng(await image.blob.arrayBuffer())
      signal?.throwIfAborted()
      const page = pdf.addPage([bounds.w * pointsPerPixel + 2 * margin, height * pointsPerPixel + 2 * margin])
      page.drawImage(png, placement)
    }
  })
  return pdf.getPageCount() - before
}

export async function saveMarkedPdf(pdf: PDFDocument, filename: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  if (!pdf.getPageCount()) throw new Error('The PDF has no rendered pages.')
  const bytes = await pdf.save()
  signal?.throwIfAborted()
  const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename.replace(/[^A-Za-z0-9_.-]/g, '_')
  link.click()
  requestAnimationFrame(() => URL.revokeObjectURL(url))
}
