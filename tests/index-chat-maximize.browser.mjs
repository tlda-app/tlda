// npm run build && node --test tests/index-chat-maximize.browser.mjs
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'

async function openIndex(t, viewport, mobile, dead = false, { voice = false } = {}) {
  // With voice, dictation runs on the browser backend over a fake microphone,
  // so the app's own voice HUD shows as it does while someone dictates.
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH,
    args: voice ? ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] : [] })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport, isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' })
  page.setDefaultTimeout(8000)
  if (voice) await page.addInitScript(() => { window.SpeechRecognition = class { start() {} stop() {} abort() {} } })
  await page.addInitScript(() => {
    localStorage.setItem('tlda-theme-family', 'lilac')
    localStorage.setItem('tlda-color-scheme', 'dark')
  })
  const origin = 'http://index.test'
  const endpoint = { http: origin, ws: 'ws://index.test' }
  const config = { name: 'fixture', database: endpoint, store: endpoint, pages: 'store', basePath: '/', licenseKey: '' }
  const dist = resolve(process.env.TLDA_TEST_DIST || 'dist')
  const html = (await readFile(resolve(dist, 'index.html'), 'utf8')).replace(/window\.__TLDA_CONFIG__=\{[^\n]*?<\/script>/,
    'window.__TLDA_CONFIG__=' + JSON.stringify(config) + '</script>')
  const documents = Object.fromEntries(Array.from({ length: 40 }, (_, i) => {
    const name = 'project-' + i
    return [name, { name, pages: 1, format: 'svg' }]
  }))
  const human = { id: 'fleet:reviewer', name: 'reviewer', friendly_name: 'Reviewer', human: true }
  const agent = { id: 'fleet:cedar', name: 'cedar', friendly_name: 'Cedar', alive: !dead, dead }
  const agents = [human, agent]
  const events = Array.from({ length: 120 }, (_, i) => ({
    id: 1001 + i, type: 'chat', text: 'Index chat message ' + (i + 1),
    from: i % 2 ? human.id : agent.id, recipients: [i % 2 ? agent.id : human.id],
    timestamp: new Date(Date.UTC(2026, 0, 1, 12, i)).toISOString(),
  }))
  const replies = {
    register: { agent: human }, login: human, 'prefs-get-all': voice ? { 'voice-backend': 'chrome' } : {},
    'fleet-search': { results: [{ ...events[0], source: 'fleet' }] },
    'agents-page': { agents, totals: { awake: 2, hibernating: 0, total: 2 } },
  }
  const terminals = [], sends = [], errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.routeWebSocket('**/*', ws => {
    const url = new URL(ws.url())
    if (url.origin !== endpoint.ws) return ws.close()
    if (url.pathname === '/ws/terminal') {
      terminals.push({ agent: url.searchParams.get('agent'), ws })
      ws.onMessage(raw => sends.push(JSON.parse(raw)))
      ws.send(JSON.stringify({ type: 'capabilities', capabilities: { terminalInputAllowed: false } }))
      return
    }
    if (url.pathname !== '/ws/fleet') return ws.close()
    ws.onMessage(raw => {
      const msg = JSON.parse(raw)
      if (msg.type === 'chat') sends.push(msg)
      if (msg.id) ws.send(JSON.stringify({ id: msg.id, result: replies[msg.type] || {} }))
      if (msg.type === 'subscribe-filter' && JSON.stringify(msg.filter).toLowerCase().includes('cedar')) {
        ws.send(JSON.stringify({ event: 'filter-events', data: { subId: msg.subId, events, hasMore: false } }))
      }
    })
  })
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    const path = url.pathname
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: html })
    if (path === '/docs/manifest.json') return route.fulfill({ json: { documents } })
    if (path === '/api/projects/book-collections') return route.fulfill({ json: { collections: [], errors: [] } })
    if (path === '/api/projects/archived') return route.fulfill({ json: { projects: [] } })
    if (path === '/api/projects') return route.fulfill({ json: { projects: Object.values(documents) } })
    if (path === '/api/fleet-table') return route.fulfill({ json: { agents } })
    const asset = resolve(dist, '.' + path)
    if (path.startsWith('/assets/') && asset.startsWith(dist + sep)) return route.fulfill({ path: asset })
    return route.fulfill({ status: 404 })
  })
  await page.goto(origin + '/?pw=1&name=Reviewer')
  const chat = page.locator('.index-top-chat .fleet-chat-shape')
  await chat.getByTitle('Edit traffic filter').waitFor()
  return { page, chat, terminals, sends, errors }
}

