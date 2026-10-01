/**
 * Client-side deck linearizer — the reader export Skip accepted 2026-09-29.
 *
 * The normal deck URL with `?linearize=1` walks the deck in a hidden cloned
 * iframe (so the reader never sees slides flip), collects measured text plus
 * figure PNGs per fragment frame, and hands over one self-contained file.
 * No route, no cache, no server browser, no executor work, no deck chrome:
 * whoever opens the URL pays the compute on their own machine, one deck at
 * a time. Linearization is for writing agents; the file downloads for a
 * human opener and lands on `window.__tldaLinearizeResult` for an agent.
 *
 * It reuses the shipped iframe contracts rather than inventing any: the clone
 * loads in deck mode, announces `tlda-deck-extent` (readiness plus the slide
 * address list), steps through `tlda-slide-goto` / `tlda-fragment-next` /
 * `tlda-fragment-goto`, reports `tlda-fragment-state`, and answers
 * `tlda-measure-rendered-lines` with settled line partitions. Figures come
 * from the same-origin DOM directly — SVG serialized through canvas to PNG,
 * live canvases via toDataURL — each in its own try/catch so one tainted
 * canvas cannot kill the export.
 *
 * webR cells are NOT waited on: text and static figures are in the DOM once
 * Reveal is ready, and an interactive cell can run for minutes. The export
 * captures outputs as rendered and says so in its header.
 */

export interface LinearBlock {
  tag: string
  id: string | null
  text: string
  lines: string[]
}

export interface LinearFigure {
  kind: 'svg' | 'canvas'
  png: string | null
  width: number
  height: number
  note: string | null
}

export interface LinearFrame {
  slideIndex: number
  indexh: number
  indexv: number
  slideId: string
  frame: number
  totalFrames: number
  blocks: LinearBlock[]
  figures: LinearFigure[]
}

export interface LinearizeProgress {
  slide: number
  totalSlides: number
  frame: number
  totalFrames: number
}

