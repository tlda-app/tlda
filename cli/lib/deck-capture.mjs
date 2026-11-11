#!/usr/bin/env node
/**
 * Headless capture driver for MCP deck reading — a DRIVER, not a walker.
 *
 * It loads the deck's app URL with ?linearize=1&captureHold=1, lets the
 * existing client walk (src/linearizeDeckExport.ts) visit only requested
 * slides and measure requested fragment states, and natively screenshots
 * each state as the walk holds for release. Native fragment stepping is
 * preserved between requested states; other slides are never visited.
 *
 * The walk stays the single state enumerator: this file contains no Reveal
 * calls, no fragment counting, and no measurement. It observes the walk's
 * window stash (`__tldaLinearizeFrames` / `__tldaLinearizeResult`), asserts
 * each reported slide box is fully inside the viewport before capturing
 * (a clipped state fails the run instead of shipping), grounds the clone
 * iframe element in the opaque canvas color the live deck sits on (the deck
 * document is transparent by bridge design; an ungroundable capture fails
 * instead of shipping session UI showing through), and merges per-slide
 * title/source-line metadata parsed from the SAME served deck bytes the
 * walk ran against — each returned state is pinned to the artifact walked.
 *
 * Lazy playwright import: requiring this module never loads a browser; only
 * a capture run does. No global Playwright overhead.
 *
 * Usage:
 *   node cli/lib/deck-capture.mjs --server <base> --project <name>
 *     --deck-file <file> [--deck-html <path>] --source-file <qmd> --deck-sha <hex>
 *     --bridge-sha <hex> --walk-version <n>
 *     --source-revision <rev> --build-id <id>
 *     --slides <1-3,5> [--fragments <1-2>] --out <dir> [--timeout-ms N]
 *     [--viewport-w N] [--viewport-h N] [--dsf N] [--overlay <path>]
 *
 * --deck-html is the deck document exactly as the caller resolved it, and
 * --deck-sha its hash. Without --deck-html (a reader from before the pin) the
 * served deck is fetched and must hash to --deck-sha. With it, the page's
 * requests for the deck document are answered
 * with those bytes, so a rebuild served while the capture runs cannot change
 * what the walk sees; the deck's figures and other files are still fetched
 * live. Revision labels ride into the manifest for humans; correctness rides
 * on the byte hash. --fragments narrows capture to 1-based frame
 * numbers within each requested slide; omitted captures every walked state
 * of the requested slides. A requested state the walk never reports fails
 * the run instead of shipping short. --overlay is a JSON file of marks drawn
 * on the deck's canvas, as SVG per slide; each is laid over its slide's
 * <section> in the deck frame, so the captured states show them. It changes
 * nothing about the deck bytes, which stay pinned.
 *
 * Exit 0 with out/result.json on success; exit 1 with out/result.json
 * { ok:false, error } on any failure. Never partial: a failed run's PNGs
 * are deleted so uncaptured states cannot masquerade as captured.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = join(HERE, '..', '..')

/**
 * Capture session theme: light, always. The bridged deck renders transparent
 * (the bridge kills quarto's sole light layer), so captures ground on the
 * session's canvas color, and dark-on-dark text (#131516 on #0f0f1a, ~1.1:1)
 * is unreadable; the light canvas reproduces Skip's live reads. A browser
 * colorScheme cannot pin this on its own: the app forces automated browsers
 * (navigator.webdriver — true in this runner's Playwright browser — or
 * ?pw=1) to a stored dark scheme before React mounts (src/main.tsx), and the
 * stored scheme, not prefers-color-scheme, decides the rendered canvas. The
 * runner therefore seeds the app's stored theme family and scheme light with
 * an init script before app initialization, and fails the run when the seed
 * did not take. CAPTURE_COLOR_SCHEME remains as the media fallback for any
 * path that resolves through 'system'. Grounding logic is unchanged: an
 * ungroundable capture still fails rather than guessing.
 */
export const CAPTURE_COLOR_SCHEME = 'light'


/** Translate a whole slide from clone CSS pixels into page CSS pixels. */
export function slideCaptureClip(box, origin, viewport, where) {
  const boxOk = box && [box.x, box.y, box.w, box.h, origin.x, origin.y, origin.contentW, origin.contentH, origin.scaleX, origin.scaleY].every(Number.isFinite)
    && origin.scaleX > 0 && origin.scaleY > 0
    && box.x >= 0 && box.y >= 0 && box.w > 0 && box.h > 0
    && box.x + box.w <= origin.contentW && box.y + box.h <= origin.contentH
  if (!boxOk) {
    const boxDescription = JSON.stringify(box ?? null)
    const viewportDescription = origin ? `${origin.contentW}×${origin.contentH}` : 'unknown'
    throw new Error(
      `${where}: slide box not fully inside the clone viewport; refusing a clipped capture ` +
      `(slide box ${boxDescription}; clone content viewport ${viewportDescription})`,
    )
  }
  const left = origin.x + box.x * origin.scaleX
  const top = origin.y + box.y * origin.scaleY
  const clip = {
    x: Math.floor(left),
    y: Math.floor(top),
    width: Math.ceil(left + box.w * origin.scaleX) - Math.floor(left),
    height: Math.ceil(top + box.h * origin.scaleY) - Math.floor(top),
  }
  if (clip.x < 0 || clip.y < 0 || clip.width <= 0 || clip.height <= 0
    || clip.x + clip.width > viewport.w || clip.y + clip.height > viewport.h) {
    throw new Error(`${where}: translated clip falls outside the page viewport; refusing a cropped capture`)
  }
  return clip
}

