#!/usr/bin/env node
// The workspace's paper view shows the published reader's Lean citations and
// cards, and keeps its own Back to paper and quote controls.
// node workspace-paper-browser.mjs <origin> <project> <JSON {label: expected \Cref text}> [<card label> <referred label> [<differs label>]] [--shots DIR]
import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const args = process.argv.slice(2)
const shots = args.includes('--shots') ? args.splice(args.indexOf('--shots'), 2)[1] : null
const [origin, project, expectedJson, cardLabel = 'key:succ', referred = 'thm:base', differsLabel = ''] = args
const expected = JSON.parse(expectedJson)
const results = []
const check = (name, condition, detail = '') => {
  results.push({ name, ok: !!condition, detail })
  if (!condition) { console.log(JSON.stringify(results, null, 2)); assert.fail(`${name} ${detail}`) }
}
const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
const page = await context.newPage()
// An isolated test identity on a sandbox server.
await page.goto(`${origin}/?project=${encodeURIComponent(project)}&name=workspace-tester`)
// The main canvas; a docview panel can show the same page again.
const MAIN = ':not(.fleet-docview *)'
const citation = label => page.locator(`.paper-lean-citation[data-label="${label}"]${MAIN}`)
try {
  await page.waitForSelector('.paper-lean-citation', { timeout: 60000 })
} catch {
  check('the workspace paper page shows the reader\'s Lean citations', false, `no .paper-lean-citation; anchors: ${JSON.stringify(await page.$$eval('a[data-block]', as => as.map(a => a.textContent)))}`)
}
// Names: as \Cref prints them, as the published reader shows them.
await page.waitForFunction(() => [...document.querySelectorAll('.paper-lean-citation')].some(b => b.textContent.includes('·')), null, { timeout: 15000 }).catch(() => {})
for (const [label, name] of Object.entries(expected)) {
  const text = (await citation(label).textContent()).replace(/\s*⚠\s*$/, '').trim()
  check(`${label}: its citation reads Lean · ${name}`, text === `Lean · ${name}`, JSON.stringify(text))
}
// The reader's appearance: transparent, light, nothing heavier.
const style = await citation(cardLabel).evaluate(b => { const s = getComputedStyle(b); return { background: s.backgroundColor, border: s.borderStyle, fontSize: s.fontSize, opacity: s.opacity, fontWeight: s.fontWeight } })
check('the citation is transparent and light, as in the reader', style.background === 'rgba(0, 0, 0, 0)' && style.border === 'none' && style.fontSize === '12px' && style.opacity === '0.7' && Number(style.fontWeight) <= 400, JSON.stringify(style))
check('citations of one passage share one group', await page.locator('.paper-lean-citation-group').count() >= 1)
check('the preview eye still sits before each citation', await page.$$eval(`.paper-lean-citation${MAIN}`, bs => bs.every(b => b.previousElementSibling?.classList.contains('tlda-preview-eye'))))
if (differsLabel) {
  const warning = await citation(differsLabel).locator('.paper-lean-warning').getAttribute('aria-label').catch(() => null)
  check(`${differsLabel}: a diverging quotation is a quiet warning on its citation`, warning === 'The quotation differs from the paper.', String(warning))
}
if (shots) await page.screenshot({ path: `${shots}/${project}-citations.png` })

// Opening a citation puts the reader's card leaf on the canvas.
const cards = page.locator(`.tl-shape[data-shape-type="inline-doc"]${MAIN}`)
// Cards persist: close any an earlier run left, so this run opens its own.
for (const close of await page.locator(`.tl-shape[data-shape-id^="shape:paper-lean-"]${MAIN} [title="Close"]`).all()) await close.dispatchEvent('pointerdown')
await page.waitForTimeout(500)
const ids = () => cards.evaluateAll(shapes => shapes.map(shape => shape.dataset.shapeId))
const before = await cards.count(), opened = await ids()
await citation(cardLabel).click()
await page.waitForFunction(n => document.querySelectorAll('.tl-shape[data-shape-type="inline-doc"]:not(.fleet-docview *)').length > n, before, { timeout: 15000 })
const cardShapeId = (await ids()).find(id => !opened.includes(id))
const card = page.locator(`[data-shape-id="${cardShapeId}"]${MAIN}`)
check('the card has the citation\'s own identity', /^shape:paper-lean-/.test(cardShapeId || ''), cardShapeId)
const frame = card.locator('iframe[srcdoc]')
await frame.waitFor({ timeout: 20000 })
await page.waitForFunction(id => document.querySelector(`[data-shape-id="${id}"]:not(.fleet-docview *) iframe[srcdoc]`)?.getAttribute('srcdoc').includes('<b>'), cardShapeId)
// Names arrive with the current build's theorem map; give them a moment.
await page.waitForFunction(([id, name]) => document.querySelector(`[data-shape-id="${id}"]:not(.fleet-docview *) iframe[srcdoc]`)?.getAttribute('srcdoc').includes(`<b>${name} `), [cardShapeId, expected[cardLabel]], { timeout: 10000 }).catch(() => {})
const srcdoc = await frame.getAttribute('srcdoc')
check(`${cardLabel}: the card is headed by its \\Cref text`, srcdoc.includes(`<b>${expected[cardLabel]} `), srcdoc.match(/<b>[^<]*<\/b>/)?.[0])
check(`${cardLabel}: its reference to ${referred} reads ${expected[referred]}`, srcdoc.includes(`<span class="r">${expected[referred]}</span>`))
check(`${cardLabel}: its cited lines are marked`, /class="l c"/.test(srcdoc))
check('the card leaf is inert', (await frame.getAttribute('sandbox')) === '')
// Return-to-paper and quote controls, kept.
const back = card.getByRole('button', { name: 'Back to paper' })
check('the card keeps Back to paper', await back.count() === 1 && await back.isEnabled())
// The quotation is checked after the file arrives.
await page.waitForFunction(id => /Quoted text matches|Quote differs|Quote could not be placed|Author commentary/.test(document.querySelector(`[data-shape-id="${id}"]:not(.fleet-docview *)`)?.textContent || ''), cardShapeId, { timeout: 20000 }).catch(() => {})
const cardText = await card.textContent()
check('the card keeps its quote result', /Quoted text matches|Quote differs|Quote could not be placed|Author commentary/.test(cardText), cardText.slice(0, 200))
if (shots) await page.screenshot({ path: `${shots}/${project}-card.png` })