interface ExtentSlide {
  index: number
  indexh: number
  indexv: number
  id: string
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function fail(message: string): never {
  throw new Error(`[linearize] ${message}`)
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`[linearize] timed out waiting for ${what}`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/**
 * The clone URL: the live deck's iframe src in deck mode but NOT scroll view.
 * Scroll view lays the strip out for the canvas camera; the clone wants plain
 * slide view, where Reveal.slide() addresses slides natively. A distinct shape
 * id keeps the clone's reports out of the live navigator's fragment keys.
 */
export function linearizeCloneUrl(deckSrc: string, shapeId: string): string {
  const url = new URL(deckSrc, window.location.href)
  url.searchParams.set('_tldaDeck', '1')
  url.searchParams.delete('view')
  url.searchParams.set('_tldaShape', shapeId)
  return url.toString()
}

function createHiddenClone(src: string): HTMLIFrameElement {
  const frame = document.createElement('iframe')
  // Offscreen with real dimensions — display:none lays nothing out and
  // getClientRects would measure zero boxes.
  frame.style.position = 'fixed'
  frame.style.left = '-10000px'
  frame.style.top = '0'
  frame.style.width = '1290px'
  frame.style.height = '1000px'
  frame.style.visibility = 'hidden'
  frame.setAttribute('aria-hidden', 'true')
  frame.tabIndex = -1
  frame.src = src
  document.body.appendChild(frame)
  return frame
}

interface CloneDriver {
  frame: HTMLIFrameElement
  window: Window
  document: Document
  requestId: number
  nextMessage<T>(type: string, ms: number): Promise<T>
  close(): void
}

function driveClone(frame: HTMLIFrameElement): CloneDriver | null {
  const win = frame.contentWindow
  const doc = frame.contentDocument
  if (!win || !doc) return null
  const driver: CloneDriver = {
    frame,
    window: win,
    document: doc,
    requestId: 0,
    nextMessage<T>(type: string, ms: number): Promise<T> {
      return withTimeout(new Promise<T>((resolve) => {
        const onMessage = (event: MessageEvent) => {
          if (event.source !== win) return
          if (event.data?.type !== type) return
          window.removeEventListener('message', onMessage)
          resolve(event.data as T)
        }
        window.addEventListener('message', onMessage)
      }), ms, `${type} from the linearize clone`)
    },
    close() {
      frame.remove()
    },
  }
  return driver
}

async function measureFrame(driver: CloneDriver): Promise<{ blocks: LinearBlock[] }> {
  const requestId = `linearize-${++driver.requestId}`
  const answer = driver.nextMessage<{ requestId?: string | null; measurement?: { blocks?: LinearBlock[] } }>(
    'tlda-rendered-lines', 15_000,
  )
  driver.window.postMessage({ type: 'tlda-measure-rendered-lines', requestId }, '*')
  const data = await answer
  if (data.requestId !== requestId) fail(`measure roundtrip mismatch (want ${requestId})`)
  return { blocks: Array.isArray(data.measurement?.blocks) ? data.measurement.blocks : [] }
}

async function fragmentState(driver: CloneDriver): Promise<{ current: number; total: number }> {
  const data = await driver.nextMessage<{ current?: number; total?: number }>('tlda-fragment-state', 10_000)
  return { current: Number(data.current) || 0, total: Number(data.total) || 0 }
}

function postClone(driver: CloneDriver, message: Record<string, unknown>): void {
  driver.window.postMessage(message, '*')
}

async function svgToPng(svg: SVGSVGElement): Promise<string> {
  const rect = svg.getBoundingClientRect()
  const width = Math.max(1, Math.round(rect.width))
  const height = Math.max(1, Math.round(rect.height))
  const clone = svg.cloneNode(true) as SVGSVGElement
  clone.setAttribute('width', String(width))
  clone.setAttribute('height', String(height))
  const source = new XMLSerializer().serializeToString(clone)
  const url = URL.createObjectURL(new Blob([source], { type: 'image/svg+xml;charset=utf-8' }))
  try {
    const image = new Image()
    image.decoding = 'sync'
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve()
      image.onerror = () => reject(new Error('SVG raster failed to load'))
      image.src = url
    })
    await image.decode().catch(() => {})
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) fail('no 2d context for figure raster')
    ctx.drawImage(image, 0, 0, width, height)
    return canvas.toDataURL('image/png')
  } finally {
    URL.revokeObjectURL(url)
  }
}

/**
 * Figures on the clone's current slide: static SVGs plus live canvases, in
 * document order. Reveal's own chrome (controls, progress) lives outside the
 * slide section and is never collected. One figure's failure is a note on
 * that figure, never an export failure.
 */
async function collectFigures(driver: CloneDriver): Promise<LinearFigure[]> {
  const doc = driver.document
  const slide = doc.querySelector('.reveal .slides section.present') || doc.querySelector('.reveal .slides section')
  if (!slide) return []
  const figures: LinearFigure[] = []
  const nodes = slide.querySelectorAll('svg, canvas')
  for (const node of nodes) {
    if (node instanceof SVGSVGElement) {
      const rect = node.getBoundingClientRect()
      if (rect.width < 2 || rect.height < 2) continue
      try {
        const png = await svgToPng(node)
        figures.push({ kind: 'svg', png, width: Math.round(rect.width), height: Math.round(rect.height), note: null })
      } catch (e) {
        figures.push({
          kind: 'svg', png: null,
          width: Math.round(rect.width), height: Math.round(rect.height),
          note: `SVG did not raster: ${e instanceof Error ? e.message : String(e)}`,
        })
      }
    } else if (node instanceof HTMLCanvasElement) {
      if (node.width < 2 || node.height < 2) continue
      try {
        figures.push({ kind: 'canvas', png: node.toDataURL('image/png'), width: node.width, height: node.height, note: null })
      } catch (e) {
        figures.push({
          kind: 'canvas', png: null, width: node.width, height: node.height,
          note: `canvas unreadable (tainted or empty): ${e instanceof Error ? e.message : String(e)}`,
        })
      }
    }
  }
  return figures
}

export interface LinearDeck {
  title: string
  deckUrl: string
  collectedAt: string
  frames: LinearFrame[]
}