/**
 * Whether a request or response URL is the deck document. The app addresses
 * the clone's deck in either the raw or the segment-encoded spelling, with
 * query parameters of its own; both spellings name the same output file.
 */
export function isDeckDocument(url, deckPaths) {
  let pathname
  try {
    pathname = new URL(url).pathname
  } catch {
    return false
  }
  return deckPaths.some(p => pathname.endsWith(p))
}

/**
 * Answer every request the page makes for the deck document with the bytes
 * the caller resolved, whatever build the server holds by then.
 */
export async function servePinnedDeck(page, { deckPaths, html }) {
  await page.route(url => isDeckDocument(url.href, deckPaths), route => route.fulfill({
    status: 200,
    contentType: 'text/html; charset=utf-8',
    body: html,
  }))
}

/**
 * Lay the marks drawn on the deck's canvas over their slides, in every frame
 * that loads the deck document. Each overlay is SVG in the slide's authored
 * px, appended to the slide's <section> (found by id, else by its reveal
 * address once Reveal is ready), so it moves and is captured with the slide.
 */
export async function laySlideOverlays(page, { deckPaths, overlays, defs }) {
  await page.addInitScript(({ deckPaths, overlays, defs }) => {
    // The capture's clone iframe starts as about:blank, and its first
    // navigation to the deck keeps that window, so this script runs before the
    // deck is there: wait for the deck document rather than checking once.
    const apply = () => {
      if (!deckPaths.some(p => location.pathname.endsWith(p))) return
      for (const o of overlays) {
        let section = o.id ? document.getElementById(o.id) : null
        if (!section && window.Reveal?.isReady?.() && window.Reveal.getSlide) section = window.Reveal.getSlide(o.h, o.v)
        if (!section || section.querySelector(':scope > svg.tlda-annotation-overlay')) continue
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
        svg.setAttribute('class', 'tlda-annotation-overlay')
        svg.setAttribute('aria-hidden', 'true')
        svg.setAttribute('style', 'position:absolute;left:0;top:0;width:100%;height:100%;overflow:visible;pointer-events:none;z-index:2147483647')
        svg.innerHTML = defs + o.svg
        section.appendChild(svg)
      }
    }
    setInterval(apply, 100)
  }, { deckPaths, overlays, defs })
}

/**
 * What each laid-over mark on a slide touches, read in the deck frame where
 * the slide is laid out: its gesture, the words under it (for a horizontal
 * line, whether it underlines or strikes through them), and its box in the
 * slide's authored px.
 */
