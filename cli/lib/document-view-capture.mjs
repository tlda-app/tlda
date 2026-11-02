#!/usr/bin/env node
/**
 * Headless capture driver for the chapter case of `view` — a DRIVER, not a
 * walker. It loads the SERVED chapter page (the same bytes another reader
 * fetches), asks the page's own injected bridge for its measured rendered
 * blocks, resolves the requested selection to document anchors with the ONE
 * shared anchor rule (mcp-server/lib/document-view.mjs — the MCP side runs the
 * same function on the same measured blocks), and screenshots the selected
 * region's full DOM extent with a Range: figures, captions and layout between
 * its boundary blocks are inside the clip.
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
 *     [--state <JSON: tab/button/openCallouts/hover>]
 *     [--timeout-ms N] [--viewport-w N] [--viewport-h N] [--dsf N]
 *
 * Exit 0 with out/result.json + out/capture.png on success; exit 1 with
 * out/result.json { ok:false, error } on any failure. Never partial: a failed
 * run's PNG is deleted so a failed capture cannot be served.
 */

import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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

// Runs against the same browser Range used for pixels. Control indexes refer
// to the actual root DOM; only controls inside that interval are returned.
function inspectViewInterval(range, requestedState = null) {
  const root = document.querySelector('main') || document.body
  const text = el => (window.__tldaReadableBlockText?.(el) || el.textContent || '').replace(/\s+/g, ' ').trim()
  const visible = el => {
    for (let current = el; current; current = current.parentElement) {
      const style = getComputedStyle(current)
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || Number(style.opacity) === 0) return false
    }
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }
  const contained = el => range.comparePoint(el, 0) === 0 && range.comparePoint(el, el.childNodes.length) === 0
  const nodes = selector => Array.from(root.querySelectorAll(selector))
  const controls = { tabs: [], buttons: [], callouts: [], hovers: [] }
  nodes('[role="tab"]').forEach((el, domIndex) => {
    if (!range.intersectsNode(el) || !visible(el)) return
    const paneId = el.getAttribute('aria-controls')
    const pane = paneId && document.getElementById(paneId)
    controls.tabs.push({ label: text(el), domIndex, paneId, inScope: Boolean(pane && contained(pane)), active: el.getAttribute('aria-selected') === 'true' && Boolean(pane && visible(pane)) })
  })
  nodes('.image-toggle button.image-toggle-btn').forEach((el, domIndex) => {
    if (!range.intersectsNode(el) || !visible(el)) return
    const cell = el.closest('.image-toggle-cell')
    const cellIndex = cell ? Array.from(cell.parentElement.children).filter(child => child.classList.contains('image-toggle-cell')).indexOf(cell) : -1
    controls.buttons.push({ label: text(el), domIndex, cellIndex, inScope: Boolean(cell && contained(cell)), active: el.classList.contains('active') && cellIndex === Number(el.dataset.index) && Boolean(cell?.classList.contains('active') && visible(cell)) })
  })
  const headers = nodes('.callout-header[data-bs-toggle="collapse"]')
  nodes('.callout-collapse').forEach(el => {
    const host = el.closest('.callout')
    const header = host?.querySelector('.callout-header[data-bs-toggle="collapse"]')
    if (!header || !range.intersectsNode(header) || !visible(header)) return
    const title = host.querySelector('.callout-title-container')
    const readableTitle = title ? Array.from(title.childNodes).filter(node => !node.classList?.contains('screen-reader-only')).map(node => node.nodeType === 3 ? node.textContent : text(node)).join('').trim() : ''
    controls.callouts.push({ id: el.id, title: readableTitle, domIndex: headers.indexOf(header), inScope: contained(el), open: el.classList.contains('show') && visible(el) })
  })
  nodes('[data-tip]').forEach((el, domIndex) => {
    if (range.intersectsNode(el) && visible(el)) controls.hovers.push({ index: controls.hovers.length + 1, label: text(el), domIndex })
  })
  // Range geometry includes KaTeX's clipped, one-pixel accessibility copy;
  // its unpainted text can extend beyond the viewport although the visible
  // equation fits. Exclude only that copy while measuring the SAME Range,
  // then restore it immediately. Visible math and page layout stay intact.
  const accessibilityCopies = Array.from(root.querySelectorAll('.katex-mathml')).filter(el => {
    if (!range.intersectsNode(el)) return false
    const style = getComputedStyle(el)
    const box = el.getBoundingClientRect()
    return style.position === 'absolute' && box.width <= 1 && box.height <= 1
      && (style.overflowX === 'hidden' || style.overflowY === 'hidden' || style.clip !== 'auto' || style.clipPath !== 'none')
  })
  const originalStyles = accessibilityCopies.map(el => el.getAttribute('style'))
  let rect
  try {
    for (const el of accessibilityCopies) el.style.setProperty('display', 'none', 'important')
    rect = range.getBoundingClientRect()
  } finally {
    accessibilityCopies.forEach((el, i) => originalStyles[i] === null
      ? el.removeAttribute('style') : el.setAttribute('style', originalStyles[i]))
  }
  const region = { x: rect.left, y: rect.top, w: rect.width, h: rect.height, scrollX: window.scrollX, scrollY: window.scrollY }
  const observedState = {}
  const missing = reason => ({ error: `${reason}; available controls in selected interval: ${JSON.stringify(controls)}` })
  if (requestedState) {
    for (const [key, group] of [['tab', controls.tabs], ['button', controls.buttons]]) {
      if (requestedState[key] === undefined) continue
      const matches = group.filter(c => c.label === requestedState[key])
      if (matches.length !== 1 || !matches[0].inScope || !matches[0].active) return missing(`requested ${key} ${JSON.stringify(requestedState[key])} is not uniquely active inside the selected interval immediately before capture`)
      observedState[key] = matches[0].label
      if (key === 'button') observedState.cellIndex = matches[0].cellIndex
    }
    if (requestedState.openCallouts) {
      for (const id of requestedState.openCallouts) {
        const matches = controls.callouts.filter(c => c.id === id)
        if (matches.length !== 1 || !matches[0].inScope || !matches[0].open) return missing(`requested callout ${JSON.stringify(id)} is not uniquely open inside the selected interval immediately before capture`)
      }
      observedState.openCallouts = requestedState.openCallouts
    }
    if (requestedState.hover) {
      const target = controls.hovers[requestedState.hover - 1]
      const marker = target && nodes('[data-tip]')[target.domIndex]
      const tip = document.getElementById('tlda-tip')
      if (!marker || !marker.matches(':hover') || !tip?.classList.contains('on') || !visible(tip) || !text(tip)) return missing(`requested hover ${requestedState.hover} has no visible tooltip immediately before capture`)
      const tipRect = tip.getBoundingClientRect()
      const left = Math.min(region.x, tipRect.left)
      const top = Math.min(region.y, tipRect.top)
      region.w = Math.max(region.x + region.w, tipRect.right) - left
      region.h = Math.max(region.y + region.h, tipRect.bottom) - top
      region.x = left
      region.y = top
      observedState.hover = { index: target.index, label: target.label, tooltipText: text(tip) }
    }
  }
  return { region, controls, rootSelector: root === document.body ? 'body' : 'main', ...(requestedState ? { observedState } : {}) }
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
  const stateSpec = arg('state')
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
    normalizeChapterCandidates, normalizeViewSelection, resolveViewAnchors, extractMeasurementBridge,
  } = await import(join(PROJECT_ROOT, 'mcp-server', 'lib', 'document-view.mjs'))
  const { sha256Hex, deckDocUrl } = await import(join(PROJECT_ROOT, 'mcp-server', 'lib', 'deck-capture.mjs'))
  let candidates
  try { candidates = normalizeChapterCandidates(arg('candidates') ?? undefined) } catch (error) { fail(outDir, error.message) }

  let state
  if (stateSpec !== null) {
    try { state = JSON.parse(stateSpec) } catch (error) { fail(outDir, `bad --state JSON: ${error.message}`) }
  }
  const normalized = normalizeViewSelection({ ...(hasLines ? { lines: linesSpec } : { heading: headingSpec }), ...(stateSpec !== null ? { state } : {}) })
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
    await page.addStyleTag({ content: 'figure img[src$=".svg"] { visibility: visible !important; } #quarto-sidebar, #quarto-sidebar *, #quarto-margin-sidebar, #quarto-margin-sidebar * { visibility: hidden !important; }' })

    let measurement
    let blocks
    let anchors
    let range
    const settleLayout = () => page.evaluate(async () => {
      await document.fonts.ready
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
    const waitForNativeControl = async (kind, rootSelector, domIndex, figureTarget = null) => {
      await page.waitForFunction(({ kind, rootSelector, domIndex, figureTarget }) => {
        const root = document.querySelector(rootSelector)
        const selector = { tabs: '[role="tab"]', buttons: '.image-toggle button.image-toggle-btn', callouts: '.callout-header[data-bs-toggle="collapse"]', hover: '[data-tip]' }[kind]
        let control = root?.querySelectorAll(selector)[domIndex]
        if (!control) return false
        let content
        if (kind === 'tabs') {
          content = document.getElementById(control.getAttribute('aria-controls'))
          if (control.getAttribute('aria-selected') !== 'true' || !content?.classList.contains('active') || (content.classList.contains('fade') && !content.classList.contains('show'))) return false
        } else if (kind === 'buttons') {
          const figure = figureTarget?.figure
          const index = figureTarget?.index
          if (!figure?.isConnected || !root.contains(figure) || !Number.isInteger(index) || index < 0) return false
          const cells = Array.from(figure.querySelector('.image-toggle-stack')?.children || []).filter(el => el.classList.contains('image-toggle-cell'))
          content = cells[index]
          if (!content?.classList.contains('active')) return false
          // Native controls are cloned into every cell. After showCell, the
          // clicked clone is hidden; follow the requested cell in the SAME
          // figure and its newly visible matching control instead.
          const matches = Array.from(content.querySelectorAll('button.image-toggle-btn')).filter(el =>
            el.closest('.image-toggle') === figure && Number(el.dataset.index) === index && el.classList.contains('active'))
          if (matches.length !== 1) return false
          control = matches[0]
        } else if (kind === 'callouts') {
          content = control.closest('.callout')?.querySelector('.callout-collapse')
          if (!content?.classList.contains('show') || content.classList.contains('collapsing')) return false
        } else {
          content = document.getElementById('tlda-tip')
          if (!control.matches(':hover') || !content?.classList.contains('on') || !content.textContent?.trim()) return false
        }
        for (let el = content; el; el = el.parentElement) {
          const style = getComputedStyle(el)
          if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || Number(style.opacity) !== 1) return false
        }
        const rect = content.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) return false
        // Wait for finite native transitions; an unrelated infinite animation
        // does not prevent a control reaching its completed visible state.
        return ![control, content].some(el => el.getAnimations({ subtree: true }).some(animation =>
          (animation.playState === 'running' || animation.pending) && Number.isFinite(animation.effect?.getComputedTiming().endTime)))
      }, { kind, rootSelector, domIndex, figureTarget }, { polling: 'raf', timeout: 1800 })
      await settleLayout()
    }
    const measure = async () => {
      measurement = await page.evaluate(async ({ candidates }) => {
        const requestId = `view-${Date.now()}-${Math.random().toString(36).slice(2)}`
        return await new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ error: 'measurement bridge did not answer within 30s' }), 30000)
          window.addEventListener('message', function handler(event) {
            if (event.data?.type !== 'tlda-rendered-lines' || event.data.requestId !== requestId) return
            clearTimeout(timer)
            window.removeEventListener('message', handler)
            resolve(event.data.measurement || { error: 'measurement bridge answered without a measurement' })
          })
          window.postMessage({ type: 'tlda-measure-rendered-lines', requestId, candidates, includeLineBreaks: false }, '*')
        })
      }, { candidates })
      if (measurement.error) throw new Error(`measurement failed: ${measurement.error}`)
      blocks = Array.isArray(measurement.blocks) ? measurement.blocks : []
      if (!blocks.length) throw new Error('measurement returned no blocks; the page rendered nothing measurable')

      anchors = resolveViewAnchors(blocks, selectionSpec)
      if (anchors.error) throw new Error(`view: ${anchors.error}`)
      const start = blocks[anchors.startIndex]
      const endAfter = selectionSpec.heading === undefined
      const end = blocks[anchors.endIndex - (endAfter ? 1 : 0)] || null
      if (!start || !Number.isInteger(start.domIndex) || (end && !Number.isInteger(end.domIndex))) {
        throw new Error('measurement has no DOM anchors for the selected blocks; rebuild the served bridge')
      }
      if (range) await range.dispose()
      range = await page.evaluateHandle(({ start, end, endAfter, candidates }) => {
        const root = document.querySelector('main') || document.body
        const nodes = Array.from(root.querySelectorAll(candidates))
        const resolve = block => {
          if (!block) return null
          const el = nodes[block.domIndex]
          if (!el || el.tagName.toLowerCase() !== block.tag
            || Number(el.getAttribute('data-source-line') || 0) !== Number(block.sourceLine || 0)
            || (el.getAttribute('data-source-file') || null) !== (block.sourceFile || null)) return null
          return el
        }
        const startEl = resolve(start)
        const endEl = resolve(end)
        if (!startEl || (end && !endEl)) throw new Error('selected block anchors differ between measurement and DOM; recapture')
        const regionRange = document.createRange()
        regionRange.setStartBefore(startEl)
        if (endEl && endAfter) regionRange.setEndAfter(endEl)
        else if (endEl) regionRange.setEndBefore(endEl)
        else regionRange.setEnd(root, root.childNodes.length)
        return regionRange
      }, { start, end, endAfter, candidates })
    }
    const inspect = async (state = null) => {
      const result = await range.evaluate(inspectViewInterval, state)
      if (result.error) throw new Error(result.error)
      return result
    }
    const clickControl = async (kind, wanted) => {
      const current = await inspect()
      const group = current.controls[kind]
      const matches = group.filter(control => kind === 'callouts' ? control.id === wanted : control.label === wanted)
      if (matches.length !== 1) throw new Error(`${kind} ${JSON.stringify(wanted)} matches ${matches.length} controls in the selected interval; available: ${JSON.stringify(group)}`)
      const target = matches[0]
      if (!target.inScope) throw new Error(`${kind} ${JSON.stringify(wanted)} controls content outside the selected interval; available: ${JSON.stringify(group)}`)
      const selector = { tabs: '[role="tab"]', buttons: '.image-toggle button.image-toggle-btn', callouts: '.callout-header[data-bs-toggle="collapse"]' }[kind]
      const control = page.locator(current.rootSelector).first().locator(selector).nth(target.domIndex)
      const figureTarget = kind === 'buttons' ? await control.evaluateHandle(el => ({
        figure: el.closest('.image-toggle'), index: Number(el.dataset.index),
      })) : null
      try {
        if (!(kind === 'callouts' && target.open)) {
          await control.click({ timeout: 10000 })
        }
        try { await waitForNativeControl(kind, current.rootSelector, target.domIndex, figureTarget) } catch (error) {
          throw new Error(`${kind} ${JSON.stringify(wanted)} did not reach its completed native state/transition within 1800ms: ${error.message}`)
        }
      } finally {
        if (figureTarget) await figureTarget.dispose()
      }
      await measure()
    }
    const clipFor = region => ({
      x: Math.floor(region.x), y: Math.floor(region.y),
      width: Math.ceil(region.x + region.w) - Math.floor(region.x),
      height: Math.ceil(region.y + region.h) - Math.floor(region.y),
    })
    const fits = clip => clip.x >= 0 && clip.y >= 0 && clip.x + clip.width <= viewportW && clip.y + clip.height <= viewportH
    const frame = async () => {
      let { region } = await inspect()
      if (![region.x, region.y, region.w, region.h].every(Number.isFinite) || region.w <= 0 || region.h <= 0) {
        throw new Error(`selection region has no measurable extent (${JSON.stringify(region)}); the anchors pointed at nothing visible`)
      }
      if (!fits(clipFor(region))) {
        const marginX = Math.max(0, Math.min(64, viewportW - Math.ceil(region.w) - 2))
        const marginY = Math.max(0, Math.min(64, viewportH - Math.ceil(region.h) - 2))
        await page.evaluate(({ x, y }) => window.scrollTo(x, y), {
          x: Math.max(0, region.x + region.scrollX - marginX),
          y: Math.max(0, region.y + region.scrollY - marginY),
        })
        await settleLayout()
        // Preserve the Range object across both-axis movement; actual scroll
        // offsets can be clamped at any document edge.
        region = (await inspect()).region
      }
      return region
    }

    await measure()
    if (selectionSpec.state?.tab) await clickControl('tabs', selectionSpec.state.tab)
    for (const id of selectionSpec.state?.openCallouts || []) await clickControl('callouts', id)
    await frame()
    if (selectionSpec.state?.button) {
      await clickControl('buttons', selectionSpec.state.button)
      await frame()
    }
    // Scroll-driven controls may have changed visible blocks during framing.
    // Refresh the measured text before the last, scroll-sensitive hover.
    await measure()
    if (selectionSpec.state?.hover) {
      const current = await inspect()
      const target = current.controls.hovers[selectionSpec.state.hover - 1]
      if (!target) throw new Error(`hover ${selectionSpec.state.hover} is outside the selected interval's ${current.controls.hovers.length} visible explanation markers; available: ${JSON.stringify(current.controls.hovers)}`)
      await page.locator(current.rootSelector).first().locator('[data-tip]').nth(target.domIndex).hover({ timeout: 10000 })
      try { await waitForNativeControl('hover', current.rootSelector, target.domIndex) } catch (error) {
        throw new Error(`hover ${selectionSpec.state.hover} did not reach a completed visible native tooltip within 1800ms: ${error.message}`)
      }
    }
    const final = await inspect(selectionSpec.state || null)
    const region = final.region
    const clip = clipFor(region)
    const bounds = { ...region, right: region.x + region.w, bottom: region.y + region.h, documentX: region.x + region.scrollX, documentY: region.y + region.scrollY, clip, viewportW, viewportH }
    if (!fits(clip)) throw new Error(`selected interval cannot be wholly framed without cropping: ${JSON.stringify(bounds)}`)
    const pngName = 'capture.png'
    await page.screenshot({ path: join(outDir, pngName), clip })
    // A native control changing while screenshot ran invalidates the pixels.
    if (selectionSpec.state) await inspect(selectionSpec.state)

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
      candidates,
      selection: selectionSpec,
      capture: { viewportW, viewportH, dsf },
    }
    const result = {
      ok: true,
      identity,
      selection: { ...selectionSpec, anchors },
      region: { x: clip.x, y: clip.y, w: clip.width, h: clip.height },
      bounds,
      controls: final.controls,
      ...(selectionSpec.state ? { state: selectionSpec.state, observedState: final.observedState } : {}),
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
    process.stderr.write(`[document-view-capture] failed: ${e?.message || e}\n`)
    process.exit(1)
  })
}
