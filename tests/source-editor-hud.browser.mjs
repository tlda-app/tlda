// Build the app, then run: node --import tsx --test tests/source-editor-hud.browser.mjs
// Set CHROMIUM_PATH when using a system Chromium instead of Playwright's browser.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'
import { TLSocketRoom } from '@tldraw/sync-core'
import { createSourceRoomDaemon } from '../server/lib/source-room-daemon.mjs'
import { syncSchema } from '../server/lib/sync-rooms.mjs'

const site = 'http://editor.test'
const project = 'source-editor-control'
const file = 'article.tex'
const source = '\\section{Café}\nA controlled source line.\nA second line.\n'
const texFixture = { file, source }

async function retainedSource(t, { file, source } = texFixture) {
  const root = await mkdtemp(join(tmpdir(), 'editor-hud-'))
  const roomDir = join(root, '.source-room')
  const working = join(roomDir, 'working')
  await mkdir(working, { recursive: true })
  t.after(() => rm(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: working, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'tlda/' + project)
  await writeFile(join(working, file), source)
  git('add', file)
  git('-c', 'user.name=Control', '-c', 'user.email=control@example.test', 'commit', '-qm', 'Test source')
  const revision = git('rev-parse', 'HEAD')
  await mkdir(join(roomDir, 'state'))
  await writeFile(join(roomDir, 'state', file + '.json'), JSON.stringify({
    heldRevision: 'sha256:' + '1'.repeat(64), working: source,
  }))
  const daemon = createSourceRoomDaemon({
    projectDir: () => root, readProject: async () => ({ name: project, mainFile: file }),
    sourceLifecycleStore: async () => ({ gitRepository: async () => ({
      head: async () => revision,
      readManifest: async rev => [{ path: file, mode: '100644', sha256: git('rev-parse', rev + ':' + file) }],
      readBlobBytes: async oid => execFileSync('git', ['cat-file', 'blob', oid], { cwd: working }),
    }) }),
    readClientSourceManifest: async () => [file],
    gitSyncManagerForProject: () => ({
      bindSource() {}, async sync() {}, async standOnWorkBranch() { return { ok: true } }, async headChanged() {},
    }),
    serializedPublication: (_project, fn) => fn(),
  })
  return { daemon, working, revision }
}

async function mountApp(page, daemon, canvas, initialVim = true, { file = texFixture.file, remotes } = {}) {
  const dist = resolve(process.env.TLDA_TEST_DIST || 'dist')
  const endpoint = { http: site, ws: 'ws://editor.test' }
  const config = { name: 'control', store: endpoint, database: endpoint, licenseKey: '', pages: 'store', basePath: '/' }
  const isDeck = file.endsWith('.qmd')
  const entry = { name: project, pages: 1, format: 'svg', buildStatus: 'success', mainFile: file, targets: [{ texBase: isDeck ? 'deck' : 'article', pages: 1 }] }
  const manifest = { source: { format: isDeck ? 'qmd' : 'latex', renderer: isDeck ? 'quarto' : 'latex', root: file }, document: { format: 'pdf' },
    view: { kind: 'svg-pages', capabilities: { presentation: false, sourceMapping: true, searchableText: true } },
    pages: [{ file: 'article-page-1.svg', width: 620, height: 860 }] }
  const index = (await readFile(join(dist, 'index.html'), 'utf8')).replace(/window\.__TLDA_CONFIG__=\{[^\n]*?<\/script>/,
    'window.__TLDA_CONFIG__=' + JSON.stringify(config) + '</script>')
  const sessionId = 'editor-control'
  await page.routeWebSocket('**/*', socket => {
    const path = new URL(socket.url()).pathname
    if (path === '/sync/doc-' + project) {
      canvas.handleSocketConnect({ sessionId, socket: { readyState: 1, send: data => socket.send(data), close: () => socket.close() } })
      socket.onMessage(data => canvas.handleSocketMessage(sessionId, String(data)))
      socket.onClose(() => canvas.handleSocketClose(sessionId))
    } else if (path === '/source-sync/' + project + '/' + file) {
      const ws = new EventEmitter()
      Object.assign(ws, { readyState: 1, send: data => socket.send(data), close: () => socket.close() })
      socket.onClose(() => ws.emit('close'))
      socket.onMessage(data => ws.emit('message', data))
      void daemon.handleSocket(project, file, ws).catch(error => {
        ws.send(JSON.stringify({ type: 'error', message: error.message }))
        ws.close()
      })
    } else if (path === '/ws/fleet') {
      socket.onMessage(raw => {
        const { id, type } = JSON.parse(raw)
        const actor = { id: 'fleet:control', name: 'control' }
        const result = type === 'login' ? actor : type === 'register' ? { agent: actor } : type === 'prefs-get-all' ? { prefs: {} } : {}
        if (id) socket.send(JSON.stringify({ id, result }))
      })
    } else socket.close()
  })
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== site) return route.abort()
    const path = url.pathname.replace('/docs/' + project + '/', '/')
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: index })
    if (path === '/manifest.json') return route.fulfill({ json: { documents: { [project]: entry } } })
    if (path === '/page-info.json' || path === '/document-manifest.json') return route.fulfill({ json: manifest })
    if (path === '/lookup.json') return route.fulfill({ json: { meta: { texFile: file, totalLines: 3 },
      lines: { '1': { page: 1, x: 18, y: 62, content: 'Café' }, '3': { page: 1, x: 18, y: 280, content: 'A second line.' } } } })
    if (path === '/article-page-1.svg') return route.fulfill({ contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 620 860"><text x="18" y="62">Café</text></svg>' })
    if (path === '/api/projects/' + project) return route.fulfill({ json: entry })
    if (path === '/api/projects/' + project + '/files') return route.fulfill({ json: { files: [file] } })
    if (remotes && path === '/api/projects/' + project + '/remotes') return route.fulfill({ json: { project, writable: true, remotes } })
    const asset = resolve(dist, '.' + path)
    if (asset.startsWith(dist + sep) && (path.startsWith('/assets/') || path === '/tlda-mark.svg')) {
      return route.fulfill({ path: asset })
    }
    return route.fulfill({ status: 404 })
  })
  await page.addInitScript(initialVim => {
    localStorage.setItem('tlda-device-id', 'device-control')
    if (initialVim && localStorage.getItem('tlda-vim-mode') === null) localStorage.setItem('tlda-vim-mode', 'true')
    localStorage.setItem('fleet-hud-expanded', '1')
  }, initialVim)
  await page.goto(site + '/?project=' + project + '&pw=1&name=control')
  await page.waitForFunction(() => !!window.__tldraw_editor__)
  // Restore a placed panel as in an ordinary saved canvas; all subsequent
  // pointer and keyboard interactions use its real HUD and CodeMirror.
  await page.evaluate(file => {
    const editor = window.__tldraw_editor__
    const { x, y } = editor.screenToPage({ x: 720, y: 130 })
    editor.createShape({ id: 'shape:editor-control', type: 'fleet-source-editor', x, y,
      meta: navigator.maxTouchPoints ? { fleetLayout: 'both-margins' } : {},
      props: { userId: 'fleet:control', deviceId: 'device-control', w: 650, h: 370, file, line: 1 } })
  }, file)
}

