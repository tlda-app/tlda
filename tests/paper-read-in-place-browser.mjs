#!/usr/bin/env node
// Read-in-place in a published paper, as a signed-out visitor: paper → the
// claim's Lean interface → the passage its author mapping names in another
// project, carried by the snapshot at that project's revision when published
// → Back, then reload → the PDF. Nothing outside the snapshot is requested.
//
// Serve a staged snapshot (bin/stage-paper-snapshot.mjs --include-upstream)
// with server/serve-static-dir.mjs, then run:
//   node tests/paper-read-in-place-browser.mjs <site origin> <snapshot path> <label> <project:label> <upstream revision> <upstream page sha256>
// The upstream revision and SHA-256 are the staging receipt's: run it again
// after the upstream project's head moves, and the card must not change.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chromium } from 'playwright'

const [origin, snapshotPath, label, mapping, upstreamRevision, upstreamSha] = process.argv.slice(2)
if (!upstreamSha) { console.error('usage: paper-read-in-place-browser.mjs <origin> <snapshot path> <label> <project:label> <upstream revision> <upstream page sha256>'); process.exit(2) }
const snapshot = new URL(snapshotPath, origin).href
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const results = []
const check = (name, condition, detail = '') => {
  results.push({ name, ok: !!condition, detail: String(detail).slice(0, 400) })
  if (!condition) { console.log(JSON.stringify(results, null, 2)); assert.fail(`${name} ${detail}`) }
}

// Whatever ends the run, what was established so far is printed.
process.on('exit', code => { if (code) console.log(JSON.stringify(results, null, 2)) })

const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {})
// VIEWPORT=phone reads it at phone width, touch and all.
const phone = process.env.VIEWPORT === 'phone'
const context = await browser.newContext({ ...(phone ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 } : { viewport: { width: 1440, height: 900 } }), serviceWorkers: 'block' })
const page = await context.newPage()
const requests = [], blocked = []
page.on('request', request => { if (!/^(?:data|blob):/.test(request.url())) requests.push(request.url()) })
page.on('websocket', socket => requests.push(socket.url()))
// Nothing leaves the snapshot: any other request is refused here and recorded.
// tldraw's UI fonts, icons and translations come from its public CDN, as the
// existing published-reader checks record; they are refused too and counted.
await context.route('**/*', route => {
  const url = route.request().url()
  if (url.startsWith(snapshot) || /^(?:data|blob):/.test(url)) return route.continue()
  blocked.push(url)
  return route.abort('blockedbyclient')
})

const cardFrame = suffix => page.locator(`[data-shape-id^="shape:paper-lean-"]:not(.tl-shape-background)`).filter({ has: page.locator(`iframe[title${suffix}`) })
const srcdoc = async locator => locator.locator('iframe').getAttribute('srcdoc')
const citation = page.locator(`.paper-lean-citation[data-label="${label}"]`)
const box = async () => { const b = await citation.boundingBox(); return b && { x: Math.round(b.x), y: Math.round(b.y) } }
const ready = () => page.waitForFunction(() => document.documentElement.dataset.paperReady === 'true', null, { timeout: 60000 })

// 1. The paper, from the snapshot.
await page.goto(new URL('app.html', snapshot).href)
await ready()
const inventory = await page.evaluate(() => fetch('paper-snapshot.json').then(r => r.json()))
check('1 paper: the snapshot reader opens its pages', await page.locator('[data-shape-id^="shape:paper-page-"]').count() > 0)
const toolbar = (await page.locator('.classroom-toolbar').innerText()).replace(/\s+/g, ' ')
check('1 paper: the toolbar names the snapshot revision', toolbar.includes(`Snapshot ${inventory.revision.slice(0, 12)}`), toolbar)
// Recentre on open, so each step moves the view and Back has somewhere to return.
const recenter = page.locator('.paper-recenter input')
if (!await recenter.isChecked()) await recenter.check()
await page.waitForTimeout(400)
const atPaper = await box()

