#!/usr/bin/env node
// Signed-out browser acceptance and timing for a staged paper snapshot.
//
// Serve the site root that holds the staged snapshot with server/serve-static-dir.mjs,
// then run: node tests/paper-reader-browser.mjs <site origin> <snapshot path> [rounds]
// The site's index.html links to the snapshot's app.html. Every context is new,
// so nothing is signed in and nothing is cached between cold opens.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chromium } from 'playwright'

const [origin, snapshotPath, roundsArg] = process.argv.slice(2)
if (!origin || !snapshotPath) { console.error('usage: paper-reader-browser.mjs <site origin> <snapshot path> [rounds]'); process.exit(2) }
const rounds = Number(roundsArg || 5)
const snapshot = new URL(snapshotPath, origin)
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const widths = { desktop: { viewport: { width: 1440, height: 900 } }, mobile: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 } }
const results = { checks: [], timings: {}, failedResponses: [], failedRequests: [] }
const check = (name, condition, detail = '') => { results.checks.push({ name, ok: !!condition, detail }); assert.ok(condition, `${name} ${detail}`) }

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {})

async function visitor(kind, cpu = 1, { negative = false } = {}) {
  const context = await browser.newContext({ ...widths[kind], serviceWorkers: 'block' })
  const page = await context.newPage()
  page.setDefaultTimeout(30000)
  if (cpu > 1) { const cdp = await context.newCDPSession(page); await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu }) }
  const requests = []
  // data: and blob: URLs are in-page memory, not network requests.
  page.on('request', request => { if (!/^(?:data|blob):/.test(request.url())) requests.push(request.url()) })
  // A negative control breaks a request on purpose; its failures are its subject, not a finding.
  if (!negative) {
    page.on('response', response => { if (response.status() >= 400) results.failedResponses.push(`${response.status()} ${response.url()}`) })
    // A request that never got a response (refused, reset, TLS, blocked) has no status to report.
    page.on('requestfailed', request => { if (!/^(?:data|blob):/.test(request.url())) results.failedRequests.push(`${request.failure()?.errorText} ${request.url()}`) })
  }
  return { context, page, requests }
}

async function openFromWebsite(page) {
  const started = Date.now()
  await page.goto(new URL('/', origin).href)
  await page.getByRole('link', { name: /Short Note on Reflexivity/ }).click()
  await page.waitForFunction(() => document.documentElement.dataset.paperReady === 'true')
  return Date.now() - started
}

const citation = page => page.locator('.paper-lean-citation[data-label="lem:refl"]')