function editorState(el) {
  const view = el.cmTile.root.view
  const vim = view.cm.state.vim
  const { from, to } = view.state.selection.main
  return { focus: document.activeElement === el, text: view.state.doc.toString(), from, to,
    selected: view.state.sliceDoc(from, to), mode: vim.insertMode ? 'insert' : vim.visualMode ? 'visual' : 'normal' }
}

// Keep both edges of the disposable HUD panel in the viewport.
async function placePanelOnScreen(panel) {
  await panel.evaluate(el => {
    const editor = window.__tldraw_editor__
    const c = editor.getCamera()
    const r = el.getBoundingClientRect()
    editor.setCamera({ ...c, x: c.x + ((innerWidth - r.width) / 2 - r.x) / c.z, y: c.y + (180 - r.y) / c.z })
  })
}

for (const [width, touch] of [[1400, false], [768, true]]) {
  test(`Vim mode in Editor settings controls the editor and survives reopening at ${width}px`, async t => {
    const { daemon } = await retainedSource(t)
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
    const page = await browser.newPage({ viewport: { width, height: 920 }, hasTouch: touch })
    const canvas = new TLSocketRoom({ schema: syncSchema })
    try {
      await mountApp(page, daemon, canvas, touch)
      const panel = page.locator('.fleet-hud-wrap .tl-shape .fleet-source-editor')
      const settings = page.locator('[data-fleet-chrome-owner="shape:editor-control"]').getByRole('button', { name: 'Editor settings' })
      const toggle = panel.getByRole('checkbox', { name: 'Vim mode' })
      const field = panel.locator('.cm-content').first()
      const press = el => touch ? el.tap() : el.click()
      await field.waitFor()
      await page.waitForFunction(() => window.__tldaCameraRestoredAt)
      await placePanelOnScreen(panel)
      if (!touch) await field.hover()
      await press(settings)
      assert.equal(await toggle.isChecked({ timeout: 3000 }), touch)
      await press(toggle)
      assert.equal(await page.evaluate(() => localStorage.getItem('tlda-vim-mode')), String(!touch))
      if (!touch) await toggle.hover()
      await press(settings)
      await field.waitFor()
      await page.waitForFunction(enabled => {
        const view = document.querySelector('.fleet-source-editor .cm-content')?.cmTile.root.view
        return view && Boolean(view.cm?.state.vim) === enabled
      }, !touch)
      assert.equal(await field.evaluate(el => el.cmTile.root.view.state.doc.toString()), source)
      await page.reload()
      await field.waitFor()
      await page.waitForFunction(() => window.__tldaCameraRestoredAt)
      await placePanelOnScreen(panel)
      if (!touch) await field.hover()
      await press(settings)
      assert.equal(await toggle.isChecked(), !touch)
    } finally {
      await browser.close()
      canvas.close()
      daemon.closeAll()
    }
  })
}