function firstVisibleRow(previousKey) {
  const log = document.querySelector('.index-top-chat .fleet-chat-log')
  const top = log.getBoundingClientRect().top + log.clientTop
  for (const row of log.querySelectorAll('[data-chat-item-key]')) {
    const box = row.getBoundingClientRect()
    if (box.bottom > top && box.top < log.getBoundingClientRect().bottom) {
      if (row.dataset.chatItemKey === previousKey) return null
      return { key: row.dataset.chatItemKey, offset: Math.round(top - box.top) }
    }
  }
  return null
}

async function dragTouch(page, from, dx, dy, cancel = false) {
  const session = await page.context().newCDPSession(page)
  const box = await from.boundingBox()
  const x = box.x + box.width / 2, y = box.y + box.height / 2
  // Timestamped as a finger moves: 200 ms apart, ending held still at the end
  // point. Sent back to back with no times, the moves read as a flick, and the
  // release starts a fling; a tap that lands during a fling only stops it, so
  // the next tap (Restore) did nothing in about one run in three.
  const start = Date.now() / 1000 - 0.8
  try {
    for (const [type, fraction, at] of [['touchStart', 0, 0], ['touchMove', 0.5, 0.2], ['touchMove', 1, 0.4], ['touchMove', 1, 0.6]]) {
      await session.send('Input.dispatchTouchEvent', { type, timestamp: start + at, touchPoints: [{ x: x + dx * fraction, y: y + dy * fraction, id: 1 }] })
    }
    await session.send('Input.dispatchTouchEvent', { type: cancel ? 'touchCancel' : 'touchEnd', timestamp: start + 0.8, touchPoints: [] })
  } finally { await session.detach() }
}