// 2. The claim's Lean interface: statement and status.
await citation.click()
const iface = cardFrame('$=" · Lean interface"]')
await iface.locator('iframe').waitFor({ state: 'attached', timeout: 15000 })
const ifaceView = await page.evaluate(source => {
  const doc = new DOMParser().parseFromString(source, 'text/html')
  return { status: doc.querySelector('[data-status]')?.dataset.status, text: doc.querySelector('[data-status]')?.textContent,
    rows: [...doc.querySelectorAll('dt')].map(dt => [dt.textContent, dt.nextElementSibling.textContent]) }
}, await srcdoc(iface))
const uses = ifaceView.rows.filter(([term]) => term === 'Uses').map(([, value]) => value)
check('2 interface: the claim\'s Lean interface opens', !!ifaceView.status, JSON.stringify(ifaceView))
check('2 interface: the mapping is stated as the author\'s, with no checked revision', uses.length === 1 && uses[0].startsWith(mapping) && uses[0].endsWith('author mapping — no Lean evidence · no checked revision'), JSON.stringify(uses))
check('2 interface: a checked badge names its own revision, and no other status reads as checked',
  ifaceView.status === 'checked' ? /^Checked at [0-9a-f]{12}/.test(ifaceView.text) : !/^Checked/.test(ifaceView.text), ifaceView.text)
await page.waitForTimeout(400)
const atInterface = await box()

// 3. The passage the mapping names, in the other project, pinned.
const action = page.locator(`.paper-lean-action[data-upstream="${mapping}"]`)
check('3 passage: the interface offers the mapped passage', await action.count() === 1)
await action.click()
const passage = cardFrame('*=" when published · author mapping, not checked"]')
await passage.locator('iframe').waitFor({ state: 'attached', timeout: 15000 })
const passageView = await page.evaluate(source => {
  const doc = new DOMParser().parseFromString(source, 'text/html')
  const img = doc.querySelector('.v img')
  return { title: doc.querySelector('header b')?.textContent, line: doc.querySelector('header span')?.textContent,
    revision: doc.querySelector('[data-upstream-revision]')?.dataset.upstreamRevision, src: img?.getAttribute('src') || '', text: doc.body.textContent }
}, await srcdoc(passage))
const [upProject] = mapping.split(':')
check('3 passage: headed by the other project and the label\'s number', passageView.title?.startsWith(`${upProject} · `), passageView.title)
check('3 passage: labelled current when published, an author mapping, not checked',
  passageView.line === `current revision ${upstreamRevision.slice(0, 12)} when published · author mapping, not checked`, passageView.line)
check('3 passage: the revision is the staging receipt\'s', passageView.revision === upstreamRevision, passageView.revision)
check('3 passage: nothing on it calls it checked', !/checked/i.test(passageView.text.replace('not checked', '')), passageView.text)
const shown = Buffer.from(passageView.src.replace(/^data:image\/svg\+xml;base64,/, ''), 'base64')
check('3 passage: the page shown is the receipt\'s bytes', sha(shown) === upstreamSha, sha(shown))
await page.waitForTimeout(400)
const atPassage = await box()

// 4. Back, then reload.
await page.locator(`.paper-lean-card-actions[data-card="${await passage.getAttribute('data-shape-id')}"] .paper-lean-action`, { hasText: 'Back to interface' }).click()
await page.waitForTimeout(400)
check('4 back: Back from the passage returns to the interface', JSON.stringify(await box()) === JSON.stringify(atInterface) && JSON.stringify(atInterface) !== JSON.stringify(atPassage),
  JSON.stringify({ atInterface, atPassage, now: await box() }))
await page.locator(`.paper-lean-card-actions[data-card="${await iface.getAttribute('data-shape-id')}"] .paper-lean-action`, { hasText: 'Back to paper' }).click()
await page.waitForTimeout(800)
check('4 back: Back from the interface returns to the paper', JSON.stringify(await box()) === JSON.stringify(atPaper), JSON.stringify({ atPaper, now: await box() }))
await page.reload()
await ready()
await page.waitForTimeout(800)
check('4 reload: the view is where the reader left it', JSON.stringify(await box()) === JSON.stringify(atPaper), JSON.stringify({ atPaper, now: await box() }))
// The kept cards are off screen beside the paper, and the canvas draws only
// what is in view: fit everything into view to read them.
await page.locator('section.classroom-reader').focus()
await page.keyboard.press('Shift+1')
await passage.locator('iframe').waitFor({ state: 'attached', timeout: 15000 })
check('4 reload: the interface card is kept', await iface.count() === 1)
const reloaded = await page.evaluate(source => {
  const doc = new DOMParser().parseFromString(source, 'text/html')
  return { line: doc.querySelector('header span')?.textContent, src: doc.querySelector('.v img')?.getAttribute('src') || '' }
}, await srcdoc(passage))
check('4 reload: the passage card is kept, with the same revision and bytes',
  reloaded.line === passageView.line && sha(Buffer.from(reloaded.src.replace(/^data:image\/svg\+xml;base64,/, ''), 'base64')) === upstreamSha, reloaded.line)