test('deck face tabs retain a visible caret while folded and preview rows open at their start', async t => {
  const deck = { file: 'deck.qmd', source: [
    '---', 'title: "Staged deck"', 'format: revealjs', '---', '', '# Section', '',
    '## Control slide {#control}', '', '- First point', '', '## Another slide {#another}', '', '- Final point', '',
  ].join('\n') }
  const { daemon } = await retainedSource(t, deck)
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  const page = await browser.newPage({ viewport: { width: 1400, height: 980 } })
  const canvas = new TLSocketRoom({ schema: syncSchema })
  try {
    await mountApp(page, daemon, canvas, false, deck)
    const panel = page.locator('.fleet-hud-wrap .tl-shape .fleet-source-editor')
    const field = panel.locator('.cm-content').first()
    await field.waitFor()
    await page.waitForFunction(() => window.__tldaCameraRestoredAt)
    await placePanelOnScreen(panel)
    const tabs = panel.getByRole('tablist', { name: 'Editor face' })
    const raw = tabs.getByRole('tab', { name: 'Raw' })
    const outline = tabs.getByRole('tab', { name: 'Outline' })
    const setCaret = async (text, column) => {
      await field.locator('.cm-line').filter({ hasText: text }).click()
      await page.keyboard.press('Home')
      for (let i = 0; i < column; i++) await page.keyboard.press('ArrowRight')
    }
    const expectCaret = async (line, column) => {
      // The face button takes focus until the switch positions and refocuses CodeMirror.
      await page.waitForFunction(() => document.activeElement?.classList.contains('cm-content'))
      const actual = await field.evaluate(el => {
        const { doc, selection } = el.cmTile.root.view.state
        const head = selection.main.head
        const row = doc.lineAt(head)
        return { line: row.number, column: head - row.from, source: doc.toString() }
      })
      assert.deepEqual(actual, { line, column, source: deck.source })
    }
    const preview = async () => {
      await tabs.getByTitle('More reading options').click()
      await tabs.getByRole('button', { name: 'Read-only preview' }).click()
    }

    await setCaret('Control slide', 6)
    await expectCaret(8, 6)
    await outline.click()
    await expectCaret(8, 6)
    await raw.click()
    await expectCaret(8, 6)

    await setCaret('First point', 4)
    await expectCaret(10, 4)
    await outline.click()
    await expectCaret(8, 0)
    await preview()
    await panel.locator('.fleet-outline-preview').getByText('Another slide', { exact: true }).click()
    await expectCaret(12, 0)

    await raw.click()
    await setCaret('Another slide', 6)
    await expectCaret(12, 6)
    await preview()
    await panel.locator('.fleet-outline-preview').press('Escape')
    await expectCaret(12, 0)
  } finally {
    await browser.close()
    canvas.close()
    daemon.closeAll()
  }
})