// One citation, one card.
await citation(cardLabel).click()
await page.waitForTimeout(500)
check('opening the citation again opens no second card', await cards.count() === before + 1, String(await cards.count()))

// Back to paper: pan the passage away, then return to it.
// Off screen, a page's links are not drawn at all.
const passageY = async () => (await citation(cardLabel).boundingBox({ timeout: 3000 }).catch(() => null))?.y ?? null
// Pan right until the card's left edge is at the screen's left: the paper is then off screen.
await page.mouse.move(700, 450)
for (let i = 0; i < 40; i++) {
  const box = await card.boundingBox()
  if (!box || box.x < 40) break
  await page.mouse.wheel(Math.min(400, box.x - 20), 0)
  await page.waitForTimeout(100)
}
await page.waitForTimeout(400)
const away = await citation(cardLabel).boundingBox({ timeout: 3000 }).catch(() => null)
check('panned away: the passage\'s citation is off screen', !away || away.x + away.width < 0, JSON.stringify(away))
await back.click()
await citation(cardLabel).waitFor({ timeout: 10000 }).catch(() => {})
await page.waitForTimeout(500)
const returned = await passageY()
const returnedX = (await citation(cardLabel).boundingBox({ timeout: 3000 }).catch(() => null))?.x ?? null
check('Back to paper brings the passage into view', returned !== null && returned > 0 && returned < 900 && returnedX !== null && returnedX > 0 && returnedX < 1440, JSON.stringify({ returned, returnedX }))

if (differsLabel) {
  const open = await ids()
  await citation(differsLabel).click()
  await page.waitForFunction(n => document.querySelectorAll('.tl-shape[data-shape-type="inline-doc"]:not(.fleet-docview *)').length > n, before + 1, { timeout: 15000 })
  const differingId = (await ids()).find(id => !open.includes(id))
  const differing = page.locator(`[data-shape-id="${differingId}"]${MAIN}`)
  // Off screen, tldraw hides a shape; its content is still there.
  await differing.getByText('Quote differs').waitFor({ state: 'attached', timeout: 20000 })
  const text = await differing.textContent()
  check(`${differsLabel}: the card keeps the quote comparison`, /Quote differs/.test(text) && /Paper/.test(text) && /File quotes/.test(text), text.slice(0, 300))
  const leaf = await differing.locator('iframe[srcdoc]').getAttribute('srcdoc')
  check(`${differsLabel}: the card's leaf carries the quiet warning`, leaf.includes('class="w" role="note"') && leaf.includes('The quotation differs from the paper.'))
  if (shots) await page.screenshot({ path: `${shots}/${project}-differs.png` })
}

// A card is a shape: it persists across reload, and × deletes it.
await page.waitForTimeout(1500)
await page.reload()
await page.waitForSelector(`[data-shape-id="${cardShapeId}"]${MAIN}`, { timeout: 60000 })
check('the card persists across reload', true)
await page.locator(`[data-shape-id="${cardShapeId}"]${MAIN} [title="Close"]`).first().dispatchEvent('pointerdown')
await page.waitForTimeout(800)
check('× deletes the card', await page.locator(`[data-shape-id="${cardShapeId}"]${MAIN}`).count() === 0)
check('no ?lean= or history coupling in the URL', !/[?&]lean=/.test(page.url()), page.url())
await browser.close()
console.log(JSON.stringify(results, null, 2))
console.log(`${results.filter(r => r.ok).length}/${results.length} passed`)
