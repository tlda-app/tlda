#!/usr/bin/env node
// Signed-out check that a staged paper using cleveref shows its Lean
// citations and card references as \Cref prints them.
// node tests/paper-cref-browser.mjs <site origin> <snapshot path> <JSON {label: expected \Cref text}>
import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const [origin, snapshotPath, expectedJson] = process.argv.slice(2)
const expected = JSON.parse(expectedJson)
const results = []
const check = (name, condition, detail = '') => { results.push({ name, ok: !!condition, detail }); assert.ok(condition, `${name} ${detail}`) }
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {})
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })).newPage()
await page.goto(new URL('app.html', new URL(snapshotPath, origin)).href)
await page.waitForFunction(() => document.documentElement.dataset.paperReady === 'true')
for (const [label, name] of Object.entries(expected)) {
  const text = (await page.locator(`.paper-lean-citation[data-label="${label}"]`).textContent()).replace(/\s*⚠\s*$/, '').trim()
  check(`${label}: its citation reads Lean · ${name}`, text === `Lean · ${name}`, JSON.stringify(text))
}
// A card's reference to another label reads as that label's \Cref text.
const [cardLabel, referred] = JSON.parse(process.env.CARD_REFERENCE || '["key:succ","thm:base"]')
await page.locator(`.paper-lean-citation[data-label="${cardLabel}"]`).click()
await page.waitForSelector('[data-shape-id^="shape:paper-lean-"] iframe')
const srcdoc = await page.evaluate(() => document.querySelector('[data-shape-id^="shape:paper-lean-"]:not(.tl-shape-background) iframe').getAttribute('srcdoc'))
check(`${cardLabel}: the card is headed by its \\Cref text`, srcdoc.includes(`<b>${expected[cardLabel]} `), srcdoc.match(/<b>[^<]*<\/b>/)?.[0])
check(`${cardLabel}: its reference to ${referred} reads ${expected[referred]}`, srcdoc.includes(`<span class="r">${expected[referred]}</span>`))
check(`${cardLabel}: that reference is a link`, await page.locator(`.paper-lean-reference[data-label="${referred}"]`).count() >= 1)
await browser.close()
console.log(JSON.stringify(results, null, 2))