test('retained TeX opens in the workspace HUD and Follow leaves Vim in control of the caret', async t => {
  const { daemon, working, revision } = await retainedSource(t)
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  const page = await browser.newPage({ viewport: { width: 1400, height: 980 } })
  const canvas = new TLSocketRoom({ schema: syncSchema })
  try {
    await mountApp(page, daemon, canvas)
    const panel = page.locator('.fleet-hud-wrap .tl-shape .fleet-source-editor')
    const field = panel.locator('.cm-content').first()
    const alert = panel.getByRole('alert')
    await field.or(alert).first().waitFor()
    assert.deepEqual(await alert.allTextContents(), [])
    assert.equal((await field.evaluate(editorState)).text, source)
    assert.equal((await daemon.getRoom(project, file)).workingRevision, revision)
    const follow = page.locator('[data-fleet-chrome-owner="shape:editor-control"]').getByRole('button', { name: 'Follow', exact: true })
    assert.equal(await follow.getAttribute('aria-pressed'), 'false')
    await field.locator('.cm-line').first().click()
    await page.keyboard.press('i')
    assert.equal((await field.evaluate(editorState)).mode, 'insert')
    const caret = (await field.evaluate(editorState)).from
    await follow.click()
    assert.equal(await follow.getAttribute('aria-pressed'), 'true')
    const afterClick = await field.evaluate(editorState)
    assert.equal(afterClick.focus, true, 'pointer toggle retains the active CodeMirror pane')
    assert.equal(afterClick.from, caret)
    await page.keyboard.press('Escape')
    let state = await field.evaluate(editorState)
    assert.equal(state.mode, 'normal')
    assert.equal(state.focus, true)

    await page.keyboard.press('0')
    for (const key of ['v', 'l', 'l']) await page.keyboard.press(key)
    state = await field.evaluate(editorState)
    assert.equal(state.mode, 'visual')
    assert.equal(state.selected.length, 3)
    await follow.click()
    assert.equal(await follow.getAttribute('aria-pressed'), 'false')
    assert.deepEqual(await field.evaluate(editorState), state)
    await page.keyboard.press('Escape')
    state = await field.evaluate(editorState)
    assert.equal(state.mode, 'normal')
    assert.equal(state.focus, true)
    assert.equal(state.selected, '')
    assert.equal(state.text, source)
    assert.equal(await readFile(join(working, file), 'utf8'), source)

    await follow.focus()
    await page.keyboard.press('Space')
    assert.equal(await follow.getAttribute('aria-pressed'), 'true')
    await page.keyboard.press('Enter')
    assert.equal(await follow.getAttribute('aria-pressed'), 'false')
    await page.keyboard.press('Escape')
    assert.equal(await page.evaluate(() => document.activeElement.classList.contains('tl-container')), true)

    // The same wheel input only centers the paper on its SyncTeX line with Follow on.
    const cameraY = () => page.evaluate(() => window.__tldraw_editor__.getCamera().y)
    const originalY = await cameraY()
    const line = field.locator('.cm-line').first()
    await line.hover()
    await panel.evaluate(el => {
      el.addEventListener('wheel', () => { window.editorWheelReceived = true }, { once: true, capture: true })
    })
    await page.mouse.wheel(0, 80)
    await page.waitForFunction(() => window.editorWheelReceived)
    assert.equal(await cameraY(), originalY)
    await follow.click()
    await line.hover()
    await page.mouse.wheel(0, 80)
    await page.waitForFunction(y => window.__tldraw_editor__.getCamera().y !== y, originalY)

    await page.evaluate(() => {
      const editor = window.__tldraw_editor__
      const { x, y } = editor.screenToPage({ x: 950, y: 550 })
      editor.createShape({ id: 'shape:library-control', type: 'fleet-deck-library', x, y,
        props: { userId: 'fleet:control', deviceId: 'device-control' } })
    })
    assert.deepEqual(await panel.evaluate(el => {
      const { borderTopWidth, borderTopStyle, borderTopColor } = getComputedStyle(el)
      return [borderTopWidth, borderTopStyle, borderTopColor]
    }), ['1px', 'solid', 'rgba(128, 128, 128, 0.1)'])
    const library = page.locator('.fleet-hud-wrap .tl-shape .fleet-deck-library')
    assert.deepEqual(await library.evaluate(el => {
      const { backgroundColor, backdropFilter } = getComputedStyle(el)
      return [backgroundColor, backdropFilter]
    }), ['rgba(0, 0, 0, 0)', 'none'])
    const edge = el => {
      const { borderTopWidth, borderTopStyle, borderTopColor, borderTopLeftRadius } = getComputedStyle(el)
      return [borderTopWidth, borderTopStyle, borderTopColor, borderTopLeftRadius]
    }
    assert.deepEqual(await library.evaluate(edge), await panel.evaluate(edge))
  } finally {
    await browser.close()
    canvas.close()
    daemon.closeAll()
  }
})

