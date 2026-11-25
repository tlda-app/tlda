// After npm run build: node --import tsx --test tests/agent-project-choices.browser.mjs
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'
import { TLSocketRoom } from '@tldraw/sync-core'
import { syncSchema } from '../server/lib/sync-rooms.mjs'

async function openPanel(t, { narrow, currentAvailable, scope }) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  const page = await browser.newPage({ viewport: { width: narrow ? 390 : 1280, height: 880 }, hasTouch: narrow, isMobile: narrow })
  const room = new TLSocketRoom({ schema: syncSchema })
  t.after(async () => { await browser.close(); room.close() })
  page.setDefaultTimeout(5000)
  const project = 'paper'
  const origin = 'http://panel.test'
  const dist = resolve(process.env.TLDA_TEST_DIST || 'dist')
  const endpoint = { http: origin, ws: 'ws://panel.test' }
  const config = { name: 'testing', database: endpoint, store: endpoint, basePath: '/', pages: 'store', licenseKey: '' }
  const index = (await readFile(resolve(dist, 'index.html'), 'utf8')).replace(/window\.__TLDA_CONFIG__=\{[^\n]*?<\/script>/,
    'window.__TLDA_CONFIG__=' + JSON.stringify(config) + '</script>')
  const entry = { name: project, pages: 1, format: 'svg', buildStatus: 'success', mainFile: 'example.tex', targets: [{ texBase: 'example', pages: 1 }] }
  const projects = ['another', 'another-copy', 'book', ...(currentAvailable ? [project] : [])]
  const filterRequests = []
  await page.addInitScript(() => {
    localStorage.setItem('tlda-device-id', 'device-control')
    localStorage.setItem('fleet-hud-expanded', '1')
  })
  await page.routeWebSocket('**/*', ws => {
    const path = new URL(ws.url()).pathname
    if (path === '/sync/doc-' + project) {
      room.handleSocketConnect({ sessionId: project, socket: { readyState: 1, send: data => ws.send(data), close: () => ws.close() } })
      ws.onMessage(data => room.handleSocketMessage(project, String(data)))
      ws.onClose(() => room.handleSocketClose(project))
    } else if (path === '/ws/fleet') ws.onMessage(raw => {
      const { type, id } = JSON.parse(raw)
      const actor = { id: 'fleet:control', name: 'control' }
      const replies = { login: actor, register: { agent: actor }, 'prefs-get-all': { 'fleet-agents-default-scope': scope },
        'agents-page': { agents: [], totals: { awake: 0, total: 0 } } }
      if (id) ws.send(JSON.stringify({ id, result: replies[type] || {} }))
    })
    else ws.close()
  })
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    const path = url.pathname.replace('/docs/' + project + '/', '/')
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: index })
    if (path === '/manifest.json') return route.fulfill({ json: { documents: { [project]: entry } } })
    if (path === '/api/projects/' + project) return route.fulfill({ json: entry })
    if (path === '/api/projects') return route.fulfill({ json: { projects: projects.map(name => ({ name, pickerParent: name === project ? 'book' : null })) } })
    if (path === '/api/fleet-table') {
      if (!url.searchParams.has('options')) filterRequests.push(url.searchParams.get('project'))
      return route.fulfill({ json: { agents: [], filterOptions: { names: [], models: [], projects } } })
    }
    if (path === '/page-info.json' || path === '/document-manifest.json') return route.fulfill({ json: {
      source: { format: 'latex', renderer: 'latex', root: 'example.tex' }, document: { format: 'pdf' },
      view: { kind: 'svg-pages', capabilities: { presentation: false, sourceMapping: true, searchableText: true } },
      pages: [{ file: 'example-page-1.svg', width: 620, height: 860 }],
    } })
    if (path === '/example-page-1.svg') return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 620 860"/>' })
    const asset = resolve(dist, '.' + path)
    if (asset.startsWith(dist + sep) && path.startsWith('/assets/')) return route.fulfill({ path: asset })
    return route.fulfill({ status: 404 })
  })
  await page.goto(origin + '/?project=' + project + '&pw=1&name=control')
  await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt &&
    (!document.body.classList.contains('phone-mode') || window.__tldaPhoneCameraReadyAt))
  await page.evaluate(() => {
    const editor = window.__tldraw_editor__
    const { x, y } = editor.screenToPage({ x: 110, y: 160 })
    editor.createShape({ id: 'shape:picker-control', type: 'fleet-agents', x, y,
      props: { userId: 'fleet:control', deviceId: 'device-control', w: innerWidth < 500 ? 230 : 370, h: 330 } })
  })
  const panel = page.locator('.tl-shape[data-shape-id="shape:picker-control"]:visible .fleet-agents-shape').first()
  await panel.evaluate(el => {
    const editor = window.__tldraw_editor__
    const c = editor.getCamera()
    const r = el.getBoundingClientRect()
    editor.setCamera({ ...c, x: c.x + (40 - r.x) / c.z, y: c.y + (220 - r.y) / c.z })
  })
  return { panel, press: el => narrow ? el.tap() : el.click(), filterRequests }
}

