// Run after npm run build with node --import tsx --test tests/nested-chat-folds.browser.mjs.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'
import { TLSocketRoom } from '@tldraw/sync-core'
import { syncSchema } from '../server/lib/sync-rooms.mjs'

const actor = { id: 'fleet:reader', name: 'reader', human: true }
const gemini = { id: 'fleet:gemini-fixture', name: 'gemini-fixture', harness: 'gemini' }
const lines = Array.from({ length: 140 }, (_, i) => `Synthetic sample ${i + 1}`).join('\n')
const fence = '```\n' + lines + '\n```'
const event = (id, type, text, metadata) => ({ id, type, text, metadata, from: gemini.id, recipients: [actor.id],
  timestamp: new Date(Date.UTC(2026, 0, 1, 12, 0, id)).toISOString() })
const reasoning = event(2, 'activity', '_reasoning', { tool: '_reasoning', arg: lines })
const report = event(3, 'activity', 'report', { tool: 'mcp__tlda__report', input: { summary: 'Before the code\n\n' + fence + '\n\nAfter the code' } })
const search = event(4, 'activity', 'search', { tool: 'mcp__tlda__search', input: { query: 'synthetic' } })
const hits = [81, 82].map(id => ({ ...event(id, 'chat', fence), source: 'fleet' }))

async function openChat(t) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  const page = await browser.newPage({ viewport: { width: 1024, height: 830 } })
  const room = new TLSocketRoom({ schema: syncSchema })
  t.after(async () => { await browser.close(); room.close() })
  page.setDefaultTimeout(5000)
  const origin = 'http://fold.test'
  const endpoint = { http: origin, ws: 'ws://fold.test' }
  const dist = resolve(process.env.TLDA_TEST_DIST || 'dist')
  const config = { name: 'fold', database: endpoint, store: endpoint, basePath: '/', pages: 'store', licenseKey: '' }
  const index = (await readFile(resolve(dist, 'index.html'), 'utf8')).replace(/window\.__TLDA_CONFIG__=\{[^\n]*?<\/script>/,
    'window.__TLDA_CONFIG__=' + JSON.stringify(config) + '</script>')
  const entry = { name: 'fold', pages: 1, format: 'svg', buildStatus: 'success', mainFile: 'sample.tex', targets: [{ texBase: 'sample', pages: 1 }] }
  let fleetSocket
  await page.routeWebSocket('**/*', ws => {
    const path = new URL(ws.url()).pathname
    if (path === '/sync/doc-fold') {
      room.handleSocketConnect({ sessionId: 'fold', socket: { readyState: 1, send: d => ws.send(d), close: () => ws.close() } })
      ws.onMessage(d => room.handleSocketMessage('fold', String(d)))
      ws.onClose(() => room.handleSocketClose('fold'))
    } else if (path === '/ws/fleet') {
      ws.onMessage(raw => {
        const msg = JSON.parse(raw)
        if (!msg.id) return
        const responses = { login: actor, register: { agent: actor }, 'agents-page': { agents: [actor, gemini] }, 'fleet-search': { results: hits } }
        ws.send(JSON.stringify({ id: msg.id, result: responses[msg.type] || {} }))
        if (msg.type === 'subscribe-filter' && JSON.stringify(msg.filter).includes('gemini-fixture')) {
          fleetSocket = ws
          const events = [event(1, 'chat', 'Before the activity'), reasoning, report, search, event(5, 'activity', '_text', { tool: '_text', arg: 'synthetic revision 0' }), event(9, 'chat', 'After the activity')]
          ws.send(JSON.stringify({ event: 'filter-events', data: { subId: msg.subId, events, hasMore: false } }))
        }
      })
    } else ws.close()
  })
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    const path = url.pathname.replace('/docs/fold/', '/')
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: index })
    if (path === '/api/projects') return route.fulfill({ json: { projects: [entry] } })
    if (path === '/api/projects/fold') return route.fulfill({ json: entry })
    if (path === '/manifest.json') return route.fulfill({ json: { documents: { fold: entry } } })
    if (path === '/page-info.json' || path === '/document-manifest.json') return route.fulfill({ json: { source: { format: 'latex', root: 'sample.tex' }, document: { format: 'pdf' }, view: { kind: 'svg-pages' }, pages: [{ file: 'sample.svg', width: 620, height: 860 }] } })
    if (path === '/sample.svg') return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 620 860"/>' })
    if (path === '/api/fleet-table') return route.fulfill({ json: { agents: [actor, gemini] } })
    const asset = resolve(dist, '.' + path)
    if (path.startsWith('/assets/') && asset.startsWith(dist + sep)) return route.fulfill({ path: asset })
    return route.fulfill({ status: 404 })
  })
  await page.addInitScript(() => { localStorage.setItem('tlda-device-id', 'device-fold'); localStorage.setItem('fleet-hud-expanded', '1') })
  await page.goto(origin + '/?project=fold&pw=1&name=reader')
  await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt)
  await page.evaluate(() => {
    const editor = window.__tldraw_editor__
    editor.setCamera({ ...editor.getCamera(), z: 1 })
    const { x, y } = editor.screenToPage({ x: 190, y: 200 })
    editor.createShape({ id: 'shape:fold', type: 'fleet-chat', x, y, props: { w: 490, h: 340, deviceId: 'device-fold', userId: 'fleet:reader', filter: [[['from', 'gemini-fixture']]] } })
    editor.bringToFront(['shape:fold'])
  })
  const log = page.locator('[data-shape-id="shape:fold"]:visible .fleet-chat-log').first()
  await log.evaluate(el => {
    const { left, top } = el.getBoundingClientRect()
    const editor = window.__tldraw_editor__
    const c = editor.getCamera()
    editor.setCamera({ ...c, x: c.x + (240 - left) / c.z, y: c.y + (210 - top) / c.z })
  })
  const redraw = marker => fleetSocket.send(JSON.stringify({ event: 'event-update', data: { id: 5, text: marker, metadata_patch: { tool: '_text', arg: marker } } }))
  return { page, log, redraw }
}

