import { Box, clampToBrowserMaxCanvasSize, FileHelpers, tlenv, type Editor, type TLShape } from 'tldraw'
import { degrees, drawImage, type PDFDocument, type PDFPage } from 'pdf-lib'
import { PDF_EXPORT_OPTIONS } from './playerEditors'

declare module '@tldraw/editor' {
  // The pinned editor exports this at runtime but omits @internal APIs from
  // its declarations. Match its PNG rasterizer's canvas limits exactly.
  export function clampToBrowserMaxCanvasSize(width: number, height: number): [number, number]
}

/** Keep the editor's SVG preparation, including its strict deadline. */
async function markedImage(editor: Editor, shapes: TLShape[], bounds: Box, signal?: AbortSignal): Promise<HTMLImageElement> {
  const controller = new AbortController()
  const cancel = () => controller.abort(signal?.reason)
  signal?.throwIfAborted()
  signal?.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(() => controller.abort(new Error(`SVG export preparation timed out after ${editor.options.maxExportDelayMs}ms`)), editor.options.maxExportDelayMs)
  const current = controller.signal
  let rejectAbort: (reason: unknown) => void
  const aborted = new Promise<never>((_, reject) => { rejectAbort = reject })
  const fail = () => rejectAbort(current.reason)
  current.addEventListener('abort', fail, { once: true })
  const wait = <T,>(promise: Promise<T>) => Promise.race([promise, aborted])
  let image: HTMLImageElement | undefined
  try {
    const result = await wait(editor.getSvgString(shapes, { bounds, background: true, strict: true, signal: current, padding: 0, scale: 1, pixelRatio: 2 }))
    current.throwIfAborted()
    if (!result) throw new Error('Could not create SVG')
    // Match getSvgAsImageWithOptions, including its browser canvas limits and
    // data URL: a blob URL taints Chromium canvases containing foreignObject.
    const url = await wait(FileHelpers.blobToDataUrl(new Blob([result.svg], { type: 'image/svg+xml' })))
    current.throwIfAborted()
    const loading = new Image()
    image = loading
    await new Promise<void>((resolve, reject) => {
      const abort = () => { cleanup(); loading.src = ''; reject(current.reason) }
      const cleanup = () => { loading.onload = loading.onerror = null; current.removeEventListener('abort', abort) }
      loading.crossOrigin = 'anonymous'
      loading.onload = () => { cleanup(); resolve() }
      loading.onerror = () => { cleanup(); reject(new Error('Could not construct image.')) }
      current.addEventListener('abort', abort, { once: true })
      loading.src = url
    })
    // Keep the editor's Safari font-load delay before drawing the SVG.
    if (tlenv.isSafari) await wait(new Promise(resolve => setTimeout(resolve, 250)))
    current.throwIfAborted()
    return loading
  } catch (error) {
    if (image) image.src = ''
    throw error
  } finally {
    clearTimeout(timer)
    current.removeEventListener('abort', fail)
    signal?.removeEventListener('abort', cancel)
  }
}

function imagePixels(image: HTMLImageElement, width: number, height: number, offset: number, imageHeight: number, signal?: AbortSignal): ImageData {
  signal?.throwIfAborted()
  const [w, h] = clampToBrowserMaxCanvasSize(width * 2, height * 2).map(Math.floor)
  const canvas = document.createElement('canvas')
  canvas.width = w; canvas.height = h
  try {
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Could not construct image canvas.')
    context.imageSmoothingEnabled = true
    context.imageSmoothingQuality = 'high'
    if (offset === 0 && height === imageHeight) context.drawImage(image, 0, 0, w, h)
    else context.drawImage(image, 0, offset, image.naturalWidth, height, 0, 0, w, h)
    const pixels = context.getImageData(0, 0, w, h)
    signal?.throwIfAborted()
    return pixels
  } finally { canvas.width = canvas.height = 0 }
}

