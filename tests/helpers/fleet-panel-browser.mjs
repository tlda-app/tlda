import { readFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { TLSocketRoom } from '@tldraw/sync-core'
import { syncSchema } from '../../server/lib/sync-rooms.mjs'

// The built workspace with one placed Agents panel and an in-memory canvas.
// HTTP and WebSocket requests terminate inside Playwright.
export async function mountAgentsPanel(t, browser, { phone = false, narrow = phone, family = 'fog', scheme = 'light' } = {}) {
  const viewport = narrow ? { width: 390, height: 844 } : { width: 1400, height: 980 }
  const context = await browser.newContext({ viewport, hasTouch: phone, isMobile: phone, deviceScaleFactor: 1 })
  const room = new TLSocketRoom({ schema: syncSchema })
  t.after(async () => { await context.close(); room.close() })
  const page = await context.newPage()
  page.setDefaultTimeout(7000)
  const site = 'http://panel.test'
  const project = 'panel-control'
  const dist = resolve('dist')
  const endpoint = { http: site, ws: 'ws://panel.test' }
  const cfg = { name: 'control', store: endpoint, database: endpoint, licenseKey: '', pages: 'store', basePath: '/' }
  const index = (await readFile(join(dist, 'index.html'), 'utf8')).replace(/window\.__TLDA_CONFIG__=\{[^\n]*?<\/script>/,
    'window.__TLDA_CONFIG__=' + JSON.stringify(cfg) + '</script>')
  const entry = { name: project, pages: 1, format: 'svg', buildStatus: 'success', mainFile: 'example.tex',
    targets: [{ texBase: 'example', pages: 1 }] }
  await page.addInitScript(({ family, scheme }) => {
    localStorage.setItem('tlda-theme-family', family)
    localStorage.setItem('tlda-color-scheme', scheme)
    localStorage.setItem('fleet-hud-expanded', '1')
    localStorage.setItem('tlda-device-id', 'device-control')
  }, { family, scheme })
  await page.routeWebSocket('**/*', ws => {
    const path = new URL(ws.url()).pathname
    if (path === '/sync/doc-' + project) {
      const sessionId = 'panel-control'
      room.handleSocketConnect({ sessionId, socket: { readyState: 1, send: data => ws.send(data), close: () => ws.close() } })
      ws.onMessage(data => room.handleSocketMessage(sessionId, String(data)))
      ws.onClose(() => room.handleSocketClose(sessionId))
    } else if (path === '/ws/fleet') {
      ws.onMessage(raw => {
        const { type, id } = JSON.parse(raw)
        const actor = { id: 'fleet:control', name: 'control' }
        const responses = { login: actor, register: { agent: actor }, 'prefs-get-all': { prefs: {} },
          'agents-page': { agents: [], totals: { awake: 37, hibernating: 103, total: 140 } } }
        if (id) ws.send(JSON.stringify({ id, result: responses[type] || {} }))
      })
    } else ws.close()
  })
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== site) return route.abort()
    const path = url.pathname.replace('/docs/' + project + '/', '/')
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: index })
    if (path === '/manifest.json') return route.fulfill({ json: { documents: { [project]: entry } } })
    if (path === '/api/projects') return route.fulfill({ json: { projects: [entry] } })
    if (path === '/api/projects/' + project) return route.fulfill({ json: entry })
    if (path === '/api/fleet-table') return route.fulfill({ json: { agents: [], filterOptions: { names: ['Example'], projects: [project], models: [] } } })
    if (path === '/page-info.json' || path === '/document-manifest.json') return route.fulfill({ json: {
      source: { format: 'latex', renderer: 'latex', root: 'example.tex' }, document: { format: 'pdf' },
      view: { kind: 'svg-pages', capabilities: { presentation: false, sourceMapping: true, searchableText: true } },
      pages: [{ file: 'example-page-1.svg', width: 620, height: 860 }],
    } })
    if (path === '/example-page-1.svg') return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 620 860"/>' })
    const asset = resolve(dist, '.' + path)
    if (asset.startsWith(dist + sep) && (path.startsWith('/assets/') || path === '/tlda-mark.svg')) return route.fulfill({ path: asset })
    return route.fulfill({ status: 404 })
  })
  await page.goto(site + '/?project=' + project + '&pw=1&name=control')
  await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt &&
    (!document.body.classList.contains('phone-mode') || window.__tldaPhoneCameraReadyAt))
  await page.evaluate(phone => {
    const editor = window.__tldraw_editor__
    const { x, y } = editor.screenToPage({ x: phone ? 110 : 720, y: 160 })
    editor.createShape({ id: 'shape:panel-control', type: 'fleet-agents', x, y,
      props: { userId: 'fleet:control', deviceId: 'device-control', w: phone ? 195 : 360, h: 330 } })
  }, narrow)
  const shape = page.locator('.tl-shape[data-shape-id="shape:panel-control"]:visible .fleet-agents-shape').first()
  await shape.waitFor()
  // Bring the document's left margin (where this HUD panel lives) into view.
  const bounds = await shape.boundingBox()
  await page.evaluate(dx => {
    const editor = window.__tldraw_editor__
    const camera = editor.getCamera()
    editor.setCamera({ ...camera, x: camera.x + dx / camera.z })
  }, 35 - bounds.x)
  return { page, shape, press: locator => phone ? locator.tap() : locator.click() }
}