test('tapping Follow in the tablet HUD preserves the active Vim pane and selection', async t => {
  const { daemon } = await retainedSource(t)
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  const page = await browser.newPage({ viewport: { width: 768, height: 920 }, hasTouch: true })
  const canvas = new TLSocketRoom({ schema: syncSchema })
  try {
    await mountApp(page, daemon, canvas)
    const panel = page.locator('.fleet-hud-wrap .tl-shape .fleet-source-editor')
    const field = panel.locator('.cm-content').first()
    const follow = page.locator('[data-fleet-chrome-owner="shape:editor-control"]').getByRole('button', { name: 'Follow', exact: true })
    await field.waitFor()
    await page.waitForFunction(() => window.__tldaCameraRestoredAt)
    await placePanelOnScreen(panel)
    await field.locator('.cm-line').first().tap()
    await page.keyboard.press('0')
    await page.keyboard.press('v')
    await page.keyboard.press('l')
    const selection = await field.evaluate(editorState)
    assert.equal(selection.mode, 'visual')
    assert.equal(selection.selected.length, 2)
    assert.equal(selection.focus, true)
    assert.equal(await follow.getAttribute('aria-pressed'), 'false')
    for (const pressed of [true, false]) {
      await follow.tap()
      await follow.and(page.locator(`[aria-pressed="${pressed}"]`)).waitFor({ timeout: 3000 })
      assert.deepEqual(await field.evaluate(editorState), selection)
    }
    await page.keyboard.press('Escape')
    assert.equal((await field.evaluate(editorState)).mode, 'normal')
  } finally {
    await browser.close()
    canvas.close()
    daemon.closeAll()
  }
})

