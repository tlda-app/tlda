#!/usr/bin/env node
// Signed-out visitor smoke test for staged or published paper snapshots
// (bin/stage-paper-snapshot.mjs), on desktop and on a phone.
//
//   node bin/paper-visitor-smoke.mjs --base <site URL> --snapshot <path/to/snapshot/>... --out <dir>
//          [--expect checked|partial|stale|not-checked|check-failed|any] [--only desktop|phone]
//          [--max-claims N]
//
// --base is the site root the snapshots are served under; each --snapshot is
// a snapshot directory relative to it (the directory holding app.html). Every
// claim the paper cites is checked; nothing about a particular paper is known
// in advance. For each snapshot, from a fresh signed-out visitor (no cookies,
// no storage, no token), recording every request the visit makes:
//   1. labels   each cited claim's Lean interface opens under the claim's
//               printed name and shows the --expect state (default checked);
//   2. source   its Source shows the snapshot's own Lean file at exactly the
//               lines the file's \ref marker delimits, every line as served;
//   3. back     Back to paper, a reload and the browser's Back keep the
//               reader where it was, with no uncaught page error;
//   4. pdf      the header's PDF link is this snapshot's own PDF: served 200,
//               a PDF, the bytes its inventory pins;
//   5. network  no request to any workspace, fleet or app route: only the
//               snapshots' own static files, tldraw's public CDN, data: or
//               blob:; no WebSocket, no non-GET, no service worker.
//
// Progress is kept in <out>/journal.jsonl, one row per claim as it is
// checked, so a run that is stopped loses at most the claim in hand. A later
// run with the same --out resumes with the claims not yet checked; each
// visit repeats the pdf, network, reload and browser-Back checks.
// --max-claims bounds how many claims one run checks per snapshot and device.
// Each run rewrites results.json and checklist.md from the whole journal.
// Exit 0: every requested snapshot and device is complete and passes;
// 1: some check failed; 3: no failure yet, but claims remain unchecked.
// PAPER_READY_MS sets how long to wait for the reader (default 90000).
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { chromium, devices } from 'playwright'

const { values: a } = parseArgs({ options: {
  base: { type: 'string' }, snapshot: { type: 'string', multiple: true }, out: { type: 'string' },
  expect: { type: 'string', default: 'checked' }, only: { type: 'string' }, 'max-claims': { type: 'string' },
} })
const EXPECT = {
  checked: /^Checked(?: at [0-9a-f]{12})?(?: · assumes .+)?$/,
  partial: /^⚠ Partial: .+$/,
  stale: /^⚠ Stale: checked at revision \S+; the Lean file has changed since$/,
  'not-checked': /^⚠ Not checked(?:: .+)?$/,
  'check-failed': /^⚠ Check failed: .+$/,
  any: /\S/,
}
const maxClaims = a['max-claims'] === undefined ? Infinity : Number(a['max-claims'])
if (!a.base || !a.snapshot?.length || !a.out || !EXPECT[a.expect] || !(maxClaims >= 1)) {
  console.error(`usage: --base <site URL> --snapshot <path/>... --out <dir> [--expect ${Object.keys(EXPECT).join('|')}] [--only desktop|phone] [--max-claims N]`)
  process.exit(2)
}
const base = new URL(a.base.endsWith('/') ? a.base : `${a.base}/`)
const snapshots = a.snapshot.map(path => new URL(path.replace(/^\/+/, '').replace(/\/?$/, '/'), base).href)
mkdirSync(a.out, { recursive: true })
const DEVICES = {
  desktop: { viewport: { width: 1440, height: 900 } },
  phone: (({ defaultBrowserType, ...descriptor }) => descriptor)(devices['iPhone 13']),
}
const devicesRun = Object.keys(DEVICES).filter(device => !a.only || a.only === device)
const short = snapshot => snapshot.slice(base.href.length)