/** A snapshot has fixed carried HTML; tile crops can share its prepared image.
 * Sharing groups contain at most four tiles and 16,777,216 output pixels.
 * Larger single tiles, other shapes and fractional dimensions retain one tile
 * with the editor's existing canvas limits.
 */
export async function* markedSectionPixels(editor: Editor, shapes: TLShape[], bounds: Box, tileHeight: number, signal?: AbortSignal): AsyncGenerator<{ height: number; pixels: ImageData }> {
  const snapshot = shapes.length === 1 && (shapes[0].type as string) === 'html-snapshot' && [bounds.w, bounds.h].every(Number.isInteger)
  const tiles = snapshot ? Math.max(1, Math.min(4, Math.floor((16 * 1024 * 1024) / (bounds.w * tileHeight * 4)))) : 1
  for (let top = 0; top < bounds.h; top += tileHeight * tiles) {
    const height = Math.min(tileHeight * tiles, bounds.h - top)
    const image = await markedImage(editor, shapes, new Box(bounds.x, bounds.y + top, bounds.w, height), signal)
    try {
      for (let offset = 0; offset < height; offset += tileHeight) {
        const h = Math.min(tileHeight, height - offset)
        yield { height: h, pixels: imagePixels(image, bounds.w, h, offset, height, signal) }
      }
    } finally { image.src = '' }
  }
}

/** Lossless PDF image streams; only compressed bytes survive this tile. */
export async function drawMarkedPixels(pdf: PDFDocument, page: PDFPage, pixels: ImageData, placement: { x: number; y: number; width: number; height: number }, signal?: AbortSignal, maxDelayMs = PDF_EXPORT_OPTIONS.maxExportDelayMs): Promise<void> {
  signal?.throwIfAborted()
  const count = pixels.width * pixels.height
  const rgb = new Uint8Array(count * 3), alpha = new Uint8Array(count)
  let transparent = false
  for (let i = 0, j = 0, p = 0; i < pixels.data.length; i += 4, p++) {
    rgb[j++] = pixels.data[i]
    rgb[j++] = pixels.data[i + 1]
    rgb[j++] = pixels.data[i + 2]
    alpha[p] = pixels.data[i + 3]
    transparent ||= alpha[p] !== 255
  }
  const controller = new AbortController(), current = controller.signal
  const cancel = () => controller.abort(signal?.reason)
  signal?.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(() => controller.abort(new Error(`PDF image compression timed out after ${maxDelayMs}ms`)), maxDelayMs)
  let rejectAbort: (reason: unknown) => void
  const aborted = new Promise<never>((_, reject) => { rejectAbort = reject })
  const fail = () => rejectAbort(current.reason)
  current.addEventListener('abort', fail, { once: true })
  try {
    const compress = async (bytes: Uint8Array) => {
      const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new CompressionStream('deflate'), { signal: current })
      const output = await Promise.race([new Response(stream).arrayBuffer(), aborted])
      current.throwIfAborted()
      return new Uint8Array(output)
    }
    // Finish both streams before publishing either image object to the PDF.
    const alphaBytes = transparent ? await compress(alpha) : undefined
    const rgbBytes = await compress(rgb)
    current.throwIfAborted()
    const mask = alphaBytes ? pdf.context.register(pdf.context.stream(alphaBytes, {
      Type: 'XObject', Subtype: 'Image', Width: pixels.width, Height: pixels.height,
      BitsPerComponent: 8, ColorSpace: 'DeviceGray', Decode: [0, 1], Filter: 'FlateDecode',
    })) : undefined
    const ref = pdf.context.register(pdf.context.stream(rgbBytes, {
      Type: 'XObject', Subtype: 'Image', Width: pixels.width, Height: pixels.height,
      BitsPerComponent: 8, ColorSpace: 'DeviceRGB', SMask: mask, Filter: 'FlateDecode',
    }))
    page.pushOperators(...drawImage(page.node.newXObject('Image', ref), {
      ...placement, rotate: degrees(0), xSkew: degrees(0), ySkew: degrees(0),
    }))
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
    current.removeEventListener('abort', fail)
  }
}