test('a tablet reader can tap Close history with all comparison controls present', async t => {
  const { daemon, revision } = await retainedSource(t)
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  const page = await browser.newPage({ viewport: { width: 768, height: 920 }, hasTouch: true })
  const canvas = new TLSocketRoom({ schema: syncSchema })
  try {
    await mountApp(page, daemon, canvas)
    const oldest = { hash: revision, timestamp: Date.UTC(2026, 0, 1) }
    const newest = { hash: 'b'.repeat(40), timestamp: Date.UTC(2026, 0, 2) }
    await page.route('**/history/shadow/bounds', route => route.fulfill({ json: { oldest, newest } }))
    await page.route('**/history/source-revisions?*', route => route.fulfill({ json: { versions: [newest, oldest] } }))
    await page.route('**/history/shadow/*/meta', route => route.fulfill({ json: { pages: 1, targets: [{ texBase: 'article', pages: 1 }] } }))
    const url = new URL(page.url())
    url.searchParams.set('history', oldest.hash)
    url.searchParams.set('historyTime', String(oldest.timestamp))
    await page.goto(url.href)
    const bar = page.locator('.shadow-scrubber-bar')
    await bar.getByRole('combobox').waitFor()
    await bar.getByRole('button', { name: 'Show edit bridge' }).waitFor()
    await bar.getByRole('button', { name: 'Show diff' }).waitFor()
    const close = bar.getByTitle('Close history', { exact: true })
    for (const width of [1400, 390, 768]) {
      await page.setViewportSize({ width, height: 920 })
      assert.ok(await close.evaluate(el => {
        const button = el.getBoundingClientRect()
        const bar = el.parentElement.getBoundingClientRect()
        return button.left >= bar.left && button.right <= bar.right && button.right <= innerWidth
      }), `the full close button must fit inside the scrubber at ${width}px`)
    }
    await close.tap()
    await bar.waitFor({ state: 'detached' })
  } finally {
    await browser.close()
    canvas.close()
    daemon.closeAll()
  }
})

// "Extract to outline" sits over the editor body. With no rule of its own it
// rendered in normal flow underneath `.fleet-source-editor-body`
// (absolute, inset 0), so the body took every click on it.
test('Extract to outline is the hit-test target at its own centre', async t => {
  const { daemon } = await retainedSource(t)
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  const page = await browser.newPage({ viewport: { width: 1400, height: 980 } })
  const canvas = new TLSocketRoom({ schema: syncSchema })
  try {
    await mountApp(page, daemon, canvas, false)
    const panel = page.locator('.fleet-hud-wrap .tl-shape .fleet-source-editor')
    const field = panel.locator('.cm-content').first()
    await field.waitFor()
    await page.waitForFunction(() => window.__tldaCameraRestoredAt)
    await placePanelOnScreen(panel)
    await field.evaluate(el => {
      const view = el.cmTile.root.view
      const from = view.state.doc.line(2).from
      view.dispatch({ selection: { anchor: from, head: view.state.doc.line(2).to } })
    })
    const button = panel.getByRole('button', { name: 'Extract to outline' })
    await button.waitFor()
    const hit = await button.evaluate(el => {
      const r = el.getBoundingClientRect()
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return { onButton: Boolean(top && el.contains(top)), top: top ? `${top.tagName.toLowerCase()}.${[...top.classList].join('.')}` : null }
    })
    assert.equal(hit.onButton, true, `the element at the button's centre is ${hit.top}`)
  } finally {
    await browser.close()
    canvas.close()
    daemon.closeAll()
  }
})

