#!/usr/bin/env node
// Two Lean files cite one label at one line; one Lean line refers to two
// labels. node tests/paper-twin-browser.mjs <site origin> <snapshot path>
import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const [origin, snapshotPath] = process.argv.slice(2)
const app = new URL('app.html', new URL(snapshotPath, origin)).href
const results = []
const check = (name, condition, detail = '') => { results.push({ name, ok: !!condition, detail }); assert.ok(condition, `${name} ${detail}`) }
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {})
const widths = { desktop: { viewport: { width: 1440, height: 900 } }, mobile: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 } }

const cards = page => page.evaluate(() => [...document.querySelectorAll('.tl-shape:not(.tl-shape-background)[data-shape-id^="shape:paper-lean-"]')]
  .map(shape => ({ id: decodeURIComponent(shape.dataset.shapeId), srcdoc: shape.querySelector('iframe')?.getAttribute('srcdoc') || '' })))
const lozenge = (page, path) => page.locator(`.paper-lean-citation[data-label="lem:x"][data-path="${path}"]`)
const ready = page => page.waitForFunction(() => document.documentElement.dataset.paperReady === 'true')
// Opening a card on a phone recentres on it; the next lozenge is reached by panning back.
async function reach(page, kind, locator) {
  const { width, height } = widths[kind].viewport
  await page.mouse.move(width / 2, height / 2)
  for (let step = 0; step < 40; step++) {
    const box = await locator.count() ? await locator.boundingBox() : null
    if (box && box.x >= 0 && box.x + box.width <= width && box.y > 60 && box.y + box.height < height) return
    await page.mouse.wheel(box ? (box.x < 0 ? -150 : box.x + box.width > width ? 150 : 0) : -150, box ? (box.y < 60 ? -150 : box.y > height ? 150 : 0) : 0)
    await page.waitForTimeout(80)
  }
}
async function open(page, kind, path) {
  await reach(page, kind, lozenge(page, path))
  await lozenge(page, path).click()
  // The kept card list says what is open, whether or not a card is in view.
  await page.waitForFunction(path => Object.keys(localStorage).filter(key => key.startsWith('tlda-paper:'))
    .some(key => (JSON.parse(localStorage.getItem(key)).cards || []).some(card => card.path === path)), path)
  await page.waitForTimeout(300)
}

