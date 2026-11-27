// Run against a production build with CHROMIUM_PATH, pdflatex and pdftocairo.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { extname, join, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { TLSocketRoom } from '@tldraw/sync-core'
import { chromium } from 'playwright'
import { WebSocketServer } from 'ws'
import { syncSchema } from '../server/lib/sync-rooms.mjs'

const project = 'tablet-paper'
const other = 'second-paper'
const dist = resolve(process.env.TLDA_TEST_DIST || 'dist')

async function startBrowser(dir, standalone) {
  const args = ['--window-size=900,1050', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
  const env = { ...process.env, HOME: dir, XDG_DATA_HOME: join(dir, 'data'), XDG_CONFIG_HOME: join(dir, 'config') }
  if (standalone) {
    // Chromium exposes PWA.install to its local debugging pipe.
    const context = await chromium.launchPersistentContext(join(dir, 'profile'), {
      executablePath: process.env.CHROMIUM_PATH, headless: true, viewport: null, env, args,
    })
    return { context, close: () => context.close() }
  }
  // Playwright's default focus override keeps document.visibilityState visible
  // in background tabs. Attach without overrides to observe real Chrome lifecycle events.
  const chrome = spawn(process.env.CHROMIUM_PATH || chromium.executablePath(), [
    '--headless', '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run', '--remote-debugging-port=0',
    ...args, '--user-data-dir=' + join(dir, 'profile'), 'about:blank',
  ], { env, stdio: ['ignore', 'ignore', 'pipe'] })
  const exited = new Promise(r => chrome.once('exit', r))
  const endpoint = await new Promise((accept, reject) => {
    chrome.once('error', reject)
    chrome.once('exit', code => reject(new Error('Chromium exited: ' + code)))
    createInterface({ input: chrome.stderr }).on('line', line => {
      const match = /^DevTools listening on (ws:\/\/.*)$/.exec(line)
      if (match) accept(match[1])
    })
  })
  const browser = await chromium.connectOverCDP(endpoint, { noDefaults: true })
  return { context: browser.contexts()[0], close: async () => { await browser.close(); chrome.kill(); await exited } }
}

async function fixture(t, standalone = false) {
  const dir = await mkdtemp(join(tmpdir(), 'tlda-tablet-reader-'))
  const source = String.raw`\documentclass{article}
\begin{document}
\section{Opening} First sheet of the disposable tablet reader document.
\newpage\section{Reading position} Second sheet. Resume here.
\newpage\section{Closing} Third sheet of the same paper.
\end{document}`
  await writeFile(join(dir, 'paper.tex'), source)
  execFileSync('pdflatex', ['-interaction=batchmode', '-no-shell-escape', 'paper.tex'], { cwd: dir })
  const pages = []
  for (let i = 1; i <= 3; i++) {
    const file = 'paper-page-' + i + '.svg'
    execFileSync('pdftocairo', ['-svg', '-f', String(i), '-l', String(i), 'paper.pdf', file], { cwd: dir })
    pages.push({ file, width: 612, height: 792 })
  }
  const manifest = { source: { format: 'latex', renderer: 'latex', root: 'paper.tex' }, document: { format: 'pdf' },
    view: { kind: 'svg-pages', capabilities: { presentation: false, sourceMapping: true, searchableText: true } }, pages }
  const entry = name => ({ name, pages: pages.length, format: 'svg', buildStatus: 'success', mainFile: 'paper.tex',
    targets: [{ texBase: 'paper', pages: pages.length }] })
  const projects = Object.fromEntries([project, other].map(key => [key, entry(key)]))
  const mime = { '.mjs': 'application/javascript', '.js': 'application/javascript', '.css': 'text/css', '.png': 'image/png',
    '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' }
  let origin, gate
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, origin).pathname
    const json = value => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value)) }
    try {
      if (path === '/') {
        const endpoint = { http: origin, ws: origin.replace('http:', 'ws:') }
        const config = { name: 'reader-test', database: endpoint, store: endpoint, pages: 'store', basePath: '/', licenseKey: '' }
        const html = (await readFile(join(dist, 'index.html'), 'utf8')).replace(/window\.__TLDA_CONFIG__=\{[^\n]*?<\/script>/,
          'window.__TLDA_CONFIG__=' + JSON.stringify(config) + '</script>')
        res.setHeader('Content-Type', 'text/html'); res.end(html); return
      }
      if (path === '/docs/manifest.json') return json({ documents: projects })
      if (path === '/api/projects') return json({ projects: Object.values(projects) })
      if (path === '/api/projects/archived') return json({ projects: [] })
      if (path === '/api/projects/book-collections') return json({ collections: [], errors: [] })
      if (path.startsWith('/api/projects/') && Object.hasOwn(projects, path.slice(14))) {
        if (gate) await gate.promise
        return json(projects[path.slice(14)])
      }
      if (path === '/api/fleet-table') return json({ agents: [] })
      if (/^\/docs\/(tablet-paper|second-paper)\/(document-manifest|page-info)\.json$/.test(path)) return json(manifest)
      if (/^\/docs\/(tablet-paper|second-paper)\/paper-page-[123]\.svg$/.test(path)) {
        res.setHeader('Content-Type', 'image/svg+xml'); res.end(await readFile(join(dir, path.split('/').pop()))); return
      }
      const file = resolve(dist, '.' + path)
      if (!file.startsWith(dist + sep) || !mime[extname(file)]) throw new Error()
      res.setHeader('Content-Type', mime[extname(file)]); res.end(await readFile(file))
    } catch { res.writeHead(404).end() }
  })
  const rooms = new Map()
  const sockets = new WebSocketServer({ server })
  sockets.on('connection', (ws, req) => {
    const path = new URL(req.url, origin).pathname
    if (/^\/sync\/doc-/.test(path)) {
      if (!rooms.has(path)) rooms.set(path, new TLSocketRoom({ schema: syncSchema }))
      const room = rooms.get(path)
      const sessionId = crypto.randomUUID()
      room.handleSocketConnect({ sessionId, socket: ws })
    } else if (path === '/ws/fleet') {
      ws.on('message', bytes => {
        const { id, type } = JSON.parse(bytes)
        const actor = { id: 'fleet:reader', name: 'reader', human: true }
        const result = { login: actor, register: { agent: actor }, 'agents-page': { agents: [actor] } }
        if (id) ws.send(JSON.stringify({ id, result: result[type] || {} }))
      })
    } else ws.close()
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  origin = 'http://127.0.0.1:' + server.address().port
  let browser
  t.after(async () => {
    gate?.resolve()
    await browser?.close()
    for (const ws of sockets.clients) ws.terminate()
    for (const room of rooms.values()) room.close()
    sockets.close()
    await new Promise(r => server.close(r))
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
  })
  browser = await startBrowser(dir, standalone)
  const { context } = browser
  await context.route('https://**/*', route => route.abort())
  const page = context.pages()[0]
  if (!standalone) {
    const cdp = await context.newCDPSession(page)
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 1050, deviceScaleFactor: 2, mobile: true })
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true })
  }
  page.setDefaultTimeout(9500)
  async function restart() {
    await browser.close()
    browser = await startBrowser(dir, standalone)
    await browser.context.route('https://**/*', route => route.abort())
    return browser.context
  }
  return { context, origin, page, restart, pauseDocument: () => { gate = Promise.withResolvers() }, resume: () => { gate?.resolve(); gate = null } }
}