/**
 * Walk every slide × fragment frame of the deck at `deckSrc` (a live deck
 * iframe src) in a hidden clone and collect measured text plus figure PNGs.
 * The reader's own deck is never touched: navigation happens only in the
 * clone, which is removed before this resolves or rejects.
 */
export async function collectDeckLinear(
  deckSrc: string,
  opts: { onProgress?: (progress: LinearizeProgress) => void; signal?: AbortSignal } = {},
): Promise<LinearDeck> {
  const shapeId = `linearize-${Date.now().toString(36)}`
  const frame = createHiddenClone(linearizeCloneUrl(deckSrc, shapeId))
  try {
    const driver = driveClone(frame)
    if (!driver) fail('clone iframe has no document (cross-origin?)')
    const checkAborted = () => {
      if (opts.signal?.aborted) fail('cancelled')
    }
    const extent = await withTimeout(new Promise<{ slides?: ExtentSlide[]; }>((resolve) => {
      const onMessage = (event: MessageEvent) => {
        if (event.source !== driver.window) return
        if (event.data?.type !== 'tlda-deck-extent') return
        window.removeEventListener('message', onMessage)
        resolve(event.data)
      }
      window.addEventListener('message', onMessage)
    }), 60_000, 'deck extent (Reveal ready) from the linearize clone')
    const slides = Array.isArray(extent.slides) ? extent.slides : []
    if (slides.length === 0) fail('clone reported no slides')
    const frames: LinearFrame[] = []
    let title = ''
    for (let s = 0; s < slides.length; s++) {
      checkAborted()
      const slide = slides[s]
      postClone(driver, { type: 'tlda-slide-goto', indexh: slide.indexh, indexv: slide.indexv })
      // Settle: the goto handler reports fragment state; that arrival proves
      // the address landed before anything is measured.
      await fragmentState(driver)
      postClone(driver, { type: 'tlda-fragment-goto', indexh: slide.indexh, indexv: slide.indexv, current: 0 })
      const reset = await fragmentState(driver)
      const totalFrames = reset.total + 1
      for (let f = 0; f < totalFrames; f++) {
        checkAborted()
        opts.onProgress?.({ slide: s + 1, totalSlides: slides.length, frame: f + 1, totalFrames })
        const measured = await measureFrame(driver)
        if (!title && measured.blocks.length > 0) title = measured.blocks[0].text
        const figures = await collectFigures(driver)
        frames.push({
          slideIndex: s + 1,
          indexh: slide.indexh,
          indexv: slide.indexv,
          slideId: slide.id,
          frame: f + 1,
          totalFrames,
          blocks: measured.blocks,
          figures,
        })
        if (f < totalFrames - 1) {
          postClone(driver, { type: 'tlda-fragment-next', indexh: slide.indexh, indexv: slide.indexv })
          await fragmentState(driver)
        }
      }
    }
    return { title, deckUrl: deckSrc, collectedAt: new Date().toISOString(), frames }
  } finally {
    frame.remove()
  }
}

function blockHtml(block: LinearBlock): string {
  const body = block.lines.length > 0
    ? block.lines.map(escapeHtml).join('<br>')
    : escapeHtml(block.text)
  switch (block.tag) {
    case 'h1': return `<h3>${body}</h3>`
    case 'h2': return `<h4>${body}</h4>`
    case 'h3':
    case 'h4': return `<h5>${body}</h5>`
    case 'li': return `<ul><li>${body}</li></ul>`
    default: return `<p>${body}</p>`
  }
}

/**
 * One self-contained file: measured lines (wraps kept as breaks, so authored
 * hard breaks stay distinguishable), figures inline as PNG data URIs, and a
 * header naming the source deck, the collection time, and anything captured
 * partially. Deck writers edit from this; it is a working document, not a
 * pretty one, so it carries almost no styling of its own.
 */