for (const kind of ['desktop', 'mobile']) {
  const context = await browser.newContext({ ...widths[kind], serviceWorkers: 'block' })
  const page = await context.newPage()
  await page.goto(app)
  await ready(page)
  check(`${kind}: two citations of one label at one line are two lozenges`, await lozenge(page, 'checks/main/alpha.lean').count() === 1 && await lozenge(page, 'checks/main/beta.lean').count() === 1)
  const [a, b] = [await lozenge(page, 'checks/main/alpha.lean').boundingBox(), await lozenge(page, 'checks/main/beta.lean').boundingBox()]
  check(`${kind}: they sit side by side, not on top of each other`, a && b && (a.x + a.width <= b.x || b.x + b.width <= a.x), JSON.stringify({ a, b }))
  await open(page, kind, 'checks/main/alpha.lean')
  await open(page, kind, 'checks/main/beta.lean')
  const keptCards = () => page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('tlda-paper:')).flatMap(key => JSON.parse(localStorage.getItem(key)).cards || []))
  await open(page, kind, 'checks/main/alpha.lean')
  check(`${kind}: opening one again opens the same card`, (await keptCards()).length === 2, JSON.stringify(await keptCards()))
  const alpha = { id: `shape:paper-lean-${['main-page-1.svg', 'checks/main/alpha.lean', 2, 5, 'lem:x'].join('|')}` }
  // Two references on one line: each link covers its own reference. Bring the
  // whole card into view first, as a reader would.
  const revealCard = async id => {
    const { width, height } = widths[kind].viewport
    await page.mouse.move(width / 2, height / 2)
    for (let step = 0; step < 60; step++) {
      const box = await page.evaluate(id => { const shape = [...document.querySelectorAll('.tl-shape:not(.tl-shape-background)[data-shape-id^="shape:paper-lean-"]')]
        .find(element => decodeURIComponent(element.dataset.shapeId) === id); const r = shape?.getBoundingClientRect(); return r && { x: r.x, y: r.y, w: r.width, h: r.height } }, id)
      if (box && box.x >= 0 && box.x + Math.min(box.w, width) <= width && box.y >= 60 && box.y + Math.min(box.h, height - 60) <= height) return
      await page.mouse.wheel(box ? (box.x + Math.min(box.w, width) > width ? 120 : box.x < 0 ? -120 : 0) : 150, box ? (box.y < 60 ? -120 : box.y + Math.min(box.h, height - 60) > height ? 120 : 0) : 0)
      await page.waitForTimeout(80)
    }
  }
  await revealCard(alpha.id)
  const links = await page.evaluate(id => [...document.querySelectorAll('.paper-lean-reference')].filter(button => decodeURIComponent(button.dataset.card) === id)
    .map(button => ({ label: button.dataset.label, box: (({ x, y, width, height }) => ({ x, y, width, height }))(button.getBoundingClientRect()) })), alpha.id)
  const sameLine = links.filter(link => links.some(other => other !== link && Math.abs(other.box.y - link.box.y) < 1))
  check(`${kind}: two references on one line are two links`, sameLine.length === 2 && new Set(sameLine.map(link => link.label)).size === 2, JSON.stringify(links))
  const [left, right] = [...sameLine].sort((p, q) => p.box.x - q.box.x)
  check(`${kind}: their targets do not overlap`, left.box.x + left.box.width <= right.box.x + 0.5, JSON.stringify({ left, right }))
  // Each reference goes to its own label: lem:x centres the lemma; eq:one,
  // 6 cm further down the page, leaves the lemma well above the centre.
  const landed = {}
  for (const [how, label] of [['keyboard', 'lem:x'], ['pointer', 'eq:one']]) {
    await revealCard(alpha.id)
    // The reference on line 5: the lowest link on the card with that label.
    const target = await page.evaluate(({ id, label }) => {
      const buttons = [...document.querySelectorAll('.paper-lean-reference')]
      const mine = buttons.filter(button => decodeURIComponent(button.dataset.card) === id && button.dataset.label === label)
      const lowest = mine.sort((p, q) => q.getBoundingClientRect().y - p.getBoundingClientRect().y)[0]
      return buttons.indexOf(lowest)
    }, { id: alpha.id, label })
    if (target < 0) throw new Error(`${kind}: no ${label} link is drawn on the card`)
    const handle = page.locator('.paper-lean-reference').nth(target)
    if (how === 'pointer') await handle.click()
    else { await handle.focus(); await page.keyboard.press('Enter') }
    await page.waitForTimeout(400)
    landed[label] = (await lozenge(page, 'checks/main/alpha.lean').boundingBox()).y
  }
  const centre = widths[kind].viewport.height / 2
  check(`${kind}: keyboard: the lem:x reference goes to the lemma`, Math.abs(landed['lem:x'] + 10 - centre) < 40, JSON.stringify(landed))
  check(`${kind}: pointer: the eq:one reference goes to the equation below it`, centre - landed['eq:one'] > 120, JSON.stringify(landed))
  // Zoomed out to fit (tldraw's own Shift+1), both cards are drawn: each has
  // its own bytes, and neither covers the other.
  await page.mouse.click(widths[kind].viewport.width / 2, widths[kind].viewport.height - 40)
  await page.keyboard.press('Shift+1')
  await page.waitForTimeout(600)
  let open2 = await cards(page)
  const shownAlpha = open2.find(card => card.id.includes('|checks/main/alpha.lean|'))
  const shownBeta = open2.find(card => card.id.includes('|checks/main/beta.lean|'))
  check(`${kind}: each opens its own card with its own bytes`, open2.length === 2 && shownAlpha?.srcdoc.includes('first_companion') && !shownAlpha.srcdoc.includes('second_companion')
    && shownBeta?.srcdoc.includes('second_companion') && !shownBeta.srcdoc.includes('first_companion'), JSON.stringify(open2.map(card => card.id)))
  const boxes = await page.evaluate(() => [...document.querySelectorAll('.tl-shape:not(.tl-shape-background)[data-shape-id^="shape:paper-lean-"]')].map(shape => { const r = shape.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } }))
  check(`${kind}: the two cards do not cover each other`, boxes.length === 2 && (boxes[0].x + boxes[0].w <= boxes[1].x + 0.5 || boxes[1].x + boxes[1].w <= boxes[0].x + 0.5), JSON.stringify(boxes))
  // Closing one card leaves the other, through reload.
  const closeAlpha = page.locator('.paper-lean-close').nth(await page.evaluate(id => [...document.querySelectorAll('.paper-lean-close')].findIndex(button => decodeURIComponent(button.dataset.card) === id), alpha.id))
  await reach(page, kind, closeAlpha)
  await closeAlpha.click()
  await page.waitForTimeout(300)
  open2 = await cards(page)
  check(`${kind}: closing one card leaves the other`, open2.length === 1 && open2[0].id.includes('|checks/main/beta.lean|'), JSON.stringify(open2.map(card => card.id)))
  await page.reload()
  await ready(page)
  await page.waitForTimeout(400)
  const kept = await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('tlda-paper:')).map(key => JSON.parse(localStorage.getItem(key)).cards))
  check(`${kind}: after reload only the other card is kept`, kept.length === 1 && kept[0].length === 1 && kept[0][0].path === 'checks/main/beta.lean', JSON.stringify(kept))
  await context.close()
}
await browser.close()
console.log(JSON.stringify(results, null, 2))
