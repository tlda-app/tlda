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
  const css = readFileSync(new URL('../src/App.css', import.meta.url), 'utf8')
  const rule = /(^|\})\s*((?:\/\*[\s\S]*?\*\/\s*)?)([^{}]*)\{([^{}]*)\}/g
  const selectorsWith = new Set<string>()
  for (const match of css.matchAll(rule)) {
    if (!/touch-action:\s*manipulation\s*;/.test(match[4])) continue
    for (const selector of match[3].split(',')) selectorsWith.add(selector.trim())
  }
  assert.ok(selectorsWith.has('.PickerScreen'), 'the index page')
  assert.ok(selectorsWith.has('.index-top-chat'), 'its chat')
  // The pill rows keep pan-y, which already disables double-tap zoom and keeps
  // horizontal swipes for the row.
  assert.match(css, /\.project-index-row \{[^}]*touch-action: pan-y;/)
})
