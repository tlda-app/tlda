import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { isPhoneScreen, isPhoneViewport } from '../src/phoneViewport.ts'

function makeEnv({
  innerWidth,
  innerHeight,
  vvWidth = innerWidth,
  vvHeight = innerHeight,
  maxTouchPoints = 0,
  pointerCoarse = false,
  anyPointerCoarse = pointerCoarse,
}) {
  const maxW600 = innerWidth <= 600
  const maxH600 = innerHeight <= 600
  const win = {
    innerWidth,
    innerHeight,
    visualViewport: { width: vvWidth, height: vvHeight },
    matchMedia(query) {
      if (query === '(pointer: coarse)') return { matches: pointerCoarse }
      if (query === '(any-pointer: coarse)') return { matches: anyPointerCoarse }
      if (query === '(max-width: 600px), (max-height: 600px)') return { matches: maxW600 || maxH600 }
      return { matches: false }
    },
  }
  const nav = { maxTouchPoints }
  return { win, nav }
}

test('isPhoneViewport: Mac Safari 150% zoom (980x555, dpr=3, maxTouchPoints=0, pointer: fine) is false', () => {
  const { win, nav } = makeEnv({
    innerWidth: 980,
    innerHeight: 555,
    vvWidth: 980,
    vvHeight: 555.33,
    maxTouchPoints: 0,
    pointerCoarse: false,
    anyPointerCoarse: false,
  })
  assert.equal(isPhoneViewport(win, nav), false)
})

test('isPhoneViewport: narrow desktop browser window (500x800, maxTouchPoints=0, pointer: fine) is false', () => {
  const { win, nav } = makeEnv({
    innerWidth: 500,
    innerHeight: 800,
    maxTouchPoints: 0,
    pointerCoarse: false,
    anyPointerCoarse: false,
  })
  assert.equal(isPhoneViewport(win, nav), false)
})

test('isPhoneViewport: iPhone 13 mini portrait (375x812, maxTouchPoints=5, pointer: coarse) is true', () => {
  const { win, nav } = makeEnv({
    innerWidth: 375,
    innerHeight: 812,
    maxTouchPoints: 5,
    pointerCoarse: true,
  })
  assert.equal(isPhoneViewport(win, nav), true)
})

test('isPhoneViewport: iPhone 13 mini landscape (812x375, maxTouchPoints=5, pointer: coarse) is true', () => {
  const { win, nav } = makeEnv({
    innerWidth: 812,
    innerHeight: 375,
    maxTouchPoints: 5,
    pointerCoarse: true,
  })
  assert.equal(isPhoneViewport(win, nav), true)
})

test('isPhoneViewport: iPhone with hardware keyboard (375x812, maxTouchPoints=5, pointer: fine) is true', () => {
  const { win, nav } = makeEnv({
    innerWidth: 375,
    innerHeight: 812,
    maxTouchPoints: 5,
    pointerCoarse: false,
    anyPointerCoarse: false,
  })
  assert.equal(isPhoneViewport(win, nav), true)
})

test('isPhoneViewport: iPad (820x1180, maxTouchPoints=5, pointer: coarse) is false', () => {
  const { win, nav } = makeEnv({
    innerWidth: 820,
    innerHeight: 1180,
    maxTouchPoints: 5,
    pointerCoarse: true,
  })
  assert.equal(isPhoneViewport(win, nav), false)
})

test('DocumentPanel.css anchors .doc-panel at the top right without a 104px offset', () => {
  const css = readFileSync(new URL('../src/DocumentPanel.css', import.meta.url), 'utf8')
  const match = css.match(/^\.doc-panel\s*\{([^}]*)\}/m)
  assert.ok(match, 'found top-level .doc-panel rule')
  const body = match[1]
  assert.match(body, /--doc-panel-top:\s*calc\(env\(safe-area-inset-top\)\s*\+\s*var\(--tlda-vv-top,\s*0px\)\);/)
  assert.doesNotMatch(body, /104px/)
  assert.match(body, /\btop:\s*var\(--doc-panel-top\);/)
  assert.match(body, /\bright:\s*0;/)
})

// isPhoneScreen decides by the screen, which an on-screen keyboard does not
// shrink. The same tablet with its keyboard up is a phone to isPhoneViewport.
const touchScreen = (width, height, touch = 5) => ({
  win: { screen: { width, height }, matchMedia: query => ({ matches: touch > 0 && query.includes('coarse') }) },
  nav: { maxTouchPoints: touch },
})

test('isPhoneScreen: a 1024x768 tablet is not a phone, keyboard up or not', () => {
  const { win, nav } = touchScreen(1024, 768)
  assert.equal(isPhoneScreen(win, nav), false)
  const keyboardUp = makeEnv({ innerWidth: 1024, innerHeight: 768, vvHeight: 420, maxTouchPoints: 5, pointerCoarse: true })
  assert.equal(isPhoneViewport(keyboardUp.win, keyboardUp.nav), true, 'the visual viewport reads the keyboard as a phone')
})

test('isPhoneScreen: a 390x844 phone is a phone in either orientation', () => {
  for (const [w, h] of [[390, 844], [844, 390]]) {
    const { win, nav } = touchScreen(w, h)
    assert.equal(isPhoneScreen(win, nav), true)
  }
})

test('isPhoneScreen: a small screen without touch or a coarse pointer is not a phone', () => {
  const { win, nav } = touchScreen(500, 800, 0)
  assert.equal(isPhoneScreen(win, nav), false)
})