for (const [device, viewport] of [['phone', { width: 390, height: 844 }], ['desktop', { width: 1280, height: 800 }]]) {
  test('project index maximizes and restores the same agent chat on ' + device, async t => {
    const mobile = device === 'phone'
    const { page, chat, terminals, sends, errors } = await openIndex(t, viewport, mobile)
    const maximize = chat.getByRole('button', { name: 'Maximize', exact: true })
    assert.ok(await maximize.isVisible(), 'index chat must expose Maximize')
    const search = page.getByPlaceholder('Search projects...')
    const index = page.locator('.PickerScreen')
    const composer = chat.locator('.fleet-chat-input-area textarea')
    const log = chat.locator('.fleet-chat-log')
    await search.fill('project-')
    await composer.fill('index draft')
    await log.getByText('Index chat message 120', { exact: false }).first().waitFor()
    await log.hover()
    await page.mouse.wheel(0, -380)
    await page.waitForFunction(() => ![...document.querySelectorAll('.index-top-chat [data-chat-item-key]')].some(row =>
      row.textContent.includes('Index chat message 120') && row.getBoundingClientRect().top < row.closest('.fleet-chat-log').getBoundingClientRect().bottom))
    await index.evaluate(el => { el.scrollTop = 64 })
    const indexTop = () => index.evaluate(el => el.scrollTop)
    assert.equal(await indexTop(), 64)
    const row = await page.evaluate(firstVisibleRow)
    assert.ok(row)
    const before = await chat.boundingBox()
    const appearance = el => [getComputedStyle(el).color, getComputedStyle(el).backgroundColor, getComputedStyle(el).getPropertyValue('--tlda-canvas-background')]
    const theme = await chat.evaluate(appearance)
    assert.equal(await page.locator('body').evaluate(el => el.classList.contains('lilac-dark-mode')), true)
    const originalInput = await composer.elementHandle()
    if (mobile) await maximize.tap()
    else await maximize.click()
    const restore = chat.getByRole('button', { name: 'Restore', exact: true })
    await restore.waitFor()
    await page.waitForFunction(({ width, height }) => {
      const box = document.querySelector('.index-top-chat .fleet-chat-shape').getBoundingClientRect()
      return box.top === 0 && box.left === 0 && box.width === width && box.height === height
    }, viewport)
    assert.ok(!(await search.isVisible()))
    assert.deepEqual(await chat.evaluate(appearance), theme)
    assert.equal(await indexTop(), 64)
    assert.equal(await page.evaluate(() => document.scrollingElement.scrollTop), 0)
    assert.equal(await composer.inputValue(), 'index draft')
    await composer.focus()
    if (mobile) {
      // Chromium headless has no system keyboard. Move and shrink only the
      // visual viewport while the layout viewport and focused field stay put.
      await page.evaluate(() => {
        Object.defineProperty(visualViewport, 'height', { value: 415, configurable: true })
        Object.defineProperty(visualViewport, 'offsetTop', { value: 28, configurable: true })
        visualViewport.dispatchEvent(new Event('resize'))
        visualViewport.dispatchEvent(new Event('scroll'))
      })
      await page.waitForFunction(() => {
        const box = document.querySelector('.index-top-chat .fleet-chat-shape').getBoundingClientRect()
        const field = document.activeElement.getBoundingClientRect()
        return box.top === 28 && box.height === 415 && field.top >= box.top && field.bottom <= box.bottom
      })
      await composer.press('End')
      await page.keyboard.type(' edited')
      await page.evaluate(() => {
        delete visualViewport.height
        delete visualViewport.offsetTop
        visualViewport.dispatchEvent(new Event('resize'))
      })
    }
    const previous = await page.evaluate(firstVisibleRow)
    if (mobile) await dragTouch(page, log, 0, 185)
    else {
      await log.hover()
      await page.mouse.wheel(0, -440)
    }
    await page.waitForFunction(firstVisibleRow, previous.key)
    assert.equal(await indexTop(), 64)
    assert.equal(await page.evaluate(() => document.scrollingElement.scrollTop), 0)
    if (mobile) {
      const edge = chat.getByRole('button', { name: 'Show terminal' })
      await dragTouch(page, edge, 80, 6)
      await dragTouch(page, edge, 0, 75, true)
      assert.equal(terminals.length, 0)
      await dragTouch(page, edge, 2, 85)
      const pane = page.locator('.fleet-terminal-hover-pane-pinned')
      await pane.waitFor()
      await page.waitForFunction(() => {
        const rect = document.querySelector('.fleet-terminal-hover-pane-pinned')?.getBoundingClientRect()
        return rect?.width > 0 && rect.top >= 0 && rect.bottom <= window.visualViewport.height
      })
      assert.deepEqual(terminals.map(endpoint => endpoint.agent), ['fleet:cedar'])
      assert.equal(await pane.locator('textarea.fleet-terminal-hover-input').count(), 0)
      terminals[0].ws.send(JSON.stringify({ type: 'capabilities', capabilities: { terminalInputAllowed: true } }))
      await pane.locator('textarea.fleet-terminal-hover-input').waitFor()
      await dragTouch(page, edge, 0, 75)
      await restore.tap()
      await pane.waitFor()
      assert.equal(terminals.length, 1)
      await pane.getByTitle('Close terminal').click()
    } else {
      await restore.focus()
      await page.keyboard.press('Escape')
    }
    await maximize.waitFor()
    assert.equal(await composer.evaluate((el, original) => el === original, originalInput), true)
    assert.equal(await composer.inputValue(), mobile ? 'index draft edited' : 'index draft')
    assert.equal(await search.inputValue(), 'project-')
    assert.equal(await search.isVisible(), true)
    assert.equal(await indexTop(), 64)
    assert.deepEqual(await chat.evaluate(appearance), theme)
    assert.deepEqual(await chat.boundingBox(), before)
    const restored = await page.evaluate(firstVisibleRow)
    assert.equal(restored?.key, row.key)
    assert.ok(Math.abs(restored.offset - row.offset) <= 1, 'restore the intra-row offset')
    await search.hover()
    const afterHover = await indexTop()
    await page.mouse.wheel(0, 260)
    await page.waitForFunction(top => document.querySelector('.PickerScreen').scrollTop > top, afterHover)
    assert.deepEqual(sends, [])
    assert.deepEqual(errors, [])
  })
}

test('index chat omits the terminal pull for an unavailable agent', async t => {
  const { chat, terminals } = await openIndex(t, { width: 390, height: 844 }, true, true)
  await chat.getByRole('button', { name: 'Maximize', exact: true }).tap()
  await chat.getByRole('button', { name: 'Restore', exact: true }).waitFor()
  await chat.locator('.fleet-terminal-icon.unavailable[title*="dead"]').waitFor({ state: 'attached' })
  assert.equal(await chat.getByRole('button', { name: 'Show terminal' }).count(), 0)
  assert.equal(terminals.length, 0)
})

