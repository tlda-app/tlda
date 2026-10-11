#!/usr/bin/env node
/**
 * Headless capture driver for the chapter case of `view` — a DRIVER, not a
 * walker. It loads the SERVED chapter page (the same bytes another reader
 * fetches), asks the page's own injected bridge for its measured rendered
 * blocks, resolves the requested selection to document anchors with the ONE
 * shared anchor rule (mcp-server/lib/document-view.mjs — the MCP side runs the
 * same function on the same measured headings), and screenshots the selected
 * section's full DOM extent with a Range: figures, captions and layout are
 * inside the clip because the clip is the section, not the union of its text
 * blocks.
 *
 * Text and pixels come from one settled page state: the measurement and the
 * region rectangle are read from the same load, before any scroll, and the
 * served document's bytes are pinned by hash both at prefetch and at the
 * response that actually rendered (drift fails the run rather than labelling
 * new pixels with old identity).
 *
 * The deck walk stays untouched: this driver never walks slides, never calls
 * Reveal, and passes the deck's default candidate selector never — its
 * chapter candidate set is a request-level parameter the bridge grows, not a
 * change to any deck path.
 *
 * Lazy playwright import: requiring this module never loads a browser.
 *
 * Usage:
 *   node cli/lib/document-view-capture.mjs --server <base> --project <name>
 *     --page-file <html> [--source-file <qmd>] --page-sha <hex>
 *     --source-revision <rev> --build-id <id>
 *     (--lines <a[-b]> | --heading <text>) --out <dir>
 *     [--timeout-ms N] [--viewport-w N] [--viewport-h N] [--dsf N]
 *
 * Exit 0 with out/result.json + out/capture.png on success; exit 1 with
 * out/result.json { ok:false, error } on any failure. Never partial: a failed
 * run's PNG is deleted so a failed capture cannot be served.
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = join(HERE, '..', '..')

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
  process.stderr.write(`[document-view-capture] failed: ${error}\n`)
  process.exit(1)
}

async function main() {
  const server = arg('server')
  const project = arg('project')
  const pageFile = arg('page-file')
  const sourceFile = arg('source-file') || null
  const pageSha = arg('page-sha')
  const sourceRevision = arg('source-revision') || 'unknown'
  const buildId = arg('build-id') || 'unknown'
  const linesSpec = arg('lines')
  const headingSpec = arg('heading')
  const outDir = arg('out')
  const timeoutMs = Number(arg('timeout-ms', '600000'))
  const viewportW = Number(arg('viewport-w', '1400'))
  const viewportH = Number(arg('viewport-h', '6200'))
  const dsf = Number(arg('dsf', '1'))
  for (const [k, v] of Object.entries({ server, project, pageFile, pageSha, out: outDir })) {
    if (!v) fail(outDir, `missing --${k.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)}`)
  }
  const hasLines = linesSpec != null
  const hasHeading = headingSpec != null
  if (hasLines === hasHeading) fail(outDir, 'pass exactly one of --lines or --heading')
  if (!Number.isInteger(viewportW) || viewportW <= 0) fail(outDir, 'bad --viewport-w')
  if (!Number.isInteger(viewportH) || viewportH <= 0) fail(outDir, 'bad --viewport-h')
  if (!Number.isInteger(dsf) || dsf <= 0) fail(outDir, 'bad --dsf')

  const {
    CHAPTER_CANDIDATES, normalizeViewSelection, resolveViewAnchors, extractMeasurementBridge,
  } = await import(join(PROJECT_ROOT, 'mcp-server', 'lib', 'document-view.mjs'))
  const { sha256Hex, deckDocUrl } = await import(join(PROJECT_ROOT, 'mcp-server', 'lib', 'deck-capture.mjs'))

  const normalized = normalizeViewSelection(hasLines ? { lines: linesSpec } : { heading: headingSpec })
  if (normalized.error) fail(outDir, normalized.error)
  const selectionSpec = normalized.selection

  // Auth: the viewer's own pattern — ?token= on the page URL (the app picks
  // it up and attaches it to same-origin requests) plus the browser cookie
  // /auth/login would set, so the page's same-origin subresources resolve
  // without a page-level Authorization header (which would ride along on
  // every subrequest including third-party origins).
  const { getRwToken } = await import(join(PROJECT_ROOT, 'shared', 'config.mjs'))
  const token = getRwToken()
  const headers = token ? { Authorization: `Bearer ${token}` } : {}

  const pageUrl = deckDocUrl(server, project, pageFile)
  let pageHtml
  try {
    const res = await fetch(pageUrl, { headers })
    if (!res.ok) fail(outDir, `page fetch ${res.status} for ${pageFile}`)
    pageHtml = await res.text()
  } catch (e) {
    fail(outDir, `page fetch failed: ${e.message}`)
  }
  if (sha256Hex(pageHtml) !== pageSha) {
    fail(outDir, 'served page changed between resolve and capture (byte drift); retry view')
  }
  const bridge = extractMeasurementBridge(pageHtml)
  if (!bridge) {
    fail(outDir, `served page "${pageFile}" carries no measurement bridge; it cannot be viewed (published static pages serve raw build output)`)
  }
  const bridgeSha = sha256Hex(bridge)

  mkdirSync(outDir, { recursive: true })
  const { chromium } = await import('playwright')
  const browser = await chromium.launch({ headless: true })
  const release = async (code) => {
    try {
      await browser.close()
    } catch {
      // Best-effort teardown; the exit code carries the outcome.
    }
    process.exit(code)
  }
  try {
    const context = await browser.newContext({ viewport: { width: viewportW, height: viewportH }, deviceScaleFactor: dsf })
    if (token) {
      // Cookie scope: the server host only. No third-party origin can read it
      // and no header rides along on subrequests.
      const u = new URL(server)
      await context.addCookies([{ name: 'tlda_token', value: token, domain: u.hostname, path: '/' }])
    }
    const page = await context.newPage()
    // Pin pixels to the bytes that rendered them: the document response the
    // page actually loaded must equal the pinned prefetch hash.
    const documentBodies = []
    const documentJobs = new Set()
    page.on('response', (resp) => {
      let url
      try {
        url = new URL(resp.url())
      } catch {
        return
      }
      const raw = `${url.pathname}${url.search}`
      if (!raw.startsWith(new URL(pageUrl).pathname)) return
      const job = (async () => {
        try {
          documentBodies.push(sha256Hex(Buffer.from(await resp.body())))
        } catch {
          // Unreadable body stays out of the pin; the check below fails
          // closed when no document body was observed.
        }
      })()
      documentJobs.add(job)
      job.finally(() => documentJobs.delete(job))
    })
    const gotoUrl = token ? `${pageUrl}${pageUrl.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}` : pageUrl
    await page.goto(gotoUrl, { waitUntil: 'load', timeout: Math.min(60000, timeoutMs) })
    // The bridge waits document.fonts.ready + two rAFs before answering; this
    // settle covers late layout (web fonts swapping, lazily sized images).
    await page.waitForTimeout(1200)
    await page.evaluate(() => window.scrollTo(0, 0))
    // Show the page's own figure images. The html bridge hides figure <img>s
    // on purpose: in the app the tldraw canvas paints an overlay in their
    // place, so the iframe's copy would double-paint. Standalone there is no
    // overlay, and a capture would ship blank bands where the figures are
    // (measured: complete, sized SVGs, visibility:hidden). A stylesheet rule
    // rather than an inline flip, because the bridge re-runs its figure
    // report on later timers and a plain inline assignment there replaces --
    // including the importance of -- any inline fix; an !important rule
    // beats its plain inline value every time it re-hides.
    await page.addStyleTag({ content: 'figure img[src$=".svg"] { visibility: visible !important; }' })

    const measurement = await page.evaluate(async ({ candidates }) => {
      const requestId = `view-${Date.now()}-${Math.random().toString(36).slice(2)}`
      return await new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ error: 'measurement bridge did not answer within 30s' }), 30000)
        window.addEventListener('message', function handler(event) {
          if (event.data?.type !== 'tlda-rendered-lines' || event.data.requestId !== requestId) return
          clearTimeout(timer)
          window.removeEventListener('message', handler)
          resolve(event.data.measurement || { error: 'measurement bridge answered without a measurement' })
        })
        window.postMessage({ type: 'tlda-measure-rendered-lines', requestId, candidates }, '*')
      })
    }, { candidates: CHAPTER_CANDIDATES })
    if (measurement.error) throw new Error(`measurement failed: ${measurement.error}`)
    const blocks = Array.isArray(measurement.blocks) ? measurement.blocks : []
    if (!blocks.length) throw new Error('measurement returned no blocks; the page rendered nothing measurable')

    // One anchor rule, same function the MCP side runs on the same headings.
    const headers = blocks
      .filter(b => /^h[1-4]$/.test(String(b.tag)))
      .map(b => ({ tag: b.tag, sourceLine: b.sourceLine, text: b.text }))
    const anchors = resolveViewAnchors(headers, selectionSpec)
    if (anchors.error) {
      const extra = anchors.candidates
        ? `\nCandidates:\n${anchors.candidates.map(c => `- h${c.index} ${c.tag} line ${c.sourceLine}`).join('\n')}`
        : ''
      throw new Error(`view: ${anchors.error}${extra}`)
    }

    // Index alignment first: the anchors index into the MEASURED heading
    // list and the region needs DOM elements. Measurement skips invisible
    // and svg-bearing blocks, so a heading it skipped would silently shift
    // every later index; the two lists must be identical before either index
    // is used, and a mismatch refuses rather than risking the wrong region.
    const domHeads = await page.evaluate(() => {
      const root = document.querySelector('main') || document.body
      return Array.from(root.querySelectorAll('h1, h2, h3, h4')).map(h => {
        const v = h.getAttribute('data-source-line')
        const n = v == null ? null : Number(v)
        return {
          tag: h.tagName.toLowerCase(),
          sourceLine: Number.isInteger(n) ? n : null,
          // The bridge's own reader, so a heading that holds a formula reads the way the measurement
          // read it; a page without the bridge's reader falls back to the raw text, as before.
          text: (typeof window.__tldaReadableBlockText === 'function' ? window.__tldaReadableBlockText(h) : (h.textContent || '')).replace(/\s+/g, ' ').trim(),
        }
      })
    })
    const aligned = domHeads.length === headers.length && domHeads.every((h, i) =>
      h.tag === headers[i].tag && h.sourceLine === headers[i].sourceLine && h.text === headers[i].text)
    if (!aligned) {
      throw new Error(`heading list differs between measurement (${headers.length}) and DOM (${domHeads.length}); refusing index-based anchors`)
    }

    // The region is the selected section(s)' full DOM extent, measured with a
    // Range between the anchor headings — figures beyond the first/last text
    // block are inside it because they are inside the range, not because any
    // block box was unioned with another.
    // One reader for the selected section's rect, in viewport coordinates at
    // whatever scroll position the page is in; used at scroll zero and again
    // after scrolling, so the two answers cannot come from different math.
    const readRegion = ({ startIdx, endIdx }) => page.evaluate(({ startIdx, endIdx }) => {
      const root = document.querySelector('main') || document.body
      const heads = Array.from(root.querySelectorAll('h1, h2, h3, h4'))
      const startEl = startIdx == null ? null : heads[startIdx]
      const endEl = endIdx == null ? null : heads[endIdx]
      if (startIdx != null && !startEl) return { error: `no heading element at index ${startIdx}` }
      if (endIdx != null && !endEl) return { error: `no heading element at index ${endIdx}` }
      const range = document.createRange()
      if (startEl) range.setStartBefore(startEl)
      else range.setStart(root, 0)
      if (endEl) range.setEndBefore(endEl)
      else if (root.lastElementChild) range.setEndAfter(root.lastElementChild)
      else range.setEnd(root, root.childNodes.length)
      const r = range.getBoundingClientRect()
      return { x: r.left, y: r.top, w: r.width, h: r.height, scrollY: window.scrollY }
    }, { startIdx, endIdx })
    const anchorsArg = { startIdx: anchors.startHeadingIndex, endIdx: anchors.endHeadingIndex }
    let region = await readRegion(anchorsArg)
    if (region.error) throw new Error(region.error)
    if (![region.x, region.y, region.w, region.h].every(Number.isFinite) || region.w <= 0 || region.h <= 0) {
      throw new Error(`selection region has no measurable extent (${JSON.stringify(region)}); the anchors pointed at nothing visible`)
    }
    // A section anywhere in the document is capturable: when it does not sit
    // inside the viewport at scroll zero, scroll it in and re-read the SAME
    // Range's rect -- never assume the requested offset was reached (the
    // document may end before it does). The top margin is what the viewport
    // can spare: 64px preferred, shrunk -- including the two pixels outward
    // rounding can add -- so a section that genuinely fits is never rejected
    // by the margin itself. Only a section taller or wider than the capture
    // viewport refuses, by name.
    if (region.y + region.h > viewportH || region.y < 0) {
      const margin = Math.max(0, Math.min(64, viewportH - Math.ceil(region.h) - 2))
      await page.evaluate(({ targetY }) => {
        window.scrollTo(0, targetY)
      }, { targetY: Math.max(0, region.y - margin) })
      region = await readRegion(anchorsArg)
      if (region.error) throw new Error(region.error)
    }
    // Round outward so fractional edges never shave content, then require the
    // region wholly inside the capture viewport — a taller section refuses by
    // name instead of shipping a cropped view.
    const clip = {
      x: Math.max(0, Math.floor(region.x)),
      y: Math.max(0, Math.floor(region.y)),
      width: Math.ceil(region.x + region.w) - Math.max(0, Math.floor(region.x)),
      height: Math.ceil(region.y + region.h) - Math.max(0, Math.floor(region.y)),
    }
    if (clip.height > viewportH || clip.width > viewportW
      || clip.y + clip.height > viewportH || clip.x + clip.width > viewportW) {
      throw new Error(`selection region is ${Math.round(region.w)}x${Math.round(region.h)}px at viewport y ${Math.round(region.y)} (document y ${Math.round(region.y + region.scrollY)}), outside the ${viewportW}x${viewportH} capture viewport; the section is taller or wider than one capture — narrow the window`)
    }
    const pngName = 'capture.png'
    await page.screenshot({ path: join(outDir, pngName), clip })

    // Settle the observed document reads, then judge the pin: the bytes the
    // page rendered must equal the pinned prefetch bytes.
    const settleUntil = Date.now() + 15000
    while (documentJobs.size > 0 && Date.now() < settleUntil) {
      await page.waitForTimeout(100)
    }
    await Promise.allSettled([...documentJobs])
    if (!documentBodies.length) throw new Error('no document response observed in the page; cannot pin pixels to bytes')
    if (documentBodies.some(h => h !== pageSha)) {
      throw new Error('served page changed during capture (rendered bytes differ from pinned bytes); retry view')
    }

    const identity = {
      project, pageFile, sourceFile, sourceRevision, buildId,
      pageBytes: pageSha, bridgeSha,
      // Self-hash: the recorded runner leg always describes the code that
      // produced these pixels, so any driver change misses prior captures.
      runnerSha: sha256Hex(readFileSync(fileURLToPath(import.meta.url), 'utf8')),
      candidates: CHAPTER_CANDIDATES,
      selection: selectionSpec,
      capture: { viewportW, viewportH, dsf },
    }
    const result = {
      ok: true,
      identity,
      selection: { ...selectionSpec, anchors },
      region: { x: clip.x, y: clip.y, w: clip.width, h: clip.height },
      viewport: { w: viewportW, h: viewportH, dsf },
      page: { title: measurement.title || null, url: measurement.url || pageUrl },
      blocks,
      png: pngName,
    }
    writeFileSync(join(outDir, 'result.json'), JSON.stringify(result, null, 2))
    await release(0)
  } catch (e) {
    // Never partial: delete the PNG so a failed run cannot be served.
    try {
      rmSync(join(outDir, 'capture.png'), { force: true })
      rmSync(join(outDir, 'result.json'), { force: true })
    } catch {
      // Cleanup best-effort; the failure result below is what matters.
    }
    writeFileSync(join(outDir, 'result.json'), JSON.stringify({ ok: false, error: e.message || String(e) }, null, 2))
    process.stderr.write(`[document-view-capture] failed: ${e.message || e}\n`)
    await release(1)
  }
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (invoked) main()
