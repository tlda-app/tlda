#!/usr/bin/env node
// A collapsed fold lays out exactly as it did before it carried the floating
// collapse: the control's left gutter is reserved only while the fold is open.
//
// Runs against the real app served by `tlda-dev serve --loopback`, on the
// recorded events tests/fold-collapse-reachable.browser.mjs uses, seeded and
// opened the same way. Run it once against a build of origin/main to record the
// baseline, then against the branch build with that baseline:
//
//   node tests/fold-collapse-gutter.browser.mjs --url http://127.0.0.1:PORT \
//     --fleet-db DIR/<branch>/fleet.db --project NAME --label main \
//     --out main.json --shots SHOTS
//   node tests/fold-collapse-gutter.browser.mjs --url http://127.0.0.1:PORT2 \
//     --fleet-db DIR2/<branch>/fleet.db --project NAME --label branch \
//     --out branch.json --shots SHOTS --baseline main.json
//
// For each fold it records, relative to the chat log's left edge, the fold's
// border-box x and the x of its leftmost visible text, collapsed and then open,
// and screenshots the fold in both states. With --baseline it requires both
// collapsed x values to equal the baseline's and the collapsed screenshot to
// match the baseline's pixel for pixel.

import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

import { FOLDS, openChat, seed } from './fold-collapse-reachable.browser.mjs'

const require = createRequire(import.meta.url)
const { chromium } = require('playwright')

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name)
  return i > 0 ? process.argv[i + 1] : fallback
}

const url = arg('--url')
const fleetDb = arg('--fleet-db')
const project = arg('--project')
const label = arg('--label')
const out = arg('--out')
const shots = arg('--shots')
const baselinePath = arg('--baseline')
if (!url || !fleetDb || !label || !out || !shots) {
  console.error('usage: fold-collapse-gutter.browser.mjs --url URL --fleet-db PATH --label NAME --out FILE.json --shots DIR [--project NAME] [--baseline FILE.json]')
  process.exit(2)
}

// The fold's geometry against the chat log, with the fold's top scrolled to
// the top of the log so the screenshot starts at the fold.
async function measure(fold) {
  return fold.evaluate(el => {
    const log = el.closest('.fleet-chat-log')
    log.scrollTop += el.getBoundingClientRect().top - log.getBoundingClientRect().top - 4
    const l = log.getBoundingClientRect()
    const f = el.getBoundingClientRect()
    let textX = Infinity
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.textContent.trim() || n.parentElement.closest('.fold-collapse-shell')) continue
      const range = document.createRange()
      range.selectNodeContents(n)
      for (const r of range.getClientRects()) if (r.width > 0 && r.height > 0) textX = Math.min(textX, r.left)
    }
    const clipBottom = Math.min(f.bottom, l.bottom)
    return {
      x: +(f.left - l.left).toFixed(2),
      textX: +(textX - l.left).toFixed(2),
      width: +f.width.toFixed(2),
      height: +f.height.toFixed(2),
      clip: { x: l.left, y: f.top - 2, width: l.width, height: clipBottom - f.top + 4 },
    }
  })
}

async function main() {
  await seed(fleetDb)
  const browser = await chromium.launch()
  const page = await openChat(browser, url, project)
  // The chat is translucent over the canvas, and the scratch document behind
  // it renders on its own schedule, so it would make screenshots of the same
  // fold differ between two previews. Hide every other shape on both builds.
  await page.addStyleTag({ content: '.tl-shape:not(:has(.fleet-chat-log)) { visibility: hidden !important; }' })
  await page.waitForTimeout(300)
  const results = []
  for (const [i, spec] of FOLDS.entries()) {
    const fold = page.locator(`.fleet-chat-log ${spec.fold}`).first()
    await fold.scrollIntoViewIfNeeded()
    if (await spec.isOpen(fold)) throw new Error(`${spec.name} is open before the check opened it`)
    await page.waitForTimeout(300)
    const collapsed = await measure(fold)
    await page.waitForTimeout(200)
    const collapsedShot = path.join(shots, `${label}-fold-${i + 1}-collapsed.png`)
    await page.screenshot({ path: collapsedShot, clip: collapsed.clip })
    await spec.open(fold)
    await page.waitForTimeout(400)
    if (!await spec.isOpen(fold)) throw new Error(`${spec.name} did not open`)
    const open = await measure(fold)
    await page.waitForTimeout(200)
    const openShot = path.join(shots, `${label}-fold-${i + 1}-open.png`)
    await page.screenshot({ path: openShot, clip: open.clip })
    results.push({ name: spec.name, collapsed, open, collapsedShot, openShot })
    console.log(`${label} ${spec.name}: collapsed x=${collapsed.x} textX=${collapsed.textX} w=${collapsed.width} h=${collapsed.height}; open x=${open.x} textX=${open.textX} w=${open.width} h=${open.height}`)
  }
  writeFileSync(out, JSON.stringify(results, null, 2))

  let failed = 0
  if (baselinePath) {
    const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'))
    for (const r of results) {
      const b = baseline.find(x => x.name === r.name)
      const problems = []
      if (!b) problems.push('no baseline entry')
      else {
        for (const k of ['x', 'textX', 'width', 'height']) {
          if (Math.abs(r.collapsed[k] - b.collapsed[k]) > 0.01) problems.push(`collapsed ${k} ${r.collapsed[k]} vs baseline ${b.collapsed[k]}`)
        }
        const diff = await comparePngs(page, b.collapsedShot, r.collapsedShot)
        if (diff) problems.push(`collapsed screenshot differs from baseline: ${diff}`)
      }
      if (problems.length) failed++
      console.log(problems.length
        ? `FAIL ${r.name}: ${problems.join('; ')}`
        : `PASS ${r.name}: collapsed x=${r.collapsed.x} textX=${r.collapsed.textX} equal to baseline and screenshot identical; open textX ${b.open.textX} -> ${r.open.textX}`)
    }
  }
  await browser.close()
  process.exit(failed ? 1 : 0)
}

// Pixel comparison in the browser's own decoder: null when identical, else a
// description of the difference.
async function comparePngs(page, a, b) {
  const [da, db] = [a, b].map(p => `data:image/png;base64,${readFileSync(p).toString('base64')}`)
  return page.evaluate(async ([da, db]) => {
    const load = src => new Promise((resolve, reject) => { const i = new Image(); i.onload = () => resolve(i); i.onerror = reject; i.src = src })
    const [ia, ib] = await Promise.all([load(da), load(db)])
    if (ia.width !== ib.width || ia.height !== ib.height) return `size ${ia.width}x${ia.height} vs ${ib.width}x${ib.height}`
    const px = img => { const c = document.createElement('canvas'); c.width = img.width; c.height = img.height; const g = c.getContext('2d'); g.drawImage(img, 0, 0); return g.getImageData(0, 0, c.width, c.height).data }
    const [pa, pb] = [px(ia), px(ib)]
    let n = 0
    for (let k = 0; k < pa.length; k += 4) if (pa[k] !== pb[k] || pa[k + 1] !== pb[k + 1] || pa[k + 2] !== pb[k + 2] || pa[k + 3] !== pb[k + 3]) n++
    return n ? `${n} of ${pa.length / 4} pixels differ` : null
  }, [da, db])
}

main().catch(err => { console.error(err); process.exit(1) })
