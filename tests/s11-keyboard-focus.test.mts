// Skip's S11, 2026-12-02: the on-screen keyboard "pops up on some but not all
// canvas taps, not only when clicking into a text field". The keyboard opens
// whenever a text field gains focus, so only a press on a text field may focus
// one, and each time one is focused the client log says what was pressed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'
import { JSDOM } from 'jsdom'

const logged: { ns: string; msg: string; data: any }[] = []
;(globalThis as any).__s11Logged = logged
registerHooks({ load(url, context, next) {
  if (url.endsWith('/src/logger.ts')) return { format: 'module', shortCircuit: true,
    source: 'export const log = { metric: (ns, msg, data) => globalThis.__s11Logged.push({ ns, msg, data }) }' }
  return next(url, context)
} })

const { isFingerOrPen, pressIsOnTextRow, bulletsAskForDictation } = await import('../src/touchFocusPolicy.ts')
const { installEditableFocusLog, isTextEntry } = await import('../src/editableFocusLog.ts')

test('a press in the composer area takes the field only on the text row', () => {
  const row = { top: 400, bottom: 440 }
  assert.equal(pressIsOnTextRow(420, row), true)
  assert.equal(pressIsOnTextRow(380, row), false, 'the address row above it is not the text field')
  assert.equal(pressIsOnTextRow(452, row), false, 'nor the padding below it')
})

test('a bullet quoted by finger or pen does not start dictation; one chosen with a mouse still does', () => {
  assert.equal(isFingerOrPen('touch'), true)
  assert.equal(isFingerOrPen('pen'), true)
  assert.equal(isFingerOrPen('mouse'), false)
  assert.equal(isFingerOrPen(undefined), false, 'a synthetic click is not a finger')
  const targets = ['fleet:agent']
  assert.equal(bulletsAskForDictation([{ owner: 'fleet:agent', touch: true }], targets), false)
  assert.equal(bulletsAskForDictation([{ owner: 'fleet:agent', touch: false }], targets), true)
  assert.equal(bulletsAskForDictation([{ owner: 'fleet:agent' }], targets), true, 'unmarked bullets keep the mouse behaviour')
  assert.equal(bulletsAskForDictation([{ owner: 'fleet:other' }], targets), false)
})

test('each text field that gains focus is logged with what was pressed, by which pointer', () => {
  const dom = new JSDOM('<!doctype html><body><div class="tl-canvas"><span class="slide">x</span></div><textarea class="tlda-composer-field"></textarea><button>b</button><input type="checkbox"></body>', { pretendToBeVisual: true })
  const { window } = dom
  Object.assign(globalThis, { HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, HTMLTextAreaElement: window.HTMLTextAreaElement })
  installEditableFocusLog(window as unknown as Window)
  const press = (el: Element, pointerType: string) => {
    const e = new window.MouseEvent('pointerdown', { bubbles: true }) as any
    Object.defineProperty(e, 'pointerType', { value: pointerType })
    el.dispatchEvent(e)
  }
  logged.length = 0
  press(window.document.querySelector('.slide')!, 'touch')
  ;(window.document.querySelector('textarea') as HTMLTextAreaElement).focus()
  assert.equal(logged.length, 1)
  assert.equal(logged[0].ns, 'editable-focus')
  assert.match(logged[0].data.field, /^textarea\.tlda-composer-field/)
  assert.match(logged[0].data.press.target, /^span\.slide < div\.tl-canvas/)
  assert.equal(logged[0].data.press.pointerType, 'touch')
  assert.equal(logged[0].data.press.onField, false, 'the press was not on a text field')
  assert.ok(Array.isArray(logged[0].data.stack))
  ;(window.document.querySelector('button') as HTMLElement).focus()
  ;(window.document.querySelector('input') as HTMLElement).focus()
  assert.equal(logged.length, 1, 'a button or checkbox is not a text field')
  assert.equal(isTextEntry(window.document.querySelector('textarea')), true)
})
