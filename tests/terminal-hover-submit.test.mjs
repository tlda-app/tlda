import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'vite'
import { chromium } from 'playwright'
import { terminalSubmitReply } from '../server/lib/terminal-submit.mjs'
import { TERMINAL_RECEIPT_TIMEOUT_MS } from '../shared/terminal-input-policy.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const capabilities = { type: 'capabilities', terminalInputAllowed: true, capabilities: { terminalInputAllowed: true, submitReceipts: true, inputReceipts: true } }

test('terminal bridge replies to the requesting operation with daemon evidence', async () => {
  for (const via of ['pty', 'tmux', 'msp']) {
    const result = { ok: true, via }
    assert.deepEqual(await terminalSubmitReply('one', async () => result), { id: 'one', result })
  }
  for (const reason of ['pane-input-lock-busy', 'terminal-not-ready']) {
    const reply = await terminalSubmitReply('two', async () => ({ ok: false, reason, via: 'none' }))
    assert.equal(reply.id, 'two')
    assert.match(reply.error, new RegExp(reason))
    assert.equal(reply.message, reply.error, 'older clients still see an ordinary error frame')
  }
  assert.match((await terminalSubmitReply('two', async () => { throw Error('daemon disconnected') })).error, /outcome unknown.*daemon disconnected/i)
  assert.match((await terminalSubmitReply('two', async () => null)).error, /outcome unknown/i)
})

test('the terminal upgrade advertises readiness after seeding and answers once on the bound agent route', async () => {
  const server = await readFile(new URL('../server/unified-server.mjs', import.meta.url), 'utf8')
  const start = server.indexOf("if (url.pathname === '/ws/terminal') {")
  const end = server.indexOf('// /ws/fleet-daemon', start)
  assert.ok(start >= 0 && end > start)
  const ws = new EventEmitter(), frames = [], calls = []
  ws.readyState = 1
  let attached
  const watch = Promise.withResolvers()
  let receipt = Promise.withResolvers()
  const context = new AsyncLocalStorage()
  // Drive the registered upgrade branch without starting the unified server,
  // opening a daemon connection, or attaching to an agent's terminal.
  const deps = {
    url: new URL('http://terminal.test/ws/terminal?agent=test'), req: {}, socket: {}, head: null,
    fleetStore: { async findAgent() { return { id: 'test' } } }, processRoute: async () => ({ daemon_key: 'seat' }),
    terminalWss: { handleUpgrade(_req, _socket, _head, attach) { attached = attach(ws) } },
    daemonTerminalInputAllowed: () => true, terminalWatchers: new Map(), terminalSizes: new Map(),
    sendTerminalFrame(peer, frame) { assert.equal(peer, ws); frames.push(frame) }, fleetOperationContext: context,
    async sendDaemonEphemeral(seat, op, args) {
      if (op === 'start-terminal-watch') return watch.promise
      if (op === 'capture-pane') return { pane: '' }
      calls.push({ seat, op, args, parent: context.getStore()?.operation_id })
      return receipt.promise
    },
    terminalSubmitReply, TERMINAL_RECEIPT_TIMEOUT_MS,
  }
  const AsyncFunction = (async () => {}).constructor
  await new AsyncFunction(...Object.keys(deps), server.slice(start, end))(...Object.values(deps))
  assert.equal(frames[0].terminalInputAllowed, true)
  assert.ok(!frames[0].capabilities.submitReceipts)
  watch.resolve({})
  await attached
  const readyFrame = frames.at(-1)
  const [onMessage] = ws.listeners('message')
  const done = onMessage(JSON.stringify({ type: 'submit', text: 'authored', operation_id: 'one', fleet_operation: { operation_id: 'one' } }))
  assert.deepEqual(calls, [{ seat: 'seat', op: 'send-text', args: { agent_id: 'test', text: 'authored', enter: true }, parent: 'one' }])
  assert.ok(!frames.some(frame => frame.id === 'one'))
  receipt.resolve({ ok: false, reason: 'terminal-not-ready' })
  await done
  assert.equal(frames.at(-1).id, 'one', 'the socket must receive the daemon refusal for this operation')
  assert.match(frames.at(-1).error, /terminal-not-ready/)
  assert.deepEqual(readyFrame, capabilities)
  for (const result of [{ ok: false, reason: 'no active pty' }, { ok: true }]) {
    receipt = Promise.withResolvers()
    const id = 'canvas-' + result.ok
    const raw = onMessage(JSON.stringify({ type: 'input', data: '  λ  \r', receipt: true, operation_id: id, fleet_operation: { operation_id: id } }))
    assert.deepEqual(calls.at(-1), { seat: 'seat', op: 'terminal-input', args: { agent_id: 'test', data: '  λ  \r' }, parent: id })
    assert.ok(!frames.some(frame => frame.id === id))
    receipt.resolve(result)
    await raw
    assert.equal(frames.at(-1).id, id)
    if (result.ok) assert.deepEqual(frames.at(-1).result, result)
    else assert.match(frames.at(-1).error, /no active pty/)
  }
  const replies = frames.length
  await onMessage(JSON.stringify({ type: 'input', data: '\t' }))
  assert.equal(calls.at(-1).args.data, '\t')
  assert.equal(frames.length, replies)
})

