import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

test('the installed voice shortcut follows preferences without changing tap or focus routing', async t => {
  const dom = new JSDOM('<!doctype html><body><textarea></textarea><iframe></iframe></body>', {
    url: 'https://example.test/', pretendToBeVisual: true,
  })
  for (const key of ['window', 'document', 'location', 'localStorage', 'Event', 'MutationObserver']) globalThis[key] = dom.window[key]
  window.__TLDA_CONFIG__ = {
    name: 'voice-shortcut-test', database: { http: 'https://example.test', ws: 'wss://example.test' },
    store: { http: 'https://example.test', ws: 'wss://example.test' }, licenseKey: '',
  }
  let micCycles = 0, starts = 0
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
    userAgent: 'Chrome', maxTouchPoints: 0, sendBeacon: () => true,
    mediaDevices: { getUserMedia: async () => { micCycles++; return { getTracks: () => [] } } },
  } })
  window.SpeechRecognition = class {
    start() { starts++ }
    stop() {}
    abort() {}
  }
  globalThis.BroadcastChannel = undefined
  globalThis.requestAnimationFrame = cb => setTimeout(() => cb(Date.now()), 0)
  globalThis.cancelAnimationFrame = clearTimeout
  globalThis.fetch = async () => ({ ok: true, json: async () => ({}) })
  const realSetInterval = globalThis.setInterval
  globalThis.setInterval = (...args) => { const timer = realSetInterval(...args); timer.unref(); return timer }
  const voice = await import('../src/voice.mjs')
  const { getPref, setPref } = await import('../src/preferences.ts')
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  t.after(() => {
    voice.stopRecording()
    dom.window.close()
    globalThis.setInterval = realSetInterval
  })
  setPref('voice-backend', 'chrome')
  const ready = voice.initVoice()
  t.mock.timers.tick(2000)
  await ready

  const keydown = (target, code, repeat = false) => {
    const event = new target.ownerDocument.defaultView.KeyboardEvent('keydown', {
      code, key: code === 'ShiftRight' ? 'Shift' : code, shiftKey: code === 'ShiftRight',
      repeat, bubbles: true, cancelable: true,
    })
    target.dispatchEvent(event)
    return event
  }
  const input = document.querySelector('textarea')
  const tap = (target, code) => {
    const event = keydown(target, code)
    assert.equal(event.defaultPrevented, true)
    t.mock.timers.tick(300)
  }

  await t.test('Right Shift defaults to the existing delayed single-tap toggle; F18 is ordinary', () => {
    assert.equal(getPref('voice-toggle-key'), 'ShiftRight')
    input.focus()
    assert.equal(keydown(input, 'F18').defaultPrevented, false)
    assert.equal(keydown(input, 'ShiftRight').defaultPrevented, true)
    t.mock.timers.tick(299)
    assert.equal(voice.isRecording(), false)
    t.mock.timers.tick(1)
    assert.equal(voice.isRecording(), true)
    assert.equal(starts, 1)
    tap(input, 'ShiftRight')
    assert.equal(voice.isRecording(), false)
  })

  await t.test('switching to F18 is live and leaves Right Shift unconsumed', () => {
    setPref('voice-toggle-key', 'F18')
    let ordinaryShift = 0
    const observe = e => { if (e.code === 'ShiftRight') ordinaryShift++ }
    input.addEventListener('keydown', observe)
    assert.equal(keydown(input, 'ShiftRight').defaultPrevented, false)
    assert.equal(ordinaryShift, 1)
    t.mock.timers.tick(300)
    assert.equal(voice.isRecording(), false)
    tap(input, 'F18')
    assert.equal(voice.isRecording(), true)
    assert.equal(document.activeElement, input)
    tap(input, 'F18')
    assert.equal(voice.isRecording(), false)
    input.removeEventListener('keydown', observe)
  })

  await t.test('held F18 repeats count once while distinct taps still soft-reset', async () => {
    const beforeCycles = micCycles
    const beforeStarts = starts
    keydown(input, 'F18')
    for (let n = 0; n < 4; n++) assert.equal(keydown(input, 'F18', true).defaultPrevented, true)
    t.mock.timers.tick(300)
    assert.equal(voice.isRecording(), true)
    assert.equal(starts, beforeStarts + 1)
    assert.equal(micCycles, beforeCycles)
    assert.equal(document.querySelector('iframe[src="tlda://voice-reset"]'), null)
    tap(input, 'F18')
    keydown(input, 'F18')
    t.mock.timers.tick(100)
    keydown(input, 'F18')
    t.mock.timers.tick(300)
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(micCycles, beforeCycles + 1)
    assert.equal(voice.isRecording(), true)
    tap(input, 'F18')
  })

  await t.test('existing and newly loaded same-origin frames use the live shortcut', async () => {
    const existing = document.querySelector('iframe')
    const added = document.createElement('iframe')
    document.body.append(added)
    await Promise.resolve()
    for (const frame of [existing, added]) {
      const target = frame.contentDocument.createElement('textarea')
      frame.contentDocument.body.append(target)
      target.focus()
      assert.equal(keydown(target, 'ShiftRight').defaultPrevented, false)
      tap(target, 'F18')
      assert.equal(voice.isRecording(), true)
      tap(target, 'F18')
      assert.equal(voice.isRecording(), false)
      frame.dispatchEvent(new Event('load'))
      setPref('voice-toggle-key', 'ShiftRight')
      assert.equal(keydown(target, 'F18').defaultPrevented, false)
      tap(target, 'ShiftRight')
      assert.equal(voice.isRecording(), true)
      tap(target, 'ShiftRight')
      setPref('voice-toggle-key', 'F18')
    }
  })

  await t.test('the on-screen mic dispatcher keeps the same single-tap toggle', () => {
    voice.voiceTap()
    t.mock.timers.tick(300)
    assert.equal(voice.isRecording(), true)
    voice.voiceTap()
    t.mock.timers.tick(300)
    assert.equal(voice.isRecording(), false)
  })
})