// Wait through layout and the scroll listener's animation frame before measuring.
function settle(locator) {
  return locator.evaluate(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))))
}

async function atBottom(t, fold, collapse, name) {
  // Read back up from below the fold. The chat's follow-tail decision settles
  // after the scroll stops, just as it does for a reader pausing on a passage.
  const place = offset => fold.evaluate((el, offset) => {
    const log = el.closest('.fleet-chat-log')
    log.scrollTop += el.getBoundingClientRect().bottom - log.getBoundingClientRect().bottom + offset
  }, offset)
  await place(120)
  await settle(fold)
  await place(0)
  await fold.page().waitForTimeout(350)
  await settle(fold)
  const viewport = await fold.locator('xpath=ancestor::*[contains(@class,"fleet-chat-log")][1]').boundingBox()
  const box = await fold.boundingBox()
  const button = await collapse.boundingBox()
  assert.ok(box.height > 3 * viewport.height && box.y < viewport.y - viewport.height, name + ' starts above the viewport')
  assert.ok(button && button.y >= viewport.y && button.y + button.height <= viewport.y + viewport.height, name + ' has its own reachable Collapse')
  assert.ok(await collapse.evaluate(el => {
    const r = el.getBoundingClientRect()
    return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
  }), name + ' control receives input at its painted position')
  t.diagnostic(name + ': ' + Math.round(box.height) + 'px in ' + Math.round(viewport.height) + 'px')
}

async function keyboard(page, button, key) {
  await settle(button)
  await button.focus()
  assert.ok(await button.evaluate(el => el === document.activeElement), 'fold control receives keyboard focus')
  await page.keyboard.press(key)
}

async function visibleRemnant(fold) {
  await settle(fold)
  return fold.evaluate(el => {
    const r = el.getBoundingClientRect(), log = el.closest('.fleet-chat-log').getBoundingClientRect()
    return r.top >= log.top - 1 && r.top < log.bottom - 1
  })
}

