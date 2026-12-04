import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { readViewportScale, watchViewportScale, type ViewportScaleReading } from '../src/index-viewport-scale.ts'

// Skip, 2026-12-02 (chat#11032809): his phone got stuck zoomed on the index and
// nothing recorded the page's scale, so iOS zoom and our layout could not be
// told apart.

function fakeViewport(scale = 1) {
  const target = new EventTarget()
  return Object.assign(target, { scale, width: 375, height: 635, offsetTop: 0, offsetLeft: 0 })
}

test('a row is written when the page zooms and when it returns to scale 1, and not in between', () => {
  const viewport = fakeViewport()
  const rows: Array<[string, ViewportScaleReading]> = []
  const detach = watchViewportScale(viewport, (msg, reading) => rows.push([msg, reading]))
  const pinch = (scale: number) => {
    Object.assign(viewport, { scale, width: 375 / scale, height: 635 / scale, offsetTop: 40 })
    viewport.dispatchEvent(new Event('resize'))
  }
  pinch(1.004)
  assert.equal(rows.length, 0, 'a hair off 1 is unzoomed')
  pinch(2.2)
  pinch(1.5)
  assert.deepEqual(rows, [['index page zoomed', { scale: 2.2, width: 170.455, height: 288.636, offsetTop: 40, offsetLeft: 0 }]])
  pinch(1)
  assert.equal(rows.at(-1)![0], 'index page back to scale 1')
  assert.equal(rows.length, 2)
  detach()
  pinch(3)
  assert.equal(rows.length, 2, 'detached')
})

test('a page that opens zoomed says so', () => {
  const rows: string[] = []
  watchViewportScale(fakeViewport(1.8), msg => rows.push(msg))()
  assert.deepEqual(rows, ['index page opened zoomed'])
  assert.equal(readViewportScale(null), null)
})

// Skip's phone, 2026-12-04 (index-chat-viewport rows): after a rotation or a
// toolbar change the page sat at scrollY 50 / offsetTop 50 with the keyboard
// closed, and touches landed about 50px above what was drawn. With the keyboard
// open iOS legitimately scrolls (offsetTop 378, scrollY 378) to the field.
function fakePage(scrollY: number, focused: string | null) {
  const page = {
    scrollY,
    scrolledTo: [] as number[],
    scrollTo(_x: number, y: number) { page.scrollY = y; page.scrolledTo.push(y) },
    document: { activeElement: focused ? ({ tagName: focused, isContentEditable: false } as unknown as Element) : null },
  }
  return page
}

test('a page left scrolled with no field focused is returned to 0, and says so', () => {
  const viewport = fakeViewport()
  const page = fakePage(0, 'BODY')
  const rows: string[] = []
  const detach = watchViewportScale(viewport, msg => rows.push(msg), page)
  assert.deepEqual(page.scrolledTo, [], 'an unscrolled page is left alone')
  page.scrollY = 50
  Object.assign(viewport, { height: 762, offsetTop: 50 })
  viewport.dispatchEvent(new Event('scroll'))
  assert.deepEqual(page.scrolledTo, [0])
  assert.deepEqual(rows, ['index page left scrolled to 50; returned to 0'])
  viewport.dispatchEvent(new Event('scroll'))
  assert.equal(rows.length, 1, 'nothing more once back at 0')
  detach()
  page.scrollY = 50
  viewport.dispatchEvent(new Event('scroll'))
  assert.deepEqual(page.scrolledTo, [0], 'detached')
})

test('a page opened already scrolled is returned to 0', () => {
  const page = fakePage(50, null)
  watchViewportScale(fakeViewport(), () => {}, page)()
  assert.deepEqual(page.scrolledTo, [0])
})

test('the keyboard scroll and a zoomed page are left alone', () => {
  const viewport = fakeViewport()
  const typing = fakePage(378, 'TEXTAREA')
  watchViewportScale(viewport, () => {}, typing)
  Object.assign(viewport, { height: 384, offsetTop: 378 })
  viewport.dispatchEvent(new Event('resize'))
  assert.deepEqual(typing.scrolledTo, [], 'focused composer: iOS scrolled to it')

  const zoomedViewport = fakeViewport(1.154)
  const zoomed = fakePage(50, null)
  watchViewportScale(zoomedViewport, () => {}, zoomed)
  zoomedViewport.dispatchEvent(new Event('scroll'))
  assert.deepEqual(zoomed.scrolledTo, [], 'a zoomed page may pan')
})

test('PANEL NOT PAINTED carries the page scale', async () => {
  const { log } = await import('../src/logger.ts')
  const { notePanelPaint } = await import('../src/fleet/chat-freeze-probe.mjs')
  const rows: Array<{ msg: string, data: Record<string, unknown> }> = []
  const metric = log.metric
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'visualViewport')
  log.metric = (_ns: string, msg: string, data?: Record<string, unknown>) => { rows.push({ msg, data: data || {} }) }
  Object.defineProperty(globalThis, 'visualViewport', { configurable: true, value: fakeViewport(2.2) })
  try {
    notePanelPaint('panel-zoom-test', { blankPx: 168, viewportHeight: 252, contentHeight: 3327, paintedRows: 2, itemCount: 3, modelTop: 2963, lastEventId: 1 })
  } finally {
    log.metric = metric
    if (saved) Object.defineProperty(globalThis, 'visualViewport', saved)
    else delete (globalThis as { visualViewport?: unknown }).visualViewport
  }
  assert.match(rows[0].msg, /PANEL NOT PAINTED/)
  assert.equal((rows[0].data.viewportScale as ViewportScaleReading).scale, 2.2)
})

test('double-tap zoom is off on the index page and its chat', () => {
  // Comments out first; then each innermost `selectors { body }`. A rule's
  // closing brace is not consumed by the match, so adjacent rules are all seen.
  const css = readFileSync(new URL('../src/App.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const selectorsWith = new Set<string>()
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!/touch-action:\s*manipulation\s*;/.test(match[2])) continue
    for (const selector of match[1].split(',')) selectorsWith.add(selector.trim())
  }
  assert.ok(selectorsWith.has('.PickerScreen'), 'the index page')
  assert.ok(selectorsWith.has('.index-top-chat'), 'its chat')
  // The pill rows keep pan-y, which already disables double-tap zoom and keeps
  // horizontal swipes for the row.
  assert.match(css, /\.project-index-row \{[^}]*touch-action: pan-y;/)
})