test('Restore resumes following the tail when the index started there', async t => {
  const { page, chat } = await openIndex(t, { width: 390, height: 844 }, true)
  const isTailVisible = () => {
    const log = document.querySelector('.index-top-chat .fleet-chat-log')
    const row = [...log.querySelectorAll('[data-chat-item-key]')].find(el => el.textContent.includes('Index chat message 120'))
    return !!row && row.getBoundingClientRect().bottom <= log.getBoundingClientRect().bottom + 1
      && row.getBoundingClientRect().bottom > log.getBoundingClientRect().top
  }
  await page.waitForFunction(isTailVisible)
  await chat.getByRole('button', { name: 'Maximize', exact: true }).tap()
  const restore = chat.getByRole('button', { name: 'Restore', exact: true })
  await restore.waitFor()
  const row = await page.evaluate(firstVisibleRow)
  const log = chat.locator('.fleet-chat-log')
  await log.hover()
  await page.mouse.wheel(0, -500)
  await page.waitForFunction(firstVisibleRow, row.key)
  assert.equal(await page.evaluate(isTailVisible), false)
  await restore.tap()
  await chat.getByRole('button', { name: 'Maximize', exact: true }).waitFor()
  await page.waitForFunction(isTailVisible)
})

// Phone Maximize keeps the chat inside the safe area and moves the voice HUD
// off the composer to just under the chat's header. This is EMULATION: the
// phone is Chromium with a phone-sized viewport, touch, and the safe-area insets
// set through CDP; the keyboard is a shrunken, moved visual viewport. It is not
// acceptance on a physical phone. Desktop is the control: no insets, and the
// HUD stays where it was.
const boxes = () => {
  const rect = selector => {
    const el = document.querySelector(selector)
    if (!el) return null
    const box = el.getBoundingClientRect()
    return { left: box.left, top: box.top, right: box.right, bottom: box.bottom }
  }
  return {
    chat: rect('.index-top-chat .fleet-chat-shape'),
    pull: rect('.index-top-chat .index-chat-top-edge'),
    buttons: rect('.index-top-chat .fleet-btn-group'),
    restore: rect('.index-top-chat .fleet-maximize-btn'),
    composer: rect('.index-top-chat .fleet-chat-input-area'),
    field: rect('.index-top-chat .fleet-chat-input-area textarea'),
    log: rect('.index-top-chat .fleet-chat-log'),
    hud: rect('#voice-hud'),
    viewport: { height: visualViewport.height, top: visualViewport.offsetTop, inner: innerHeight, width: innerWidth },
  }
}
// A wait on the chat's geometry that, if it times out, says where things were.
const settle = (page, label, predicate, arg) => page.waitForFunction(predicate, arg).catch(async error => {
  throw new Error(`${label}; measured ${JSON.stringify(await page.evaluate(boxes))} (${error.message.split('\n')[0]})`)
})
const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
const inside = (inner, outer) => inner.left >= outer.left && inner.right <= outer.right && inner.top >= outer.top && inner.bottom <= outer.bottom

