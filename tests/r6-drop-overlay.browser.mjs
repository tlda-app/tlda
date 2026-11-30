// Run after a vite build (needs dist/ + a Chromium binary):
// CHROMIUM_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" node --import tsx --test tests/r6-drop-overlay.browser.mjs
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { resolve, sep } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'
import { TLSocketRoom } from '@tldraw/sync-core'
import { syncSchema } from '../server/lib/sync-rooms.mjs'

const DAN_OPUS = 'dan-opus'
const DAN = 'dan'
const BASE_FILTER = [[['to', DAN_OPUS]], [['from', DAN_OPUS]]]

async function openOverlay(t, width) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  const context = await browser.newContext({ viewport: { width, height: 820 } })
  const room = new TLSocketRoom({ schema: syncSchema })
  t.after(async () => { await browser.close(); room.close() })
  const page = await context.newPage()
  page.setDefaultTimeout(15000)
  const project = 'control'
  const dist = resolve(process.env.TLDA_TEST_DIST || 'dist')
  const server = createServer((req, res) => res.writeHead(404).end())
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = 'http://127.0.0.1:' + server.address().port
  const endpoint = { http: origin, ws: origin.replace('http:', 'ws:') }
  const config = { name: project, database: endpoint, store: endpoint, basePath: '/', pages: 'store', licenseKey: '' }
  const index = (await readFile(resolve(dist, 'index.html'), 'utf8')).replace(/window\.__TLDA_CONFIG__=\{[^\n]*?<\/script>/,
    'window.__TLDA_CONFIG__=' + JSON.stringify(config) + '</script>')
  const entry = { name: project, pages: 1, format: 'svg', buildStatus: 'success', mainFile: 'example.tex', targets: [{ texBase: 'example', pages: 1 }] }
  const actor = { id: 'fleet:control', name: 'control', friendly_name: 'control', human: true, labels: [] }
  const opus = { id: 'fleet:dan-opus', name: DAN_OPUS, friendly_name: DAN_OPUS, labels: [] }
  const dan = { id: 'fleet:dan', name: DAN, friendly_name: DAN, labels: [] }
  const agents = [actor, opus, dan]
  const requests = []
  await page.routeWebSocket('**/*', ws => {
    const path = new URL(ws.url()).pathname
    if (path === '/sync/doc-' + project) {
      room.handleSocketConnect({ sessionId: project, socket: { readyState: 1, send: d => ws.send(d), close: () => ws.close() } })
      ws.onMessage(d => room.handleSocketMessage(project, String(d)))
      ws.onClose(() => room.handleSocketClose(project))
    } else if (path === '/ws/fleet') {
      ws.onMessage(raw => {
        const msg = JSON.parse(raw)
        requests.push(msg)
        if (!msg.id) return
        const reply = body => ws.send(JSON.stringify({ id: msg.id, ...body }))
        const responses = { login: actor, register: { agent: actor }, 'agents-page': { agents } }
        reply({ result: responses[msg.type] || {} })
      })
    } else ws.close()
  })
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    const path = url.pathname.replace('/docs/' + project + '/', '/')
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: index })
    if (path === '/api/projects') return route.fulfill({ json: { projects: [entry] } })
    if (path === '/api/projects/' + project) return route.fulfill({ json: entry })
    if (path === '/manifest.json') return route.fulfill({ json: { documents: { control: entry } } })
    if (path === '/page-info.json' || path === '/document-manifest.json') return route.fulfill({ json: {
      source: { format: 'latex', renderer: 'latex', root: 'example.tex' }, document: { format: 'pdf' },
      view: { kind: 'svg-pages', capabilities: { presentation: false, sourceMapping: true, searchableText: true } },
      pages: [{ file: 'example-page-1.svg', width: 620, height: 860 }],
    } })
    if (path === '/example-page-1.svg') return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 620 860"/>' })
    if (path === '/api/fleet-table') return route.fulfill({ json: { agents } })
    const asset = resolve(dist, '.' + path)
    if (asset.startsWith(dist + sep) && path.startsWith('/assets/')) return route.fulfill({ path: asset })
    return route.fulfill({ status: 404 })
  })
  // HUD collapsed: a single canvas renders the chat (no second HUD-viewport
  // copy under another camera), and panel buttons render inline in the shape.
  await page.addInitScript(() => { localStorage.setItem('tlda-device-id', 'device-control'); localStorage.setItem('fleet-hud-expanded', '0') })
  page.on('pageerror', error => console.log('[pageerror]', String(error && error.message || error).slice(0, 300)))
  await page.goto(origin + '/?project=control&pw=1&name=control', { timeout: 60000 })
  await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 45000 })
  // The bottom dock renders its own HUD viewport copy of every shape under a
  // different camera (it mounts asynchronously, so naive first-match locators
  // flip between the two renders run to run). Nothing under test lives there —
  // with the HUD collapsed the panel buttons render inline — so take the dock
  // out of hit-testing and visibility entirely.
  await page.addStyleTag({ content: '.bottom-panels { display: none !important; }' })
  // 350px chat at both widths: grabs land reliably on the name pill here,
  // while at 420px the pill-center grab never starts a drag in this harness
  // (pre-existing directory row behavior, out of R6 scope); viewport width
  // still exercises desktop vs narrow layout.
  const chatW = Math.min(350, width - 40)
  await page.evaluate(async ({ chatW, danOpus }) => {
    const editor = window.__tldraw_editor__
    editor.setCamera({ ...editor.getCamera(), z: 1 })
    const { x, y } = editor.screenToPage({ x: 20, y: 20 })
    editor.createShape({ id: 'shape:chat-r6', type: 'fleet-chat', x, y, props: {
      w: chatW, h: 560, deviceId: 'device-control', userId: 'fleet:control',
      filter: [[['to', danOpus]], [['from', danOpus]]] } })
    editor.bringToFront(['shape:chat-r6'])
    // The restored camera varies run to run, so land the shape by servoing
    // its page position against its measured screen box (affine: converges).
    for (let i = 0; i < 8; i++) {
      const el = document.querySelector('.tl-shape[data-shape-id="shape:chat-r6"]')
      if (!el) {
        await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)))
        continue
      }
      const r = el.getBoundingClientRect()
      const dx = 20 - r.x, dy = 20 - r.y
      if (Math.abs(dx) < 2 && Math.abs(dy) < 2) break
      const s = editor.getShape('shape:chat-r6')
      editor.updateShape({ id: 'shape:chat-r6', type: 'fleet-chat', x: s.x + dx, y: s.y + dy })
      await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)))
    }
  }, { chatW, danOpus: DAN_OPUS })
  const chat = page.locator('.tl-shape[data-shape-id="shape:chat-r6"]:visible .fleet-chat-shape').first()
  await chat.waitFor()
  // With the HUD collapsed the panel buttons render inline in the shape.
  const filterBtn = chat.locator('.fleet-filter-btn')
  await filterBtn.waitFor()
  await filterBtn.click()
  const overlay = chat.locator('.fleet-filter-mode-overlay')
  await overlay.waitFor()
  // Grab the NAME column specifically: row-main stops pointerdown propagation,
  // so only the name pill starts a drag. Exact data-agent-name match (dan-opus
  // also contains "dan").
  const danRow = overlay.locator(`.fleet-agents-col-name[data-agent-name="${DAN}"]`).first()
  try {
    await danRow.waitFor({ timeout: 8000 })
  } catch {
    t.diagnostic('choices HTML: ' + (await overlay.locator('.fleet-filter-choices').innerHTML().catch(e => String(e))).slice(0, 2000))
    throw new Error('dan agent row never appeared in the filter choices')
  }
  const filterOf = () => page.evaluate(() => window.__tldraw_editor__.getShape('shape:chat-r6').props.filter)
  const sendTargetsOf = () => page.evaluate(() => window.__tldraw_editor__.getShape('shape:chat-r6').meta?.sendTargets)
  const setFilter = filter => page.evaluate(filter => {
    window.__tldraw_editor__.updateShape({ id: 'shape:chat-r6', type: 'fleet-chat', props: { filter } })
  }, filter)
  return { page, chat, overlay, danRow, requests, filterOf, sendTargetsOf, setFilter }
}

