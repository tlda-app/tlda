#!/usr/bin/env node
// Signed-out check of a claim's Lean interface in a staged paper: the claim's
// lozenge opens its Lean statement and status beside the paper; its source and
// the check's evidence are one step deeper; Back to paper returns to where the
// reader was, also after a reload; on a phone an opened card lies under no
// citation link; a reopened claim's source goes Back to the latest place; a
// refused source leaves the interface open; zoomed out on a phone, card
// controls stay tappable inside their own cards, or the card zooms to itself,
// and no citation link is drawn over another or over a card's controls.
// Run against the synthetic Lean interface paper
// (tests/fixtures/lean-interface-paper), staged once per companion state.
// node tests/paper-lean-interface-browser.mjs <site origin> <JSON {state: snapshot path}>
// States: unchecked, partial, checked, failed, stale.
import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const [origin, pathsJson] = process.argv.slice(2)
const paths = JSON.parse(pathsJson)
const results = []
const check = (name, condition, detail = '') => {
  results.push({ name, ok: !!condition, detail })
  if (!condition) { console.log(JSON.stringify(results, null, 2)); assert.fail(`${name} ${detail}`) }
}
const STANDARD_TOOLCHAIN = 'leanprover/lean4:v4.36.0'
// What each state's two claims must show. `text` is matched in the status line.
const expected = {
  unchecked: { 'thm:exact': { status: 'not-checked', text: /^⚠ Not checked$/ }, 'thm:partial': { status: 'not-checked', text: /^⚠ Not checked$/ } },
  partial: { 'thm:exact': { status: 'checked', text: /^Checked at [0-9a-f]{12} · assumes Claims\.borrowed_lemma$/ }, 'thm:partial': { status: 'partial', text: /^⚠ Partial: the proof admits a gap \(sorry\)$/ } },
  checked: { 'thm:exact': { status: 'checked', text: /^Checked at [0-9a-f]{12} · assumes Claims\.borrowed_lemma$/ }, 'thm:partial': { status: 'checked', text: /^Checked at [0-9a-f]{12}$/ } },
  failed: { 'thm:exact': { status: 'check-failed', text: /^⚠ Check failed: checks\/main\/claims\.lean:12:39: error: type mismatch$/ }, 'thm:partial': { status: 'check-failed', text: /^⚠ Check failed: / } },
  stale: { 'thm:exact': { status: 'stale', text: /^⚠ Stale: checked at revision [0-9a-f]{12}; the Lean file has changed since$/ }, 'thm:partial': { status: 'stale', text: /^⚠ Stale: / } },
}
const declarations = { 'thm:exact': 'Claims.exact', 'thm:partial': 'Claims.partial_claim' }
const names = { 'thm:exact': 'Theorem 1', 'thm:partial': 'Theorem 2' }
// The author's `-- uses:` mappings in each claim's block of the fixture companion.
const mappings = { 'thm:exact': 3, 'thm:partial': 0 }

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {})
for (const [state, claims] of Object.entries(expected)) {
  if (!paths[state]) continue
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })).newPage()
  await page.goto(new URL('app.html', new URL(paths[state], origin)).href)
  await page.waitForFunction(() => document.documentElement.dataset.paperReady === 'true')
  const revision = await page.evaluate(() => fetch('manifest.json').then(r => r.json()).then(m => Object.values(m.documents)[0].sourceRevision))
  // Status is per attached endpoint only: nothing outside a card speaks for the paper.
  const outside = await page.evaluate(() => document.body.innerText)
  check(`${state}: no paper-level status`, !/verified|checked|partial|stale/i.test(outside), outside.slice(0, 200))
  for (const [label, want] of Object.entries(claims)) {
    const citation = page.locator(`.paper-lean-citation[data-label="${label}"]`)
    const before = await citation.boundingBox()
    await citation.click()
    const card = page.locator(`[data-shape-id^="shape:paper-lean-"][data-shape-id$="interface"]:not(.tl-shape-background)`)
      .filter({ has: page.locator(`iframe[title="${names[label]} · Lean interface"]`) })
    await card.locator('iframe').waitFor({ state: 'attached', timeout: 15000 })
    const cardId = await card.getAttribute('data-shape-id')
    const html = await card.locator('iframe').getAttribute('srcdoc')
    const view = await page.evaluate(source => {
      const doc = new DOMParser().parseFromString(source, 'text/html')
      const rows = Object.fromEntries([...doc.querySelectorAll('dt')].map(dt => [dt.textContent, dt.nextElementSibling.textContent]))
      const line = doc.querySelector('[data-status]')
      return { heading: doc.querySelector('header b').textContent, status: line.dataset.status, text: line.textContent, quiet: line.classList.contains('w'), rows }
    }, html)
    const tag = `${state} ${label}`
    check(`${tag}: the interface is headed by the claim's \\Cref name`, view.heading === names[label], view.heading)
    check(`${tag}: status ${want.status}`, view.status === want.status, view.status)
    check(`${tag}: status line reads as expected`, want.text.test(view.text), view.text)
    check(`${tag}: ${want.status === 'checked' ? 'checked is not a warning' : 'a non-checked status is the quiet warning'}`, view.quiet === (want.status !== 'checked'))
    check(`${tag}: check failed is never shown as partial`, want.status !== 'check-failed' || !/partial/i.test(view.text))
    check(`${tag}: names its declaration`, view.rows.Declaration === declarations[label], view.rows.Declaration)
    const recorded = state !== 'unchecked'
    check(`${tag}: shows the checked revision and toolchain`, recorded ? view.rows.Checked.includes(STANDARD_TOOLCHAIN) && /^revision [0-9a-f]{12} · /.test(view.rows.Checked) : view.rows.Checked === 'No check record.', view.rows.Checked)
    check(`${tag}: ${state === 'stale' ? 'shows' : 'has no'} the current revision`, state === 'stale' ? view.rows.Current === `revision ${revision.slice(0, 12)}` : view.rows.Current === undefined, String(view.rows.Current))
    if (want.status === 'checked' || want.status === 'partial' || want.status === 'stale') check(`${tag}: shows the statement Lean checked`, /^∀ \(n : Nat\), n (\+ 0 =|≤) n/.test(view.rows.Statement), view.rows.Statement)
    // Each mapping is a Uses row, and the last one ends inside the card: the
    // card's height counts the rows a mapping wraps to.
    const fit = await card.locator('iframe').contentFrame().locator('body').evaluate(() => {
      const uses = [...document.querySelectorAll('dt')].filter(dt => dt.textContent === 'Uses').map(dt => dt.nextElementSibling)
      return { uses: uses.length, bottom: uses.length ? Math.ceil(uses.at(-1).getBoundingClientRect().bottom) : null, height: window.innerHeight }
    })
    check(`${tag}: one Uses row per author mapping`, fit.uses === mappings[label], JSON.stringify(fit))
    if (fit.uses) check(`${tag}: the last Uses row ends inside the card`, fit.bottom <= fit.height, JSON.stringify(fit))
    if (label === 'thm:exact' && ['checked', 'partial'].includes(state)) check(`${tag}: the named external input is shown as assumed`, view.rows.Assumes.startsWith('Claims.borrowed_lemma'), view.rows.Assumes)

    // The reader pans to the card, as a reader does, and goes one step
    // deeper: the source and the check's evidence.
    const sourceButton = page.locator(`.paper-lean-card-actions[data-card="${cardId}"] button`, { hasText: 'Source' })
    await page.mouse.move(700, 450)
    for (let i = 0; i < 40; i++) {
      const box = await sourceButton.boundingBox()
      if (box && box.x >= 0 && box.x + box.width <= 1440 && box.y >= 0 && box.y + box.height <= 900) break
      await page.mouse.wheel(box && box.x + box.width > 1440 ? Math.min(400, box.x + box.width - 1300) : -200, 0)
      await page.waitForTimeout(80)
    }
    await sourceButton.click()
    // The source card opens beside the interface; the reader pans to it.
    await page.waitForFunction(() => [...document.querySelectorAll('.paper-lean-close')].some(close => !close.dataset.card.endsWith('interface')), null, { timeout: 15000 })
    const sourceId = await page.evaluate(() => [...document.querySelectorAll('.paper-lean-close')].map(close => close.dataset.card).find(id => !id.endsWith('interface')))
    // Its close control follows the card even while the card is off screen.
    // The wheel pans the canvas, not the button it was just pressed on.
    await page.mouse.move(700, 600)
    for (let i = 0; i < 40 && !(await page.locator(`[data-shape-id="${sourceId}"]:not(.tl-shape-background) iframe`).count()); i++) {
      const close = await page.locator(`.paper-lean-close[data-card="${sourceId}"]`).boundingBox()
      await page.mouse.wheel(Math.max(-400, Math.min(400, close.x - 1100)), Math.max(-400, Math.min(400, close.y - 200)))
      await page.waitForTimeout(80)
    }
    const source = await page.locator(`[data-shape-id="${sourceId}"]:not(.tl-shape-background) iframe`).getAttribute('srcdoc')
    const evidence = source.match(/<div class="e">([^<]*)<\/div>/)?.[1] || ''
    check(`${tag}: Source opens the Lean file`, source.includes(declarations[label].split('.').at(-1)), '')
    check(`${tag}: the source card carries the check's evidence`, recorded ? /^Checked with leanprover\/lean4:v4\.36\.0 · revision [0-9a-f]{12} · sha256 [0-9a-f]{12} · at \d{4}-/.test(evidence) : evidence === 'No Lean check record for this claim.', evidence)
    if (state === 'stale') check(`${tag}: a stale check's source says it is the current file`, evidence.endsWith('the file shown is the current one, not the one checked'), evidence)

    // Back to paper: away from the claim, then back to where the reader was.
    await page.mouse.move(700, 450)
    for (let i = 0; i < 4; i++) await page.mouse.wheel(0, 300)
    await page.waitForTimeout(300)
    const away = await citation.boundingBox()
    check(`${tag}: Source takes the interface's place`, !(await page.locator(`.paper-lean-close[data-card="${cardId}"]`).count()))
    // The source card keeps the way back.
    const actions = page.locator(`.paper-lean-card-actions[data-card="${sourceId}"] button`, { hasText: 'Back to paper' })
    await actions.dispatchEvent('click')
    await page.waitForTimeout(400)
    const back = await citation.boundingBox()
    check(`${tag}: Back to paper restores the reading position`, before && back && Math.abs(back.x - before.x) < 2 && Math.abs(back.y - before.y) < 2 && (!away || Math.abs(away.x - before.x) > 50 || Math.abs(away.y - before.y) > 50),
      JSON.stringify({ before, away, back }))
    // After a reload the kept card still knows where it was opened from:
    // away again, reload (which keeps the card and the view), then Back.
    await page.mouse.move(700, 450)
    for (let i = 0; i < 4; i++) await page.mouse.wheel(0, 300)
    await page.waitForTimeout(400)
    const kept = await citation.boundingBox()
    await page.reload()
    await page.waitForFunction(() => document.documentElement.dataset.paperReady === 'true')
    await page.waitForTimeout(400)
    const reloaded = await citation.boundingBox()
    await page.locator(`.paper-lean-card-actions[data-card="${sourceId}"] button`, { hasText: 'Back to paper' }).dispatchEvent('click')
    await page.waitForTimeout(400)
    const backAfterReload = await citation.boundingBox()
    check(`${tag}: after a reload, Back to paper restores the reading position`, kept && reloaded && Math.abs(reloaded.y - kept.y) < 2 && Math.abs(kept.y - before.y) > 50
      && backAfterReload && Math.abs(backAfterReload.x - before.x) < 2 && Math.abs(backAfterReload.y - before.y) < 2, JSON.stringify({ before, kept, reloaded, backAfterReload }))
    // Close both cards for the next claim.
    for (let i = 0; i < 4 && await page.locator('.paper-lean-close').count(); i++) {
      await page.locator('.paper-lean-close').first().dispatchEvent('click')
      await page.waitForTimeout(150)
    }
  }
  await page.context().close()

  // On a phone the citation links keep their screen size while the paper is
  // zoomed out: an opened card must not lie under any of them.
  const phone = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3, serviceWorkers: 'block' })).newPage()
  await phone.goto(new URL('app.html', new URL(paths[state], origin)).href)
  await phone.waitForFunction(() => document.documentElement.dataset.paperReady === 'true')
  for (const label of Object.keys(claims)) {
    await phone.locator(`.paper-lean-citation[data-label="${label}"]`).dispatchEvent('click')
    await phone.locator(`[data-shape-id^="shape:paper-lean-"][data-shape-id$="interface"]:not(.tl-shape-background) iframe[title="${names[label]} · Lean interface"]`).waitFor({ state: 'attached', timeout: 15000 })
    await phone.waitForTimeout(400)
    const boxes = await phone.evaluate(() => {
      const rect = element => { const box = element.getBoundingClientRect(); return { left: box.left, top: box.top, right: box.right, bottom: box.bottom } }
      return { links: [...document.querySelectorAll('.paper-lean-citation')].map(link => ({ label: link.dataset.label, ...rect(link) })),
        cards: [...document.querySelectorAll('[data-shape-id^="shape:paper-lean-"]:not(.tl-shape-background)')].map(card => ({ id: card.dataset.shapeId, ...rect(card) })) }
    })
    const overlaps = boxes.cards.flatMap(card => boxes.links.filter(link => link.left < card.right && link.right > card.left && link.top < card.bottom && link.bottom > card.top)
      .map(link => ({ link: link.label, card: card.id.slice(-30), linkBox: link, cardBox: card })))
    check(`${state} ${label}: on a phone, the opened card lies under no citation link`, boxes.cards.length > 0 && overlaps.length === 0, JSON.stringify(overlaps.length ? overlaps : boxes))
    for (let i = 0; i < 4 && await phone.locator('.paper-lean-close').count(); i++) {
      await phone.locator('.paper-lean-close').first().dispatchEvent('click')
      await phone.waitForTimeout(150)
    }
  }
  await phone.context().close()

  // A claim reopened after reading on: its source card, already open, is
  // reached again, and its Back returns to the latest reading position.
  {
    const desk = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })).newPage()
    await desk.goto(new URL('app.html', new URL(paths[state], origin)).href)
    await desk.waitForFunction(() => document.documentElement.dataset.paperReady === 'true')
    await desk.waitForTimeout(400)
    const label = Object.keys(claims)[0]
    const citation = desk.locator(`.paper-lean-citation[data-label="${label}"]`)
    const at = async () => { const box = await citation.boundingBox(); return box && { x: Math.round(box.x), y: Math.round(box.y) } }
    const source = async () => {
      await desk.locator('.paper-lean-card-actions button', { hasText: /^Source$/ }).first().dispatchEvent('click')
      await desk.waitForFunction(() => [...document.querySelectorAll('.paper-lean-close')].some(close => !close.dataset.card.endsWith('interface'))
        && ![...document.querySelectorAll('.paper-lean-close')].some(close => close.dataset.card.endsWith('interface')), null, { timeout: 15000 })
      await desk.waitForTimeout(300)
    }
    const back = async () => { await desk.locator('.paper-lean-card-actions button', { hasText: 'Back to paper' }).last().dispatchEvent('click'); await desk.waitForTimeout(500) }
    const first = await at()
    await citation.click(); await desk.waitForTimeout(800)
    await source(); await back()
    await desk.mouse.move(400, 400); await desk.mouse.wheel(0, 120); await desk.waitForTimeout(400)
    const latest = await at()
    await citation.click(); await desk.waitForTimeout(800)
    await source()
    await desk.mouse.wheel(0, 500); await desk.waitForTimeout(400)
    await back()
    const returned = await at()
    check(`${state} ${label}: a reopened claim's source card goes Back to the latest reading position`, first && latest && returned && Math.abs(latest.y - first.y) > 50
      && Math.abs(returned.y - latest.y) < 2 && Math.abs(returned.x - latest.x) < 2, JSON.stringify({ first, latest, returned }))
    await desk.context().close()
  }

  // Zoomed out on a phone, with both claims open (the first as its source),
  // every card control stays its own target, inside its own card, over no
  // other; once a card is too small for a tappable row, the card is one
  // target that zooms to it, and its controls come back at full size.
  {
    const phoneZoom = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3, serviceWorkers: 'block' })).newPage()
    await phoneZoom.goto(new URL('app.html', new URL(paths[state], origin)).href)
    await phoneZoom.waitForFunction(() => document.documentElement.dataset.paperReady === 'true')
    const [firstLabel, secondLabel] = Object.keys(claims)
    // The margin's citation links, at the phone's opening zoom, before any
    // card is open: none is drawn over another.
    const linkBoxes = () => phoneZoom.evaluate(() => [...document.querySelectorAll('.paper-lean-citation')].map(link => {
      const r = link.getBoundingClientRect()
      return { label: link.dataset.label, box: { left: r.left, top: r.top, right: r.right, bottom: r.bottom } }
    }).filter(({ box }) => box.right > 0 && box.left < innerWidth && box.bottom > 0 && box.top < innerHeight))
    const crossing = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
    const linkOverlaps = links => links.flatMap((a, i) => links.slice(i + 1).filter(b => crossing(a.box, b.box)).map(b => `link ${a.label} overlaps link ${b.label}`))
    const opening = await linkBoxes()
    check(`${state}: at a phone's opening zoom, no citation link is drawn over another`, opening.length === Object.keys(claims).length && linkOverlaps(opening).length === 0, JSON.stringify(opening))
    // There the two claims' citations share one compact row: it covers no
    // more of the text line than one full link would, ending where that link
    // would end; each member is its own 24 px target, named for its claim.
    const row = await phoneZoom.evaluate(() => {
      const box = element => { const r = element.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: r.width, h: r.height } }
      const group = document.querySelector('.paper-lean-citation-compact')
      const page = document.querySelector('[data-shape-id^="shape:paper-page-"]:not(.tl-shape-background)')
      const members = group ? [...group.querySelectorAll('.paper-lean-citation')].map(member => ({ label: member.dataset.label, name: member.getAttribute('aria-label'), text: member.textContent, box: box(member) })) : []
      // One full link, as it is drawn alone: the widest of the members' names.
      const widest = Math.max(...members.map(member => {
        const link = document.createElement('button')
        link.className = 'paper-lean-citation'
        link.textContent = `Lean · ${member.name.replace(/^Open Lean for /, '')}`
        document.querySelector('.paper-lean-citations').append(link)
        const width = link.getBoundingClientRect().width
        link.remove()
        return width
      }))
      const end = Math.min(box(page).right + 4 + widest, innerWidth - 4)
      return { group: group && box(group), text: group?.textContent, members, oneLink: { left: end - widest, right: end } }
    })
    check(`${state}: at a phone's opening zoom, nearby citations share one compact row no wider than one link`, row.group && row.members.length === Object.keys(claims).length
      && row.group.left >= row.oneLink.left - 0.5 && row.group.right <= row.oneLink.right + 0.5, JSON.stringify(row))
    check(`${state}: each member of the compact row is a 24 px target named for its claim`, row.members.length === Object.keys(claims).length
      && row.members.every(member => member.box.w >= 24 && member.box.h >= 24 && /^Open Lean for Theorem \d+$/.test(member.name)), JSON.stringify(row.members))
    await phoneZoom.locator(`.paper-lean-citation[data-label="${firstLabel}"]`).dispatchEvent('click')
    await phoneZoom.locator('.paper-lean-card-actions button', { hasText: /^Source$/ }).first().waitFor({ state: 'attached', timeout: 15000 })
    await phoneZoom.locator('.paper-lean-card-actions button', { hasText: /^Source$/ }).first().dispatchEvent('click')
    await phoneZoom.waitForFunction(() => [...document.querySelectorAll('.paper-lean-close')].some(close => !close.dataset.card.endsWith('interface')), null, { timeout: 15000 })
    await phoneZoom.locator(`.paper-lean-citation[data-label="${secondLabel}"]`).dispatchEvent('click')
    await phoneZoom.waitForFunction(() => document.querySelectorAll('[data-shape-id^="shape:paper-lean-"]:not(.tl-shape-background)').length === 2, null, { timeout: 15000 })
    await phoneZoom.waitForTimeout(400)
    const layout = () => phoneZoom.evaluate(() => {
      const box = element => { const r = element.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, w: r.width, h: r.height } }
      const cards = Object.fromEntries([...document.querySelectorAll('[data-shape-id^="shape:paper-lean-"]:not(.tl-shape-background)')].map(card => [card.dataset.shapeId, box(card)]))
      const controls = [...document.querySelectorAll('.paper-lean-close, .paper-lean-card-actions button')].map(control => {
        const r = box(control)
        const card = control.dataset.card || control.closest('[data-card]')?.dataset.card
        const cx = r.left + r.w / 2, cy = r.top + r.h / 2
        const onScreen = r.w > 0 && cx >= 0 && cy >= 0 && cx <= innerWidth && cy <= innerHeight
        const top = onScreen ? document.elementFromPoint(cx, cy) : null
        return { text: control.textContent.trim().slice(0, 30), card, passage: !!control.closest('.paper-lean-passages'), box: r, onScreen, hit: !onScreen || top === control || control.contains(top) }
      }).filter(control => control.onScreen)
      const links = [...document.querySelectorAll('.paper-lean-citation')].map(link => ({ label: link.dataset.label, box: box(link) }))
        .filter(({ box }) => box.right > 0 && box.left < innerWidth && box.bottom > 0 && box.top < innerHeight)
      return { cards, controls, links, zoomTargets: [...document.querySelectorAll('.paper-lean-zoom')].map(target => target.dataset.card) }
    })
    const problems = view => {
      const found = []
      for (const control of view.controls) {
        if (!control.hit) found.push(`${control.text}@${control.card.slice(-24)} is under something else`)
        if (control.box.h < 23.5) found.push(`${control.text}@${control.card.slice(-24)} is ${control.box.h.toFixed(1)} px tall`)
        const card = view.cards[control.card]
        if (!control.passage && card && (control.box.left < card.left - 0.5 || control.box.right > card.right + 0.5 || control.box.top < card.top - 0.5 || control.box.bottom > card.bottom + 0.5))
          found.push(`${control.text}@${control.card.slice(-24)} reaches outside its card`)
      }
      view.controls.forEach((a, i) => view.controls.slice(i + 1).forEach(b => {
        if (a.box.left < b.box.right && b.box.left < a.box.right && a.box.top < b.box.bottom && b.box.top < a.box.bottom) found.push(`${a.text}@${a.card.slice(-24)} overlaps ${b.text}@${b.card.slice(-24)}`)
      }))
      // The margin's citation links: none over another, none over a card's controls.
      found.push(...linkOverlaps(view.links))
      for (const link of view.links) for (const control of view.controls) if (crossing(link.box, control.box)) found.push(`link ${link.label} covers ${control.text}@${control.card.slice(-24)}`)
      return found
    }
    // Zoom out in small steps, so each regime is passed through: full size,
    // scaled to the card, and hidden.
    const steps = []
    // Pan so the page's edge, its links and the cards are all on screen: the
    // links sit just left of the cards.
    await phoneZoom.mouse.move(195, 420)
    for (let i = 0; i < 20; i++) {
      const left = await phoneZoom.evaluate(() => Math.min(...[...document.querySelectorAll('.paper-lean-citation')].map(link => link.getBoundingClientRect().left)))
      if (left >= 8) break
      await phoneZoom.mouse.wheel(Math.max(-120, left - 8), 0)
      await phoneZoom.waitForTimeout(120)
    }
    // The wheel zooms where it lands on the canvas itself, below the page
    // and the cards: over a page or a card it lands in that frame instead.
    await phoneZoom.mouse.move(300, 800)
    for (let step = 0; step < 80; step++) {
      if (step) { await phoneZoom.keyboard.down('Control'); await phoneZoom.mouse.wheel(0, 12); await phoneZoom.keyboard.up('Control'); await phoneZoom.waitForTimeout(120) }
      const view = await layout()
      const zoom = await phoneZoom.evaluate(() => new DOMMatrix(getComputedStyle(document.querySelector('.tl-html-layer')).transform).a)
      steps.push({ step, zoom: Math.round(zoom * 1000) / 1000, controls: view.controls.length, links: view.links.length, scaled: view.controls.filter(control => control.box.h < 25.5).length, zoomTargets: view.zoomTargets.length, problems: problems(view) })
      if (view.zoomTargets.length >= 2) break
    }
    check(`${state}: zoomed out on a phone, every card control is its own tappable target inside its own card`, steps.every(step => step.problems.length === 0), JSON.stringify(steps.filter(step => step.problems.length)))
    check(`${state}: zooming out passes through controls scaled to their card, with the links on screen`, steps.some(step => step.scaled > 0) && steps.every(step => step.zoomTargets === 2 || step.links > 0), JSON.stringify(steps.map(({ step, zoom, controls, links, scaled, zoomTargets }) => ({ step, zoom, controls, links, scaled, zoomTargets }))))
    const hidden = steps.find(step => step.zoomTargets > 0)
    check(`${state}: a card too small for its controls becomes one target that zooms to it`, hidden, JSON.stringify(steps.map(({ step, zoom, controls, zoomTargets }) => ({ step, zoom, controls, zoomTargets }))))
    // A hidden card whose top is above the view keeps its target on screen,
    // at the top of what is visible of it, and in the tab order.
    // Measured from the top of the canvas, below the reader's header.
    const cardTop = () => phoneZoom.evaluate(() => document.querySelector('[data-shape-id^="shape:paper-lean-"]:not(.tl-shape-background)').getBoundingClientRect().top - document.querySelector('.classroom-reader').getBoundingClientRect().top)
    const cardHeight = await phoneZoom.evaluate(() => document.querySelector('[data-shape-id^="shape:paper-lean-"]:not(.tl-shape-background)').getBoundingClientRect().height)
    // Pan in small steps until its top is above the view but most of it is on screen.
    for (let i = 0; i < 60; i++) {
      const top = await cardTop()
      if (top < 0 && top > -cardHeight / 3) break
      await phoneZoom.mouse.wheel(0, Math.max(-60, Math.min(60, top + cardHeight / 6)))
      await phoneZoom.waitForTimeout(100)
    }
    await phoneZoom.waitForTimeout(300)
    const strip = await phoneZoom.evaluate(() => {
      const card = document.querySelector('[data-shape-id^="shape:paper-lean-"]:not(.tl-shape-background)')
      const target = document.querySelector(`.paper-lean-zoom[data-card="${card.dataset.shapeId}"]`)
      const view = document.querySelector('.classroom-reader').getBoundingClientRect().top
      const r = card.getBoundingClientRect(), t = target?.getBoundingClientRect()
      return { card: { top: r.top - view, bottom: r.bottom - view }, strip: t && { top: t.top - view, bottom: t.bottom - view, h: t.height }, tabIndex: target?.tabIndex }
    })
    check(`${state}: a hidden card above the view keeps its zoom target on screen and tabbable`, strip.card.top < 0 && strip.card.bottom > 24 && strip.strip
      && strip.strip.top >= -0.5 && strip.strip.top <= 0.5 && strip.strip.h >= 24 && strip.tabIndex === 0, JSON.stringify(strip))
    // Its target is named as the card is headed: the claim's name.
    const targetNames = await phoneZoom.evaluate(() => [...document.querySelectorAll('.paper-lean-zoom')].map(target => target.getAttribute('aria-label')))
    check(`${state}: a hidden card's zoom target is named by the claim's name`, targetNames.length === 2 && targetNames.every(name => /^Zoom to Theorem \d+$/.test(name)), JSON.stringify(targetNames))
    // A two-finger pinch that starts over a hidden card's body zooms the canvas.
    const scaleNow = () => phoneZoom.evaluate(() => new DOMMatrix(getComputedStyle(document.querySelector('.tl-html-layer')).transform).a)
    const body = await phoneZoom.evaluate(() => {
      const card = document.querySelector('[data-shape-id^="shape:paper-lean-"]:not(.tl-shape-background)').getBoundingClientRect()
      const x = Math.min(Math.max(card.left + card.width / 2, 60), 330), y = Math.min(Math.max(card.top + card.height * 0.6, 60), 780)
      const at = document.elementFromPoint(x, y)
      return { x, y, card: { top: card.top, height: card.height }, hit: `${at?.tagName}.${String(at?.className || '').slice(0, 40)}` }
    })
    const cdp = await phoneZoom.context().newCDPSession(phoneZoom)
    const touch = (type, points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map((point, id) => ({ x: point.x, y: point.y, id })) })
    const beforePinch = await scaleNow()
    await touch('touchStart', [{ x: body.x - 15, y: body.y }, { x: body.x + 15, y: body.y }])
    for (let i = 1; i <= 8; i++) { await touch('touchMove', [{ x: body.x - 15 - i * 6, y: body.y }, { x: body.x + 15 + i * 6, y: body.y }]); await phoneZoom.waitForTimeout(16) }
    await touch('touchEnd', [])
    await phoneZoom.waitForTimeout(300)
    const afterPinch = await scaleNow()
    check(`${state}: a pinch that starts over a hidden card zooms the canvas`, afterPinch > beforePinch * 1.05, JSON.stringify({ body, beforePinch, afterPinch }))
    // Back out until a card is hidden again; its target, from the keyboard,
    // zooms to the card and puts focus on the card's close control.
    await phoneZoom.mouse.move(300, 800)
    for (let i = 0; i < 80 && !(await layout()).zoomTargets.length; i++) { await phoneZoom.keyboard.down('Control'); await phoneZoom.mouse.wheel(0, 12); await phoneZoom.keyboard.up('Control'); await phoneZoom.waitForTimeout(120) }
    const target = (await layout()).zoomTargets[0]
    await phoneZoom.locator(`.paper-lean-zoom[data-card="${target}"]`).focus()
    await phoneZoom.keyboard.press('Enter')
    await phoneZoom.waitForTimeout(500)
    const zoomed = await layout()
    const close = zoomed.controls.find(control => control.card === target && control.text === '×')
    const focused = await phoneZoom.evaluate(() => ({ className: document.activeElement?.className, card: document.activeElement?.dataset?.card }))
    check(`${state}: tapping it zooms to the card, its controls back at full size`, close && Math.abs(close.box.h - 26) < 0.5 && !zoomed.zoomTargets.includes(target) && problems(zoomed).length === 0,
      JSON.stringify({ close, zoomTargets: zoomed.zoomTargets, problems: problems(zoomed) }))
    check(`${state}: after the zoom, focus is on the card's close control`, focused.className === 'paper-lean-close' && focused.card === target, JSON.stringify(focused))
    await phoneZoom.context().close()
  }

  // Each member of the compact row, tapped, opens its own claim's card.
  for (const label of Object.keys(claims)) {
    const tapPage = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3, serviceWorkers: 'block' })).newPage()
    await tapPage.goto(new URL('app.html', new URL(paths[state], origin)).href)
    await tapPage.waitForFunction(() => document.documentElement.dataset.paperReady === 'true')
    await tapPage.waitForTimeout(300)
    await tapPage.locator(`.paper-lean-citation-compact .paper-lean-citation[data-label="${label}"]`).tap()
    const opened = await tapPage.locator(`iframe[title="${names[label]} · Lean interface"]`).waitFor({ state: 'attached', timeout: 15000 }).then(() => true, () => false)
    const open = await tapPage.evaluate(() => [...document.querySelectorAll('[data-shape-id^="shape:paper-lean-"]:not(.tl-shape-background) iframe')].map(frame => frame.title))
    check(`${state} ${label}: a tap on its member of the compact row opens its own card`, opened && open.length === 1, JSON.stringify(open))
    await tapPage.context().close()
  }

  // A warned member of the compact row shows the warning mark a single link
  // shows: here, a citation whose source was refused (answered 404). The
  // mark widens the row; back at the opening view, the row still ends where
  // one link would, on screen. Each member is refused in turn.
  for (const label of Object.keys(claims)) {
    const warnContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3, serviceWorkers: 'block' })
    await warnContext.route('**/source/**', route => route.fulfill({ status: 404, body: 'not here' }))
    const warnPage = await warnContext.newPage()
    await warnPage.goto(new URL('app.html', new URL(paths[state], origin)).href)
    await warnPage.waitForFunction(() => document.documentElement.dataset.paperReady === 'true')
    const member = warnPage.locator(`.paper-lean-citation-compact .paper-lean-citation[data-label="${label}"]`)
    await member.dispatchEvent('click')
    await warnPage.locator('.paper-lean-card-actions button', { hasText: /^Source$/ }).first().waitFor({ state: 'attached', timeout: 15000 })
    await warnPage.locator('.paper-lean-card-actions button', { hasText: /^Source$/ }).first().dispatchEvent('click')
    await warnPage.waitForFunction(label => document.querySelector(`.paper-lean-citation-compact .paper-lean-citation[data-label="${label}"]`)?.disabled, label, { timeout: 15000 }).catch(() => {})
    const mark = member.locator('.paper-lean-warning')
    const shown = { disabled: await member.evaluate(link => link.disabled), marks: await mark.count(), visible: await mark.first().isVisible().catch(() => false), text: await member.textContent(),
      box: await mark.first().boundingBox().catch(() => null) }
    check(`${state} ${label}: a warned member of the compact row shows its warning mark`, shown.disabled && shown.marks === 1 && shown.visible && shown.box && shown.box.width > 0 && /\u26a0/.test(shown.text), JSON.stringify(shown))
    // Back to the opening view (the refused source left the interface open).
    await warnPage.locator('.paper-lean-card-actions button', { hasText: 'Back to paper' }).first().dispatchEvent('click')
    await warnPage.waitForTimeout(500)
    const row = await warnPage.evaluate(label => {
      const group = document.querySelector('.paper-lean-citation-compact')
      const page = document.querySelector('[data-shape-id^="shape:paper-page-"]:not(.tl-shape-background)')
      const members = [...group.querySelectorAll('.paper-lean-citation')]
      // One full link as drawn alone, the refused one with its mark: the widest.
      const widest = Math.max(...members.map(member => {
        const link = document.createElement('button')
        link.className = 'paper-lean-citation'
        link.textContent = `Lean · ${member.getAttribute('aria-label').replace(/^Open Lean for /, '').replace(/ \(.*\)$/, '')}${member.dataset.label === label ? ' \u26a0' : ''}`
        document.querySelector('.paper-lean-citations').append(link)
        const width = link.getBoundingClientRect().width
        link.remove()
        return width
      }))
      const r = group.getBoundingClientRect()
      const markBox = group.querySelector(`.paper-lean-citation[data-label="${label}"] .paper-lean-warning`)?.getBoundingClientRect()
      return { row: { left: r.left, right: r.right }, end: Math.min(page.getBoundingClientRect().right + 4 + widest, innerWidth - 4), innerWidth, mark: markBox && { left: markBox.left, right: markBox.right } }
    }, label)
    check(`${state} ${label}: with its member warned, the compact row still ends where one link would, on screen`, row.row.right <= row.end + 0.5 && row.row.right <= row.innerWidth - 4 + 0.5
      && row.mark && row.mark.right <= row.innerWidth - 4 + 0.5, JSON.stringify(row))
    await warnContext.close()
  }

  // A source that cannot be shown leaves the claim's interface open.
  {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' })
    await context.route('**/source/**', route => route.fulfill({ status: 404, body: 'not here' }))
    const desk = await context.newPage()
    await desk.goto(new URL('app.html', new URL(paths[state], origin)).href)
    await desk.waitForFunction(() => document.documentElement.dataset.paperReady === 'true')
    const label = Object.keys(claims)[0]
    await desk.locator(`.paper-lean-citation[data-label="${label}"]`).click()
    await desk.locator('.paper-lean-card-actions button', { hasText: /^Source$/ }).first().waitFor({ state: 'attached', timeout: 15000 })
    await desk.locator('.paper-lean-card-actions button', { hasText: /^Source$/ }).first().dispatchEvent('click')
    await desk.waitForFunction(label => document.querySelector(`.paper-lean-citation[data-label="${label}"]`)?.disabled, label, { timeout: 15000 }).catch(() => {})
    await desk.waitForTimeout(300)
    const open = await desk.evaluate(() => [...document.querySelectorAll('.paper-lean-close')].map(close => close.dataset.card))
    const refused = await desk.locator(`.paper-lean-citation[data-label="${label}"]`).evaluate(link => ({ disabled: link.disabled, title: link.title }))
    check(`${state} ${label}: a refused source leaves the interface open`, refused.disabled && open.length === 1 && open[0].endsWith('interface'), JSON.stringify({ open, refused }))
    await context.close()
  }
}
await browser.close()
console.log(JSON.stringify(results, null, 2))
console.log(`${results.filter(r => r.ok).length}/${results.length} passed`)
