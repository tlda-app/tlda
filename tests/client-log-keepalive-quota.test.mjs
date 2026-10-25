import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import express from 'express'
import { createClientLogHandler } from '../server/lib/client-log-sink.mjs'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await wait(25)
  }
  assert.fail('condition was not reached before timeout')
}

// Browsers refuse a keepalive request whose body would take in-flight keepalive
// bytes over 64 KiB (Fetch standard, "inflightKeepaliveBytes"), as a network
// error. Node's fetch ignores keepalive, so the refusal is reproduced here.
const KEEPALIVE_QUOTA = 64 * 1024

test('a batch over the keepalive quota is delivered, and later entries follow it', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tlda-client-log-quota-'))
  const clientLogFile = path.join(dir, 'client.log')
  const app = express()
  app.use(express.json({ limit: '50mb' }))
  app.post('/api/log', createClientLogHandler({ clientLogFile }))
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
  })
  const base = `http://127.0.0.1:${server.address().port}`
  const nativeFetch = globalThis.fetch
  const originalWindow = globalThis.window
  const originalNavigator = globalThis.navigator
  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  let refused = 0

  const testWindow = new EventTarget()
  testWindow.location = { search: '' }
  testWindow.localStorage = { getItem: () => null }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: testWindow })
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: testWindow.localStorage })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: true } })
  globalThis.fetch = async (url, init) => {
    if (init.keepalive && Buffer.byteLength(init.body) > KEEPALIVE_QUOTA) {
      refused += 1
      throw new TypeError('Failed to fetch')
    }
    return nativeFetch(base + url, init)
  }

  t.after(async () => {
    globalThis.fetch = nativeFetch
    Object.defineProperty(globalThis, 'window', { configurable: true, value: originalWindow })
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: originalNavigator })
    if (originalLocalStorage) Object.defineProperty(globalThis, 'localStorage', originalLocalStorage)
    else delete globalThis.localStorage
    await new Promise(resolve => server.close(resolve))
    await fs.rm(dir, { recursive: true, force: true })
  })

  const { log } = await import(`../src/logger.ts?quota=${Date.now()}`)
  // The shape that wedged a real tab: a ~61 KB summary plus ordinary rows,
  // flushed together.
  log.metric('fleet-data', 'reconnect agent refresh settled', { rows: 'x'.repeat(61_000) })
  for (let i = 0; i < 10; i += 1) log.metric('pan-perf', 'pan', { frames: 20, i, pad: 'y'.repeat(400) })
  await waitFor(async () => {
    const text = await fs.readFile(clientLogFile, 'utf8').catch(() => '')
    return text.trim().split('\n').filter(Boolean).length >= 11
  })
  log.metric('pan-perf', 'pan', { frames: 20, after: true })
  await waitFor(async () => (await fs.readFile(clientLogFile, 'utf8')).includes('"after":true'))
  assert.equal(refused, 0, 'no batch is sent with keepalive over the quota')
})

test('a batch the server rejects outright is dropped after bounded attempts, and later rows flow', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tlda-client-log-poison-'))
  const clientLogFile = path.join(dir, 'client.log')
  const app = express()
  app.use(express.json({ limit: '50mb' }))
  const sink = createClientLogHandler({ clientLogFile })
  let rejected = 0
  let unavailable = 0
  app.post('/api/log', (req, res, next) => {
    const text = JSON.stringify(req.body)
    if (text.includes('poison')) { rejected += 1; return res.status(400).json({ ok: false }) }
    // A transient failure must still be retried, not dropped.
    if (text.includes('flaky') && unavailable < 2) { unavailable += 1; return res.status(503).json({ ok: false }) }
    return sink(req, res, next)
  })
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
  })
  const base = `http://127.0.0.1:${server.address().port}`
  const nativeFetch = globalThis.fetch
  const originalWindow = globalThis.window
  const originalNavigator = globalThis.navigator
  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const originalWarn = console.warn
  const warnings = []
  console.warn = (...args) => { warnings.push(args.join(' ')) }

  const testWindow = new EventTarget()
  testWindow.location = { search: '' }
  testWindow.localStorage = { getItem: () => null }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: testWindow })
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: testWindow.localStorage })
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: true } })
  globalThis.fetch = (url, init) => nativeFetch(base + url, init)

  t.after(async () => {
    globalThis.fetch = nativeFetch
    console.warn = originalWarn
    Object.defineProperty(globalThis, 'window', { configurable: true, value: originalWindow })
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: originalNavigator })
    if (originalLocalStorage) Object.defineProperty(globalThis, 'localStorage', originalLocalStorage)
    else delete globalThis.localStorage
    await new Promise(resolve => server.close(resolve))
    await fs.rm(dir, { recursive: true, force: true })
  })

  const { log } = await import(`../src/logger.ts?poison=${Date.now()}`)
  log.metric('test', 'poison row')
  await waitFor(() => rejected >= 3, 8_000)
  log.metric('test', 'flaky row')
  await waitFor(async () => (await fs.readFile(clientLogFile, 'utf8').catch(() => '')).includes('flaky row'), 8_000)
  assert.equal(rejected, 3, 'a rejected batch is sent a bounded number of times')
  assert.equal(unavailable, 2, 'a transient failure is retried until it lands')
  assert.equal(warnings.filter(w => w.includes('dropped')).length, 1, 'the drop is reported once')
  assert.doesNotMatch(await fs.readFile(clientLogFile, 'utf8'), /poison row/)
})