export async function readSlideMarks(page, { deckPaths, slideId }) {
  const frame = page.frames().find(f => isDeckDocument(f.url(), deckPaths))
  if (!frame) return []
  return frame.evaluate((slideId) => {
    const section = (slideId && document.getElementById(slideId)) || window.Reveal?.getCurrentSlide?.()
    if (!section) return []
    const marks = [...section.querySelectorAll(':scope > svg.tlda-annotation-overlay g.tlda-mark')]
    if (!marks.length) return []
    const words = []
    const walker = document.createTreeWalker(section, NodeFilter.SHOW_TEXT, {
      // KaTeX and MathJax keep a hidden MathML copy of each formula; read the
      // visible one only, or every symbol is read twice.
      acceptNode: n => (!n.nodeValue.trim() || n.parentElement?.closest('svg.tlda-annotation-overlay, script, style, .katex-mathml, mjx-assistive-mml, .MJX_Assistive_MathML'))
        ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    })
    const range = document.createRange()
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const re = /\S+/g
      let m
      while ((m = re.exec(n.nodeValue))) {
        range.setStart(n, m.index)
        range.setEnd(n, m.index + m[0].length)
        const r = range.getBoundingClientRect()
        if (r.width && r.height) words.push({ text: m[0], left: r.left, right: r.right, top: r.top, bottom: r.bottom })
      }
    }
    const sr = section.getBoundingClientRect()
    const scale = section.offsetWidth ? sr.width / section.offsetWidth : 1
    const figures = [...section.querySelectorAll('img, svg, canvas, video, iframe')]
      .filter(el => !el.closest('svg.tlda-annotation-overlay') && !(el.tagName.toLowerCase() === 'svg' && el.parentElement?.closest('svg')))
      .map(el => ({ el, r: el.getBoundingClientRect() }))
      .filter(f => f.r.width > 40 * scale && f.r.height > 40 * scale)
    return marks.map(g => {
      const box = g.getBoundingClientRect()
      const base = { id: g.dataset.mark, kind: g.dataset.kind, color: g.dataset.color, ...(g.dataset.written ? { written: g.dataset.written } : {}) }
      if (!box.width && !box.height) return { ...base, gesture: g.dataset.gesture, empty: true, words: '' }
      let gesture = g.dataset.gesture
      let hit
      if (gesture === 'horizontal line') {
        const y = (box.top + box.bottom) / 2
        const over = words.filter(w => w.right > box.left && w.left < box.right)
        const through = over.filter(w => y > w.top + (w.bottom - w.top) * 0.3 && y < w.bottom - (w.bottom - w.top) * 0.2)
        const under = over.filter(w => y >= w.bottom - (w.bottom - w.top) * 0.2 && y < w.bottom + 30 * scale)
        if (through.length && through.length >= under.length) { hit = through; gesture = 'strikes through' }
        else if (under.length) { hit = under; gesture = 'underlines' }
        else hit = []
      } else {
        const pad = 6 * scale
        hit = words.filter(w => w.right > box.left - pad && w.left < box.right + pad && w.bottom > box.top - pad && w.top < box.bottom + pad)
      }
      const onFigures = figures
        .map((f, i) => ({ i, f }))
        .filter(({ f }) => f.r.right > box.left && f.r.left < box.right && f.r.bottom > box.top && f.r.top < box.bottom)
        .map(({ i, f }) => `figure ${i + 1} of ${figures.length}${f.el.getAttribute('alt') ? ` (${f.el.getAttribute('alt').slice(0, 60)})` : ''}`)
      return {
        ...base,
        gesture,
        words: hit.map(w => w.text).join(' ').slice(0, 160),
        ...(onFigures.length ? { figures: onFigures } : {}),
        box: {
          x: Math.round((box.left - sr.left) / scale), y: Math.round((box.top - sr.top) / scale),
          w: Math.round(box.width / scale), h: Math.round(box.height / scale),
        },
      }
    })
  }, slideId)
}

/**
 * How many capture browsers may run on this box at once. Every agent's
 * reader spawns this runner, so the limit lives here, box-wide. Measured on
 * the Mini, 2026-11-10 22:29: four runners at once put the load average at
 * 43 on 10 cores, and their clones missed the walk's 10 s fragment answers
 * (slide 19 of nsw-identification-nov03, "timed out waiting for
 * tlda-fragment-state"). Two run; the rest wait in arrival order.
 */
export const CAPTURE_SLOTS = Math.max(1, Number(process.env.TLDA_CAPTURE_SLOTS) || 2)

/**
 * Inside the capture artifacts root, which every agent's fence lets it write
 * (agent-launch/fence.mjs grants <config>/deck-capture-artifacts/**). The
 * first home, ~/.config/tlda/deck-capture-slots, was outside it, so a fenced
 * agent's view failed with EPERM on mkdir (2026-11-10, nsw-calc-argon and
 * nsw-geometry-astra). Resolved the way the fence and the reader resolve the
 * config directory, so all three name the same place.
 */
export function captureSlotDir(env = process.env) {
  const configDir = resolve(process.cwd(), env.TLDA_CONFIG_DIR || join(homedir(), '.config', 'tlda'))
  return join(configDir, 'deck-capture-artifacts', 'slots')
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}

/**
 * Wait for a box-wide capture slot. A ticket in the queue directory holds
 * this run's place (arrival time, pid); the first `slots` live tickets may
 * take a slot lock. `onQueue(position)` hears each change of place, 1 being
 * next. Resolves to { release, waitedMs }.
 */
export async function waitForCaptureSlot({ dir = captureSlotDir(), slots = CAPTURE_SLOTS, onQueue = () => {}, pollMs = 1000 } = {}) {
  const { default: lockfile } = await import('proper-lockfile')
  const queue = join(dir, 'queue')
  mkdirSync(queue, { recursive: true })
  const startedAt = Date.now()
  const ticket = `${String(startedAt).padStart(15, '0')}-${process.pid}`
  writeFileSync(join(queue, ticket), '')
  let lastPosition = null
  try {
    for (;;) {
      const live = readdirSync(queue).sort().filter(name => {
        if (pidAlive(Number(name.split('-')[1]))) return true
        rmSync(join(queue, name), { force: true })
        return false
      })
      const rank = live.indexOf(ticket)
      if (rank >= 0 && rank < slots) {
        for (let i = 0; i < slots; i++) {
          const slot = join(dir, `slot-${i}`)
          if (!existsSync(slot)) writeFileSync(slot, '')
          try {
            const release = await lockfile.lock(slot, { stale: 30000, update: 10000, realpath: false })
            rmSync(join(queue, ticket), { force: true })
            return { release, waitedMs: Date.now() - startedAt }
          } catch {
            // Held by a running capture; try the next slot.
          }
        }
      }
      const position = Math.max(1, rank - slots + 2)
      if (position !== lastPosition) {
        lastPosition = position
        onQueue(position)
      }
      await new Promise(resolve => setTimeout(resolve, pollMs))
    }
  } catch (e) {
    rmSync(join(queue, ticket), { force: true })
    throw e
  }
}

