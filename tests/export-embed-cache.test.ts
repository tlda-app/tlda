import { PDFDocument } from 'pdf-lib'
import { cachedEmbed, withEmbedCache } from '../src/sticky/exportEmbedCache'
import { appendMarkedPages } from '../src/sticky/markedPdf'

// Exercise the existing PNG fallback without a DOM; raw pixels are checked in
// marked-pdf-pixels.test.ts and the headed export diagnostic.
Object.defineProperty(globalThis, 'CompressionStream', { value: undefined, configurable: true })

// A marked PDF renders every shape once per page-height tile, and an
// html-snapshot embeds its whole page each time. These tests pin the reuse: one
// embed per snapshot per export, a clone for every tile, nothing kept after the
// export, and nothing shared between editors or exports.

function check(condition: unknown, label: string) { if (!condition) throw new Error(label) }
async function refuses(run: () => Promise<unknown>, pattern: RegExp, label: string) {
  try { await run() } catch (error) { check(pattern.test((error as Error).message), `${label}: wrong message ${(error as Error).message}`); return }
  throw new Error(`${label}: it did not refuse`)
}

// A stand-in for the embedded copy: a mutable tree that clones deeply, so the
// tests can tell a shared node from a cloned one.
interface Node { text: string; children: Node[] }
const clone = (node: Node): Node => ({ text: node.text, children: node.children.map(clone) })
const render = (node: Node): string => `${node.text}[${node.children.map(render).join(',')}]`
function counter(text = 'embedded') {
  const state = { runs: 0 }
  const compute = async () => { state.runs++; await Promise.resolve(); return { text, children: [{ text: 'child', children: [] }] } as Node }
  return { state, compute }
}

const editor = {}, otherEditor = {}
const HTML = '<html>' + 'x'.repeat(1000) + '</html>'

// Once per snapshot across N tiles, each tile with its own clone, equal to the uncached result.
{
  const { state, compute } = counter()
  const uncached = render(await compute()); state.runs = 0
  const tiles = await withEmbedCache(editor, async () => {
    const out: Node[] = []
    for (let tile = 0; tile < 21; tile++) out.push(await cachedEmbed(editor, HTML, 'true|744|20160', compute, clone))
    return out
  })
  check(state.runs === 1, `one embed for 21 tiles, saw ${state.runs}`)
  check(tiles.every(tile => render(tile) === uncached), 'every tile equals the uncached output')
  check(new Set(tiles).size === 21 && new Set(tiles.map(tile => tile.children[0])).size === 21, 'every tile holds its own nodes')
  tiles[0].children[0].text = 'changed by tile 0'; tiles[0].text = 'changed'
  check(render(tiles[1]) === uncached, 'a tile that changes its copy does not change another tile\'s')
  const later = await withEmbedCache(editor, () => cachedEmbed(editor, HTML, 'true|744|20160', compute, clone))
  check(render(later) === uncached, 'and not the next export\'s either')
}

// Parallel callers share one embed.
{
  const { state, compute } = counter()
  await withEmbedCache(editor, () => Promise.all([1, 2, 3, 4].map(() => cachedEmbed(editor, HTML, 'o', compute, clone))))
  check(state.runs === 1, `parallel tiles share one embed, saw ${state.runs}`)
}

// A second export does not reuse the first's cache.
{
  const { state, compute } = counter()
  await withEmbedCache(editor, () => cachedEmbed(editor, HTML, 'o', compute, clone))
  await withEmbedCache(editor, () => cachedEmbed(editor, HTML, 'o', compute, clone))
  check(state.runs === 2, `a second export embeds again, saw ${state.runs}`)
  await refuses(() => withEmbedCache(editor, async () => { await cachedEmbed(editor, HTML, 'o', compute, clone); throw new Error('export failed') }), /export failed/, 'a failing export')
  await withEmbedCache(editor, () => cachedEmbed(editor, HTML, 'o', compute, clone))
  check(state.runs === 4, `a failed export leaves nothing behind, saw ${state.runs}`)
}

// Outside an export nothing is cached, and the caller gets the computed node itself.
{
  const { state, compute } = counter()
  const first = await cachedEmbed(editor, HTML, 'o', compute, clone)
  const second = await cachedEmbed(editor, HTML, 'o', compute, clone)
  check(state.runs === 2 && first !== second, 'outside an export every call embeds')
}

// Different snapshots, different options and different editors are different entries.
{
  const { state, compute } = counter()
  await withEmbedCache(editor, async () => {
    await cachedEmbed(editor, HTML, 'o', compute, clone)
    await cachedEmbed(editor, HTML + ' ', 'o', compute, clone)
    await cachedEmbed(editor, HTML, 'other options', compute, clone)
    await cachedEmbed(editor, HTML, 'o', compute, clone)
  })
  check(state.runs === 3, `three distinct entries, saw ${state.runs}`)
  await withEmbedCache(editor, () => cachedEmbed(otherEditor, HTML, 'o', compute, clone))
  check(state.runs === 4, 'an editor with no scope of its own is not served from another editor\'s')
}

// A failed embed is not remembered; a nested scope joins the outer one.
{
  let attempts = 0
  const flaky = async () => { attempts++; if (attempts === 1) throw new Error('layout timed out'); return { text: 'ok', children: [] } as Node }
  await withEmbedCache(editor, async () => {
    await refuses(() => cachedEmbed(editor, HTML, 'o', flaky, clone), /layout timed out/, 'first tile')
    const second = await cachedEmbed(editor, HTML, 'o', flaky, clone)
    check(second.text === 'ok' && attempts === 2, 'the next tile asks again after a failure')
  })
  const { state, compute } = counter()
  await withEmbedCache(editor, async () => {
    await withEmbedCache(editor, () => cachedEmbed(editor, HTML, 'o', compute, clone))
    await cachedEmbed(editor, HTML, 'o', compute, clone)
  })
  check(state.runs === 1, 'a nested scope shares the outer cache')
}

// The real entry point: appendMarkedPages gives its tiles one scope, and each call is its own export.
{
  const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), c => c.charCodeAt(0))
  const { state, compute } = counter()
  const fakeEditor = {
    getCurrentPageShapes: () => [{ id: 'shape:snapshot', type: 'html-snapshot' }],
    getShapeUtil: () => ({ toSvg: () => null }),
    toImage: async () => {
      // What HtmlSnapshotShape.toSvg does for each tile.
      await cachedEmbed(fakeEditor, HTML, 'true|744|20160', compute, clone)
      return { blob: new Blob([PNG as BlobPart], { type: 'image/png' }) }
    },
  }
  const tileHeight = (792 - 2 * 18) / 0.75
  const bounds = { x: 0, y: 0, w: 744, h: tileHeight * 3 - 10 }
  const pdf = await PDFDocument.create()
  const pages = await appendMarkedPages(pdf, fakeEditor as never, bounds)
  check(pages === 3, `three tiles, saw ${pages}`)
  check(state.runs === 1, `one embed for the three tiles of one export, saw ${state.runs}`)
  await appendMarkedPages(pdf, fakeEditor as never, bounds)
  check(state.runs === 2, `the second export embeds again, saw ${state.runs}`)
}
console.log('per-export embed cache: PASS')
// Importing tldraw (through markedPdf) leaves handles open that would keep this process alive.
;(globalThis as { process?: { exit(code: number): void } }).process?.exit(0)