export function assembleLinearHtml(linear: LinearDeck): string {
  const skipped = linear.frames.flatMap(frame => frame.figures.filter(figure => !figure.png))
  const sections = linear.frames.map(frame => {
    const heading = frame.totalFrames > 1
      ? `Slide ${frame.slideIndex} — frame ${frame.frame}/${frame.totalFrames}`
      : `Slide ${frame.slideIndex}`
    const blocks = frame.blocks.map(blockHtml).join('\n')
    const figures = frame.figures.map((figure, i) => (
      figure.png
        ? `<figure><img src="${figure.png}" width="${figure.width}" height="${figure.height}" alt="slide ${frame.slideIndex} figure ${i + 1}"><figcaption>slide ${frame.slideIndex} figure ${i + 1} (${figure.kind}, ${figure.width}×${figure.height})</figcaption></figure>`
        : `<p><em>slide ${frame.slideIndex} figure ${i + 1} not captured: ${escapeHtml(figure.note || 'unknown reason')}</em></p>`
    )).join('\n')
    return `<section>\n<h2>${escapeHtml(heading)}</h2>\n${blocks}\n${figures}\n</section>`
  }).join('\n')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(linear.title || 'Linearized deck')}</title>
<style>body{font-family:system-ui,sans-serif;max-width:70ch;margin:2rem auto;padding:0 1rem;line-height:1.5}img{max-width:100%;height:auto}figure{margin:1rem 0}figcaption{font-size:.85em;opacity:.7}section{margin:2rem 0;border-top:1px solid #ccc;padding-top:1rem}header p{font-size:.9em;opacity:.8}</style>
</head>
<body>
<header>
<h1>${escapeHtml(linear.title || 'Linearized deck')}</h1>
<p>Linearized from <a href="${escapeHtml(linear.deckUrl)}">${escapeHtml(linear.deckUrl)}</a> at ${escapeHtml(linear.collectedAt)}. ${linear.frames.length} frames. Interactive cell outputs are captured as rendered; cells still running are not waited on.${skipped.length > 0 ? ` ${skipped.length} figure(s) not captured, noted inline.` : ''}</p>
</header>
${sections}
</body>
</html>
`
}

export function linearizeFilename(deckName: string): string {
  const safe = deckName.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'deck'
  return `${safe}-linear.html`
}

export interface LinearizeResult {
  filename: string
  html: string
  slideCount: number
  frameCount: number
}

export type LinearizeOutcome =
  | { state: 'running'; startedAt: string }
  | { state: 'done'; filename: string; html: string; slideCount: number; frameCount: number; finishedAt: string }
  | { state: 'error'; error: string; finishedAt: string }

declare global {
  interface Window {
    __tldaLinearizeResult?: LinearizeOutcome
  }
}

/** The entry surface: the normal deck URL with `?linearize=1`. No chrome. */
export function isLinearizeRequested(): boolean {
  try {
    return new URLSearchParams(window.location.search).get('linearize') === '1'
  } catch {
    return false
  }
}

/** Hand over the file: the blob-anchor download, Safari-safe revocation. */
export function downloadLinearFile(filename: string, html: string): void {
  const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

/**
 * Run the query-triggered export: collect in a hidden clone, download the
 * file (the human path), and stash the outcome on the window (the agent
 * path — an agent polls `window.__tldaLinearizeResult` from its client
 * tooling). Never throws; failure lands in the stash and the console.
 */
export async function runQueryTriggeredLinearize(deckSrc: string, deckName: string): Promise<void> {
  window.__tldaLinearizeResult = { state: 'running', startedAt: new Date().toISOString() }
  console.info(`[linearize] collecting ${deckName} in a hidden clone`)
  try {
    const linear = await collectDeckLinear(deckSrc, {
      onProgress: (progress) => {
        console.info(`[linearize] slide ${progress.slide}/${progress.totalSlides} frame ${progress.frame}/${progress.totalFrames}`)
      },
    })
    const filename = linearizeFilename(deckName)
    const html = assembleLinearHtml(linear)
    const slideCount = new Set(linear.frames.map(frame => frame.slideIndex)).size
    downloadLinearFile(filename, html)
    window.__tldaLinearizeResult = {
      state: 'done', filename, html, slideCount,
      frameCount: linear.frames.length, finishedAt: new Date().toISOString(),
    }
    console.info(`[linearize] done: ${filename}, ${slideCount} slides, ${linear.frames.length} frames`)
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    window.__tldaLinearizeResult = { state: 'error', error, finishedAt: new Date().toISOString() }
    console.error(`[linearize] failed: ${error}`)
  }
}