// The version picker holds the panel's top-right corner. Extract stood in the
// same corner at the same z-index and, rendered later, covered the picker's
// centre, so a click meant for the picker started an extract.
test('Extract to outline and the version picker are each the hit-test target at their own centres', async t => {
  const { daemon, revision } = await retainedSource(t)
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  const page = await browser.newPage({ viewport: { width: 1400, height: 980 } })
  const canvas = new TLSocketRoom({ schema: syncSchema })
  try {
    await mountApp(page, daemon, canvas, false, {
      remotes: [{ name: 'origin', branches: [{ name: 'main', commit: revision }, { name: 'draft', commit: revision }] }],
    })
    const panel = page.locator('.fleet-hud-wrap .tl-shape .fleet-source-editor')
    const field = panel.locator('.cm-content').first()
    await field.waitFor()
    await page.waitForFunction(() => window.__tldaCameraRestoredAt)
    await placePanelOnScreen(panel)
    const picker = panel.getByRole('combobox', { name: 'Document version' })
    await picker.waitFor({ state: 'attached' })
    await field.evaluate(el => {
      const view = el.cmTile.root.view
      const from = view.state.doc.line(2).from
      view.dispatch({ selection: { anchor: from, head: view.state.doc.line(2).to } })
    })
    const button = panel.getByRole('button', { name: 'Extract to outline' })
    await button.waitFor()
    const hit = el => {
      const r = el.getBoundingClientRect()
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return { rect: [r.left, r.top, r.right, r.bottom].map(Math.round), onTarget: Boolean(top && el.contains(top)),
        top: top ? `${top.tagName.toLowerCase()}.${[...top.classList].join('.')}` : null }
    }
    const atPicker = await picker.evaluate(hit)
    const atButton = await button.evaluate(hit)
    assert.equal(atPicker.onTarget, true, `the element at the picker's centre ${JSON.stringify(atPicker.rect)} is ${atPicker.top}`)
    assert.equal(atButton.onTarget, true, `the element at the button's centre ${JSON.stringify(atButton.rect)} is ${atButton.top}`)
    const [a, b] = [atPicker.rect, atButton.rect]
    assert.ok(a[2] <= b[0] || b[2] <= a[0] || a[3] <= b[1] || b[3] <= a[1], `picker ${JSON.stringify(a)} and Extract ${JSON.stringify(b)} overlap`)
  } finally {
    await browser.close()
    canvas.close()
    daemon.closeAll()
  }
})

// A selected fleet shape is a drag handle: its content is inert so tldraw can
// move it. Placing an editor leaves it selected, and the first click into its
// text used to land on the handle. A click puts the caret there.
test('a click on a selected editor\'s text places the caret there', async t => {
  const { daemon } = await retainedSource(t)
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  const page = await browser.newPage({ viewport: { width: 1400, height: 980 } })
  const canvas = new TLSocketRoom({ schema: syncSchema })
  try {
    await mountApp(page, daemon, canvas, false)
    const panel = page.locator('.fleet-hud-wrap .tl-shape .fleet-source-editor')
    const field = panel.locator('.cm-content').first()
    await field.waitFor()
    await page.waitForFunction(() => window.__tldaCameraRestoredAt)
    // Bring the panel itself on screen: it is a HUD panel, so move the shape.
    for (let i = 0; i < 6; i++) {
      const r = await panel.evaluate(el => { const b = el.getBoundingClientRect(); return { left: b.left, top: b.top } })
      if (Math.abs(r.top - 150) < 4 && Math.abs(r.left - 375) < 4) break
      await page.evaluate(([dx, dy]) => { const ed = window.__tldraw_editor__; const sh = ed.getShape('shape:editor-control'); const z = ed.getZoomLevel(); ed.updateShape({ id: sh.id, type: sh.type, x: sh.x + dx / z, y: sh.y + dy / z }) }, [375 - r.left, 150 - r.top])
      await page.waitForTimeout(300)
    }
    const select = () => page.evaluate(() => { window.__tldraw_editor__.select('shape:editor-control') })
    const lineTwo = () => field.evaluate(el => {
      const view = el.cmTile.root.view
      const c = view.coordsAtPos(view.state.doc.line(2).from + 4)
      return { x: c.left + 1, y: (c.top + c.bottom) / 2 }
    })
    await select()
    await page.waitForFunction(() => document.querySelector('.tl-shape.fleet-drag-mode .fleet-source-editor'))
    const at = await lineTwo()
    await page.mouse.click(at.x, at.y)
    await page.waitForTimeout(150)
    const state = await field.evaluate(el => {
      const view = el.cmTile.root.view
      return { focus: view.hasFocus, line: view.state.doc.lineAt(view.state.selection.main.head).number }
    })
    assert.deepEqual(state, { focus: true, line: 2 }, 'the first click lands in the text')
    assert.deepEqual(await page.evaluate(() => window.__tldraw_editor__.getSelectedShapeIds()), [])

  } finally {
    await browser.close()
    canvas.close()
    daemon.closeAll()
  }
})