// What the visitor actually sees of each paper page: the page's body must
// have rendered, and a real screenshot of the part of it inside the viewport,
// below the header, must show ink. Metadata, citations and ready flags are
// not evidence of a visible page.
let decoder
async function inkFraction(png) {
  decoder ??= await (await browser.newContext()).newPage()
  return decoder.evaluate(async base64 => {
    const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${base64}`)).blob())
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
    const context = canvas.getContext('2d')
    context.drawImage(bitmap, 0, 0)
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height)
    let ink = 0
    for (let i = 0; i < data.length; i += 4) if (data[i] + data[i + 1] + data[i + 2] < 450) ink++
    return ink / (data.length / 4)
  }, png.toString('base64'))
}
async function visiblePages(page) {
  const { pages, top, width, height } = await page.evaluate(() => ({
    pages: [...document.querySelectorAll('.tl-shape:not(.tl-shape-background)[data-shape-id^="shape:paper-page-"]')].map(shape => {
      // A page has rendered when its body is the page document, not a
      // loading or error state.
      const body = shape.querySelector('iframe')
      const box = shape.getBoundingClientRect()
      return { page: Number(shape.dataset.shapeId.split('-').at(-1)) + 1, decoded: !!body && !shape.querySelector('[role="alert"], [role="status"]'), x: box.x, y: box.y, w: box.width, h: box.height }
    }),
    top: document.querySelector('.classroom-toolbar')?.getBoundingClientRect().bottom || 0,
    width: window.innerWidth, height: window.innerHeight,
  }))
  const seen = {}
  for (const shape of pages) {
    const x = Math.max(0, shape.x), y = Math.max(top, shape.y)
    const w = Math.min(width, shape.x + shape.w) - x, h = Math.min(height, shape.y + shape.h) - y
    const ink = shape.decoded && w >= 40 && h >= 40 ? await inkFraction(await page.screenshot({ clip: { x, y, width: w, height: h } })) : 0
    seen[shape.page] = { decoded: shape.decoded, onScreen: w >= 40 && h >= 40, ink, box: { x: shape.x, y: shape.y, w: shape.w, h: shape.h } }
  }
  return seen
}
// The canvas and page ground are light; a page with no glyphs measures 0.
// Small phone-zoom text is grey, so mid-grey counts as ink.
const shows = (seen, number) => !!seen[number]?.decoded && seen[number].onScreen && seen[number].ink > 0.0005
async function scrollUntilShown(page, kind, number) {
  await page.mouse.move(widths[kind].viewport.width / 2, widths[kind].viewport.height / 2)
  for (let step = 0; step < 60; step++) {
    const seen = await visiblePages(page)
    if (shows(seen, number) && seen[number].box.y < widths[kind].viewport.height / 2) return seen
    await page.mouse.wheel(0, 250)
    await page.waitForTimeout(120)
  }
  return visiblePages(page)
}

// Slice 1: the website link opens the read-only paper, signed out, with nothing private.
{
  const { context, page, requests } = await visitor('desktop')
  await openFromWebsite(page)
  check('paper opens at the snapshot', page.url().startsWith(new URL('app.html', snapshot).href), page.url())
  check('paper title shown', await page.getByText('A Short Note on Reflexivity and Addition').count() > 0)
  check('no cookies or storage credential set by opening', (await context.cookies()).length === 0)
  // tldraw's own fonts, icons and translations load from its public CDN, as
  // they do in the existing Classroom reader. Reported, not part of the paper.
  const foreign = requests.filter(url => new URL(url).origin !== origin)
  const cdn = foreign.filter(url => new URL(url).origin === 'https://cdn.tldraw.com')
  results.thirdParty = [...new Set(cdn.map(url => new URL(url).origin))]
  check('every other request stays on the site origin', foreign.length === cdn.length, foreign.filter(url => !cdn.includes(url)).join(' '))
  const outside = requests.filter(url => { const u = new URL(url); return u.origin === origin && u.pathname !== '/' && !u.pathname.startsWith(snapshot.pathname) })
  check('every request stays inside the snapshot', outside.length === 0, outside.join(' '))
  check('no API, sync or Classroom request', !requests.some(url => /\/api\/|\/sync\/|\/ws\b|classroom\/me/.test(url)))
  check('no writing tools, chat or workspace controls', await page.locator('.tlui-toolbar, [aria-label*="chat" i], [aria-label*="Classroom credential" i], button:has-text("Record")').count() === 0)
  for (const path of ['../../../api/projects', '../../../docs/reflexivity-note/main.tex', 'main.tex', 'source/main.tex', 'main-source-map.json', 'main-word-map.json', 'relevant-files.json', 'index.html', 'main.synctex.gz']) {
    const response = await page.request.get(new URL(path, snapshot).href)
    check(`private or unlisted ${path} is not served`, response.status() === 404, String(response.status()))
  }
  const pdf = await page.request.get(new URL('main.pdf', snapshot).href)
  const listed = await (await page.request.get(new URL('paper-snapshot.json', snapshot).href)).json()
  check('PDF fallback is the snapshot PDF', pdf.status() === 200 && pdf.headers()['content-type'] === 'application/pdf'
    && sha(await pdf.body()) === listed.files.find(file => file.path === 'main.pdf').sha256)
  check('PDF link present in the reader', await page.getByRole('link', { name: 'PDF' }).count() === 1)
  // The deliberate allowlist: every staged file is one of these kinds.
  const allowed = path => /^(?:app\.html|document-manifest\.json|manifest\.json|page-info\.json|main-page-\d+\.svg|main\.pdf)$/.test(path)
    || /^source\/checks\/[^]+\.lean$/.test(path) || /^assets\/[^/]+$/.test(path)
  const unexpected = listed.files.map(file => file.path).filter(path => !allowed(path))
  check('every staged file is on the allowlist', unexpected.length === 0, unexpected.join(' '))
  results.inventory = { files: listed.files.length, assets: listed.files.filter(file => file.path.startsWith('assets/')).length,
    assetBytes: listed.files.filter(file => file.path.startsWith('assets/')).reduce((sum, file) => sum + file.size, 0) }
  await context.close()
}

// Slice 2: a citation opens the exact Lean declaration from the same snapshot,
// survives reload, and Back restores the paper position.
for (const kind of ['desktop', 'mobile']) {
  const { context, page } = await visitor(kind)
  await openFromWebsite(page)
  const opening = await visiblePages(page)
  check(`${kind}: the first page's body is decoded and visible`, shows(opening, 1), JSON.stringify(opening))
  // Move off the opening position so restoring it is a real observation.
  const opened = await citation(page).boundingBox()
  await page.mouse.move(widths[kind].viewport.width / 2, widths[kind].viewport.height / 2)
  await page.mouse.wheel(0, 140)
  await page.waitForTimeout(400)
  const before = await citation(page).boundingBox()
  check(`${kind}: the reader moved off the opening position`, opened && before && Math.abs(opened.y - before.y) > 20, JSON.stringify({ opened, before }))
  await citation(page).click()
  await page.waitForFunction(() => document.documentElement.dataset.leanReady === 'true')
  const url = new URL(page.url())
  check(`${kind}: URL names the cited file and line`, url.searchParams.get('lean') === 'checks/main/reading.lean' && url.searchParams.get('line') === '2')
  const cited = page.locator('.paper-lean-cited')
  check(`${kind}: the cited declaration is marked`, await cited.count() === 4 && (await cited.allTextContents()).join('\n').includes('theorem refl_nat (n : Nat) : n = n := rfl'))
  const served = await (await page.request.get(new URL('source/checks/main/reading.lean', snapshot).href)).text()
  const shown = (await page.locator('.paper-lean-lines li').allTextContents()).map(line => line.trim() ? line : '')
  check(`${kind}: shown source is the snapshot's file`, shown.join('\n') === served.replace(/\n$/, ''), JSON.stringify(shown))
  check(`${kind}: no verification claim is shown`, await page.getByText(/verified|compiles|proof checked/i).count() === 0)
  await page.reload()
  await page.waitForFunction(() => document.documentElement.dataset.leanReady === 'true')
  check(`${kind}: reload reopens the same declaration`, (await page.locator('.paper-lean-cited').allTextContents()).join('\n').includes('theorem refl_nat'))
  await page.goBack()
  await page.waitForFunction(() => document.documentElement.dataset.paperReady === 'true')
  await citation(page).waitFor()
  await page.waitForTimeout(300)
  const after = await citation(page).boundingBox()
  check(`${kind}: Back restores the paper position`, before && after && Math.abs(before.x - after.x) < 2 && Math.abs(before.y - after.y) < 2, JSON.stringify({ before, after }))
  const returned = await visiblePages(page)
  check(`${kind}: after Back the paper body is visible again`, shows(returned, 1), JSON.stringify(returned))
  // Page navigation: the reader reaches the second page and it shows.
  const second = await scrollUntilShown(page, kind, 2)
  check(`${kind}: scrolling reaches a visible second page`, shows(second, 2), JSON.stringify(second))
  // Read-only: the visitor's ordinary editing gestures change nothing.
  // Every shape on the canvas is listed, background layers aside: only the paper's pages.
  const shapeIds = () => page.evaluate(() => [...document.querySelectorAll('.tl-shape:not(.tl-shape-background)')].map(shape => shape.dataset.shapeId).sort())
  const shapesBefore = await shapeIds()
  const box = second[2].box
  const centre = { x: box.x + box.w / 2, y: Math.max(box.y + 60, 120) }
  await page.mouse.click(centre.x, centre.y)
  for (const key of ['Backspace', 'Delete']) await page.keyboard.press(key)
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Delete')
  for (const tool of ['d', 'r', 't']) {
    await page.keyboard.press(tool)
    await page.mouse.move(centre.x - 60, centre.y)
    await page.mouse.down()
    await page.mouse.move(centre.x + 60, centre.y + 40, { steps: 6 })
    await page.mouse.up()
    await page.keyboard.press('Escape')
  }
  await page.waitForTimeout(300)
  const afterGestures = await visiblePages(page)
  const shapesAfter = await shapeIds()
  // Panning is allowed; the pages themselves must not move, resize or go.
  const sameLayout = !!(afterGestures[1] && afterGestures[2])
    && Math.abs(afterGestures[2].box.w - box.w) < 1 && Math.abs(afterGestures[2].box.h - box.h) < 1
    && Math.abs((afterGestures[2].box.y - afterGestures[1].box.y) - (second[2].box.y - second[1].box.y)) < 1
    && Math.abs((afterGestures[2].box.x - afterGestures[1].box.x) - (second[2].box.x - second[1].box.x)) < 1
  check(`${kind}: delete, select-all, draw, shape and text gestures change nothing`,
    JSON.stringify(shapesBefore) === JSON.stringify(['shape:paper-page-0', 'shape:paper-page-1']) && JSON.stringify(shapesAfter) === JSON.stringify(shapesBefore) && sameLayout && shows(afterGestures, 2),
    JSON.stringify({ shapesBefore, shapesAfter, second, afterGestures }))
  await context.close()
}

// Negative control: with one page file missing, the same visibility check
// must report that page absent and the reader must say so.
{
  const { context, page } = await visitor('desktop', 1, { negative: true })
  await context.route(/\/main-page-2\.svg$/, route => route.fulfill({ status: 404, body: 'missing' }))
  await page.goto(new URL('/', origin).href)
  await page.getByRole('link', { name: /Short Note on Reflexivity/ }).click()
  const alert = page.getByRole('alert').filter({ hasText: 'main-page-2.svg' })
  await alert.waitFor()
  const seen = await visiblePages(page)
  check('missing-page control: the reader reports the missing page', await alert.count() === 1, await alert.first().textContent())
  check('missing-page control: the visibility check finds no second page', !shows(seen, 2), JSON.stringify(seen))
  check('missing-page control: the reader does not claim the paper is ready', await page.evaluate(() => document.documentElement.dataset.paperReady) !== 'true')
  await context.close()
}

// Slice 3: cold opens and repeated proof jumps at both widths, with the
// browser's CPU throttled to stand in for a loaded or slower device.
const quantiles = values => { const sorted = [...values].sort((a, b) => a - b); return { median: sorted[Math.floor(sorted.length / 2)], max: sorted.at(-1), runs: sorted.length } }
for (const kind of ['desktop', 'mobile']) {
  for (const cpu of [1, 4]) {
    const cold = [], jump = [], back = []
    for (let round = 0; round < rounds; round++) {
      const { context, page } = await visitor(kind, cpu)
      cold.push(await openFromWebsite(page))
      for (let repeat = 0; repeat < 3; repeat++) {
        let started = Date.now()
        await citation(page).click()
        await page.waitForFunction(() => document.documentElement.dataset.leanReady === 'true')
        jump.push(Date.now() - started)
        started = Date.now()
        await page.goBack()
        await page.waitForFunction(() => document.documentElement.dataset.paperReady === 'true' && !document.documentElement.dataset.leanReady)
        await citation(page).waitFor()
        back.push(Date.now() - started)
      }
      await context.close()
    }
    results.timings[`${kind} cpu×${cpu}`] = { coldOpenMs: quantiles(cold), proofJumpMs: quantiles(jump), backMs: quantiles(back) }
  }
}
await browser.close()
// The private-path probes use page.request, not the page, so any failure here
// is something the reader itself asked for and did not get.
check('the reader never requested a file the snapshot lacks', results.failedResponses.length === 0, results.failedResponses.join(' '))
// Transport failures on the site itself fail the run. Failures reaching
// tldraw's CDN are reported apart: from this test host they measure the
// host's network path, not a visitor's device, so they are no acceptance
// either way.
const siteFailures = results.failedRequests.filter(line => line.split(' ').at(-1).startsWith(origin))
check('every request the reader made to the site completed', siteFailures.length === 0, siteFailures.join(' '))
const cdnFailures = results.failedRequests.filter(line => !line.split(' ').at(-1).startsWith(origin))
results.cdnTransport = { failed: cdnFailures.length, errors: [...new Set(cdnFailures.map(line => line.split(' ')[0]))], examples: cdnFailures.slice(0, 3) }
console.log(JSON.stringify(results, null, 2))