for (const [narrow, currentAvailable, scope] of [[false, true, 'project'], [true, true, 'all'], [false, false, 'all']]) {
  test(`project choices with ${scope} scope, current available=${currentAvailable}, narrow=${narrow}`, async t => {
    const { panel, press, filterRequests } = await openPanel(t, { narrow, currentAvailable, scope })
    const button = name => panel.getByRole('button', { name, exact: true })
    const field = panel.locator('.fleet-agents-spawn-search')
    const mint = panel.locator('[aria-label="project choices"]')
    await press(field)
    await mint.getByRole('button', { name: 'another', exact: true }).waitFor()
    assert.deepEqual(await mint.getByRole('button').allTextContents(), currentAvailable ? ['paper', 'another', 'another-copy', 'book'] : ['another', 'another-copy', 'book'])
    if (currentAvailable) assert.equal(await mint.getByRole('button', { pressed: true }).innerText(), 'paper')
    else assert.equal(await mint.getByRole('button', { pressed: true }).count(), 0)
    await press(mint.getByRole('button', { name: 'another', exact: true }))
    assert.equal(await field.inputValue(), 'another')
    await field.press('Escape')
    await press(field)
    assert.equal(await field.inputValue(), 'another')
    await field.press('Tab')
    assert.equal(await field.inputValue(), 'another ')
    await press(button('Filter agents'))
    await press(button('project'))
    const filter = panel.locator('.fleet-agents-filter-picker .fleet-agents-mint-choices')
    const choices = filter.getByRole('button')
    await filter.getByRole('button', { name: 'another', exact: true }).waitFor()
    assert.deepEqual(await choices.allTextContents(), currentAvailable ? ['paper', 'Any project', 'another', 'another-copy', 'book'] : ['Any project', 'another', 'another-copy', 'book'])
    assert.equal(await filter.getByRole('button', { pressed: true }).innerText(), scope === 'all' ? 'Any project' : 'paper')
    const before = filterRequests.length
    await press(button('Done'))
    assert.equal(filterRequests.length, before)
    await press(field)
    await press(filter.getByRole('button', { name: 'another', exact: true }))
    assert.match(await panel.locator('.fleet-agents-applied-filter').innerText(), /another/)
    await press(field)
    assert.equal(await filter.getByRole('button', { pressed: true }).innerText(), 'another')
    await field.press('Enter')
    assert.match(await panel.locator('.fleet-agents-applied-filter').innerText(), /another/)
    await press(field)
    await press(filter.getByRole('button', { name: 'Any project' }))
    assert.equal(await panel.locator('.fleet-agents-applied-filter').count(), 0)
    await press(field)
    await field.press('Enter')
    assert.equal(await panel.locator('.fleet-agents-applied-filter').count(), 0)
  })
}

test('opening Filter in All scope offers the current project first and waits for a choice', async t => {
  const { panel, press } = await openPanel(t, { narrow: false, currentAvailable: true, scope: 'all' })
  const field = panel.locator('.fleet-agents-spawn-search')
  await press(field)
  await press(panel.getByRole('button', { name: 'Filter agents' }))
  await press(panel.getByRole('button', { name: 'project', exact: true }))
  const choices = panel.locator('.fleet-agents-filter-picker .fleet-agents-mint-choices').getByRole('button')
  await choices.filter({ hasText: /^paper$/ }).waitFor()
  assert.equal(await choices.first().innerText(), 'paper')
  assert.equal(await panel.locator('.fleet-agents-applied-filter').count(), 0)
  await field.fill('pap')
  await field.press('Enter')
  assert.match(await panel.locator('.fleet-agents-applied-filter').innerText(), /project: paper/)
})
