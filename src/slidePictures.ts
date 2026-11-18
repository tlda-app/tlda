import { collectDeckLinear, viewerGround, WALK_VERSION, type CaptureSourceBox } from './linearizeDeckExport'
import { sectionAddress } from './slideFramePlace'
import { readDeckDimensions } from '../shared/reveal-dimensions.mjs'
import { onBuildProgressSignal } from './useYjsSync'

export interface PictureSlide {
  id: string
  title: string
  index: number
  indexh: number
  indexv: number
  library: boolean
  sourceLine: number | null
  sourceKind?: string
}
export interface PictureDeck {
  url: string
  identity: string
  sourceRevision: string
  width: number
  height: number
  slides: PictureSlide[]
  verify: () => Promise<void>
}
export interface SlidePictureResult {
  key: string
  documentPath: string
  slideId: string
  src: string
  width: number
  height: number
  sourceRevision: string
  sourceBoxes: CaptureSourceBox[]
}

const documents = new Map<string, Promise<PictureDeck>>()
// Component refresh counters restart on remount. Invalidate their shared reads
// at publication even when no picture consumer is mounted; PNGs retain their
// published-build identities and can still serve as updating placeholders.
const stopBuildInvalidation = onBuildProgressSignal(signal => {
  if (signal.phase === 'done' || signal.phase === 'hot') documents.clear()
})
import.meta.hot?.dispose(stopBuildInvalidation)

async function currentBuild(path: string) {
  const match = path.match(/^\/docs\/([^/]+)\/(.+)$/)
  if (!match) throw new Error('Picture has no project document path')
  const response = await fetch(`/docs/${match[1]}/page-info.json`, { cache: 'no-cache' })
  if (!response.ok) throw new Error(`Slide build information: HTTP ${response.status}`)
  const pages = await response.json()
  const page = Array.isArray(pages) ? pages.find(p => p.file === decodeURIComponent(match[2])) : null
  if (!page?.build?.buildId) throw new Error('This slide has no recorded rendered build')
  return { id: String(page.build.buildId), revision: String(page.build.sourceRevision || ''), slides: page.slides || [] }
}

/** Read the same served document and publication identity as the deck loader. */
export function loadPictureDeck(path: string, refresh: number): Promise<PictureDeck> {
  const cacheKey = JSON.stringify([path, refresh])
  const previous = documents.get(cacheKey)
  if (previous) return previous
  const pending = (async () => {
    const historical = /\/history\/shadow-[a-f0-9]+\/quarto\//.test(path)
    const build = historical ? null : await currentBuild(path)
    const url = `${path}${path.includes('?') ? '&' : '?'}_tldaLibrary=1`
    const response = await fetch(url, { cache: 'no-cache' })
    if (!response.ok) throw new Error(`Slide document: HTTP ${response.status}`)
    const html = await response.text()
    const doc = new DOMParser().parseFromString(html, 'text/html')
    if (!doc.querySelector('.reveal .slides')) throw new Error('The selected document is not a slide deck')
    const slides: PictureSlide[] = []
    for (const section of doc.querySelectorAll<HTMLElement>('.reveal .slides section[id]')) {
      if (section.querySelector(':scope > section')) continue
      const at = sectionAddress(doc, section, true)
      if (!at) continue
      const parent = section.parentElement?.closest('section')
      const library = section.classList.contains('library') || !!parent?.querySelector(':scope > section.level1.library')
      const meta = build?.slides.find((s: { id?: string }) => s.id === section.id)
      slides.push({ id: section.id, title: section.querySelector('h1,h2')?.textContent?.trim() || section.id,
        index: slides.length, indexh: at.indexh, indexv: at.indexv, library,
        sourceLine: meta?.sourceLine ?? (Number(section.querySelector('[data-source-line]')?.getAttribute('data-source-line')) || null),
        ...(meta?.sourceKind ? { sourceKind: meta.sourceKind }
          : section.classList.contains('quarto-title-block') ? { sourceKind: 'title-metadata' } : {}) })
    }
    // History routes already name an immutable revision. Include the returned
    // document bytes because history's existing renderer can regenerate it.
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(html))
    const htmlIdentity = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('')
    const verify = async () => {
      if (build && (await currentBuild(path)).id !== build.id) throw new Error('The deck rebuilt during picture capture; waiting for its current build')
    }
    await verify()
    return { url, identity: JSON.stringify([path, build?.id ?? 'history', htmlIdentity]),
      sourceRevision: build?.revision || path.match(/shadow-([a-f0-9]+)/)?.[1] || '',
      ...readDeckDimensions(html), slides, verify }
  })()
  documents.set(cacheKey, pending)
  // This is only a bounded in-memory read cache, not retained build storage.
  while (documents.size > 16) documents.delete(documents.keys().next().value!)
  void pending.catch(() => { if (documents.get(cacheKey) === pending) documents.delete(cacheKey) })
  return pending
}

type Job = {
  key: string; deck: PictureDeck; slide: PictureSlide; pixels: number; ground: string | undefined; users: number
  settled: boolean
  promise: Promise<SlidePictureResult>; resolve: (r: SlidePictureResult) => void; reject: (e: unknown) => void
}
const pictures = new Map<string, SlidePictureResult>()
const waiting = new Map<string, Job>()
let active: { jobs: Job[]; controller: AbortController } | null = null
let scheduled = false

