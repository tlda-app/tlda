// Run after npm run build: node --import tsx --test tests/fleet-chat-send-hint.browser.mjs
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { resolve, sep } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'
import { TLSocketRoom } from '@tldraw/sync-core'
import { syncSchema } from '../server/lib/sync-rooms.mjs'

// Load the built app into a disposable canvas. Collect the actual browser's
// fleet requests. The only listener serves the stock AudioWorklet for the fake mic.
async function openChat(t, width, installMedia) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] })
  const context = await browser.newContext({ viewport: { width, height: 820 }, hasTouch: true, permissions: ['microphone'] })
  const room = new TLSocketRoom({ schema: syncSchema })
  t.after(async () => { await browser.close(); room.close() })
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  const project = 'control'
  const dist = resolve(process.env.TLDA_TEST_DIST || 'dist')
  const worklet = await readFile(resolve(dist, 'deepgram-capture-worklet.js'))
  const server = createServer((req, res) => {
    if (req.url !== '/deepgram-capture-worklet.js') return res.writeHead(404).end()
    res.writeHead(200, { 'Content-Type': 'application/javascript' }).end(worklet)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = 'http://127.0.0.1:' + server.address().port
  const endpoint = { http: origin, ws: origin.replace('http:', 'ws:') }
  const config = { name: project, database: endpoint, store: endpoint, basePath: '/', pages: 'store', licenseKey: '' }
  const index = (await readFile(resolve(dist, 'index.html'), 'utf8')).replace(/window\.__TLDA_CONFIG__=\{[^\n]*?<\/script>/,
    'window.__TLDA_CONFIG__=' + JSON.stringify(config) + '</script>')
  const entry = { name: project, pages: 1, format: 'svg', buildStatus: 'success', mainFile: 'example.tex', targets: [{ texBase: 'example', pages: 1 }] }
  const actor = { id: 'fleet:control', name: 'control', human: true }
  const recipient = { id: 'fleet:recipient', name: 'recipient' }
  const requests = []
  const replies = []
  const voice = { epoch: null, frames: [], socket: null }
  await page.routeWebSocket('**/*', ws => {
    const path = new URL(ws.url()).pathname
    if (path === '/sync/doc-' + project) {
      room.handleSocketConnect({ sessionId: project, socket: { readyState: 1, send: d => ws.send(d), close: () => ws.close() } })
      ws.onMessage(d => room.handleSocketMessage(project, String(d)))
      ws.onClose(() => room.handleSocketClose(project))
    } else if (path === '/voice/deepgram-sdk') {
      voice.socket = ws
      ws.onMessage(raw => {
        if (typeof raw !== 'string') { voice.audio = true; voice.onFrame?.(raw); return }
        const frame = JSON.parse(raw)
        voice.frames.push(frame.type)
        if (frame.epoch != null) {
          voice.epoch = frame.epoch
          ws.send(JSON.stringify({ type: 'epoch_ready', epoch: voice.epoch }))
        }
      })
    } else if (path === '/ws/fleet') {
      ws.onMessage(raw => {
        const msg = JSON.parse(raw)
        requests.push(msg)
        if (!msg.id) return
        const reply = body => ws.send(JSON.stringify({ id: msg.id, ...body }))
        if (msg.type === 'chat' || msg.type === 'resolve-agent') {
          replies.push({ msg, reply })
          return
        }
        const responses = { login: actor, register: { agent: actor }, 'agents-page': { agents: [actor, recipient] },
          'prefs-get-all': { 'voice-backend': 'deepgram-sdk' } }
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
    if (path === '/api/voice/backends') return route.fulfill({ json: { backends: [{ value: 'deepgram-sdk', label: 'Deepgram', available: true }] } })
    if (path === '/api/voice/deepgram-sdk/start') return route.fulfill({ json: { ok: true } })
    if (path === '/api/fleet-table') return route.fulfill({ json: { agents: [actor, recipient] } })
    const asset = resolve(dist, '.' + path)
    if (asset.startsWith(dist + sep) && (path.startsWith('/assets/') || path === '/deepgram-capture-worklet.js')) return route.fulfill({ path: asset })
    return route.fulfill({ status: 404 })
  })
  await page.addInitScript(() => { localStorage.setItem('tlda-device-id', 'device-control'); localStorage.setItem('fleet-hud-expanded', '1') })
  if (installMedia) await page.addInitScript(installMedia)
  await page.goto(origin + '/?project=control&pw=1&name=control')
  await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt)
  await page.evaluate(() => {
    const editor = window.__tldraw_editor__
    editor.setCamera({ ...editor.getCamera(), z: 1 })
    const { x, y } = editor.screenToPage({ x: 100, y: 180 })
    editor.createShape({ id: 'shape:chat-control', type: 'fleet-chat', x, y, props: {
      w: 420, h: 260, deviceId: 'device-control', userId: 'fleet:control', filter: [[['to', 'recipient']]] } })
    editor.bringToFront(['shape:chat-control'])
  })
  const chat = page.locator('.tl-shape[data-shape-id="shape:chat-control"]:visible .fleet-chat-shape').first()
  const field = chat.locator('textarea').last()
  const hint = chat.locator('.fleet-chat-send-hint')
  await hint.waitFor()
  await hint.evaluate(el => {
    const r = el.getBoundingClientRect()
    const editor = window.__tldraw_editor__
    const c = editor.getCamera()
    editor.setCamera({ ...c, x: c.x + (innerWidth * 0.65 - r.right) / c.z, y: c.y + (innerHeight * 0.55 - r.bottom) / c.z })
  })
  await hint.click({ trial: true })
  return { page, chat, field, hint, requests, replies, voice }
}

async function nextReply(replies, type, timeout) {
  await assertEventually(() => replies.some(r => r.msg.type === type), 'Expected a fleet ' + type + ' request', timeout)
  return replies.splice(replies.findIndex(r => r.msg.type === type), 1)[0]
}

async function assertEventually(check, message, timeout = 3000) {
  const end = Date.now() + timeout
  while (!await check() && Date.now() < end) await new Promise(r => setTimeout(r, 20))
  assert.ok(await check(), message)
}

// Two generated signals go through the stock worklet and relay path. The test
// checks the signal in memory; it stores only the input class, never audio.
function installPickerInputs() {
  const f = window.pickerMic = {
    permission: 'prompt', requests: [], tracks: [], wireless: true, wrongRoute: false,
  }
  window.SpeechRecognition = class {
    start() { f.browserStarts = (f.browserStarts || 0) + 1 }
    stop() {}
    abort() {}
  }
  const names = { tablet: 'Built-in tablet microphone', wireless: 'Bluetooth headset' }
  const query = navigator.permissions.query.bind(navigator.permissions)
  navigator.permissions.query = d => d.name === 'microphone' ? Promise.resolve({ state: f.permission }) : query(d)
  navigator.mediaDevices.enumerateDevices = async () => f.permission !== 'granted'
    ? [{ kind: 'audioinput', deviceId: '', label: '' }]
    : ['default', 'tablet', ...(f.wireless ? ['wireless'] : [])].map(deviceId => ({
      kind: 'audioinput', deviceId, label: names[deviceId] || 'Default input',
    }))
  navigator.mediaDevices.getUserMedia = async ({ audio }) => {
    const exact = audio?.deviceId?.exact
    f.requests.push(exact || 'system')
    if (f.permission === 'denied') throw new DOMException('Denied', 'NotAllowedError')
    if (exact === 'wireless' && !f.wireless) throw new DOMException('Missing input', 'NotFoundError')
    f.permission = 'granted'
    const id = f.wrongRoute ? 'tablet' : exact || 'tablet'
    const ctx = new AudioContext()
    const signal = ctx.createConstantSource()
    signal.offset.value = id === 'tablet' ? -0.25 : 0.5
    const destination = ctx.createMediaStreamDestination()
    signal.connect(destination); signal.start(); await ctx.resume()
    const stream = destination.stream
    const track = stream.getAudioTracks()[0]
    const settings = track.getSettings.bind(track)
    Object.defineProperty(track, 'getSettings', { value: () => ({ ...settings(), deviceId: f.changedId || id }) })
    Object.defineProperty(track, 'label', { value: names[id] })
    f.tracks.push(track)
    return stream
  }
}

async function openMicSettings(page) {
  await page.getByRole('button', { name: 'Open table of contents' }).tap()
  await page.locator('.doc-panel-tab--gear').tap()
  const section = page.locator('[aria-controls="prefs-section-voice"]')
  if (await section.getAttribute('aria-expanded') === 'false') await section.tap()
  const picker = page.getByRole('combobox', { name: 'Dictation microphone' })
  await picker.waitFor()
  return picker
}

test('the touch voice picker routes two distinct signals, preserves the live draft and remembers the next input', async t => {
  const { page, field, chat, voice, requests } = await openChat(t, 800, installPickerInputs)
  const heard = new Set()
  let returnFinal = false
  voice.onFrame = chunk => {
    const sample = chunk.readInt16LE(chunk.length - 2)
    if (sample < -5000) heard.add('tablet')
    if (sample > 10000) {
      heard.add('wireless')
      if (returnFinal) {
        returnFinal = false
        voice.socket.send(JSON.stringify({ type: 'transcript', epoch: voice.epoch, text: 'receiver test', is_final: true }))
      }
    }
  }
  const mic = chat.locator('.fleet-composer-mic-toggle')
  const draft = 'keep this draft'
  await field.fill(draft)
  let picker = await openMicSettings(page)
  assert.equal(await picker.inputValue(), '')
  assert.deepEqual(await picker.locator('option').allTextContents(), ['System default'])
  assert.equal((await picker.boundingBox()).height >= 40, true)
  assert.equal(await page.evaluate(() => window.pickerMic.requests.length), 0)
  await field.tap()
  await mic.tap()
  await assertEventually(() => heard.has('tablet'), 'negative signal from default input')
  picker = await openMicSettings(page)
  const status = page.locator('.prefs-microphone-status')
  await assertEventually(async () => (await status.innerText()).includes('Active input · Built-in tablet microphone'), 'actual current input')
  await picker.selectOption('wireless')
  assert.match(await status.innerText(), /Active input · Built-in tablet microphone/)
  assert.deepEqual(await page.evaluate(() => window.pickerMic.requests), ['system'])
  assert.ok(await page.evaluate(() => window.pickerMic.tracks[0].readyState === 'live'))
  await field.tap()
  await mic.tap()
  await mic.tap()
  await assertEventually(() => heard.has('wireless'), 'positive signal from selected external input')
  picker = await openMicSettings(page)
  assert.match(await status.innerText(), /Active input · Bluetooth headset/)
  assert.equal(await field.inputValue(), draft)
  returnFinal = true
  await assertEventually(async () => (await field.inputValue()).includes('receiver test'), 'the selected signal drove a fixture final to the composer')
  assert.ok(!requests.some(r => r.type === 'prefs-set' && JSON.stringify(r).includes('wireless')))
  await page.reload()
  await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt)
  picker = await openMicSettings(page)
  assert.equal(await picker.inputValue(), 'wireless')
  assert.equal(await page.evaluate(() => window.pickerMic.requests.length), 0)
})

test('voice picker keeps a missing, mismatched or denied explicit input off until System default is chosen', async t => {
  const { page, field, chat, voice } = await openChat(t, 800, installPickerInputs)
  const mic = chat.locator('.fleet-composer-mic-toggle')
  await page.evaluate(() => { window.pickerMic.permission = 'granted' })
  let picker = await openMicSettings(page)
  await picker.selectOption('wireless')
  await field.tap()
  await mic.tap()
  await assertEventually(() => voice.audio, 'selected input capturing before unplug')
  await page.evaluate(() => {
    const f = window.pickerMic
    f.wireless = false
    navigator.mediaDevices.dispatchEvent(new Event('devicechange'))
    const track = f.tracks.at(-1)
    track.stop(); track.dispatchEvent(new Event('ended'))
  })
  await page.waitForFunction(() => window.pickerMic.requests.length === 2)
  picker = await openMicSettings(page)
  const status = page.locator('.prefs-microphone-status')
  assert.equal(await picker.inputValue(), 'wireless')
  assert.match(await picker.locator('option:checked').innerText(), /not listed/)
  assert.match(await status.innerText(), /selected microphone unavailable/)
  assert.match(await status.innerText(), /Active input · None/)
  await field.tap(); await mic.tap()
  await page.evaluate(() => { window.pickerMic.wireless = true; window.pickerMic.wrongRoute = true })
  await mic.tap()
  await page.waitForFunction(() => window.pickerMic.tracks.length === 2 && window.pickerMic.tracks[1].readyState === 'ended')
  await mic.tap()
  await page.evaluate(() => { window.pickerMic.permission = 'denied'; window.pickerMic.wrongRoute = false })
  await mic.tap()
  picker = await openMicSettings(page)
  await assertEventually(async () => /denied/i.test(await status.innerText()), 'explicit permission refusal is visible')
  assert.deepEqual(await page.evaluate(() => window.pickerMic.requests), ['wireless', 'wireless', 'wireless', 'wireless'])
  await picker.selectOption('')
  await page.evaluate(() => { window.pickerMic.permission = 'granted' })
  await field.tap(); await mic.tap(); await mic.tap()
  await page.waitForFunction(() => window.pickerMic.requests.at(-1) === 'system' && window.pickerMic.tracks.at(-1).readyState === 'live')
  await mic.tap()
})

test('Browser dictation requires System default and discloses that it cannot identify its active input', async t => {
  const { page, field, chat } = await openChat(t, 800, installPickerInputs)
  const mic = chat.locator('.fleet-composer-mic-toggle')
  await page.evaluate(() => { window.pickerMic.permission = 'granted' })
  let picker = await openMicSettings(page)
  await picker.selectOption('wireless')
  const backend = page.locator('#prefs-section-voice select').first()
  await backend.selectOption('chrome')
  await page.getByText(/Browser dictation uses System default/).waitFor()
  await field.tap(); await mic.tap()
  await page.locator('#voice-hud').getByText('Browser dictation needs System default').waitFor()
  assert.equal(await page.evaluate(() => window.pickerMic.browserStarts || 0), 0)
  picker = await openMicSettings(page)
  await picker.selectOption('')
  await field.tap(); await mic.tap()
  await page.waitForFunction(() => window.pickerMic.browserStarts === 1)
  assert.equal(await page.evaluate(() => window.pickerMic.requests.length), 0)
  await mic.tap()
})

test('an explicit microphone stops if the browser changes a live track to another reported input', async t => {
  const { page, field, chat, voice } = await openChat(t, 800, installPickerInputs)
  await page.evaluate(() => { window.pickerMic.permission = 'granted' })
  const picker = await openMicSettings(page)
  await picker.selectOption('wireless')
  await field.tap(); await chat.locator('.fleet-composer-mic-toggle').tap()
  await assertEventually(() => voice.audio, 'confirmed input reached relay')
  await page.evaluate(() => {
    window.pickerMic.changedId = 'tablet'
    navigator.mediaDevices.dispatchEvent(new Event('devicechange'))
  })
  assert.equal(await page.evaluate(() => window.pickerMic.tracks[0].readyState), 'ended')
  await openMicSettings(page)
  assert.match(await page.locator('.prefs-microphone-status').innerText(), /selected microphone unavailable/)
  assert.deepEqual(await page.evaluate(() => window.pickerMic.requests), ['wireless'])
})

for (const [width, pointer] of [[768, 'touch'], [1180, 'pen']]) {
  test(`the right-hand chat hint sends exactly once at ${width}px by ${pointer}`, async t => {
    const { page, chat, field, hint, replies, requests } = await openChat(t, width)
    const cdp = await page.context().newCDPSession(page)
    async function tap() {
      const rect = await hint.boundingBox()
      const point = { x: rect.x + 4, y: rect.y + rect.height / 2 }
      assert.ok(await hint.evaluate((el, { x, y }) => el.contains(document.elementFromPoint(x, y)), point))
      if (pointer === 'touch') return page.touchscreen.tap(point.x, point.y)
      const at = { ...point, pointerType: 'pen', button: 'left', clickCount: 1 }
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at })
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at, x: at.x + 2, buttons: 1 })
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, x: at.x + 2 })
    }
    await field.fill('keyboard control')
    await field.press('Enter')
    const keyboard = await nextReply(replies, 'chat')
    assert.equal(keyboard.msg.message, 'keyboard control')
    keyboard.reply({ result: { event_id: 1 } })
    await field.fill('tap the return glyph')
    assert.match(await hint.innerText(), /↵.*→/s)
    t.diagnostic(JSON.stringify(await hint.evaluate(el => {
      const rect = el.getBoundingClientRect()
      const style = getComputedStyle(el)
      return { glyph: el.textContent, width: rect.width, height: rect.height, font: style.fontSize, opacity: style.opacity }
    })))
    await tap()
    const normal = await nextReply(replies, 'chat')
    assert.equal(normal.msg.message, 'tap the return glyph')
    normal.reply({ result: { event_id: 2 } })
    await field.fill('draft α\nsecond line ')
    await field.press('Enter')
    assert.equal(await field.inputValue(), 'draft α\nsecond line \n')
    await field.press('Backspace')
    assert.match(await hint.innerText(), /↵ newline/)
    await tap()
    const sent = await nextReply(replies, 'chat')
    assert.equal(sent.msg.message, 'draft α\nsecond line')
    assert.equal(sent.msg.to, keyboard.msg.to)
    assert.deepEqual(sent.msg.preambleRef, keyboard.msg.preambleRef)
    await tap()
    assert.equal(await field.inputValue(), '')
    assert.ok(await field.evaluate(el => document.activeElement === el))
    assert.equal(await chat.getByRole('button', { name: 'Focus composer' }).count(), 1)
    await field.fill('next draft')
    sent.reply({ result: { event_id: 3 } })
    assert.equal(await field.inputValue(), 'next draft')
    await field.fill('   ')
    await tap()
    assert.equal(await field.inputValue(), '   ')
    assert.equal(requests.filter(r => r.type === 'chat').length, 3)
  })
}

