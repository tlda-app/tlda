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
// A citation is reachable when its whole link is inside the screen and it is
// what a tap at its centre lands on.
const reachable = (page, label) => page.evaluate(label => {
  const link = document.querySelector(`.paper-lean-citation[data-label="${label}"]`)
  if (!link) return { found: false }
  const box = link.getBoundingClientRect()
  const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
  return { found: true, inside: box.left >= 0 && box.right <= window.innerWidth && box.top >= 0 && box.bottom <= window.innerHeight, onTop: hit === link,
    box: { left: box.left, right: box.right, top: box.top }, width: window.innerWidth }
}, label)
const isReachable = state => state.found && state.inside && state.onTop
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
  const allowed = path => /^(?:app\.html|references\.json|document-manifest\.json|manifest\.json|page-info\.json|main-page-\d+\.svg|main\.pdf)$/.test(path)
    || /^source\/checks\/[^]+\.lean$/.test(path) || /^assets\/[^/]+$/.test(path)
  const unexpected = listed.files.map(file => file.path).filter(path => !allowed(path))
  check('every staged file is on the allowlist', unexpected.length === 0, unexpected.join(' '))
  results.inventory = { files: listed.files.length, assets: listed.files.filter(file => file.path.startsWith('assets/')).length,
    assetBytes: listed.files.filter(file => file.path.startsWith('assets/')).reduce((sum, file) => sum + file.size, 0) }
  await context.close()
}

// A citation's Lean card on the canvas: its shape, where it is on screen,
// the page document it carries, and whether that page shows ink there.
const cardFor = async (page, label) => {
  const card = await page.evaluate(label => {
    const shape = [...document.querySelectorAll('.tl-shape:not(.tl-shape-background)[data-shape-id^="shape:paper-lean-"]')]
      .find(element => decodeURIComponent(element.dataset.shapeId).endsWith('|' + label))
    if (!shape) return null
    const box = shape.getBoundingClientRect()
    return { id: shape.dataset.shapeId, srcdoc: shape.querySelector('iframe')?.getAttribute('srcdoc') || '', box: { x: box.x, y: box.y, w: box.width, h: box.height },
      top: document.querySelector('.classroom-toolbar')?.getBoundingClientRect().bottom || 0, width: window.innerWidth, height: window.innerHeight }
  }, label)
  if (!card) return null
  const x = Math.max(0, card.box.x), y = Math.max(card.top, card.box.y)
  const w = Math.min(card.width, card.box.x + card.box.w) - x, h = Math.min(card.height, card.box.y + card.box.h) - y
  card.ink = w >= 40 && h >= 40 ? await inkFraction(await page.screenshot({ clip: { x, y, width: w, height: h } })) : 0
  return card
}
const cardShows = card => !!card && card.ink > 0.0005
// Closing a card leaves the camera where it is, as closing any shape does;
// after a recentred card the reader pans back to the paper.
async function panToPaper(page, kind) {
  await page.mouse.move(widths[kind].viewport.width / 2, widths[kind].viewport.height / 2)
  for (let step = 0; step < 40; step++) {
    const seen = await visiblePages(page)
    if (shows(seen, 1) && seen[1].box.x > -8) return seen
    await page.mouse.wheel(-200, 0)
    await page.waitForTimeout(100)
  }
  return visiblePages(page)
}
// A claim whose Lean block names one endpoint opens its Lean interface first;
// its source is one step deeper, in the interface's place. These checks are
// about the source card: go through the interface to it.
async function throughInterface(page, label, path = null) {
  await page.waitForTimeout(400)
  const id = await page.evaluate(([label, path]) => [...document.querySelectorAll('.paper-lean-card-actions')].map(actions => actions.dataset.card)
    .find(id => { const key = decodeURIComponent(id); return key.endsWith(`|${label}|interface`) && (!path || key.includes(`|${path}|`)) }), [label, path])
  if (!id) return
  await page.locator(`.paper-lean-card-actions[data-card="${id}"] button`, { hasText: 'Source' }).dispatchEvent('click')
  await page.waitForFunction(([label, path]) => [...document.querySelectorAll('.paper-lean-close')].some(close => { const key = decodeURIComponent(close.dataset.card); return key.endsWith(`|${label}`) && (!path || key.includes(`|${path}|`)) }), [label, path])
}
async function openCard(page, label) {
  await page.locator(`.paper-lean-citation[data-label="${label}"]`).click()
  await throughInterface(page, label)
  for (let attempt = 0; attempt < 100; attempt++) {
    const card = await cardFor(page, label)
    if (cardShows(card)) return card
    await page.waitForTimeout(50)
  }
  return cardFor(page, label)
}
async function closeCard(page, label) {
  const card = await cardFor(page, label)
  const close = page.locator(`.paper-lean-close[data-card="${card.id}"]`)
  // The reader cannot be scrolled; a close control past the edge is reached
  // by panning, as a reader would.
  const { width, height } = page.viewportSize()
  await page.mouse.move(width / 2, height / 2)
  for (let step = 0; step < 40; step++) {
    const box = await close.boundingBox()
    if (box && box.x >= 0 && box.x + box.width <= width && box.y >= 60 && box.y + box.height <= height) break
    await page.mouse.wheel(box && (box.x + box.width > width || box.x < 0) ? (box.x < 0 ? -200 : 200) : 0, box && (box.y < 60 || box.y > height) ? (box.y < 60 ? -200 : 200) : 0)
    await page.waitForTimeout(80)
  }
  await close.click()
  await page.waitForFunction(id => !document.querySelector(`[data-shape-id="${id}"]`), card.id)
}
const unescape = text => text.replaceAll('&quot;', '"').replaceAll('&gt;', '>').replaceAll('&lt;', '<').replaceAll('&amp;', '&')
const cardRows = srcdoc => [...srcdoc.matchAll(/<div class="l( c)?"(?: id="cited")?><span class="n">(\d+)<\/span>(.*?)<\/div>/g)]
  .map(match => ({ cited: !!match[1], line: Number(match[2]), html: match[3], text: unescape(match[3].replace(/<[^>]+>/g, '')).replace(/^ $/, '') }))