const readerReady = page => page.waitForFunction(() => window.__tldaCameraRestoredAt
  && window.__tldraw_editor__?.getCurrentPageShapes().filter(s => s.type === 'svg-page').length === 3)
const camera = page => page.evaluate(() => {
  const { x, y, z } = window.__tldraw_editor__.getCamera()
  return { x, y, z }
})
async function readSecondPage(page) {
  await readerReady(page)
  const distance = () => page.evaluate(() => {
    const editor = window.__tldraw_editor__
    const sheet = editor.getCurrentPageShapes().filter(s => s.type === 'svg-page').sort((a,b) => a.y - b.y)[1]
    const b = editor.getShapePageBounds(sheet.id), view = editor.getViewportScreenBounds()
    const dy = editor.pageToScreen(b.center).y - view.center.y
    return { x: view.center.x, y: view.center.y, dy, onSheet: Math.abs(dy) < b.h * editor.getZoomLevel() / 3 }
  })
  for (let i = 0; i < 5; i++) {
    const target = await distance()
    if (target.onSheet) break
    const before = await camera(page)
    await page.mouse.move(target.x, target.y)
    await page.mouse.wheel(0, target.dy)
    await page.waitForFunction(y => window.__tldraw_editor__.getCamera().y !== y, before.y)
  }
  assert.equal((await distance()).onSheet, true, 'viewport center reached the second sheet')
  const id = await page.evaluate(() => window.__tldraw_editor__.getCurrentPageShapes()
    .filter(s => s.type === 'svg-page').sort((a, b) => a.y - b.y)[1].id)
  // The second sheet contains glyphs rendered from the disposable PDF.
  await page.locator(`[data-shape-id="${id}"] .svg-page-content svg use`).first().waitFor({ state: 'attached' })
  return camera(page)
}
function sameCamera(actual, expected) {
  for (const k of ['x','y','z']) assert.ok(Math.abs(actual[k] - expected[k]) < 0.01, JSON.stringify({ actual, expected }))
}