async function assertEventually(check, message, timeout = 5000) {
  const end = Date.now() + timeout
  while (!await check() && Date.now() < end) await new Promise(r => setTimeout(r, 25))
  assert.ok(await check(), message)
}

async function zoneCenter(locator) {
  const box = await locator.boundingBox()
  assert.ok(box, 'zone has a box')
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
}

async function startHeldDrag(page, danRow, to) {
  // The choices list can rest horizontally scrolled in this harness, leaving
  // rows off-viewport; a user would scroll first, so does the test.
  await danRow.scrollIntoViewIfNeeded()
  const box = await danRow.boundingBox()
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(to.x, to.y, { steps: 15 })
}

test('R6 split overlay: SEND addresses without touching the read filter (desktop)', async t => {
  const { page, chat, overlay, danRow, requests, filterOf, sendTargetsOf, setFilter } = await openOverlay(t, 1280)
  const see = overlay.locator('.fleet-filter-see-strip')
  const zones = {
    send: overlay.locator('.fleet-filter-send-zone'),
    group: overlay.locator('.fleet-filter-group-zone'),
    dm: overlay.locator('.fleet-filter-dm-zone'),
    to: overlay.locator('.fleet-filter-pane-to'),
    from: overlay.locator('.fleet-filter-pane-from'),
  }
  const filterBtn = chat.locator('.fleet-filter-btn')
  // Every committed drop closes the overlay (filter-applied), so each drop
  // reopens it; zones render only mid-drag, so each drag starts at the
  // overlay center and steers from there.
  async function openAndHold() {
    if (!(await overlay.isVisible())) {
      await filterBtn.click()
      await overlay.waitFor()
    }
    await danRow.waitFor()
    const box = await overlay.boundingBox()
    await startHeldDrag(page, danRow, { x: box.x + box.width / 2, y: box.y + box.height / 2 })
    await zones.send.waitFor()
  }
  async function steerTo(zone) {
    const c = await zoneCenter(zone)
    await page.mouse.move(c.x, c.y, { steps: 8 })
  }
  async function dropOn(name) {
    await steerTo(zones[name])
    await assertEventually(
      async () => zones[name].evaluate(el => el.classList.contains('fleet-filter-pane-active')),
      `${name} active`,
    )
    await page.mouse.up()
  }
  // OR-drop onto TO/FROM whitespace: a live-computed point inside the pane,
  // clear of the 8px neighbor pads, the centered label, and every clause box
  // of the one SEE preview. Clause boxes AND-append instead.
  async function whitespacePoint(name) {
    const box = await zones[name].boundingBox()
    const boxes = await see.locator('.fleet-filter-and-group').evaluateAll(els =>
      els.map(el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } }))
    const clear = (x, y) =>
      x > box.x + 10 && x < box.x + box.width - 10 &&
      y > box.y + 10 && y < box.y + box.height - 10 &&
      boxes.every(r => x < r.x - 10 || x > r.x + r.w + 10 || y < r.y - 10 || y > r.y + r.h + 10)
    // Scan the left strip top to bottom for clear space.
    for (let y = box.y + 12; y < box.y + box.height - 10; y += 6) {
      if (clear(box.x + 14, y)) return { x: box.x + 14, y }
    }
    throw new Error(`no whitespace found in ${name} pane`)
  }
  async function dropOnWhitespace(name) {
    // Hover the pane first so SEE renders its result, then scan live
    // whitespace and move there: computing before that races the render.
    await steerTo(zones[name])
    await assertEventually(
      async () => zones[name].evaluate(el => el.classList.contains('fleet-filter-pane-active')),
      `${name} active`,
    )
    const pt = await whitespacePoint(name)
    await page.mouse.move(pt.x, pt.y, { steps: 6 })
    await assertEventually(
      async () => zones[name].evaluate(el => el.classList.contains('fleet-filter-pane-active')),
      `${name} still active`,
    )
    await page.mouse.up()
  }
  // SEE's clause boxes straddle the To/From midline: the upper part of a box
  // is To, the lower part From.
  const clauseBox = idx => see.locator('.fleet-filter-and-group').nth(idx)
  async function hoverClause(name, idx) {
    const box = await clauseBox(idx).boundingBox()
    const y = name === 'to' ? box.y + 3 : box.y + box.height - 3
    await page.mouse.move(box.x + box.width / 2, y, { steps: 8 })
    await assertEventually(
      async () => clauseBox(idx).evaluate(el => el.classList.contains('fleet-filter-and-group-highlight')),
      `${name} clause ${idx} highlighted`,
    )
    await assertEventually(
      async () => zones[name].evaluate(el => el.classList.contains('fleet-filter-pane-active')),
      `${name} active over clause ${idx}`,
    )
  }

  // Legacy shape: no explicit list yet, so SEND shows derived targets.
  assert.ok((await sendTargetsOf()) == null, 'legacy shape carries no send list')
  await openAndHold()
  await steerTo(zones.send)
  const legacySendNames = await zones.send.innerText()
  assert.ok(
    legacySendNames.includes(DAN_OPUS) && legacySendNames.includes(DAN),
    `SEND lists derived targets + candidate (saw: ${legacySendNames})`,
  )
  assert.ok(!legacySendNames.includes('to:'), `SEND shows plain names (saw: ${legacySendNames})`)
  // Hovering SEND leaves the read expression unchanged: no dashed term.
  const sendSeeText = await see.innerText()
  assert.ok(sendSeeText.includes(DAN_OPUS), `SEE shows the current filter (saw: ${sendSeeText})`)
  assert.equal(await see.locator('.fleet-filter-chip-ghost').count(), 0, 'no dashed read term on SEND hover')

  // SEND drop: explicit list created, read filter untouched, nothing sent.
  await page.mouse.up()
  assert.deepEqual(await filterOf(), BASE_FILTER, 'SEND leaves the read filter alone')
  assert.deepEqual(await sendTargetsOf(), [DAN_OPUS, DAN], 'SEND creates the explicit list')
  assert.equal(requests.filter(r => r.type === 'chat').length, 0, 'no chat request on SEND drop')
  assert.equal(await chat.locator('textarea').last().inputValue(), '', 'composer draft untouched')
  await overlay.waitFor({ state: 'hidden' })

  // TO drop with an explicit list: filter changes, list untouched.
  await openAndHold()
  await dropOnWhitespace('to')
  assert.deepEqual(await filterOf(), [...BASE_FILTER, [['to', DAN]]])
  assert.deepEqual(await sendTargetsOf(), [DAN_OPUS, DAN], 'TO never touches the explicit list')

  // FROM drop with an explicit list: filter changes, list untouched.
  await openAndHold()
  await dropOnWhitespace('from')
  assert.deepEqual(await filterOf(), [...BASE_FILTER, [['to', DAN]], [['from', DAN]]])
  assert.deepEqual(await sendTargetsOf(), [DAN_OPUS, DAN], 'FROM never touches the explicit list')

  // One preview: the To/From halves never draw clauses of their own; SEE's
  // clause boxes are the AND targets.
  await setFilter(BASE_FILTER)
  await openAndHold()
  await steerTo(zones.to)
  await assertEventually(
    async () => zones.to.evaluate(el => el.classList.contains('fleet-filter-pane-active')),
    'to active',
  )
  assert.equal(await zones.to.locator('.fleet-filter-and-group').count(), 0, 'TO draws no clauses')
  assert.equal(await zones.from.locator('.fleet-filter-and-group').count(), 0, 'FROM draws no clauses')
  // AND-drop onto clause 0's To half: term joins the clause, SEE ghosts it.
  await hoverClause('to', 0)
  assert.equal(await see.locator('.fleet-filter-chip-ghost', { hasText: DAN }).count(), 1, 'AND term dashed in SEE')
  await page.mouse.up()
  assert.deepEqual(await filterOf(), [[['to', DAN_OPUS], ['to', DAN]], BASE_FILTER[1]])
  assert.deepEqual(await sendTargetsOf(), [DAN_OPUS, DAN], 'AND-drop leaves the send list alone')

  // GROUP drop unions the filter AND resets the explicit list to derived.
  await setFilter(BASE_FILTER)
  await openAndHold()
  await steerTo(zones.group)
  const groupNames = await zones.group.innerText()
  assert.ok(groupNames.includes(DAN_OPUS) && groupNames.includes(DAN), `GROUP lists partners (saw: ${groupNames})`)
  await page.mouse.up()
  assert.deepEqual(await filterOf(), [...BASE_FILTER, [['to', DAN]], [['from', DAN]]])
  assert.ok((await sendTargetsOf()) == null, 'GROUP resets the send list to derived')

  // DM drop replaces the filter AND resets the explicit send list.
  await setFilter(BASE_FILTER)
  await openAndHold()
  await dropOn('send')
  assert.deepEqual(await sendTargetsOf(), [DAN_OPUS, DAN], 'explicit list recreated')
  await openAndHold()
  await dropOn('dm')
  assert.deepEqual(await filterOf(), [[['to', DAN]], [['from', DAN]]])
  assert.ok((await sendTargetsOf()) == null, 'DM resets the send list to derived')

  // Fast release without hover-settle: the release point wins over stale hover.
  await setFilter(BASE_FILTER)
  await openAndHold()
  await steerTo(zones.to)
  await assertEventually(
    async () => zones.to.evaluate(el => el.classList.contains('fleet-filter-pane-active')),
    'to settled',
  )
  {
    const c = await zoneCenter(zones.send)
    await page.mouse.move(c.x, c.y, { steps: 1 })
    await page.mouse.up()
  }
  assert.deepEqual(await filterOf(), BASE_FILTER, 'fast SEND release never writes the filter')
  assert.deepEqual(await sendTargetsOf(), [DAN_OPUS, DAN], 'fast SEND release addresses')
  await openAndHold()
  await steerTo(zones.from)
  await assertEventually(
    async () => zones.from.evaluate(el => el.classList.contains('fleet-filter-pane-active')),
    'from settled',
  )
  {
    const c = await zoneCenter(zones.group)
    await page.mouse.move(c.x, c.y, { steps: 1 })
    await page.mouse.up()
  }
  assert.deepEqual(await filterOf(), [...BASE_FILTER, [['to', DAN]], [['from', DAN]]], 'fast GROUP release unions')
  assert.ok((await sendTargetsOf()) == null, 'fast GROUP release resets the send list')

  // FROM hover still previews the read result with the candidate dashed.
  await setFilter(BASE_FILTER)
  await openAndHold()
  await steerTo(zones.from)
  await assertEventually(
    async () => zones.from.evaluate(el => el.classList.contains('fleet-filter-pane-active')),
    'from active',
  )
  const fromPt = await whitespacePoint('from')
  await page.mouse.move(fromPt.x, fromPt.y, { steps: 6 })
  await assertEventually(async () => (await see.innerText()).includes('from:'), 'SEE shows the FROM result')
  assert.equal(await see.locator('.fleet-filter-chip-ghost', { hasText: DAN }).count(), 1, 'added term dashed')
  await page.mouse.up()
  assert.deepEqual(await filterOf(), [...BASE_FILTER, [['from', DAN]]])

  assert.equal(requests.filter(r => r.type === 'chat').length, 0, 'no drop ever sent a message')
})