for (const [device, viewport, insets] of [
  ['a 390x844 phone (emulated, notch and home indicator)', { width: 390, height: 844 }, { top: 47, bottom: 34, left: 0, right: 0 }],
  ['a 375x667 phone (emulated, status bar only)', { width: 375, height: 667 }, { top: 20, bottom: 0, left: 0, right: 0 }],
  ['desktop (control)', { width: 1280, height: 800 }, null],
]) {
  test('Maximize with the voice HUD showing on ' + device, async t => {
    const mobile = !!insets
    const { page, chat, sends, errors } = await openIndex(t, viewport, mobile, false, { voice: true })
    const cdp = await page.context().newCDPSession(page)
    if (insets) await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets })
    const tap = locator => mobile ? locator.tap() : locator.click()
    const composer = chat.locator('.fleet-chat-input-area textarea')
    const log = chat.locator('.fleet-chat-log')
    await composer.fill('phone draft')
    await log.getByText('Index chat message 120', { exact: false }).first().waitFor()
    if (mobile) await dragTouch(page, log, 0, 185)
    else { await log.hover(); await page.mouse.wheel(0, -380) }
    await page.waitForFunction(() => ![...document.querySelectorAll('.index-top-chat [data-chat-item-key]')].some(row =>
      row.textContent.includes('Index chat message 120') && row.getBoundingClientRect().top < row.closest('.fleet-chat-log').getBoundingClientRect().bottom))
    const ordinary = await chat.boundingBox()

    // Dictation shows the HUD in the ordinary chat, where it sits over the composer.
    await tap(composer)
    await tap(chat.locator('.fleet-composer-mic-toggle'))
    await page.locator('#voice-hud').waitFor()
    const before = await page.evaluate(boxes)
    // The position Maximize starts from, once the log has stopped moving.
    let row = await page.evaluate(firstVisibleRow)
    for (let still = 0; still < 5;) {
      await page.waitForTimeout(60)
      const now = await page.evaluate(firstVisibleRow)
      still = now.key === row.key && now.offset === row.offset ? still + 1 : 0
      row = now
    }

    await tap(chat.getByRole('button', { name: 'Maximize', exact: true }))
    const restore = chat.getByRole('button', { name: 'Restore', exact: true })
    await restore.waitFor()
    const safe = insets || { top: 0, bottom: 0, left: 0, right: 0 }
    const area = { left: safe.left, top: safe.top, right: viewport.width - safe.right, bottom: viewport.height - safe.bottom }
    await settle(page, `maximized chat fills the safe area ${JSON.stringify(area)}`, ({ area }) => {
      const box = document.querySelector('.index-top-chat .fleet-chat-shape').getBoundingClientRect()
      return box.left === area.left && box.top === area.top && box.right === area.right && box.bottom === area.bottom
    }, { area })
    let at = await page.evaluate(boxes)
    assert.ok(at.composer && at.restore && at.pull, JSON.stringify(at))
    for (const name of ['pull', 'restore', 'buttons', 'composer']) {
      assert.ok(inside(at[name], area), `${name} is inside the safe area ${JSON.stringify(area)}: ${JSON.stringify(at[name])}`)
    }
    if (mobile) {
      assert.ok(inside(at.hud, area), `the HUD is on screen inside the safe area: ${JSON.stringify(at.hud)}`)
      assert.ok(at.hud.top >= at.pull.bottom, `the HUD is below the header's terminal pull: ${JSON.stringify(at.hud)} ${JSON.stringify(at.pull)}`)
      for (const name of ['restore', 'buttons', 'composer', 'field']) {
        assert.ok(!overlaps(at.hud, at[name]), `the HUD clears the ${name}: ${JSON.stringify(at.hud)} ${JSON.stringify(at[name])}`)
      }
    } else {
      assert.deepEqual(at.hud, before.hud, 'desktop keeps the HUD where it was')
      assert.equal(await page.evaluate(() => document.querySelector('.index-top-chat').style.getPropertyValue('--index-chat-below')), '',
        'desktop Maximize sets nothing the phone layout reads')
    }

    if (mobile) {
      // The keyboard opens: Chromium headless has none, so the visual viewport
      // shrinks and moves as it does under a phone keyboard.
      await composer.focus()
      const keyboard = { height: Math.round(viewport.height * 0.49), top: 28 }
      await page.evaluate(keyboard => {
        Object.defineProperty(visualViewport, 'height', { value: keyboard.height, configurable: true })
        Object.defineProperty(visualViewport, 'offsetTop', { value: keyboard.top, configurable: true })
        visualViewport.dispatchEvent(new Event('resize'))
        visualViewport.dispatchEvent(new Event('scroll'))
      }, keyboard)
      // The keyboard covers the home indicator, so only the top inset applies.
      await settle(page, `keyboard open: chat spans ${keyboard.top + safe.top}..${keyboard.top + keyboard.height}`, ({ keyboard, safe }) => {
        const box = document.querySelector('.index-top-chat .fleet-chat-shape').getBoundingClientRect()
        return box.top === keyboard.top + safe.top && box.bottom === keyboard.top + keyboard.height
      }, { keyboard, safe })
      at = await page.evaluate(boxes)
      const visible = { left: 0, top: keyboard.top + safe.top, right: viewport.width, bottom: keyboard.top + keyboard.height }
      for (const name of ['pull', 'composer', 'field', 'hud']) {
        assert.ok(inside(at[name], visible), `keyboard open: ${name} is visible above the keyboard ${JSON.stringify(visible)}: ${JSON.stringify(at[name])}`)
      }
      assert.ok(at.hud.top >= at.pull.bottom && !overlaps(at.hud, at.composer) && !overlaps(at.hud, at.restore),
        `keyboard open: the HUD stays clear of the header and composer: ${JSON.stringify(at)}`)
      await page.keyboard.press('End')
      await page.keyboard.type(' typed')
      await page.evaluate(() => {
        delete visualViewport.height
        delete visualViewport.offsetTop
        visualViewport.dispatchEvent(new Event('resize'))
      })
      await settle(page, `keyboard closed: chat spans ${area.top}..${area.bottom} again`, ({ area }) => {
        const box = document.querySelector('.index-top-chat .fleet-chat-shape').getBoundingClientRect()
        return box.top === area.top && box.bottom === area.bottom
      }, { area })
    }

    await tap(restore)
    await chat.getByRole('button', { name: 'Maximize', exact: true }).waitFor()
    assert.equal(await composer.inputValue(), mobile ? 'phone draft typed' : 'phone draft')
    assert.deepEqual(await chat.boundingBox(), ordinary, 'the ordinary chat is where it was')
    // The row Maximize started from is back at its offset, within subpixel
    // rounding. On the 375x667 phone the rows wrap at the ordinary width and
    // not at the maximized one, which is what Restore has to get right.
    const offset = await page.evaluate(key => {
      const log = document.querySelector('.index-top-chat .fleet-chat-log')
      const row = log.querySelector(`[data-chat-item-key="${key}"]`)
      return row && log.getBoundingClientRect().top + log.clientTop - row.getBoundingClientRect().top
    }, row.key)
    assert.ok(offset !== null && Math.abs(offset - row.offset) <= 1.5, `Restore returns row ${row.key} to offset ${row.offset}; it is at ${offset}`)
    assert.deepEqual((await page.evaluate(boxes)).hud, before.hud, 'the ordinary chat\'s HUD is back where it was')
    assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue('--index-chat-hud-top')), '')
    assert.deepEqual(sends, [])
    assert.deepEqual(errors, [])
  })
}