// Slice 2: a citation opens the exact Lean declaration from the same snapshot
// as a card on the canvas beside the paper. The card stays, like any shape,
// through reload, until the reader closes it.
for (const kind of ['desktop', 'mobile']) {
  const { context, page } = await visitor(kind)
  await openFromWebsite(page)
  const opening = await visiblePages(page)
  check(`${kind}: the first page's body is decoded and visible`, shows(opening, 1), JSON.stringify(opening))
  const firstCitation = await reachable(page, 'lem:refl')
  check(`${kind}: the first page's citation is wholly on screen and tappable`, isReachable(firstCitation), JSON.stringify(firstCitation))
  check(`${kind}: a citation without a cleveref name is labelled only Lean`, (await citation(page).textContent()).trim() === 'Lean')
  // Move off the opening position so keeping it is a real observation.
  await page.mouse.move(widths[kind].viewport.width / 2, widths[kind].viewport.height / 2)
  await page.mouse.wheel(0, 140)
  await page.waitForTimeout(400)
  const before = await citation(page).boundingBox()
  const card = await openCard(page, 'lem:refl')
  check(`${kind}: the citation opens its Lean file as a visible card on the canvas`, cardShows(card), JSON.stringify(card && { box: card.box, ink: card.ink }))
  const placed = await citation(page).boundingBox()
  if (kind === 'desktop') check('desktop: opening leaves the camera where it was', Math.abs(before.y - placed.y) < 2 && Math.abs(before.x - placed.x) < 2, JSON.stringify({ before, placed }))
  else check('mobile: opening recentres on the card', card.box.x < widths.mobile.viewport.width / 2, JSON.stringify(card.box))
  const served = await (await page.request.get(new URL('source/checks/main/reading.lean', snapshot).href)).text()
  const rows = cardRows(card.srcdoc)
  check(`${kind}: the card is the snapshot's file, every line`, rows.map(row => row.text).join('\n') === served.replace(/\n$/, ''), JSON.stringify(rows))
  check(`${kind}: the card marks exactly the cited lines`, JSON.stringify(rows.filter(row => row.cited).map(row => row.line)) === '[2,3,4,5]'
    && rows.filter(row => row.cited).some(row => row.text === 'theorem refl_nat (n : Nat) : n = n := rfl'))
  const byLine = Object.fromEntries(rows.map(row => [row.line, row.html]))
  // Coloured by the official Lean 4 grammar: comments in the comment colour,
  // \`theorem\` as a keyword, the declared name as a name.
  check(`${kind}: the card colours Lean by its grammar`, /^<span style="color:#8A8F98;font-style:italic">/i.test(byLine[2]) && /^<span style="color:#8A8F98;font-style:italic">/i.test(byLine[3])
    && /^<span style="color:#C0607A">theorem<\/span>/i.test(byLine[4]) && /<span style="color:#6AA0E0">refl_nat<\/span>/i.test(byLine[4]),
    JSON.stringify([byLine[2], byLine[3], byLine[4]]))
  // References read as the paper prints them (this paper has no cleveref,
  // so as written) and are links to the label in the paper.
  check(`${kind}: the card's references read as the paper writes them`, /<span class="r">\\ref\{lem:refl\}<\/span>/.test(byLine[2]) && /<span class="r">\\ref\{eq:addzero\}<\/span>/.test(byLine[6]),
    JSON.stringify([byLine[2], byLine[6]]))
  check(`${kind}: no verification claim is shown`, !/verified|compiles|proof checked/i.test(card.srcdoc) && await page.getByText(/verified|compiles|proof checked/i).count() === 0)
  check(`${kind}: a matched quotation carries no warning`, !card.srcdoc.includes('&#9888;'))
  const kept = await citation(page).boundingBox()
  await page.reload()
  await page.waitForFunction(() => document.documentElement.dataset.paperReady === 'true')
  await page.waitForTimeout(300)
  const reloaded = await cardFor(page, 'lem:refl')
  const after = await citation(page).boundingBox()
  check(`${kind}: reload keeps the card`, cardShows(reloaded), JSON.stringify(reloaded && { box: reloaded.box, ink: reloaded.ink }))
  check(`${kind}: reload keeps the reader's position`, Math.abs(kept.x - after.x) < 2 && Math.abs(kept.y - after.y) < 2, JSON.stringify({ kept, after }))
  await closeCard(page, 'lem:refl')
  check(`${kind}: the close control removes the card`, !(await cardFor(page, 'lem:refl')))
  await page.reload()
  await page.waitForFunction(() => document.documentElement.dataset.paperReady === 'true')
  await page.waitForTimeout(300)
  check(`${kind}: a closed card stays closed after reload`, !(await cardFor(page, 'lem:refl')))
  const returned = await panToPaper(page, kind)
  check(`${kind}: the paper body is visible after reload`, shows(returned, 1), JSON.stringify(returned))
  // A reference in a card is a link to its label in the paper: the card's own
  // passage, then the equation on the next page.
  const linked = await openCard(page, 'lem:refl')
  const height = widths[kind].viewport.height
  const ownReference = page.locator(`.paper-lean-reference[data-card="${linked.id}"][data-label="lem:refl"]`)
  const toEquation = page.locator(`.paper-lean-reference[data-card="${linked.id}"][data-label="eq:addzero"]`)
  check(`${kind}: each reference in the card is a link`, await ownReference.count() === 1 && await toEquation.count() === 1)
  await ownReference.click()
  await page.waitForTimeout(400)
  const atOwn = await citation(page).boundingBox()
  check(`${kind}: the card's own reference takes the reader to its passage`, atOwn && atOwn.y > height * 0.3 && atOwn.y < height * 0.7, JSON.stringify(atOwn))
  // On a phone the centred page fills the screen; the reader pans right to the card.
  await page.mouse.move(widths[kind].viewport.width / 2, height / 2)
  const onScreen = async locator => { const box = await locator.count() ? await locator.boundingBox() : null
    return !!box && box.width > 10 && box.x >= 0 && box.x + box.width <= widths[kind].viewport.width && box.y >= 0 && box.y + box.height <= height }
  for (let step = 0; step < 30 && !(await onScreen(toEquation)); step++) {
    await page.mouse.wheel(150, 0)
    await page.waitForTimeout(80)
  }
  await toEquation.click()
  await page.waitForTimeout(400)
  const landed = await page.locator('.paper-lean-citation[data-label="eq:addzero"]').boundingBox()
  check(`${kind}: a reference link takes the reader to that passage`, landed && landed.y > height * 0.3 && landed.y < height * 0.7, JSON.stringify(landed))
  // Page navigation: the reader reaches the second page and it shows.
  const second = await scrollUntilShown(page, kind, 2)
  check(`${kind}: scrolling reaches a visible second page`, shows(second, 2), JSON.stringify(second))
  const secondCitation = await reachable(page, 'eq:addzero')
  check(`${kind}: the second page's citation is wholly on screen and tappable`, isReachable(secondCitation), JSON.stringify(secondCitation))
  check(`${kind}: the build's finding on that quotation marks its citation quietly`, await page.locator('.paper-lean-citation[data-label="eq:addzero"] .paper-lean-warning').count() === 1)
  // Read-only: the visitor's ordinary editing gestures change nothing.
  // Every shape drawn, background layers aside: only the paper's pages and its Lean cards.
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
    ['shape:paper-page-0', 'shape:paper-page-1'].every(id => shapesBefore.includes(id)) && shapesBefore.every(id => id.startsWith('shape:paper-'))
      && JSON.stringify(shapesAfter) === JSON.stringify(shapesBefore) && sameLayout && shows(afterGestures, 2),
    JSON.stringify({ shapesBefore, shapesAfter, second, afterGestures }))
  const secondCard = await openCard(page, 'eq:addzero')
  const secondRows = cardRows(secondCard?.srcdoc || '')
  check(`${kind}: the second page's citation opens its declaration`, cardShows(secondCard)
    && JSON.stringify(secondRows.filter(row => row.cited).map(row => row.line)) === '[6,7,8]', JSON.stringify(secondRows.filter(row => row.cited)))
  check(`${kind}: its card carries the build's warning in the quiet style`, /&#9888; The quotation could not be found in the paper\./.test(secondCard?.srcdoc || ''))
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

// Slow-paint control: every page frame's content arrives 1.5 s late. The
// paper must not claim to be ready before its first page shows; a reader that
// marks itself ready when pages are merely placed fails here every time.
{
  const { context, page } = await visitor('desktop')
  await context.addInitScript(() => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'srcdoc')
    Object.defineProperty(HTMLIFrameElement.prototype, 'srcdoc', { configurable: true, get: descriptor.get,
      set(value) { setTimeout(() => descriptor.set.call(this, value), 1500) } })
    const setAttribute = Element.prototype.setAttribute
    Element.prototype.setAttribute = function (name, value) {
      if (this instanceof HTMLIFrameElement && name.toLowerCase() === 'srcdoc') { setTimeout(() => setAttribute.call(this, name, value), 1500); return }
      return setAttribute.call(this, name, value)
    }
  })
  await openFromWebsite(page)
  const first = await visiblePages(page)
  check('slow-paint control: the first sample after ready shows the first page', shows(first, 1), JSON.stringify(first))
  await context.close()
}