test('a failed send restores its exact draft alongside newer text', async t => {
  const { page, field, hint, requests, replies } = await openChat(t, 1024)
  const raw = 'keep both lines\nδ '
  await field.fill(raw)
  await hint.click()
  const first = await nextReply(replies, 'chat')
  await field.fill('newer words')
  first.reply({ error: 'test refusal' })
  // Fleet retries an accepted dispatch under its original operation ID.
  for (let attempt = 2; attempt <= 3; attempt++) {
    const retry = await nextReply(replies, 'chat', 6500)
    assert.equal(retry.msg.operation_id, first.msg.operation_id)
    retry.reply({ error: 'test refusal' })
  }
  await assertEventually(async () => await field.inputValue() === raw + '\nnewer words', 'Both exact drafts must survive refusal')
  assert.equal(new Set(requests.filter(r => r.type === 'chat').map(r => r.operation_id)).size, 1)
})

test('a pending recipient lookup, a missing target and a cancelled pull keep their drafts', async t => {
  const { field, hint, page, replies, requests } = await openChat(t, 1024)
  await field.fill('draft')
  const { x, y, width, height } = await hint.boundingBox()
  const p = { x: x + width / 2, y: y + height / 2 }
  const cdp = await page.context().newCDPSession(page)
  const touch = (type, points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points })
  await touch('touchStart', [p])
  await touch('touchCancel', [])
  await touch('touchStart', [p])
  await touch('touchMove', [{ ...p, y: p.y - 24 }])
  assert.match(await hint.innerText(), /interrupt/)
  await touch('touchMove', [p])
  await touch('touchEnd', [])
  await hint.evaluate(el => {
    el.addEventListener('pointerdown', event => { el.dataset.pointer = String(event.pointerId) }, { once: true })
    el.addEventListener('lostpointercapture', () => { el.dataset.lost = 'yes' }, { once: true })
  })
  await touch('touchStart', [p])
  await touch('touchMove', [{ ...p, x: p.x + 2 }])
  await hint.evaluate(el => el.releasePointerCapture(Number(el.dataset.pointer)))
  await touch('touchMove', [{ ...p, x: p.x + 3 }])
  await touch('touchEnd', [])
  assert.equal(await hint.getAttribute('data-lost'), 'yes')
  await touch('touchStart', [p])
  await touch('touchMove', [{ ...p, y: p.y - 24 }])
  assert.match(await hint.innerText(), /interrupt/)
  await touch('touchCancel', [])
  assert.equal(requests.filter(r => r.type.includes('interrupt')).length, 0)
  await touch('touchStart', [p])
  await touch('touchMove', [{ ...p, y: p.y - 24 }])
  await touch('touchEnd', [])
  await assertEventually(() => requests.some(r => r.type === 'soft-interrupt'), 'Release an armed soft interrupt')
  assert.equal(await field.inputValue(), 'draft')
  assert.equal(requests.filter(r => r.type === 'chat').length, 0)

  const setFilter = target => page.evaluate(target => {
    const editor = window.__tldraw_editor__
    editor.updateShape({ id: 'shape:chat-control', type: 'fleet-chat', props: { filter: target ? [[['to', target]]] : [] } })
  }, target)
  await setFilter('missing')
  await assertEventually(async () => (await hint.innerText()).includes('missing'), 'New recipient in the composer')
  await touch('touchStart', [p])
  await touch('touchMove', [{ ...p, x: p.x + 2 }])
  await touch('touchEnd', [])
  const lookup = await nextReply(replies, 'resolve-agent')
  await hint.tap()
  assert.equal(requests.filter(r => r.type === 'resolve-agent' && r.agent === 'missing').length, 1)
  lookup.reply({ result: {} })
  await setFilter(null)
  await assertEventually(async () => (await hint.innerText()) === '↵', 'No-target hint')
  await hint.tap()
  assert.equal(await field.inputValue(), 'draft')
  assert.equal(requests.filter(r => r.type === 'chat').length, 0)
})

test('a tap during dictation submits the revised final once', async t => {
  const { chat, field, hint, voice, requests, replies } = await openChat(t, 1024)
  await field.tap()
  await chat.locator('.fleet-composer-mic-toggle').tap()
  await assertEventually(() => voice.epoch != null, 'The composer must start its isolated recording relay')
  await assertEventually(() => voice.audio, 'Fake microphone audio must reach the isolated relay')
  const transcript = (text, flags) => voice.socket.send(JSON.stringify({ type: 'transcript', epoch: voice.epoch, text, ...flags }))
  transcript('first draft words', { is_final: false })
  await assertEventually(async () => (await field.inputValue()).includes('first'), 'An interim must be visible')
  await hint.tap()
  await hint.tap()
  assert.equal(voice.frames.filter(f => f === 'finalize').length, 1)
  assert.equal(requests.filter(r => r.type === 'chat').length, 0)
  transcript('First drafted words.', { is_final: true, from_finalize: true })
  const final = await nextReply(replies, 'chat')
  assert.equal(final.msg.message, 'First drafted words.')
  final.reply({ result: { event_id: 1 } })
  assert.equal(await field.inputValue(), '')
  assert.equal(requests.filter(r => r.type === 'chat').length, 1)
})