// The journal: every row this --out has recorded, for these expectations.
const journalPath = join(a.out, 'journal.jsonl')
const journal = existsSync(journalPath) ? readFileSync(journalPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
const conflicting = journal.find(row => row.expect !== a.expect || row.base !== base.href)
if (conflicting) {
  console.error(`paper-visitor-smoke: ${journalPath} records --expect ${conflicting.expect} at ${conflicting.base}, not --expect ${a.expect} at ${base.href}; use another --out`)
  process.exit(2)
}
const write = row => {
  const full = { at: new Date().toISOString(), base: base.href, expect: a.expect, ...row }
  journal.push(full)
  appendFileSync(journalPath, `${JSON.stringify(full)}\n`)
}
const say = (ok, device, snapshot, check, detail) =>
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${device.padEnd(7)} ${short(snapshot)} ${check}${ok ? '' : `  -- ${JSON.stringify(detail).slice(0, 600)}`}`)

// The lines a claim cites: the range its page's reading record gives (the
// build ends a claim at its declaration, not at the next marker or the end of
// the file), which must begin exactly at the claim's own \ref marker. A
// marker may carry a part, as in "-- ---- \ref{lem:x} (statement) ----".
const MARKER = /^-- ---- \\ref\{([^}]+)\}(?: [^-].*?)? ----$/
const READING = /<metadata id="tlda-lean-reading">([^<]*)<\/metadata>/
const unescapeXml = text => text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&amp;', '&')
function markedLines(text, label, recorded) {
  const lines = text.replace(/\n$/, '').split('\n')
  // The citation lies in its claim's block: the nearest marker at or above
  // its first line is the claim's own (a block quoting the paper in several
  // places is cited once per quote, each from its quote line). A marker may
  // qualify the label with its target ("appendix/lem:x").
  let at = (recorded?.start ?? 0) - 1
  while (at >= 0 && !MARKER.test(lines[at])) at--
  const written = at >= 0 ? MARKER.exec(lines[at])[1] : null
  if (!recorded || !(written === label || written?.endsWith(`/${label}`)) || recorded.end < recorded.start || recorded.end > lines.length) return null
  return recorded
}

const settle = ms => new Promise(resolve => setTimeout(resolve, ms))
// A paper's pages are many images; the reader's own readiness flag, not the
// page's load event, says it can be read.
const NAVIGATION = { waitUntil: 'domcontentloaded', timeout: 120000 }
const READY_MS = Number(process.env.PAPER_READY_MS || 90000)
const near = (p, q) => p && q && Math.abs(p.x - q.x) < 2 && Math.abs(p.y - q.y) < 2
const moved = (p, q) => p && q && (Math.abs(p.x - q.x) > 50 || Math.abs(p.y - q.y) > 50)

const pending = []
for (const device of devicesRun) for (const snapshot of snapshots) {
  if (!journal.some(row => row.kind === 'complete' && row.device === device && row.snapshot === short(snapshot))) pending.push({ device, snapshot })
}
const browser = pending.length ? await chromium.launch({ args: ['--disable-background-networking', '--no-first-run'] }) : null

for (const { device, snapshot } of pending) {
  const descriptor = DEVICES[device]
  const touch = !!descriptor.hasTouch
  const context = await browser.newContext({ ...descriptor })
  const page = await context.newPage()
  const requests = [], sockets = [], pageErrors = []
  context.on('request', request => requests.push({ url: request.url(), method: request.method() }))
  page.on('websocket', socket => sockets.push(socket.url()))
  page.on('pageerror', error => pageErrors.push(error.message))
  const ready = () => page.waitForFunction(() => document.documentElement.dataset.paperReady === 'true', null, { timeout: READY_MS })
  const app = new URL('app.html', snapshot).href
  const visit = { kind: 'visit', device, snapshot: short(snapshot) }
  try {
    const response = await page.goto(app, NAVIGATION)
    if (!response || response.status() !== 200) throw new Error(`app.html answered ${response?.status()}`)
    await ready()
  } catch (error) {
    write({ ...visit, loaded: false, detail: `the reader did not load: ${error.message.split('\n')[0]}` })
    say(false, device, snapshot, 'load', error.message.split('\n')[0])
    await context.close()
    continue
  }
  const json = async file => (await page.request.get(new URL(file, snapshot).href)).json()
  const inventory = await json('paper-snapshot.json')
  const references = await json('references.json')
  // Each citation's reading record, from the pages this snapshot serves, by
  // claim, file and first line: a claim in parts has one record per part.
  const recordedRanges = new Map()
  for (const { file } of (await json('document-manifest.json')).pages) {
    const match = READING.exec(await (await page.request.get(new URL(file, snapshot).href)).text())
    for (const entry of match ? JSON.parse(unescapeXml(match[1])).entries || [] : []) {
      recordedRanges.set(`${entry.label}|${entry.path}|${entry.startLine}`, { start: entry.startLine, end: entry.endLine, endpoint: !!entry.check?.name, part: entry.part || '' })
    }
  }
  const leanFiles = new Map()
  const lean = async path => {
    if (!leanFiles.has(path)) leanFiles.set(path, await (await page.request.get(new URL(`source/${path}`, snapshot).href)).text())
    return leanFiles.get(path)
  }

  // 4. PDF fallback.
  let pdfCheck
  {
    const pdf = `${inventory.target}.pdf`
    const link = page.locator('header a', { hasText: /^PDF$/ })
    const href = await link.getAttribute('href').catch(() => null)
    const target = href && new URL(href, page.url()).href
    const want = new URL(pdf, snapshot).href
    let served = null
    if (target) {
      const res = await page.request.get(target)
      const body = await res.body()
      served = { status: res.status(), type: res.headers()['content-type'] || '', magic: body.subarray(0, 5).toString('latin1'), sha256: createHash('sha256').update(body).digest('hex') }
    }
    const pinned = inventory.files.find(file => file.path === pdf)?.sha256
    const download = await link.getAttribute('download').catch(() => null)
    pdfCheck = { pass: target === want && download !== null && served?.status === 200 && served.magic === '%PDF-' && served.sha256 === pinned, href, target, want, download, served, pinned }
    say(pdfCheck.pass, device, snapshot, 'pdf', pdfCheck)
  }

  // The claims are the citations the reader draws, one per cited label.
  // Every citation the reader draws: a claim in parts draws one per part,
  // each its own lines of its own file, and each is checked.
  const cited = await page.evaluate(() => {
    const seen = new Map()
    for (const element of document.querySelectorAll('.paper-lean-citation')) {
      const lines = /, lines (\d+)–(\d+)/.exec(element.title || '')
      const key = `${element.dataset.label}|${element.dataset.path}|${lines?.[1]}`
      if (!seen.has(key)) seen.set(key, { key, label: element.dataset.label, path: element.dataset.path, lines: lines ? `${lines[1]}–${lines[2]}` : null })
    }
    return [...seen.values()]
  })
  const done = new Set(journal.filter(row => row.kind === 'claim' && row.device === device && row.snapshot === short(snapshot)).map(row => row.key))
  const todo = cited.filter(claim => !done.has(claim.key))
  const chunk = todo.slice(0, maxClaims)
  const press = async locator => touch ? locator.tap() : locator.click()
  // The paper is a canvas, not a scrolling document: scroll it as a visitor
  // would, until the citation is on screen.
  // Where to turn the wheel: a point on the paper itself, not on a citation
  // link or a card. A link or a card takes the wheel, so the paper would not
  // move (on a phone the links lie across the claim's own line).
  const wheelPoint = async () => {
    const { width, height } = page.viewportSize()
    const candidates = [[0.5, 0.5], [0.5, 0.35], [0.5, 0.65], [0.3, 0.5], [0.3, 0.25], [0.3, 0.75], [0.15, 0.5]]
    for (const [fx, fy] of candidates) {
      const x = Math.round(width * fx), y = Math.round(height * fy)
      const free = await page.evaluate(([x, y]) => {
        const hit = document.elementFromPoint(x, y)
        return !!hit && !hit.closest('.paper-lean-citation, .paper-lean-citation-group, .paper-lean-card-actions, .paper-lean-close, iframe, button, a, input')
      }, [x, y])
      if (free) return { x, y }
    }
    return { x: Math.round(width * 0.5), y: Math.round(height * 0.5) }
  }
  const reveal = async locator => {
    const { width, height } = page.viewportSize()
    // A visit opens at the paper's start, and a late claim in a long paper on
    // a phone can be 120,000 px down. Scroll in steps of up to 2,400 px for as
    // long as the paper moves; it is stuck only if five steps move nothing.
    let last = null, still = 0
    for (let i = 0; i < 1000; i++) {
      const box = await locator.boundingBox()
      if (!box) return false
      const centre = box.y + box.height / 2
      // On screen: wholly inside the viewport, clear of its top and bottom edges.
      if (box.y >= height * 0.05 && box.y + box.height <= height * 0.95 && box.x >= 0 && box.x + box.width <= width) return true
      still = last !== null && Math.abs(box.y - last) < 1 ? still + 1 : 0
      if (still >= 5) return false
      last = box.y
      const point = await wheelPoint()
      await page.mouse.move(point.x, point.y)
      await page.mouse.wheel(0, Math.max(-2400, Math.min(2400, centre - height / 2)))
      await settle(120)
    }
    return false
  }
  const panAway = async citation => {
    const { width, height } = page.viewportSize()
    const point = await wheelPoint()
    await page.mouse.move(point.x, point.y)
    for (let i = 0; i < 4; i++) { await page.mouse.wheel(0, 150); await settle(80) }
    await settle(300)
    return citation.boundingBox()
  }
  const closeCards = async () => {
    for (let i = 0; i < 4 && await page.locator('.paper-lean-close').count(); i++) {
      await page.locator('.paper-lean-close').first().dispatchEvent('click')
      await settle(150)
    }
  }

  let lastOpen = null
  for (const [index, { key, label, path, lines: citedLines }] of chunk.entries()) {
    console.log(`      ${device} citation ${done.size + index + 1}/${cited.length} ${label} ${path}:${citedLines}`)
    const name = references[label]?.name || label
    const row = { kind: 'claim', device, snapshot: short(snapshot), key, label, name, file: path, lines: citedLines, status: null,
      labels: { pass: false }, source: { pass: false }, back: { pass: false } }
    const citation = page.locator(`.paper-lean-citation[data-label="${label}"][title*="${path}, lines ${citedLines}"]`).first()
    try {
      if (!await reveal(citation)) throw new Error(`scrolling never brought the citation on screen (last at ${JSON.stringify(await citation.boundingBox())})`)
      const before = await citation.boundingBox()
      // The pressed citation's own record: its title names its lines.
      const recorded = citedLines && recordedRanges.get(`${label}|${path}|${Number(citedLines.split('–')[0])}`)
      if (!recorded) throw new Error(`no reading record for ${label} at ${path} lines ${citedLines}`)
      await press(citation)
      // A claim whose block declares one Lean endpoint opens its interface,
      // with the source one step further; any other block opens its source
      // directly and shows no check (src/classroom/PaperReader.tsx).
      if (recorded.endpoint) {
        const card = page.locator('[data-shape-id^="shape:paper-lean-"][data-shape-id$="interface"]:not(.tl-shape-background)')
          .filter({ has: page.locator(`iframe[title="${name} · Lean interface"]`) })
        try { await card.locator('iframe').waitFor({ state: 'attached', timeout: 15000 }) } catch { throw new Error(`no interface card titled ${name} opened`) }
        const cardId = await card.getAttribute('data-shape-id')
        const view = await page.evaluate(html => {
          const doc = new DOMParser().parseFromString(html, 'text/html')
          return { heading: doc.querySelector('header b')?.textContent ?? null, text: doc.querySelector('[data-status]')?.textContent ?? null }
        }, await card.locator('iframe').getAttribute('srcdoc'))
        // 1. Label.
        row.status = view.text
        row.labels = { pass: view.heading === name && EXPECT[a.expect].test(view.text || ''), heading: view.heading }
        await page.locator(`.paper-lean-card-actions[data-card="${cardId}"] button`, { hasText: 'Source' }).dispatchEvent('click')
      } else {
        // No endpoint, so no check to show: only --expect any accepts it.
        row.status = 'source only (no single Lean endpoint)'
        row.labels = { pass: a.expect === 'any', sourceOnly: true }
      }

      // 2. Source: exactly this claim's lines of this snapshot's file.
      const text = await lean(path)
      const want = markedLines(text, label, recorded)
      let sourceId = null
      try {
        await page.waitForFunction(() => [...document.querySelectorAll('.paper-lean-close')].some(close => !close.dataset.card.endsWith('interface')), null, { timeout: 15000 })
        sourceId = await page.evaluate(() => [...document.querySelectorAll('.paper-lean-close')].map(close => close.dataset.card).find(id => !id.endsWith('interface')))
      } catch { /* recorded below */ }
      const srcdoc = sourceId ? await page.locator(`[data-shape-id="${sourceId}"]:not(.tl-shape-background) iframe`).getAttribute('srcdoc').catch(() => null) : null
      const shown = srcdoc ? await page.evaluate(html => {
        const doc = new DOMParser().parseFromString(html, 'text/html')
        const lines = [], marked = []
        for (const row of doc.querySelectorAll('pre .l')) {
          const text = [...row.childNodes].filter(node => !(node.classList?.contains('n'))).map(node => node.textContent).join('')
          if (row.classList.contains('w2')) lines[lines.length - 1] += text
          else { lines.push(text === ' ' ? '' : text); if (row.classList.contains('c')) marked.push(lines.length) }
        }
        return { heading: doc.querySelector('header b')?.textContent ?? null, where: doc.querySelector('header span')?.textContent ?? null, lines, marked }
      }, srcdoc) : null
      const expectedLines = text.replace(/\n$/, '').replace(/\\(?:[cC]ref|ref|eqref|autoref)\{([^{}]+)\}/g, (match, ref) => references[ref]?.name || match).split('\n')
      const range = want && `${want.start}–${want.end}`
      const markedRange = shown?.marked.length ? `${shown.marked[0]}–${shown.marked.at(-1)}` : null
      const linesMatchFile = shown ? JSON.stringify(shown.lines) === JSON.stringify(expectedLines) : false
      // The card is headed by the claim's printed name when the paper gives
      // one, and by the file otherwise (src/classroom/paperLeanSource.tsx).
      const printed = references[label]?.name
      const header = printed ? { heading: [printed, recorded.part].filter(Boolean).join(' '), where: `${path}, lines ${range} · ` } : { heading: path, where: `Lines ${range} · ` }
      row.source = { pass: !!(want && shown && shown.heading === header.heading && shown.where?.startsWith(header.where)
        && markedRange === range && shown.marked.length === want.end - want.start + 1 && linesMatchFile),
        expected: want && `${path}, lines ${range}`, heading: shown?.heading, where: shown?.where, markedRange, linesMatchFile }

      // 3. Back to paper. The reader first pans away, so a reader that
      // ignored the kept position would fail.
      if (!sourceId) throw new Error('no source card to return from')
      const away = await panAway(citation)
      await page.locator(`.paper-lean-card-actions[data-card="${sourceId}"] button`, { hasText: 'Back to paper' }).dispatchEvent('click')
      await settle(500)
      const back = await citation.boundingBox()
      row.back = { pass: moved(away, before) && near(back, before), before, away, after: back }
      lastOpen = { label, citation, sourceId, before }
    } catch (error) {
      row.error = error.message.split('\n')[0]
      // What the page held when the claim failed: whether the reader still
      // drew this citation, how many it drew, and what was on screen.
      const shot = join(a.out, `${device}-${label.replace(/[^\w.-]+/g, '_')}.png`)
      row.observed = await page.evaluate(wanted => ({
        ready: document.documentElement.dataset.paperReady ?? null,
        citations: document.querySelectorAll('.paper-lean-citation').length,
        thisCitation: document.querySelectorAll(`.paper-lean-citation[data-label="${CSS.escape(wanted)}"]`).length,
      }), label).catch(probe => ({ probeFailed: probe.message.split('\n')[0] }))
      row.screenshot = await page.screenshot({ path: shot, timeout: 15000 }).then(() => shot).catch(() => null)
    }
    write(row)
    say(row.labels.pass && row.source.pass && row.back.pass, device, snapshot, `claim ${label} (${path}:${citedLines})`, row)
    if (index < chunk.length - 1) { await closeCards(); lastOpen = null }
  }

  // Reload and browser Back, on the last claim this visit opened: the open
  // source card and the panned position are kept.
  const visitChecks = {}
  if (lastOpen) {
    const { citation, sourceId, before } = lastOpen
    try {
      const kept = await panAway(citation)
      await page.reload(NAVIGATION)
      await ready()
      await settle(500)
      const reloaded = { card: await page.locator(`.paper-lean-close[data-card="${sourceId}"]`).count(), at: await citation.boundingBox() }
      visitChecks.reload = { pass: moved(kept, before) && reloaded.card === 1 && near(reloaded.at, kept), label: lastOpen.label, kept, after: reloaded.at, sourceCardOpen: reloaded.card === 1 }
      // Advisory, not a check: whether the kept card still offers Back to paper.
      visitChecks.advisoryBackOffered = await page.locator(`.paper-lean-card-actions[data-card="${sourceId}"] button`, { hasText: 'Back to paper' }).count() > 0
      await page.goto(new URL('references.json', snapshot).href, NAVIGATION)
      await page.goBack(NAVIGATION)
      await ready()
      await settle(500)
      const returned = { url: page.url(), card: await page.locator(`.paper-lean-close[data-card="${sourceId}"]`).count(), at: await citation.boundingBox() }
      visitChecks.browserBack = { pass: returned.url === app && returned.card === 1 && near(returned.at, kept), kept, after: returned.at, url: returned.url, sourceCardOpen: returned.card === 1 }
      // A reload at once after a pan keeps the pan: a visitor who scrolls and
      // reloads (or leaves) within a moment must come back to where they were.
      const point = await wheelPoint()
      await page.mouse.move(point.x, point.y)
      await page.mouse.wheel(0, 150)
      // Reload as soon as the pan shows, well inside the reader's 300 ms
      // settle: a slow phone can take longer than 100 ms to draw it.
      let moment = await citation.boundingBox()
      for (let waited = 0; waited < 250 && !(moment && returned.at && Math.abs(moment.y - returned.at.y) > 2); waited += 20) {
        await settle(20)
        moment = await citation.boundingBox()
      }
      await page.reload(NAVIGATION)
      await ready()
      await settle(500)
      const quick = await citation.boundingBox()
      const panned = !!(moment && returned.at && Math.abs(moment.y - returned.at.y) > 2)
      visitChecks.quickReload = { pass: panned && near(quick, moment), before: returned.at, panned: moment, after: quick }
    } catch (error) {
      visitChecks.navigation = { pass: false, detail: error.message.split('\n')[0] }
    }
  }

  // 5. Network: nothing but the snapshots' static files and tldraw's CDN.
  const workers = await page.evaluate(() => navigator.serviceWorker ? navigator.serviceWorker.getRegistrations().then(list => list.length) : 0).catch(() => -1)
  const allowed = url => url.startsWith('data:') || url.startsWith('blob:') || new URL(url).origin === 'https://cdn.tldraw.com'
    || snapshots.some(prefix => url.startsWith(prefix))
  const live = requests.filter(request => !allowed(request.url) || request.method !== 'GET' || /\/(api|docs|ws|fleet|mcp)\//.test(new URL(request.url).pathname))
  const network = { pass: live.length === 0 && sockets.length === 0 && workers === 0, requests: requests.length, offending: live.slice(0, 10), sockets, serviceWorkers: workers }
  write({ ...visit, loaded: true, claims: chunk.map(claim => claim.key), cited: cited.length, pdf: pdfCheck, network, ...visitChecks, pageErrors })
  for (const [check, result] of Object.entries({ network, ...visitChecks })) if (result && typeof result === 'object') say(result.pass, device, snapshot, check, result)
  if (pageErrors.length) say(false, device, snapshot, 'page errors', pageErrors)
  if (cited.length && chunk.length === todo.length) write({ kind: 'complete', device, snapshot: short(snapshot), cited: cited.map(claim => claim.key) })
  await context.close()
}
await browser?.close()

// The summary, from the whole journal.
const summary = []
const claimRows = []
const advisories = []
for (const device of devicesRun) for (const snapshot of snapshots.map(short)) {
  const rows = journal.filter(row => row.device === device && row.snapshot === snapshot)
  const visits = rows.filter(row => row.kind === 'visit')
  const claimsSeen = rows.filter(row => row.kind === 'claim')
  const complete = rows.some(row => row.kind === 'complete')
  const loaded = visits.filter(visit => visit.loaded)
  const navigations = loaded.flatMap(visit => ['reload', 'browserBack', 'quickReload', 'navigation'].map(step => visit[step]).filter(Boolean))
  const checks = {
    load: visits.length > 0 && visits.every(visit => visit.loaded),
    labels: claimsSeen.length > 0 && claimsSeen.every(row => row.labels.pass),
    source: claimsSeen.length > 0 && claimsSeen.every(row => row.source.pass),
    back: claimsSeen.length > 0 && claimsSeen.every(row => row.back.pass) && navigations.every(step => step.pass) && loaded.every(visit => !visit.pageErrors.length),
    pdf: loaded.length > 0 && loaded.every(visit => visit.pdf.pass),
    network: loaded.length > 0 && loaded.every(visit => visit.network.pass),
  }
  const cited = loaded.at(-1)?.cited ?? null
  summary.push({ device, snapshot, complete, claimsChecked: claimsSeen.length, cited, checks })
  if (device === devicesRun[0]) claimRows.push(...claimsSeen)
  for (const visit of loaded) if (visit.advisoryBackOffered === false) advisories.push(`${device} ${snapshot}: after a reload, the kept source card offers no Back to paper`)
}
const failed = summary.some(entry => Object.values(entry.checks).some(ok => !ok) && entry.claimsChecked > 0)
  || journal.some(row => row.kind === 'claim' && !(row.labels.pass && row.source.pass && row.back.pass))
const incomplete = summary.some(entry => !entry.complete)
writeFileSync(join(a.out, 'results.json'), `${JSON.stringify({ base: base.href, expect: a.expect, at: new Date().toISOString(), summary, claims: claimRows, advisories }, null, 2)}\n`)
writeFileSync(join(a.out, 'checklist.md'), [`# Paper visitor smoke: ${base.href}`, '', `Claims expected ${a.expect}. ${incomplete ? 'Incomplete: claims remain unchecked.' : 'Complete.'}`, '',
  '| device | snapshot | claims checked | load | labels | source | back | pdf | network |', '|---|---|---|---|---|---|---|---|---|',
  ...summary.map(s => `| ${s.device} | ${s.snapshot} | ${s.claimsChecked}/${s.cited ?? '?'}${s.complete ? '' : ' (incomplete)'} | ${['load', 'labels', 'source', 'back', 'pdf', 'network'].map(c => s.checks[c] ? 'pass' : '**FAIL**').join(' | ')} |`), '',
  `## Claims (${devicesRun[0]})`, '', '| snapshot | claim | name | Lean lines | status | result |', '|---|---|---|---|---|---|',
  ...claimRows.map(c => `| ${c.snapshot} | \`${c.label}\` | ${c.name} | \`${c.file}:${c.lines}\` | ${c.status ?? '—'} | ${c.labels.pass && c.source.pass && c.back.pass ? 'pass' : `**FAIL**${c.error ? `: ${c.error}` : ''}`} |`), '',
  '## Advisory observations (not checks)', '', ...(advisories.length ? advisories.map(line => `- ${line}`) : ['- none']), ''].join('\n'))
console.log(`\n${failed ? 'FAIL' : incomplete ? 'INCOMPLETE' : 'PASS'}; results in ${a.out}`)
process.exit(failed ? 1 : incomplete ? 3 : 0)