test('R6 overlay stays tiled and centered at narrow width', async t => {
  const width = 390
  const { page, chat, overlay, danRow, requests, filterOf, sendTargetsOf, setFilter } = await openOverlay(t, width)
  const zones = {
    send: overlay.locator('.fleet-filter-send-zone'),
    group: overlay.locator('.fleet-filter-group-zone'),
    dm: overlay.locator('.fleet-filter-dm-zone'),
    to: overlay.locator('.fleet-filter-pane-to'),
    from: overlay.locator('.fleet-filter-pane-from'),
  }
  // Zones render only mid-drag: hold a drag open while asserting layout.
  const overlayBox = await overlay.boundingBox()
  await startHeldDrag(page, danRow, { x: overlayBox.x + overlayBox.width / 2, y: overlayBox.y + overlayBox.height / 2 })
  for (const [name, zone] of Object.entries(zones)) {
    await zone.waitFor()
    assert.ok(await zone.isVisible(), `${name} visible at ${width}px`)
  }
  // Zones tile without overlap or gaps beyond pad tolerance.
  const boxes = {}
  for (const [name, zone] of Object.entries(zones)) boxes[name] = await zone.boundingBox()
  assert.ok(Math.abs(boxes.dm.y + boxes.dm.height - boxes.group.y) <= 2, 'DM above Group, tiled vertically')
  assert.ok(Math.abs(boxes.send.y + boxes.send.height - boxes.to.y) <= 2, 'send/to tile vertically')
  assert.ok(Math.abs(boxes.to.y + boxes.to.height - boxes.from.y) <= 2, 'to/from tile vertically')
  assert.ok(Math.abs(boxes.group.x + boxes.group.width - boxes.send.x) <= 2, 'columns tile horizontally')
  for (const [name, box] of Object.entries(boxes)) {
    assert.ok(box.x >= -1 && box.x + box.width <= width + 1, `${name} inside the viewport`)
  }
  // SEE is one preview centered in the To/From quadrant, within its track.
  const divider = overlay.locator('.fleet-filter-see-divider')
  const see = overlay.locator('.fleet-filter-see-strip')
  const dividerBox = await divider.boundingBox()
  const seeBox = await see.boundingBox()
  assert.ok(seeBox.width <= dividerBox.width + 2, 'SEE fits its track')
  assert.ok(
    Math.abs(seeBox.x + seeBox.width / 2 - (dividerBox.x + dividerBox.width / 2)) <= 4,
    'SEE horizontally centered on the divider',
  )
  assert.ok(Math.abs(seeBox.y + seeBox.height / 2 - (boxes.to.y + boxes.to.height)) <= 2, 'SEE vertically centered on the To/From midline')
  // A real drop still works narrow: SEND addresses without touching the
  // read filter and sends nothing.
  // (The layout drag above is still held; steer it onto SEND and release.)
  await page.mouse.move(boxes.send.x + boxes.send.width / 2, boxes.send.y + boxes.send.height / 2, { steps: 8 })
  await page.mouse.up()
  assert.deepEqual(await filterOf(), BASE_FILTER, 'SEND leaves the read filter alone')
  assert.deepEqual(await sendTargetsOf(), [DAN_OPUS, DAN], 'SEND creates the explicit list')
  assert.equal(requests.filter(r => r.type === 'chat').length, 0, 'no chat request on SEND drop')
  // Hovering To keeps the one preview centered, without breaking the narrow layout.
  await setFilter(BASE_FILTER)
  await chat.locator('.fleet-filter-btn').click()
  await overlay.waitFor()
  const nbox = await overlay.boundingBox()
  await startHeldDrag(page, danRow, { x: nbox.x + nbox.width / 2, y: nbox.y + nbox.height / 2 })
  const ntoBox = await zones.to.boundingBox()
  await page.mouse.move(ntoBox.x + ntoBox.width / 2, ntoBox.y + ntoBox.height / 2, { steps: 8 })
  await assertEventually(
    async () => zones.to.evaluate(el => el.classList.contains('fleet-filter-pane-active')),
    'to active narrow',
  )
  assert.equal(await zones.to.locator('.fleet-filter-and-group').count(), 0, 'TO draws no clauses narrow')
  assert.ok(await zones.from.isVisible(), 'FROM still visible while To is hovered')
  const noOverflow = await overlay.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1)
  assert.ok(noOverflow, 'no overlay overflow while To is hovered')
  const seeBox2 = await see.boundingBox()
  const dividerBox2 = await divider.boundingBox()
  assert.ok(seeBox2.width <= dividerBox2.width + 2, 'SEE still fits its track')
  assert.ok(
    Math.abs(seeBox2.x + seeBox2.width / 2 - (dividerBox2.x + dividerBox2.width / 2)) <= 4,
    'SEE still centered while To is hovered',
  )
  // AND-drop onto clause 0's To half works narrow.
  const nclause = see.locator('.fleet-filter-and-group').first()
  const ncb = await nclause.boundingBox()
  await page.mouse.move(ncb.x + ncb.width / 2, ncb.y + 3, { steps: 4 })
  await assertEventually(
    async () => nclause.evaluate(el => el.classList.contains('fleet-filter-and-group-highlight')),
    'clause highlighted narrow',
  )
  await page.mouse.up()
  assert.deepEqual(await filterOf(), [[['to', DAN_OPUS], ['to', DAN]], BASE_FILTER[1]])
  assert.equal(requests.filter(r => r.type === 'chat').length, 0, 'no chat request narrow')
})