// Slice 3: cold opens and repeated proof jumps at both widths, with the
// browser's CPU throttled to stand in for a loaded or slower device. A cold
// open lasts until the first page's body shows ink; a jump until the card
// does; a close until the card is gone.
const quantiles = values => { const sorted = [...values].sort((a, b) => a - b); return { median: sorted[Math.floor(sorted.length / 2)], max: sorted.at(-1), runs: sorted.length } }
for (const kind of ['desktop', 'mobile']) {
  for (const cpu of [1, 4]) {
    const cold = [], firstPaint = [], jump = [], close = []
    for (let round = 0; round < rounds; round++) {
      const { context, page } = await visitor(kind, cpu)
      const started = Date.now()
      cold.push(await openFromWebsite(page))
      const readySample = await visiblePages(page)
      check(`${kind} cpu×${cpu} round ${round + 1}: the first sample after ready shows the first page`, shows(readySample, 1), JSON.stringify(readySample))
      firstPaint.push(Date.now() - started)
      for (let repeat = 0; repeat < 3; repeat++) {
        let at = Date.now()
        const card = await openCard(page, 'lem:refl')
        if (!cardShows(card)) throw new Error(`${kind} cpu×${cpu}: the card did not show`)
        jump.push(Date.now() - at)
        at = Date.now()
        await closeCard(page, 'lem:refl')
        close.push(Date.now() - at)
      }
      await context.close()
    }
    results.timings[`${kind} cpu×${cpu}`] = { coldOpenMs: quantiles(cold), firstSampleShownMs: quantiles(firstPaint), proofJumpMs: quantiles(jump), closeMs: quantiles(close) }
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