/** A previously captured picture can fill a newly opened viewer immediately.
 * It stays marked updating until that viewer resolves its current build/size. */
export function cachedSlidePicture(path: string, slideId: string): SlidePictureResult | null {
  return [...pictures.values()].reverse().find(picture => picture.documentPath === path && picture.slideId === slideId) || null
}

export function pictureKey(deck: PictureDeck, slide: PictureSlide, pixels: number, ground = viewerGround()): string {
  return JSON.stringify([deck.identity, slide.id, slide.indexh, slide.indexv, 'final', pixels, ground, WALK_VERSION])
}

/** One short-lived runner; only visible consumers enqueue work. */
function schedule() {
  if (scheduled || active) return
  scheduled = true
  queueMicrotask(() => { scheduled = false; void captureNext() })
}

async function captureNext() {
  if (active) return
  const first = [...waiting.values()].find(job => job.users > 0)
  if (!first) return
  const jobs = [...waiting.values()].filter(job => job.users > 0 && job.deck.identity === first.deck.identity && job.pixels === first.pixels && job.ground === first.ground).slice(0, 4)
  const controller = new AbortController()
  active = { jobs, controller }
  try {
    // The hidden Pictures clone needs scroll navigation, but not its visual progress bar.
    const captureUrl = new URL(first.deck.url, window.location.href)
    captureUrl.searchParams.set('scrollProgress', 'false')
    await collectDeckLinear(captureUrl.toString(), {
      signal: controller.signal, captureFinalFrame: true, includeDiagnostics: false,
      captureSlidePngs: { pixelWidth: first.pixels, sourceBoxes: true, ground: first.ground },
      captureSlideMap: jobs.map(job => ({ slideIndex: job.slide.index + 1, indexh: job.slide.indexh, indexv: job.slide.indexv, id: job.slide.id })),
      onFrame: async frame => {
        const job = jobs.find(job => job.slide.id === frame.slideId)
        if (!job || !frame.pngBase64 || !frame.clip) throw new Error(`No picture returned for ${job?.slide.title || frame.slideId}`)
        await job.deck.verify()
        // Verification can outlive the consumer or an aborted runner's ownership.
        if (controller.signal.aborted) throw new Error('Picture capture cancelled')
        if (job.users === 0 || waiting.get(job.key) !== job) {
          job.settled = true
          job.reject(new Error('Picture is no longer visible'))
          return
        }
        const picture: SlidePictureResult = { key: job.key, documentPath: job.deck.url.split('?')[0], slideId: job.slide.id, src: `data:image/png;base64,${frame.pngBase64}`,
          width: frame.clip.width, height: frame.clip.height, sourceRevision: job.deck.sourceRevision, sourceBoxes: frame.sourceBoxes || [] }
        pictures.set(job.key, picture)
        // Mounted components own their displayed image; dropping a cache entry
        // never deletes a displayed or retained server artifact.
        while (pictures.size > 64 || [...pictures.values()].reduce((bytes, item) => bytes + item.src.length * 2, 0) > 32 * 1024 * 1024) {
          pictures.delete(pictures.keys().next().value!)
        }
        job.settled = true
        job.resolve(picture)
      },
    })
    for (const job of jobs) {
      if (!job.settled) throw new Error(`No picture returned for ${job.slide.title}`)
    }
  } catch (error) {
    for (const job of jobs) {
      if (!job.settled) { job.settled = true; job.reject(error) }
    }
  } finally {
    for (const job of jobs) if (waiting.get(job.key) === job) waiting.delete(job.key)
    active = null
    schedule()
  }
}

export function requestSlidePicture(deck: PictureDeck, slideId: string, pixels: number) {
  const slide = deck.slides.find(slide => slide.id === slideId)
  if (!slide) throw new Error(`Slide ${slideId} is absent from this rendered deck`)
  const ground = viewerGround()
  const key = pictureKey(deck, slide, pixels, ground)
  const cached = pictures.get(key)
  if (cached) return { key, promise: Promise.resolve(cached), release() {} }
  let job = waiting.get(key)
  if (job && (job.settled || (active?.controller.signal.aborted && active.jobs.includes(job)))) job = undefined
  if (!job) {
    let resolve!: Job['resolve'], reject!: Job['reject']
    const promise = new Promise<SlidePictureResult>((yes, no) => { resolve = yes; reject = no })
    job = { key, deck, slide, pixels, ground, users: 0, settled: false, promise, resolve, reject }
    waiting.set(key, job)
  }
  job.users++
  const held = job
  schedule()
  let released = false
  return { key, promise: held.promise, release() {
    if (released) return
    released = true
    held.users--
    if (held.users === 0 && !active?.jobs.includes(held)) {
      if (waiting.get(key) === held) waiting.delete(key)
      held.settled = true
      held.reject(new Error('Picture is no longer visible'))
    }
    if (active?.jobs.every(job => job.users === 0)) active.controller.abort()
  } }
}
