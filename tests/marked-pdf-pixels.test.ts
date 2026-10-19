import assert from 'node:assert/strict'
import { inflateSync } from 'node:zlib'
import { PDFDocument, PDFName, PDFRawStream } from 'pdf-lib'
import { Box } from 'tldraw'
import { drawMarkedPixels, markedSectionPixels } from '../src/sticky/markedPdfPixels'

async function channels(values: number[]) {
  const pdf = await PDFDocument.create()
  const page = pdf.addPage([10, 10])
  await drawMarkedPixels(pdf, page, { width: 2, height: 1, data: new Uint8ClampedArray(values) } as ImageData, { x: 1, y: 2, width: 6, height: 3 })
  const loaded = await PDFDocument.load(await pdf.save())
  return loaded.context.enumerateIndirectObjects().flatMap(([, object]) => {
    if (!(object instanceof PDFRawStream) || object.dict.get(PDFName.of('Subtype')) !== PDFName.of('Image')) return []
    assert.equal(object.dict.get(PDFName.of('Width'))?.toString(), '2')
    assert.equal(object.dict.get(PDFName.of('Height'))?.toString(), '1')
    return [{ color: object.dict.get(PDFName.of('ColorSpace'))?.toString(), bytes: [...inflateSync(object.getContents())] }]
  })
}

assert.deepEqual(await channels([1, 2, 3, 255, 254, 128, 0, 255]), [
  { color: '/DeviceRGB', bytes: [1, 2, 3, 254, 128, 0] },
])
assert.deepEqual(await channels([1, 2, 3, 128, 254, 128, 0, 0]), [
  { color: '/DeviceGray', bytes: [128, 0] },
  { color: '/DeviceRGB', bytes: [1, 2, 3, 254, 128, 0] },
])
// This inspection detects changed pixels, rather than merely a readable PDF.
assert.notDeepEqual(await channels([9, 2, 3, 255, 254, 128, 0, 255]), await channels([1, 2, 3, 255, 254, 128, 0, 255]))
const pdf = await PDFDocument.create(), page = pdf.addPage([10, 10]), controller = new AbortController()
controller.abort(new Error('cancelled'))
await assert.rejects(drawMarkedPixels(pdf, page, { width: 1, height: 1, data: new Uint8ClampedArray([0, 0, 0, 255]) } as ImageData, { x: 0, y: 0, width: 1, height: 1 }, controller.signal), /cancelled/)
assert.equal(pdf.context.enumerateIndirectObjects().filter(([, item]) => item instanceof PDFRawStream).length, 0)
await assert.rejects(markedSectionPixels({ options: { maxExportDelayMs: 10 }, getSvgString: () => new Promise(() => {}) } as never, [], new Box(0, 0, 10, 10), 1008).next(), /timed out after 10ms/)
const pending = new AbortController()
const rendering = markedSectionPixels({ options: { maxExportDelayMs: 30000 }, getSvgString: () => new Promise(() => {}) } as never, [], new Box(0, 0, 10, 10), 1008, pending.signal).next()
pending.abort(new Error('cancel pending SVG'))
await assert.rejects(rendering, /cancel pending SVG/)
const nativeCompression = globalThis.CompressionStream
try {
  // Hold the stream open indefinitely: a check after completion would never
  // observe either cancellation or the deadline in these two regressions.
  Object.defineProperty(globalThis, 'CompressionStream', { configurable: true, value: class {
    readable = new ReadableStream<Uint8Array>()
    writable = new WritableStream<Uint8Array>({ write: () => new Promise(() => {}) })
  } })
  for (const reason of ['abort', 'timeout']) {
    const heldPdf = await PDFDocument.create(), heldPage = heldPdf.addPage([10, 10]), stop = new AbortController()
    const operation = drawMarkedPixels(heldPdf, heldPage, { width: 1, height: 1, data: new Uint8ClampedArray([1, 2, 3, 128]) } as ImageData, { x: 0, y: 0, width: 1, height: 1 }, stop.signal, reason === 'timeout' ? 10 : 1000)
    let watchdog: ReturnType<typeof setTimeout>
    const bounded = Promise.race([operation, new Promise<never>((_, reject) => { watchdog = setTimeout(() => reject(new Error('compression did not stop')), 500) })]).finally(() => clearTimeout(watchdog))
    if (reason === 'abort') stop.abort(new Error('cancel pending compression'))
    await assert.rejects(bounded, reason === 'abort' ? /cancel pending compression/ : /compression timed out after 10ms/)
    assert.equal(heldPdf.context.enumerateIndirectObjects().filter(([, item]) => item instanceof PDFRawStream).length, 0)
    assert.equal(heldPage.node.Contents(), undefined)
  }
} finally { Object.defineProperty(globalThis, 'CompressionStream', { value: nativeCompression, configurable: true }) }
console.log('marked PDF pixel channels, transparency and cancellation: PASS')
process.exit(0)