function arg(name, def = null) {
  const i = process.argv.indexOf(`--${name}`)
  if (i < 0) return def
  return process.argv[i + 1] ?? def
}

function fail(outDir, error) {
  // No result file without an --out dir: arg errors must not pollute CWD.
  if (outDir) {
    mkdirSync(outDir, { recursive: true })
    writeFileSync(join(outDir, 'result.json'), JSON.stringify({ ok: false, error }, null, 2))
  }
  process.stderr.write(`[deck-capture] failed: ${error}\n`)
  process.exit(1)
}

/** Slide ranges are spelled one way: the shared parser in mcp-server/lib. */

async function main() {
  const server = arg('server')
  const project = arg('project')
  const deckFile = arg('deck-file')
  const deckHtmlPath = arg('deck-html')
  const sourceFile = arg('source-file') || '(raw html deck: no qmd source)'
  const deckSha = arg('deck-sha')
  const bridgeSha = arg('bridge-sha')
  const sourceRevision = arg('source-revision') || 'unknown'
  const buildId = arg('build-id') || 'unknown'
  const walkVersion = Number(arg('walk-version'))
  const slidesSpec = arg('slides')
  const fragmentsSpec = arg('fragments')
  const outDir = arg('out')
  const timeoutMs = Number(arg('timeout-ms', '600000'))
  // Capture geometry, from the MCP side's named resolution (default full =
  // 1400x6200@1x, the geometry every capture before the parameter used).
  // Defaults keep old invocations working; validation fails the run rather
  // than capturing at a geometry the manifest then mislabels.
  const viewportW = Number(arg('viewport-w', '1400'))
  const viewportH = Number(arg('viewport-h', '6200'))
  const dsf = Number(arg('dsf', '1'))
  const overlayPath = arg('overlay')
  for (const [k, v] of Object.entries({ server, project, deckFile, deckSha, bridgeSha, slides: slidesSpec, out: outDir })) {
    if (!v) fail(outDir, `missing --${k.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)}`)
  }
  if (!Number.isInteger(walkVersion)) fail(outDir, 'bad --walk-version')
  if (!Number.isInteger(viewportW) || viewportW <= 0) fail(outDir, 'bad --viewport-w')
  if (!Number.isInteger(viewportH) || viewportH <= 0) fail(outDir, 'bad --viewport-h')
  if (!Number.isInteger(dsf) || dsf <= 0) fail(outDir, 'bad --dsf')
  const { parseSlideRange } = await import(join(PROJECT_ROOT, 'mcp-server', 'lib', 'deck-capture.mjs'))
  let wanted
  let wantedFrames = null
  try {
    wanted = parseSlideRange(slidesSpec)
    if (!wanted.length) throw new Error('--slides selects no slides')
    if (fragmentsSpec != null) {
      wantedFrames = parseSlideRange(fragmentsSpec, 'fragment')
      if (!wantedFrames.length) throw new Error('--fragments selects no states')
    }
  } catch (e) {
    fail(outDir, e.message)
  }
  mkdirSync(outDir, { recursive: true })

  // Auth: the app's supported browser pattern — ?token= on the page URL,
  // which the viewer picks up and attaches to same-origin requests only
  // (src/authToken.ts) and propagates to deck iframes (HtmlPageShape).
  // Never setExtraHTTPHeaders: a page-level Bearer [REDACTED] would ride along
  // on every subrequest including third-party origins.
  const { getRwToken } = await import(join(PROJECT_ROOT, 'shared', 'config.mjs'))
  const token = getRwToken()

  // Pin metadata and the walk to the bytes the caller resolved. Fetching
  // the deck again here would read whatever build is served by now: with
  // several authors saving, every save rebuilds and that fetch drifted.
  // A reader started before the pin was deployed still spawns this runner
  // from the deployed release and passes no --deck-html; for it, fetch the
  // served deck and fail on drift, as that reader expects.
  const { sha256Hex, artifactIdFor, deckDocPath, deckDocUrl, pickOpaqueGround, renderedFrameText } = await import(join(PROJECT_ROOT, 'mcp-server', 'lib', 'deck-capture.mjs'))
  let deckHtml
  if (deckHtmlPath) {
    try {
      deckHtml = readFileSync(deckHtmlPath, 'utf8')
    } catch (e) {
      fail(outDir, `cannot read the resolved deck bytes at ${deckHtmlPath}: ${e.message}`)
    }
    if (sha256Hex(deckHtml) !== deckSha) {
      fail(outDir, `the deck bytes at ${deckHtmlPath} hash to ${sha256Hex(deckHtml)}, not the resolved --deck-sha ${deckSha}`)
    }
  } else {
    try {
      const res = await fetch(deckDocUrl(server, project, deckFile), { headers: token ? { Authorization: `Bearer ${token}` } : {} })
      if (!res.ok) fail(outDir, `deck fetch ${res.status} for ${deckFile}`)
      deckHtml = await res.text()
    } catch (e) {
      fail(outDir, `deck fetch failed: ${e.message}`)
    }
    if (sha256Hex(deckHtml) !== deckSha) {
      fail(outDir, 'served deck changed between resolve and capture (byte drift); this reader predates the deck pin, so restart the session to load the reader that pins the resolved build, then retry the view')
    }
  }
  const { parseRevealSlides } = await import(join(PROJECT_ROOT, 'server', 'lib', 'slides-parser.mjs'))
  const parsed = parseRevealSlides(deckHtml)
  if (!parsed.slides.length) fail(outDir, 'served deck HTML has no slides')
  const metaByIndex = new Map(parsed.slides.map(s => [s.index + 1, s]))
  const captureSlideMap = wanted.map(slideIndex => {
    const slide = metaByIndex.get(slideIndex)
    if (!slide) fail(outDir, `requested slide ${slideIndex} is absent from served deck HTML`)
    return { slideIndex, indexh: slide.indexh, indexv: slide.indexv, id: slide.id }
  })

  // One of the box's capture slots, before any browser starts. The queue
  // position goes to stderr, where the reader passes it to the caller.
  const slot = await waitForCaptureSlot({
    onQueue: position => process.stderr.write(`[deck-capture] queued: position ${position} for one of ${CAPTURE_SLOTS} capture slots on this box\n`),
  })
  if (slot.waitedMs > 1000) process.stderr.write(`[deck-capture] slot taken after ${Math.round(slot.waitedMs / 1000)} s in the queue\n`)

  // Lazy browser: nothing above this line touches playwright.
  const { chromium } = await import('playwright')
  const VIEWPORT = { w: viewportW, h: viewportH }
  const browser = await chromium.launch({ headless: true })
  const release = async (code) => {
    try {
      await browser.close()
    } catch {
      // Best-effort teardown on the way out; the exit code carries the outcome.
    }
    try {
      await slot.release()
    } catch {
      // A lock already gone (stale-reclaimed) frees nothing more.
    }
    process.exit(code)
  }
  const deadline = Date.now() + timeoutMs
  const states = []
  let progress = null
  let timings = []
  try {
    const page = await browser.newPage({ viewport: { width: VIEWPORT.w, height: VIEWPORT.h }, deviceScaleFactor: dsf, colorScheme: CAPTURE_COLOR_SCHEME })
    // Seed the app's stored theme light before any app script runs. The app
    // forces automated browsers to a stored dark scheme at module time
    // (src/main.tsx), and its theme migration gates on the family key — a
    // non-null family plus scheme light is what actually pins the capture
    // theme; the read-back after navigation fails the run when the seed did
    // not take. No catch: a storage write that cannot happen is a capture
    // that must not proceed.
    await page.addInitScript(() => {
      localStorage.setItem('tlda-theme-family', '')
      localStorage.setItem('tlda-color-scheme', 'light')
    })
    const appUrl = `${server.replace(/\/$/, '')}/?project=${encodeURIComponent(project)}&linearize=1&captureHold=1&captureSlides=${wanted.join(',')}&captureSlideMap=${encodeURIComponent(JSON.stringify(captureSlideMap))}${wantedFrames ? `&captureFrames=${wantedFrames.join(',')}` : ''}${token ? `&token=${encodeURIComponent(token)}` : ''}`
    // Pin pixels to the bytes that rendered them: record every response the
    // page loads. The deck HTML responses are answered from the resolved
    // bytes, and the check after the walk confirms every one was; all other
    // subresource bodies fold into the asset digest, which is observed-only — reported in the
    // manifest, never matched for reuse. Deck-document body reads are
    // tracked so the pin check below awaits the actual bytes that produced
    // the walk; asset reads stay fire-and-forget.
    // The clone iframe's request is addressed by the app, in either the raw
    // or the segment-encoded spelling; a deck-document response in either
    // spelling pins (both name the same output-relative file).
    const deckPaths = [`/docs/${project}/${deckFile}`, deckDocPath(project, deckFile)]
    if (deckHtmlPath) await servePinnedDeck(page, { deckPaths, html: deckHtml })
    if (overlayPath) {
      let overlay
      try {
        overlay = JSON.parse(readFileSync(overlayPath, 'utf8'))
      } catch (e) {
        throw new Error(`cannot read the annotation overlay at ${overlayPath}: ${e.message}`)
      }
      await laySlideOverlays(page, { deckPaths, overlays: overlay.slides || [], defs: overlay.defs || '' })
    }
    const deckHtmlBodies = []
    const deckBodyJobs = new Set()
    const assetHashes = []
    let assetBytesTotal = 0
    page.on('response', (resp) => {
      let url
      try {
        url = new URL(resp.url())
      } catch {
        return
      }
      if (url.pathname.startsWith('/api/')) return
      if (url.pathname === '/' || url.pathname === '/index.html') return
      const isDeckDoc = isDeckDocument(url.href, deckPaths)
      const job = (async () => {
        try {
          const body = Buffer.from(await resp.body())
          if (isDeckDoc) {
            deckHtmlBodies.push(sha256Hex(body))
            return
          }
          assetHashes.push(`${url.pathname}|${sha256Hex(body)}`)
          assetBytesTotal += body.length
        } catch {
          // Unreadable bodies stay out of the digests; the deck HTML leg
          // below fails closed when its bytes are missing.
        }
      })()
      if (isDeckDoc) {
        deckBodyJobs.add(job)
        job.finally(() => deckBodyJobs.delete(job))
      } else {
        void job
      }
    })
    await page.goto(appUrl, { waitUntil: 'domcontentloaded', timeout: Math.min(60000, timeoutMs) })
    // The seed runs before any app script, so the stored preference is
    // settled by domcontentloaded: read it back and fail the run when it did
    // not take. The values are not repaired here — an unseeded session would
    // ground on the app's forced dark canvas, so the capture refuses instead.
    const storedTheme = await page.evaluate(() => ({
      family: localStorage.getItem('tlda-theme-family'),
      scheme: localStorage.getItem('tlda-color-scheme'),
    }))
    if (storedTheme.family !== '' || storedTheme.scheme !== 'light') {
      throw new Error(`capture theme preference not established (family ${JSON.stringify(storedTheme.family)}, scheme ${JSON.stringify(storedTheme.scheme)}); refusing to capture without the pinned light theme`)
    }
    // The walk's clone is opacity:0 (reader-invisible). Headless has no
    // reader: force it opaque and topmost via top-page CSS (same-origin to
    // this page), with border/padding/margin zeroed so the content origin
    // the clip math measures has nothing to hide behind. Injected after
    // navigation (a tag cannot survive goto) but the rule matches present
    // AND future iframes, and the walk takes seconds to reach its first
    // frame — no race. The walk's own behavior is unchanged; it still
    // cannot see us. (Width/height styles are content-box, so zeroing the
    // border does not change the clone viewport the bridge lays out.)
    // Reduce painted pixels, keeping the walk's authored layout and viewport.
    // Narrowing only the page leaves the 1290px clone outside a half capture.
    const captureScale = Math.min(1, VIEWPORT.w / 1400)
    await page.addStyleTag({ content: `iframe[src*="linearize-"]{opacity:1 !important;z-index:2147483647 !important;border:0 !important;padding:0 !important;margin:0 !important;transform-origin:0 0 !important;transform:scale(${captureScale}) !important}` })

    const seen = new Set()
    const sampled = new Set()
    const wantedSet = new Set(wanted)
    const wantedFrameSet = wantedFrames ? new Set(wantedFrames) : null
    const walkedTotals = new Map()
    let walkSummary = null
    while (Date.now() < deadline) {
      const snapshot = await page.evaluate(({ sampledKeys }) => ({
        frames: Array.isArray(window.__tldaLinearizeFrames)
          ? window.__tldaLinearizeFrames.filter(entry => !sampledKeys.includes(entry.key)) : [],
        outcome: window.__tldaLinearizeResult || null,
        progress: window.__tldaLinearizeProgress || null,
        timings: window.__tldaLinearizeTimings || [],
      }), { sampledKeys: [...sampled] })
      progress = snapshot.progress
      timings = snapshot.timings
      for (const entry of snapshot.frames) {
        // A settled sample arrives after its screenshot's release. Retain it
        // immediately, so a later stalled slide does not erase measured text.
        const captured = states.find(state => state.key === entry.key)
        if (captured && entry.sample) {
          captured.text = renderedFrameText(entry.sample.blocks)
          captured.blockCount = entry.sample.blocks.length
          captured.figureCount = entry.sample.figureCount
          sampled.add(entry.key)
        }
        if (seen.has(entry.key)) continue
        seen.add(entry.key)
        if (Number(entry.walkVersion) !== walkVersion) {
          throw new Error(`walk version drift: served walk reports ${entry.walkVersion}, expected ${walkVersion}`)
        }
        // Walked totals for every requested slide, captured or not, so a
        // requested frame the walk never reported names the walked total.
        if (wantedSet.has(entry.slideIndex) && !walkedTotals.has(entry.slideIndex)) {
          walkedTotals.set(entry.slideIndex, entry.totalFrames)
        }
        if (wantedSet.has(entry.slideIndex) && (!wantedFrameSet || wantedFrameSet.has(entry.frame))) {
          const box = entry.slideBox
          // The walk reports the slide box in CLONE-viewport coordinates
          // (getBoundingClientRect inside the iframe). A page screenshot
          // clips in PAGE-viewport coordinates, so measure the clone
          // iframe's actual content origin and translate — never assume
          // (0,0), and never trust a contained rectangle without it.
          const origin = await page.evaluate(() => {
            const frame = [...document.querySelectorAll('iframe')].find(f => (f.getAttribute('src') || '').includes('linearize-'))
            if (!frame) return { error: 'linearize clone iframe not found' }
            const rect = frame.getBoundingClientRect()
            const style = getComputedStyle(frame)
            const num = (v) => {
              const n = parseFloat(v)
              return Number.isFinite(n) ? n : 0
            }
            const bl = num(style.borderLeftWidth)
            const bt = num(style.borderTopWidth)
            const br = num(style.borderRightWidth)
            const bb = num(style.borderBottomWidth)
            const pl = num(style.paddingLeft)
            const pt = num(style.paddingTop)
            const pr = num(style.paddingRight)
            const pb = num(style.paddingBottom)
            const scaleX = rect.width / frame.offsetWidth
            const scaleY = rect.height / frame.offsetHeight
            // Ground candidates, front to back: the opaque color the live
            // deck sits on. The deck document is transparent by bridge
            // design, so without grounding the session UI beneath would
            // show through the capture.
            const groundCandidates = ['.tl-background', '.tl-container'].map((sel) => {
              const el = document.querySelector(sel)
              return el ? getComputedStyle(el).backgroundColor : null
            })
            groundCandidates.push(
              getComputedStyle(document.body).backgroundColor,
              getComputedStyle(document.documentElement).backgroundColor,
            )
            return {
              x: rect.left + (bl + pl) * scaleX,
              y: rect.top + (bt + pt) * scaleY,
              contentW: frame.offsetWidth - bl - br - pl - pr,
              contentH: frame.offsetHeight - bt - bb - pt - pb,
              scaleX,
              scaleY,
              groundCandidates,
            }
          })
          const where = `slide ${entry.slideIndex} frame ${entry.frame}`
          if (origin.error) throw new Error(`${where}: ${origin.error}; refusing an unplaced capture`)
          const ground = pickOpaqueGround(origin.groundCandidates)
          if (!ground) throw new Error(`${where}: no opaque ground behind the clone; refusing a transparent capture`)
          // Round outward so fractional rect edges never shave a pixel, then
          // require the translated clip inside the page viewport.
          const clip = slideCaptureClip(box, origin, VIEWPORT, where)
          // Overlay check: the clip center must hit the clone iframe, not
          // app chrome above it. The clone carries pointer-events:none by
          // construction (elementFromPoint would skip it), so lift that for
          // the probe and restore it — rendering is unaffected either way.
          // The probe also grounds the iframe element: the deck document is
          // transparent by bridge design, so the element's own background
          // supplies the opaque ground the live deck's canvas gives it.
          const topmost = await page.evaluate(({ x, y, ground: groundColor }) => {
            const frame = [...document.querySelectorAll('iframe')].find(f => (f.getAttribute('src') || '').includes('linearize-'))
            if (!frame) return 'clone iframe gone'
            frame.style.backgroundColor = groundColor
            const prev = frame.style.pointerEvents
            frame.style.pointerEvents = 'auto'
            const el = document.elementFromPoint(x, y)
            frame.style.pointerEvents = prev
            if (!el) return 'none'
            if (el === frame) return 'clone'
            const cls = typeof el.className === 'string' ? el.className : ''
            return `${el.tagName || '?'}${el.id ? `#${el.id}` : ''} ${cls}`.trim().slice(0, 120)
          }, { x: clip.x + clip.width / 2, y: clip.y + clip.height / 2, ground })
          if (topmost !== 'clone') throw new Error(`${where}: clip center is covered by ${topmost}; refusing an occluded capture`)
          const marks = overlayPath ? await readSlideMarks(page, { deckPaths, slideId: entry.slideId }) : null
          const pngName = `slide-${entry.slideIndex}-frame-${entry.frame}.png`
          await page.screenshot({ path: join(outDir, pngName), clip })
          const meta = metaByIndex.get(entry.slideIndex)
          if (!meta) throw new Error(`walked slide ${entry.slideIndex} is absent from served deck HTML; refusing to ship unpinned states`)
          states.push({
            key: entry.key,
            slideIndex: entry.slideIndex,
            indexh: entry.indexh,
            indexv: entry.indexv,
            slideId: entry.slideId,
            frame: entry.frame,
            totalFrames: entry.totalFrames,
            title: meta.title,
            sourceFile,
            sourceLine: meta.sourceLine,
            sourceLineIsHeading: meta.sourceLineIsHeading,
            png: pngName,
            box,
            clip,
            clone: {
              x: origin.x, y: origin.y,
              contentW: origin.contentW, contentH: origin.contentH,
              scaleX: origin.scaleX, scaleY: origin.scaleY,
            },
            ground,
            ...(marks ? { marks } : {}),
          })
        } else {
          sampled.add(entry.key)
        }
        await page.evaluate((key) => { window.__tldaLinearizeRelease = key }, entry.key)
      }
      const outcome = snapshot.outcome
      if (outcome && outcome.state === 'done') {
        walkSummary = { slideCount: outcome.slideCount, frameCount: outcome.frameCount, finishedAt: outcome.finishedAt }
        // Merge measured text from the walk's structured frames (same run,
        // same order — keyed by slide+frame, never mixed across runs).
        const textByKey = new Map()
        for (const f of outcome.frames || []) textByKey.set(`${f.slideIndex}:${f.frame}`, f)
        for (const st of states) {
          const f = textByKey.get(`${st.slideIndex}:${st.frame}`)
          if (!f) throw new Error(`captured slide ${st.slideIndex} frame ${st.frame} has no settled rendered text`)
          st.text = renderedFrameText(f.blocks)
          st.blockCount = f.blocks.length
          st.figureCount = f.figures.length
        }
        break
      }
      if (outcome && outcome.state === 'error') throw new Error(`walk failed: ${outcome.error}`)
      await page.waitForTimeout(250)
    }
    if (!walkSummary) throw new Error(`capture timed out waiting for the walk; last stage ${JSON.stringify(progress)}`)

    // Pin check: every deck HTML response the page actually rendered must
    // equal the resolved bytes. None observed, or any other bytes, fails
    // the run — pixels are never labeled with metadata from other bytes.
    // The walk finishing proves the clone document loaded, but its body()
    // read may still be in flight, so settle the TRACKED deck reads before
    // judging: any other deck response satisfying nonempty while the read
    // that produced the walk is pending would be a false pin.
    const settleUntil = Date.now() + 15000
    while (deckBodyJobs.size > 0 && Date.now() < settleUntil) {
      await page.waitForTimeout(100)
    }
    await Promise.allSettled([...deckBodyJobs])
    if (!deckHtmlBodies.length) throw new Error('no deck HTML response observed in the page; cannot pin pixels to bytes')
    if (deckHtmlBodies.some(h => h !== deckSha)) {
      throw new Error(`a deck document the page loaded was not the resolved bytes (resolved ${deckSha}; loaded ${[...new Set(deckHtmlBodies)].join(', ')})`)
    }
    assetHashes.sort()

    // Every requested (slide, frame) must have produced a captured state.
    // A requested frame the walk never reported fails the run instead of
    // shipping short: the caller re-reads the overview and re-requests.
    for (const n of wanted) {
      const walked = states.filter(s => s.slideIndex === n)
      if (wantedFrameSet) {
        const walkedFrames = new Set(walked.map(s => s.frame))
        const missing = [...wantedFrameSet].filter(f => !walkedFrames.has(f))
        if (missing.length) {
          const total = walkedTotals.get(n)
          const totalNote = total != null ? ` (walked ${total} frame(s))` : ' (slide never walked)'
          throw new Error(`requested slide ${n} frames ${missing.join(', ')} never appeared in the walk${totalNote}; refusing a short capture`)
        }
      } else if (!walked.length) {
        throw new Error(`requested slide ${n} produced no captured states`)
      }
    }
    const result = {
      ok: true,
      identity: {
        project, deckFile, sourceFile, sourceRevision, buildId,
        deckBytes: deckSha, bridgeSha, walkVersion,
        // Self-hash: the recorded runner leg always describes the code that
        // produced these pixels, so any runner change misses prior captures.
        runnerSha: sha256Hex(readFileSync(fileURLToPath(import.meta.url), 'utf8')),
        capture: { viewportW: VIEWPORT.w, viewportH: VIEWPORT.h, dsf },
      },
      assetBytes: {
        digest: sha256Hex(assetHashes.join('\n')),
        responses: assetHashes.length,
        bytes: assetBytesTotal,
        scope: 'observed-subresources',
        note: 'subresource responses observed during capture only; unreadable or still-pending bodies excluded; reported, never matched for reuse',
      },
      walkSummary,
      timings,
      states,
    }
    result.artifactId = artifactIdFor(result.identity)
    writeFileSync(join(outDir, 'result.json'), JSON.stringify(result, null, 2))
    await release(0)
  } catch (e) {
    // Never partial: delete any PNGs so a failed run cannot be served.
    for (const f of ['result.json']) {
      try {
        rmSync(join(outDir, f), { force: true })
      } catch {
        // Cleanup best-effort: the failure result below is what matters.
      }
    }
    try {
      for (const f of readdirSync(outDir)) if (f.endsWith('.png')) rmSync(join(outDir, f), { force: true })
    } catch {
      // Cleanup best-effort: the failure result below is what matters.
    }
    writeFileSync(join(outDir, 'result.json'), JSON.stringify({ ok: false, error: e.message || String(e),
      diagnostics: { progress, timings, renderedText: states.filter(state => typeof state.text === 'string')
        .map(({ slideIndex, frame, text }) => ({ slideIndex, frame, text })) },
    }, null, 2))
    process.stderr.write(`[deck-capture] failed: ${e.message || e}\n`)
    await release(1)
  }
}

let invoked = false
try {
  // Node resolves this module's symlink; resolve argv the same way for direct launches.
  invoked = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
} catch {
  // An import may have no filesystem entry point (for example, node --eval).
}
if (invoked) {
  // An error that escapes main (a browser that will not launch) must still end on
  // the `failed:` line the caller reads, not a bare crash trace.
  main().catch(e => {
    process.stderr.write(`[deck-capture] failed: ${e?.message || e}\n`)
    process.exit(1)
  })
}