test('long reasoning and nested task and search folds close from the bottom and retain their own state on redraw', async t => {
  const { page, log, redraw } = await openChat(t)
  const thinking = log.locator('.activity-reasoning-block')
  const opener = thinking.locator('.reasoning-expand')
  const collapse = thinking.getByRole('button', { name: 'Collapse', exact: true })
  let revision = 0
  async function update() {
    const marker = 'synthetic revision ' + ++revision
    redraw(marker)
    await page.waitForFunction(marker => [...document.querySelectorAll('.chat-activity-card')].some(el => el.textContent.includes(marker)), marker)
    await settle(log)
  }

  async function redrawAtBottom(fold) {
    const bottom = () => fold.evaluate(el => el.getBoundingClientRect().bottom - el.closest('.fleet-chat-log').getBoundingClientRect().top)
    // Let the last keyboard or pointer action expire from the anchored list.
    await page.waitForTimeout(1600)
    const before = await bottom()
    await update()
    const after = await bottom()
    assert.ok(Math.abs(after - before) <= 2, 'reader moved during redraw from ' + before + ' to ' + after)
  }

  await opener.waitFor()
  assert.equal(await collapse.count(), 0)
  await keyboard(page, opener, 'Enter')
  await thinking.locator('.reasoning-full').waitFor()
  await update()
  await atBottom(t, thinking, collapse, 'Gemini reasoning')
  await redrawAtBottom(thinking)
  await keyboard(page, collapse, 'Space')
  await opener.waitFor()
  assert.ok(await visibleRemnant(thinking))
  await update()
  assert.ok(await opener.isVisible())
  assert.equal(await collapse.count(), 0)
  await opener.click()
  await atBottom(t, thinking, collapse, 'Gemini pointer')
  await collapse.click()
  await opener.waitFor()

  const task = log.locator('.task-call-card')
  const message = task.locator('[data-task-call-open=message]')
  const taskCollapse = task.locator('xpath=ancestor::*[contains(@class,"semantic-operation-expanded-shell")][1]').locator(':scope > button')
  await keyboard(page, message, 'Space')
  await taskCollapse.waitFor()
  assert.ok(await taskCollapse.evaluate(el => el === document.activeElement))
  const taskCode = task.locator('.code-block-wrap')
  const firstResult = log.locator('[data-search-result-key="conversation-fleet-chat-81"] .code-block-wrap')
  const siblingResult = log.locator('[data-search-result-key="conversation-fleet-chat-82"] .code-block-wrap')
  for (const [name, fold] of [['Task code', taskCode], ['Search result code', firstResult]]) {
    const header = fold.locator('.code-block-toggle')
    const close = fold.getByRole('button', { name: 'Collapse', exact: true })
    await keyboard(page, header, 'Enter')
    await update()
    assert.equal(await header.getAttribute('aria-expanded'), 'true')
    assert.equal(await siblingResult.locator('.code-block-toggle').getAttribute('aria-expanded'), 'false')
    await atBottom(t, fold, close, name)
    await redrawAtBottom(fold)
    await keyboard(page, close, 'Enter')
    await settle(log)
    assert.equal(await header.getAttribute('aria-expanded'), 'false')
    assert.ok(await visibleRemnant(fold), name + ' stays in view after collapse')
    assert.ok(await taskCollapse.isVisible(), 'inner collapse leaves the task open')
    await update()
    assert.equal(await header.getAttribute('aria-expanded'), 'false')
    assert.equal(await close.count(), 0)
  }

  await keyboard(page, task.locator('[data-task-call-open=details]'), 'Enter')
  const host = task.locator('xpath=ancestor::*[contains(@class,"semantic-operation-body")][1]')
  await update()
  await atBottom(t, host, taskCollapse, 'Task details')
  await keyboard(page, taskCollapse, 'Space')
  await update()
  assert.ok(await message.isVisible())
  assert.ok(await task.locator('[data-task-call-open=details]').isVisible())
  assert.ok(await opener.isVisible())
})