test('tablet browser keeps the reading position across background and return', async t => {
  const { context, origin, page } = await fixture(t)
  await page.goto(origin + '/?project=' + project)
  const secondSheet = await readSecondPage(page)
  const cdp = await context.newCDPSession(page)
  const sessionKey = 'tldraw-session:doc-' + project
  await page.evaluate(key => {
    window.readerLifecycle = []
    for (const type of ['visibilitychange', 'freeze', 'resume']) {
      document.addEventListener(type, () => window.readerLifecycle.push([type, document.visibilityState]))
    }
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) window.positionSavedAtHide = JSON.parse(localStorage.getItem(key))?.camera
    })
  }, sessionKey)
  const { windowId } = await cdp.send('Browser.getWindowForTarget')
  // Minimize immediately after the last wheel movement, within the normal
  // trailing save. Capture the position on hide, before a resumed timer can run.
  await page.mouse.wheel(0, 72)
  await page.waitForFunction(y => window.__tldraw_editor__.getCamera().y !== y, secondSheet.y)
  const reading = await camera(page)
  await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } })
  await page.waitForFunction(() => document.hidden, { }, { polling: 25 })
  await cdp.send('Page.setWebLifecycleState', { state: 'frozen' })
  await cdp.send('Page.setWebLifecycleState', { state: 'active' })
  await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } })
  await page.waitForFunction(() => !document.hidden)
  const events = await page.evaluate(() => window.readerLifecycle)
  for (const pair of [['visibilitychange', 'hidden'], ['freeze', 'hidden'], ['visibilitychange', 'visible']]) {
    assert.ok(events.some(e => e[0] === pair[0] && e[1] === pair[1]), JSON.stringify(events))
  }
  sameCamera(await camera(page), reading)
  sameCamera(await page.evaluate(() => window.positionSavedAtHide), reading)
})

test('cold reload resumes a scroll, including after reading onward from an explicit deep link', async t => {
  const { context, origin, page } = await fixture(t)
  const cdp = await context.newCDPSession(page)
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true })
  await page.goto(origin + '/?project=' + project)
  const reading = await readSecondPage(page)
  await page.reload()
  await readerReady(page)
  sameCamera(await camera(page), reading)
  await page.goto(origin + '/?project=' + other + '&cx=19&cy=-80&cz=1')
  await readerReady(page)
  sameCamera(await camera(page), { x: 19, y: -80, z: 1 })
  const onward = await readSecondPage(page)
  await page.reload()
  await readerReady(page)
  sameCamera(await camera(page), onward)
  await page.goto(origin + '/')
  await page.goto(origin + '/?project=' + other + '&cx=19&cy=-80&cz=1')
  await readerReady(page)
  sameCamera(await camera(page), { x: 19, y: -80, z: 1 })
})

test('installed launch after browser restart restores the last document and page and respects Home', async t => {
  const fixtureApp = await fixture(t, true)
  const { origin, page, restart } = fixtureApp
  let context = fixtureApp.context
  await page.goto(origin)
  let cdp = await context.newCDPSession(page)
  const manifestId = origin + '/'
  await cdp.send('PWA.install', { manifestId, installUrlOrBundleUrl: origin })
  try {
    await cdp.send('PWA.changeAppUserSettings', { manifestId, displayMode: 'standalone' })
    async function launch() {
      const opened = context.waitForEvent('page')
      await cdp.send('PWA.launch', { manifestId })
      const p = await opened
      await p.waitForFunction(() => matchMedia('(display-mode: standalone)').matches)
      return p
    }
    const first = await launch()
    await first.getByText(project, { exact: true }).first().click()
    const reading = await readSecondPage(first)
    await first.close()
    await page.goto(origin + '/manifest.webmanifest')
    context = await restart()
    cdp = await context.newCDPSession(context.pages()[0])
    const second = await launch()
    await second.waitForURL(url => url.searchParams.get('project') === project, { timeout: 8000 })
    await readerReady(second)
    sameCamera(await camera(second), reading)
    await second.goto(origin + '/')
    await second.getByPlaceholder('Search projects...').waitFor()
    await second.close()
    const home = await launch()
    await home.getByPlaceholder('Search projects...').waitFor()
    assert.equal(new URL(home.url()).searchParams.has('project'), false)
  } finally { await cdp.send('PWA.uninstall', { manifestId }) }
})