const ifaceAgain = await page.evaluate(source => new DOMParser().parseFromString(source, 'text/html').querySelector('[data-status]')?.textContent, await srcdoc(iface))
check('4 reload: the checked revision, the shown source revision and the upstream revision are each unchanged',
  ifaceAgain === ifaceView.text && (await page.locator('.classroom-toolbar').innerText()).replace(/\s+/g, ' ') === toolbar && reloaded.line === passageView.line,
  JSON.stringify({ ifaceAgain, toolbar }))

// 5. The PDF fallback.
const pdf = page.locator('.classroom-toolbar a[download]')
const pdfHref = await pdf.getAttribute('href')
const pdfBytes = await page.evaluate(href => fetch(href).then(r => r.arrayBuffer()).then(b => Array.from(new Uint8Array(b))), pdfHref)
const pdfEntry = inventory.files.find(file => file.path.endsWith('.pdf'))
check('5 pdf: the PDF link serves the snapshot\'s own PDF', !!pdfEntry && sha(Buffer.from(pdfBytes)) === pdfEntry.sha256, pdfHref)

// The claim's source, one step deeper: the snapshot revision's own bytes,
// named as that revision, whatever has happened to the project since.
await page.locator(`.paper-lean-card-actions[data-card="${await iface.getAttribute('data-shape-id')}"] .paper-lean-action`, { hasText: 'Source' }).click()
const source = cardFrame('$=" · Lean"]')
await source.locator('iframe').waitFor({ state: 'attached', timeout: 15000 })
const sourceView = await page.evaluate(source => {
  const doc = new DOMParser().parseFromString(source, 'text/html')
  // Each file line as shown: its wrapped pieces joined, without its number,
  // and without references, which the card prints by their names.
  const lines = []
  for (const row of doc.querySelectorAll('.l')) {
    row.querySelectorAll('.n, .r').forEach(node => node.remove())
    if (row.classList.contains('w2')) lines[lines.length - 1] += row.textContent
    else lines.push(row.textContent)
  }
  return { header: doc.querySelector('header span')?.textContent || '', lines }
}, await srcdoc(source))
check('source: named as the snapshot revision\'s source', sourceView.header.includes(`source as published at ${inventory.revision.slice(0, 12)}`), sourceView.header)
const leanEntry = inventory.files.find(file => file.path.startsWith('source/') && file.path.endsWith('.lean'))
const leanText = await page.evaluate(path => fetch(path).then(r => r.text()), leanEntry.path)
check('source: the snapshot\'s file is the one its inventory pinned', sha(Buffer.from(leanText)) === leanEntry.sha256, leanEntry.path)
const bare = text => text.replace(/\\(?:[cC]ref|ref|eqref|autoref)\{[^{}]*\}/g, '').replace(/\s+/g, '')
const fileLines = leanText.replace(/\n$/, '').split('\n')
const differing = fileLines.map((line, index) => [index + 1, bare(line), bare(sourceView.lines[index] ?? '')]).filter(([, want, got]) => want !== got)
check('source: the card shows those bytes, line for line', sourceView.lines.length === fileLines.length && differing.length === 0,
  JSON.stringify({ shown: sourceView.lines.length, file: fileLines.length, differing: differing.slice(0, 3) }))

// No live dependency: the paper's every request stayed inside the snapshot,
// and it read correctly with everything else refused. What else was
// attempted is reported: only tldraw's public CDN, and nothing that carries
// the paper's content.
const outside = [...new Set(requests)].filter(url => !url.startsWith(snapshot))
const cdn = outside.filter(url => new URL(url).origin === 'https://cdn.tldraw.com')
check('no request outside the snapshot but tldraw\'s public UI assets, and those were refused', outside.length === cdn.length && blocked.length >= cdn.length, JSON.stringify(outside.filter(url => !cdn.includes(url))))
check('no API, socket, sync or workspace request', !requests.some(url => /\/api\/|\/sync\/|^wss?:|\/docs\//.test(url)), JSON.stringify(requests.filter(url => /\/api\/|\/sync\/|^wss?:|\/docs\//.test(url))))
await browser.close()
console.log(JSON.stringify({ results, requests: [...new Set(requests)].length, refusedThirdParty: [...new Set(cdn.map(url => new URL(url).origin))], refusedCount: blocked.length }, null, 2))
console.log(`${results.filter(r => r.ok).length}/${results.length} passed`)
