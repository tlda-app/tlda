#!/usr/bin/env node
// A claim's card actions in a published paper, at phone width and on a
// desktop: every mapped passage, Source and Back sits fully on screen and
// inside its own row, however many passages the claim maps. Nothing outside
// the snapshot is requested.
//
// Serve a staged snapshot (bin/stage-paper-snapshot.mjs --include-upstream)
// with server/serve-static-dir.mjs, then run:
//   node tests/paper-passage-row-browser.mjs <site origin> <snapshot path> <label> <mapped passage count>
import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const [origin, snapshotPath, label, countArg] = process.argv.slice(2)
const expected = Number(countArg)
if (!label || !Number.isSafeInteger(expected) || expected < 1) {
  console.error('usage: paper-passage-row-browser.mjs <origin> <snapshot path> <label> <mapped passage count>')
  process.exit(2)
}
const snapshot = new URL(snapshotPath, origin).href
const results = []
const check = (name, condition, detail = '') => {
  results.push({ name, ok: !!condition, detail: String(detail).slice(0, 600) })
  if (!condition) { console.log(JSON.stringify(results, null, 2)); assert.fail(`${name} ${detail}`) }
}
process.on('exit', code => { if (code) console.log(JSON.stringify(results, null, 2)) })

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {})
const viewports = {
  phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 },
  desktop: { viewport: { width: 1440, height: 900 } },
}
for (const [name, options] of Object.entries(viewports)) {
  const context = await browser.newContext({ ...options, serviceWorkers: 'block' })
  await context.route('**/*', route => {
    const url = route.request().url()
    return url.startsWith(snapshot) || /^(?:data|blob):/.test(url) ? route.continue() : route.abort('blockedbyclient')
  })
  const page = await context.newPage()
  await page.goto(new URL('app.html', snapshot).href)
  await page.waitForFunction(() => document.documentElement.dataset.paperReady === 'true', null, { timeout: 60000 })
  const recenter = page.locator('.paper-recenter input')
  if (!await recenter.isChecked()) await recenter.check()
  await page.locator(`.paper-lean-citation[data-label="${label}"]`).click()
  const passages = page.locator('.paper-lean-card-actions .paper-lean-action[data-upstream]')
  await passages.first().waitFor({ state: 'attached', timeout: 15000 })
  await page.waitForTimeout(600)
  const layout = await page.evaluate(() => {
    const rect = node => { const r = node.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom } }
    return {
      width: window.innerWidth,
      height: window.innerHeight,
      buttons: [...document.querySelectorAll('.paper-lean-card-actions .paper-lean-action')].map(button => {
        const card = document.querySelector(`[data-shape-id="${button.parentElement.dataset.card}"]:not(.tl-shape-background)`)
        return { text: button.textContent, passage: button.hasAttribute('data-upstream'), box: rect(button), row: rect(button.parentElement), card: card && rect(card) }
      }),
    }
  })
  const round = box => Object.fromEntries(Object.entries(box).map(([key, value]) => [key, Math.round(value)]))
  const detail = JSON.stringify(layout.buttons.map(button => ({ text: button.text, box: round(button.box), row: round(button.row) })))
  check(`${name}: the card offers each of the ${expected} mapped passages`, layout.buttons.filter(button => button.passage).length === expected, detail)
  check(`${name}: Source and Back are offered`, ['Source', 'Back to paper'].every(text => layout.buttons.some(button => button.text === text)), detail)
  const off = layout.buttons.filter(({ box }) => box.left < 0 || box.right > layout.width || box.top < 0 || box.bottom > layout.height)
  check(`${name}: every action sits fully on screen (${layout.width}×${layout.height})`, off.length === 0, JSON.stringify(off.map(button => ({ text: button.text, box: round(button.box) }))))
  const outside = layout.buttons.filter(({ box, row }) => box.left < row.left - 0.5 || box.right > row.right + 0.5 || box.top < row.top - 0.5 || box.bottom > row.bottom + 0.5)
  check(`${name}: every action sits inside its row`, outside.length === 0, JSON.stringify(outside.map(button => ({ text: button.text, box: round(button.box), row: round(button.row) }))))
  // A passage is an action beside the card, not over it: the card's own
  // statement, status and Uses rows stay readable.
  const covering = layout.buttons.filter(({ passage, box, card }) => passage && card
    && box.left < card.right && box.right > card.left && box.top < card.bottom && box.bottom > card.top)
  check(`${name}: no passage covers the card's own text`, covering.length === 0, JSON.stringify(covering.map(button => ({ text: button.text, box: round(button.box), card: round(button.card) }))))
  // A passage's Back names what is where it returns: the interface, then,
  // once Source has taken the interface's place, the source.
  await passages.first().dispatchEvent('click')
  const passageBack = page.locator('.paper-lean-card-actions button', { hasText: /^Back to (interface|source)$|^Back$/ })
  await passageBack.first().waitFor({ state: 'attached', timeout: 15000 })
  const beforeSource = await passageBack.first().textContent()
  await page.locator('.paper-lean-card-actions button', { hasText: /^Source$/ }).first().dispatchEvent('click')
  await page.waitForFunction(() => ![...document.querySelectorAll('.paper-lean-close')].some(close => close.dataset.card.endsWith('interface')), null, { timeout: 15000 })
  await page.waitForTimeout(300)
  const afterSource = await passageBack.first().textContent()
  check(`${name}: a passage's Back names the card it returns to`, beforeSource === 'Back to interface' && afterSource === 'Back to source', JSON.stringify({ beforeSource, afterSource }))
  await context.close()
}
await browser.close()
console.log(JSON.stringify(results, null, 2))
console.log(`${results.length}/${results.length} passed`)