test('the HTML shell and React document loader render the vector at 48 CSS pixels', async t => {
  const { page, origin, pauseDocument, resume } = await fixture(t)
  const scripts = Promise.withResolvers()
  pauseDocument()
  await page.route('**/assets/*.js', async route => { await scripts.promise; await route.continue() })
  await page.route('https://cdn.jsdelivr.net/**', async route => { await scripts.promise; await route.abort() })
  try {
    await page.goto(origin + '/?project=' + project, { waitUntil: 'commit' })
    const metric = async selector => {
      const img = page.locator(selector)
      await img.waitFor()
      return img.evaluate(async el => {
        await el.decode()
        const { width, height } = el.getBoundingClientRect()
        return [new URL(el.currentSrc).pathname, width, height, el.naturalWidth]
      })
    }
    assert.deepEqual(await metric('.reader-boot img'), ['/tlda-mark.svg', 48, 48, 1024])
    scripts.resolve()
    assert.deepEqual(await metric('.LoadingScreen img'), ['/tlda-mark.svg', 48, 48, 1024])
    resume()
    await readerReady(page)
    assert.equal(await page.locator('.reader-boot, .LoadingScreen').count(), 0)
  } finally { scripts.resolve(); resume() }
})

test('the served install manifest offers decoded PNGs through 1024px inside the maskable safe area', async t => {
  const { page, origin, context } = await fixture(t, true)
  await page.goto(origin)
  const cdp = await context.newCDPSession(page)
  const parsed = await cdp.send('Page.getAppManifest')
  assert.deepEqual(parsed.errors, [])
  const manifest = JSON.parse(parsed.data)
  assert.match(manifest.background_color, /^#[a-f\d]{6}$/i)
  const icons = await page.evaluate(async ({ icons, manifestUrl }) => {
    async function draw(url, size) {
      const image = new Image()
      image.src = url
      await image.decode()
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = size
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = 'white'; ctx.fillRect(0, 0, size, size)
      ctx.drawImage(image, 0, 0, size, size)
      return { image, pixels: ctx.getImageData(0, 0, size, size).data }
    }
    return Promise.all(icons.map(async icon => {
      const size = parseInt(icon.sizes)
      const url = new URL(icon.src, manifestUrl)
      const { image, pixels } = await draw(url, size)
      const reference = await draw('/tlda-mark.svg', size)
      let ink = 0, outside = 0, mismatch = 0
      for (let i = 0; i < pixels.length; i += 4) {
        if (Math.abs(pixels[i] - reference.pixels[i]) > 50) mismatch++
        if (pixels[i] >= 125) continue
        ink++
        const x = (i / 4 % size + 0.5) / size - 0.5
        const y = (Math.floor(i / 4 / size) + 0.5) / size - 0.5
        if (x * x + y * y > 0.4 * 0.4) outside++
      }
      return { size, natural: [image.naturalWidth, image.naturalHeight], purpose: icon.purpose, type: icon.type,
        ink, outside, mismatch: mismatch / (size * size) }
    }))
  }, { icons: manifest.icons, manifestUrl: parsed.url })
  assert.deepEqual(icons.map(i => i.size), [192, 512, 1024])
  for (const icon of icons) {
    assert.deepEqual(icon.natural, [icon.size, icon.size])
    assert.equal(icon.type, 'image/png')
    assert.ok(icon.purpose.split(' ').includes('maskable'))
    assert.ok(icon.ink > 0 && icon.outside === 0, JSON.stringify(icon))
    assert.ok(icon.mismatch < 0.005, JSON.stringify(icon))
  }
})