// Mount the same pinned hover pane as FleetChatShape, including its lazy xterm,
// textarea, draft store and real WebSocket adapter. Only its network peer is
// simulated. The bundle export is local to the test.
async function paneBundle() {
  const { output } = await build({
    root, configFile: false, publicDir: false, logLevel: 'warn',
    // The suite runs with NODE_ENV=test. Pair the production React runtime
    // with production JSX even when building inside that process.
    esbuild: { jsxDev: false },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env.DEV': 'false' },
    build: { write: false, rollupOptions: { input: fileURLToPath(new URL('./fixtures/terminal-hover.html', import.meta.url)) } },
    plugins: [{
      name: 'terminal-hover-test-exports',
      enforce: 'pre',
      transform(code, id) {
        if (id.endsWith('/src/shapes/FleetChatShape.tsx')) return code + '\nexport { TerminalHoverPane }'
        if (id.endsWith('/src/voice.mjs')) return code + '\nexport { submitTextareaViaMagicWord }'
      },
    }],
  })
  return new Map(output.map(file => [file.fileName, file]))
}

test('pinned and canvas terminal fields retain edited drafts through refusal, disconnect and timeout', async t => {
  const files = await paneBundle()
  const browser = await chromium.launch({ headless: true, ...(process.env.TLDA_TEST_CHROMIUM && { executablePath: process.env.TLDA_TEST_CHROMIUM }) })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.on('pageerror', error => t.diagnostic(error.stack))
  page.setDefaultTimeout(6000)
  await page.addInitScript(() => { window.observeTerminalSocket = () => {
    window.terminalFrames = 0
    window.WebSocket = class extends WebSocket {
      constructor(...args) {
        super(...args)
        if (new URL(this.url).pathname === '/ws/terminal') this.addEventListener('message', () => { window.terminalFrames++ })
      }
      send(data) {
        if (window.failNextSubmit && JSON.parse(data).type === 'submit') {
          window.failNextSubmit = false
          throw new Error('test socket write failed')
        }
        super.send(data)
      }
    }
  } })
  const site = 'http://terminal.test'
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin === site && url.pathname === '/fixture-translations.json') return route.fulfill({ json: {} })
    const file = files.get(url.pathname.slice(1))
    if (url.origin !== site || !file) return route.abort()
    if (file.type === 'chunk') return route.fulfill({ contentType: 'application/javascript', body: file.code })
    const contentType = file.fileName.endsWith('.html') ? 'text/html'
      : file.fileName.endsWith('.css') ? 'text/css' : 'application/octet-stream'
    return route.fulfill({ contentType, body: Buffer.from(file.source) })
  })
  const sockets = [], submits = [], inputs = [], canvasSubmits = []
  await page.routeWebSocket('**/*', socket => {
    if (new URL(socket.url()).pathname !== '/ws/terminal') return socket.close()
    sockets.push(socket)
    socket.onMessage(data => {
      const frame = JSON.parse(String(data))
      if (frame.type === 'submit') submits.push(frame)
      if (frame.type === 'input' && frame.receipt) canvasSubmits.push(frame)
      else if (frame.type === 'input') inputs.push(frame.data)
    })
  })
  await page.goto(site + '/tests/fixtures/terminal-hover.html')
  const field = page.locator('textarea.fleet-terminal-hover-input')
  await field.waitFor()
  const status = page.locator('.fleet-terminal-hover-input-bar [role=status]')
  const waitText = text => page.waitForFunction(value => document.querySelector('.fleet-terminal-hover-input')?.value === value, text)
  const enter = async text => { await field.fill(text); await field.press('Enter') }
  const deliver = async (socket, frame) => {
    const before = await page.evaluate(() => window.terminalFrames)
    socket.send(JSON.stringify(frame))
    await page.waitForFunction(count => window.terminalFrames > count, before)
  }
  const next = async count => {
    await t.waitFor(() => assert.ok(submits.length >= count))
    const sent = submits[count - 1]
    assert.equal(sent.operation_id, sent.fleet_operation.operation_id)
    return sent.operation_id
  }
  const reply = async (socket, id, result) => deliver(socket, await terminalSubmitReply(id, async () => result))
  await t.waitFor(() => assert.equal(sockets.length, 1))
  const first = sockets[0]
  await enter('still connecting')
  assert.equal(await field.inputValue(), 'still connecting', 'an open socket alone must not clear the draft')
  await status.filter({ hasText: 'not sent' }).waitFor()
  assert.equal(submits.length, 0)
  await deliver(first, capabilities)
  await field.press('Tab')
  await t.waitFor(() => assert.deepEqual(inputs, ['\t']))
  await page.evaluate(() => { window.failNextSubmit = true })
  await enter('unsent after socket error')
  await status.filter({ hasText: 'test socket write failed' }).waitFor()
  assert.equal(await field.inputValue(), 'unsent after socket error')
  assert.equal(submits.length, 0)
  const text = 'first line\nλ and é'
  await enter(text)
  const one = await next(1)
  assert.equal(submits[0].text, text)
  await field.press('Enter')
  await reply(first, one + '-wrong', { ok: true })
  assert.equal(await field.inputValue(), text)
  await reply(first, one, { ok: false, reason: 'pane-input-lock-busy' })
  await status.filter({ hasText: 'pane-input-lock-busy' }).waitFor()
  assert.equal(await field.inputValue(), text)
  assert.equal(submits.length, 1)
  await field.press('Enter')
  const two = await next(2)
  await reply(first, one, { ok: true })
  assert.equal(await field.inputValue(), text, 'a late success for the refused attempt cannot settle its replacement')
  assert.equal(await page.evaluate(() => window.dictatedSend('newer dictated text', 'newer dictated text send')), false)
  assert.equal(await field.inputValue(), 'newer dictated text')
  await reply(first, two, { ok: true, via: 'pty' })
  await waitText('newer dictated text')
  assert.equal(await page.evaluate(() => window.dictatedSend('newer dictated text', 'newer dictated text send')), true)
  await reply(first, await next(3), { ok: true, via: 'tmux' })
  assert.equal(submits[2].text, 'newer dictated text')
  await waitText('')
  await enter('outcome uncertain')
  await next(4)
  first.close({ code: 1001, reason: 'test disconnect before receipt' })
  await status.filter({ hasText: /outcome unknown/i }).waitFor()
  assert.equal(await field.inputValue(), 'outcome uncertain')
  await t.waitFor(() => assert.equal(sockets.length, 2))
  assert.equal(submits.length, 4, 'reconnecting never replays terminal input')
  await deliver(sockets[1], capabilities)
  await enter('draft from old field')
  const old = await next(5)
  await page.evaluate(() => window.mount('replacement'))
  await t.waitFor(() => assert.equal(sockets.length, 3))
  await waitText('draft from old field')
  await field.fill('replacement draft')
  await deliver(sockets[2], capabilities)
  await reply(sockets[2], old, { ok: true })
  await waitText('replacement draft')
  assert.equal(submits.length, 5)
  await enter('original before refusal')
  const last = await next(6)
  await field.fill('new typing before the daemon replied')
  await reply(sockets[2], last, { ok: false, reason: 'terminal-not-ready' })
  await status.filter({ hasText: 'terminal-not-ready' }).waitFor()
  assert.equal(await field.inputValue(), 'new typing before the daemon replied')

  await enter('  same draft  ')
  const identical = await next(7)
  assert.equal(submits[6].text, '  same draft  ')
  await field.fill('')
  await field.fill('  same draft  ')
  await reply(sockets[2], identical, { ok: true })
  assert.equal(await field.inputValue(), '  same draft  ')

  await page.clock.install()
  await enter('delayed')
  const late = await next(8)
  await status.filter({ hasText: /waiting for terminal confirmation/i }).waitFor()
  await page.clock.fastForward(TERMINAL_RECEIPT_TIMEOUT_MS + 1000)
  await status.filter({ hasText: /outcome unknown/i }).waitFor()
  assert.equal(await field.inputValue(), 'delayed')
  await reply(sockets[2], late, { ok: true })
  assert.equal(await field.inputValue(), 'delayed')
  assert.equal(submits.length, 8)
  await field.press('Enter')
  await reply(sockets[2], await next(9), { ok: true })
  await waitText('')

  await page.evaluate(() => window.mountCanvas())
  await t.waitFor(() => assert.equal(sockets.length, 4))
  const canvasSocket = sockets[3]
  const canvasField = page.locator('input.terminal-shape-input')
  const canvasStatus = page.locator('.terminal-shape-submit-notice')
  await deliver(canvasSocket, { ...capabilities, capabilities: { terminalInputAllowed: true, submitReceipts: true } })
  await canvasField.fill('  same λ  ')
  await canvasField.press('Enter')
  await canvasStatus.filter({ hasText: /not sent/i }).waitFor()
  assert.equal(canvasSubmits.length, 0)
  await deliver(canvasSocket, capabilities)
  const canvasEnter = async count => {
    await canvasField.press('Enter')
    await t.waitFor(() => assert.equal(canvasSubmits.length, count))
    const frame = canvasSubmits.at(-1)
    assert.equal(frame.operation_id, frame.fleet_operation.operation_id)
    assert.equal(frame.data, '  same λ  \r')
    return frame.operation_id
  }
  const raw = await canvasEnter(1)
  await canvasField.press('Enter')
  await reply(canvasSocket, raw + '-wrong', { ok: true })
  assert.equal(await canvasField.inputValue(), '  same λ  ')
  await reply(canvasSocket, raw, { ok: false, reason: 'no active pty' })
  await canvasStatus.filter({ hasText: 'no active pty' }).waitFor()
  assert.equal(canvasSubmits.length, 1)
  const replacement = await canvasEnter(2)
  await canvasField.fill('')
  await canvasField.fill('  same λ  ')
  await reply(canvasSocket, replacement, { ok: true })
  await canvasStatus.waitFor({ state: 'hidden' })
  assert.equal(await canvasField.inputValue(), '  same λ  ')
  const silent = await canvasEnter(3)
  await page.clock.fastForward(TERMINAL_RECEIPT_TIMEOUT_MS + 1000)
  await canvasStatus.filter({ hasText: /outcome unknown/i }).waitFor()
  await reply(canvasSocket, silent, { ok: true })
  assert.equal(await canvasField.inputValue(), '  same λ  ')
  assert.equal(canvasSubmits.length, 3)
  await reply(canvasSocket, await canvasEnter(4), { ok: true })
  await page.waitForFunction(() => document.querySelector('input.terminal-shape-input')?.value === '')
  await canvasField.fill('  same λ  ')
  await canvasEnter(5)
  canvasSocket.close({ code: 1001, reason: 'test disconnect' })
  await canvasStatus.filter({ hasText: /outcome unknown/i }).waitFor()
  assert.equal(await canvasField.inputValue(), '  same λ  ')
  assert.equal(canvasSubmits.length, 5)
})
