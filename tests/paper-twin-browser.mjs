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
async function open(page, kind, path) {
  await reach(page, kind, lozenge(page, path))
  await lozenge(page, path).click()
  await throughInterface(page, 'lem:x', path)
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
  const alphaKey = (await keptCards()).find(card => card.path === 'checks/main/alpha.lean')
  const alpha = { id: `shape:paper-lean-${[alphaKey.page, alphaKey.path, alphaKey.line, alphaKey.endLine, alphaKey.label].join('|')}` }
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
  // Long lines wrap inside the card: no row runs past its text width, and
  // the last token of each long line shows ink on screen.
  {
    await revealCard(alpha.id)
    const srcdoc = await page.evaluate(id => [...document.querySelectorAll('.tl-shape:not(.tl-shape-background)[data-shape-id^="shape:paper-lean-"]')]
      .find(element => decodeURIComponent(element.dataset.shapeId) === id)?.querySelector('iframe')?.getAttribute('srcdoc') || '', alpha.id)
    const rows = [...srcdoc.matchAll(/<div class="l[^"]*"[^>]*><span class="n[^"]*"[^>]*>([^<]*)<\/span>(.*?)<\/div>/g)]
      .map(match => ({ number: match[1], text: match[2].replace(/<[^>]+>/g, '').replaceAll('&quot;', '"').replaceAll('&gt;', '>').replaceAll('&lt;', '<').replaceAll('&amp;', '&') }))
    const widths = await page.evaluate(texts => { const context = document.createElement('canvas').getContext('2d'); context.font = '12px ui-monospace,SFMono-Regular,Menlo,monospace'; return texts.map(text => context.measureText(text).width) }, rows.map(row => row.text))
    const textWidth = 560 - 58 - 10
    check(`${kind}: no row of the card runs past its text width`, widths.every(width => width <= textWidth), JSON.stringify(widths.map(Math.round)))
    // Rejoined, the rows are the file's lines; the long ones took continuation rows.
    const joined = []
    for (const row of rows) { if (/^\d+$/.test(row.number)) joined.push(row.text); else joined[joined.length - 1] += row.text }
    const served = await (await page.request.get(new URL('source/checks/main/alpha.lean', new URL(snapshotPath, origin)).href)).text()
    check(`${kind}: rejoined rows are the snapshot's file`, joined.join('\n') === served.replace(/\n$/, ''), JSON.stringify(joined.slice(5)))
    check(`${kind}: the long lines wrapped`, rows.length > joined.length, `${rows.length} rows for ${joined.length} lines`)
    // The last token of the long theorem: ink on screen where its row ends.
    const card = await page.evaluate(id => { const r = [...document.querySelectorAll('.tl-shape:not(.tl-shape-background)[data-shape-id^="shape:paper-lean-"]')]
      .find(element => decodeURIComponent(element.dataset.shapeId) === id).getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width } }, alpha.id)
    const zoom = card.w / 560
    const lastRow = rows.length - 1
    const tail = rows[lastRow].text.trimEnd()
    const tailStart = widths[lastRow] - (await page.evaluate(text => { const context = document.createElement('canvas').getContext('2d'); context.font = '12px ui-monospace,SFMono-Regular,Menlo,monospace'; return context.measureText(text).width }, tail.split(' ').at(-1)))
    const clip = { x: card.x + (58 + tailStart) * zoom, y: card.y + (64 + 10 + lastRow * 18) * zoom, width: Math.max(4, (widths[lastRow] - tailStart) * zoom), height: 18 * zoom }
    const view = widths && widths.length && page.viewportSize()
    const onScreen = clip.x >= 0 && clip.y >= 0 && clip.x + clip.width <= view.width && clip.y + clip.height <= view.height
    const ink = onScreen ? await page.evaluate(async base64 => {
      const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${base64}`)).blob())
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height); const context = canvas.getContext('2d'); context.drawImage(bitmap, 0, 0)
      // Ink is any pixel that stands out from the row's own background (its
      // most common colour): grey italic comments count, as a reader sees them.
      const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height)
      const counts = new Map()
      for (let i = 0; i < data.length; i += 4) { const key = `${data[i] >> 3},${data[i + 1] >> 3},${data[i + 2] >> 3}`; counts.set(key, (counts.get(key) || 0) + 1) }
      const [r0, g0, b0] = [...counts.entries()].sort((p, q) => q[1] - p[1])[0][0].split(',').map(v => Number(v) * 8 + 4)
      let ink = 0
      for (let i = 0; i < data.length; i += 4) if (Math.abs(data[i] - r0) + Math.abs(data[i + 1] - g0) + Math.abs(data[i + 2] - b0) > 60) ink++
      return ink / (data.length / 4)
    }, (await page.screenshot({ clip })).toString('base64')) : 0
    check(`${kind}: the long theorem's last token "${tail.split(' ').at(-1)}" shows on screen`, onScreen && ink > 0.01, JSON.stringify({ clip, ink }))
    // The reference at the end of the long comment sits on a continuation row and is its own link.
    const continued = await page.evaluate(id => [...document.querySelectorAll('.paper-lean-reference')]
      .filter(button => decodeURIComponent(button.dataset.card) === id && button.dataset.label === 'eq:one').map(button => button.getBoundingClientRect().y), alpha.id)
    check(`${kind}: the reference on a continuation row has its own link`, continued.length === 2 && Math.abs(continued[0] - continued[1]) > 1.5 * 18 * zoom, JSON.stringify({ continued, zoom }))
  }
  // A reference longer than a whole row (an unmapped 80-character label, 86
  // characters as written) wraps by character. Every piece is linked to the
  // same label; the first is its one keyboard stop and screen-reader name.
  {
    const LONG = 'eq:a-deliberately-long-label-with-no-cleveref-name-that-runs-past-any-card-row-x'
    await revealCard(alpha.id)
    const pieces = await page.evaluate(({ id, label }) => [...document.querySelectorAll('.paper-lean-reference')]
      .filter(button => decodeURIComponent(button.dataset.card) === id && button.dataset.label === label)
      .map(button => ({ piece: Number(button.dataset.piece), tab: button.tabIndex, hidden: button.getAttribute('aria-hidden'), name: button.getAttribute('aria-label'),
        box: (({ x, y, width, height }) => ({ x, y, width, height }))(button.getBoundingClientRect()) })), { id: alpha.id, label: LONG })
    check(`${kind}: the oversized reference wraps into linked pieces`, pieces.length >= 2 && new Set(pieces.map(piece => Math.round(piece.box.y))).size === pieces.length, JSON.stringify(pieces))
    check(`${kind}: only its first piece is a keyboard stop and a named destination`, pieces.filter(piece => piece.tab >= 0 && !piece.hidden && piece.name).length === 1
      && pieces.find(piece => piece.piece === 0)?.tab >= 0 && pieces.filter(piece => piece.piece > 0).every(piece => piece.tab === -1 && piece.hidden === 'true'), JSON.stringify(pieces))
    // Its trailing characters show ink: the last piece's final two characters.
    const lastPiece = pieces.sort((p, q) => p.box.y - q.box.y).at(-1)
    const clip = { x: lastPiece.box.x + lastPiece.box.width - Math.min(lastPiece.box.width, lastPiece.box.height * 1.2), y: lastPiece.box.y, width: Math.min(lastPiece.box.width, lastPiece.box.height * 1.2), height: lastPiece.box.height }
    const view = page.viewportSize()
    const inside = clip.x >= 0 && clip.x + clip.width <= view.width && clip.y >= 0 && clip.y + clip.height <= view.height
    const trailingInk = inside ? await page.evaluate(async base64 => {
      const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${base64}`)).blob())
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height); const context = canvas.getContext('2d'); context.drawImage(bitmap, 0, 0)
      const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height)
      const counts = new Map()
      for (let i = 0; i < data.length; i += 4) { const key = `${data[i] >> 3},${data[i + 1] >> 3},${data[i + 2] >> 3}`; counts.set(key, (counts.get(key) || 0) + 1) }
      const [r0, g0, b0] = [...counts.entries()].sort((p, q) => q[1] - p[1])[0][0].split(',').map(v => Number(v) * 8 + 4)
      let ink = 0
      for (let i = 0; i < data.length; i += 4) if (Math.abs(data[i] - r0) + Math.abs(data[i + 1] - g0) + Math.abs(data[i + 2] - b0) > 60) ink++
      return ink / (data.length / 4)
    }, (await page.screenshot({ clip })).toString('base64')) : 0
    check(`${kind}: the oversized reference's last characters show on screen`, inside && trailingInk > 0.01, JSON.stringify({ clip, trailingInk }))
    // Pointer on a later piece and keyboard on the first both reach the
    // label's page: it is uncited, so its page's top comes to the top of view.
    const pageTop = () => page.evaluate(() => document.querySelector('[data-shape-id="shape:paper-page-0"]:not(.tl-shape-background)')?.getBoundingClientRect().y)
    for (const how of ['pointer', 'keyboard']) {
      await revealCard(alpha.id)
      const index = await page.evaluate(({ id, label, first }) => [...document.querySelectorAll('.paper-lean-reference')]
        .findIndex(button => decodeURIComponent(button.dataset.card) === id && button.dataset.label === label && (first ? button.dataset.piece === '0' : button.dataset.piece !== '0')),
        { id: alpha.id, label: LONG, first: how === 'keyboard' })
      const handle = page.locator('.paper-lean-reference').nth(index)
      // Where focus is: never on a piece hidden from assistive technology.
      const focused = () => page.evaluate(() => { const element = document.activeElement
        const box = element?.getBoundingClientRect()
        return { tag: element?.tagName, cls: element?.className || '', hidden: element?.getAttribute('aria-hidden'), name: element?.getAttribute('aria-label'), piece: element?.dataset?.piece ?? null,
          label: element?.dataset?.label ?? null, visible: !!box && box.width > 0 && box.right > 0 && box.bottom > 0 && box.left < window.innerWidth && box.top < window.innerHeight } })
      // The destination: this label is uncited, so focus lands on the paper region.
      const atDestination = state => state.tag === 'SECTION' && !!state.name && state.visible && state.hidden !== 'true'
      if (how === 'pointer') {
        const box = await handle.boundingBox()
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
        await page.mouse.down()
        const during = await focused()
        await page.mouse.up()
        await page.waitForTimeout(400)
        const after = await focused()
        check(`${kind}: pointer: pressing a continuation piece does not focus it`, during.hidden !== 'true' && (during.piece === null || during.piece === '0'), JSON.stringify(during))
        check(`${kind}: pointer: after activation focus is on the destination, visible and named`, atDestination(after), JSON.stringify(after))
      } else {
        await handle.focus(); await page.keyboard.press('Enter')
        await page.waitForTimeout(400)
        const after = await focused()
        check(`${kind}: keyboard: focus moves to the destination, visible and named`, atDestination(after), JSON.stringify(after))
        // From there, Tab and Shift+Tab only ever land on something visible
        // and not hidden: never on an off-screen close control or reference.
        const landings = []
        for (const key of ['Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab']) {
          await page.keyboard.press(key)
          landings.push({ key, ...(await focused()) })
        }
        const stray = landings.filter(state => state.tag !== 'BODY' && (!state.visible || state.hidden === 'true'))
        check(`${kind}: keyboard: Tab and Shift+Tab never land on an invisible or hidden control`, stray.length === 0, JSON.stringify(stray.length ? stray : landings.map(state => state.cls.split(' ')[0] || state.tag)))
      }
      const top = await pageTop()
      check(`${kind}: ${how}: the oversized reference goes to its label's page`, top !== undefined && top > 0 && top < 140, JSON.stringify({ how, top }))
    }
  }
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