// A tablet whose keyboard is up when Maximize is tapped is still a tablet: its
// visual viewport is then far under 600px high, but it keeps the ordinary
// Maximize, filling the visual viewport with the HUD where it was, and keeps it
// once the keyboard closes. Emulation, as above: a 1024x768 touch viewport with
// iPad-like insets, and the keyboard as a shrunken visual viewport.
test('Maximize on a tablet with its keyboard open keeps the tablet layout (emulated)', async t => {
  const viewport = { width: 1024, height: 768 }
  const { page, chat, errors } = await openIndex(t, viewport, true, false, { voice: true })
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 24, bottom: 20, left: 0, right: 0 } })
  const composer = chat.locator('.fleet-chat-input-area textarea')
  await composer.tap()
  await chat.locator('.fleet-composer-mic-toggle').tap()
  await page.locator('#voice-hud').waitFor()
  const hud = (await page.evaluate(boxes)).hud
  const keyboard = { height: 420, top: 0 }
  await page.evaluate(keyboard => {
    Object.defineProperty(visualViewport, 'height', { value: keyboard.height, configurable: true })
    Object.defineProperty(visualViewport, 'offsetTop', { value: keyboard.top, configurable: true })
    visualViewport.dispatchEvent(new Event('resize'))
  }, keyboard)
  await chat.getByRole('button', { name: 'Maximize', exact: true }).tap()
  const restore = chat.getByRole('button', { name: 'Restore', exact: true })
  await restore.waitFor()
  const fills = ({ top, bottom }) => {
    const box = document.querySelector('.index-top-chat .fleet-chat-shape').getBoundingClientRect()
    return box.top === top && box.bottom === bottom && box.left === 0 && box.right === innerWidth
  }
  await settle(page, 'keyboard open: the tablet chat fills the visual viewport 0..420', fills, { top: 0, bottom: keyboard.height })
  assert.equal(await page.locator('.index-chat-phone').count(), 0, 'a tablet is not laid out as a phone')
  assert.equal(await page.evaluate(() => document.querySelector('.index-top-chat').style.getPropertyValue('--index-chat-below')), '',
    'tablet Maximize sets nothing the phone layout reads')
  assert.deepEqual((await page.evaluate(boxes)).hud, hud, 'the tablet HUD stays where it was')
  await page.evaluate(() => {
    delete visualViewport.height
    delete visualViewport.offsetTop
    visualViewport.dispatchEvent(new Event('resize'))
  })
  await settle(page, 'keyboard closed: the tablet chat fills the viewport 0..768', fills, { top: 0, bottom: viewport.height })
  assert.equal(await page.locator('.index-chat-phone').count(), 0)
  assert.deepEqual((await page.evaluate(boxes)).hud, hud)
  await restore.tap()
  await chat.getByRole('button', { name: 'Maximize', exact: true }).waitFor()
  assert.deepEqual(errors, [])
})
