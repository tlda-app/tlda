import assert from 'node:assert/strict'
import test from 'node:test'

import { collectDeckLinear } from '../src/linearizeDeckExport'

// Deck-capture sidecar atomic sampling.
//
// In capture-hold mode the walk measures a frame's text BEFORE stashing the
// hold entry, and the headless runner screenshots DURING the hold. A caption
// DOM commit landing between those two samplings ships a stale sidecar with
// fresh pixels — the one-state lag (sidecar trails PNGs by exactly one
// fragment state). The sidecar must describe the screenshotted state, so text
// is re-measured after the hold releases.
//
// This drives the REAL walk (collectDeckLinear) against a scripted clone at
// the real postMessage boundary: the clone answers extent, fragment-state,
// measure, and figures roundtrips, and stages the evidenced race — the frame-2
// caption commit lands after the pre-hold measure reply and before the
// hold-time "screenshot" (the test-as-runner reading committed DOM during the
// hold, the way a screenshot reads committed pixels).

const CAPTION_1 = 'n = 30 of 286. Contains green: 93%.'
const CAPTION_2 = 'n = 60 of 286. Contains green: 89%.'
const BOX = { x: 0, y: 0, w: 100, h: 100 }

type CloneMessage = { type?: string; current?: number; requestId?: string; indexh?: number; indexv?: number }

interface FakeParentWindow {
  location: { href: string; search: string }
  __tldaLinearizeFrames: Array<{ key: number; frame: number; sample?: { blocks: Array<{ text: string }> } }>
  __tldaLinearizeRelease: number
  addEventListener: (type: string, fn: (event: { source: unknown; data: unknown }) => void) => void
  removeEventListener: (type: string, fn: (event: { source: unknown; data: unknown }) => void) => void
}

test('hold-mode sidecar text matches the screenshotted state per frame', async () => {
  const priorWindow = (globalThis as Record<string, unknown>).window
  const priorDocument = (globalThis as Record<string, unknown>).document
  const priorRaf = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = callback => { queueMicrotask(() => callback(0)); return 1 }
  try {
    // Scripted clone state: fragment 2's caption commit lands late — after
    // the walk's pre-hold measure reads the DOM, before the hold-time read.
    let addressed = 1
    let committedCaption = CAPTION_1
    let pendingCommit = false
    let dispatchToParent: ((data: unknown) => void) | null = null

    const listeners = new Map<string, Set<(event: { source: unknown; data: unknown }) => void>>()
    const cloneWindow = {
      postMessage(msg: CloneMessage) {
        queueMicrotask(() => {
          const reply = (data: Record<string, unknown>) => queueMicrotask(() => dispatchToParent!({ ...data,
            requestId: msg.requestId, indexh: msg.indexh, indexv: msg.indexv }))
          switch (msg.type) {
            case 'tlda-read-panel-tabs':
              reply({ type: 'tlda-panel-tabs', defaults: [], extra: [] })
              break
            case 'tlda-slide-goto':
              reply({ type: 'tlda-fragment-state', current: 0, total: 1, slideBox: BOX })
              break
            case 'tlda-fragment-goto':
              addressed = (msg.current || 0) + 1
              committedCaption = addressed === 1 ? CAPTION_1 : CAPTION_2
              pendingCommit = false
              reply({ type: 'tlda-fragment-state', current: msg.current || 0, total: 1, slideBox: BOX })
              break
            case 'tlda-fragment-next':
              addressed += 1
              pendingCommit = true
              reply({ type: 'tlda-fragment-state', current: addressed - 1, total: 1, slideBox: BOX })
              break
            case 'tlda-measure-rendered-lines': {
              const read = [{ tag: 'p', id: null, text: committedCaption, lines: [committedCaption] }]
              if (pendingCommit) {
                pendingCommit = false
                committedCaption = CAPTION_2
              }
              reply({ type: 'tlda-rendered-lines', requestId: msg.requestId, measurement: { blocks: read } })
              break
            }
            case 'tlda-serialize-figures':
              reply({ type: 'tlda-figures', requestId: msg.requestId, figures: [] })
              break
            default:
              throw new Error(`unexpected clone message: ${msg.type}`)
          }
        })
      },
    }
    dispatchToParent = (data: unknown) => {
      const set = listeners.get('message')
      if (!set) return
      for (const fn of [...set]) fn({ source: cloneWindow, data })
    }
    const fakeWindow: FakeParentWindow = {
      location: { href: 'https://harness.invalid/', search: '' },
      __tldaLinearizeFrames: [],
      __tldaLinearizeRelease: 0,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(fn)
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn)
      },
    }
    const fakeFrame = {
      style: {} as Record<string, string>,
      setAttribute() {},
      tabIndex: 0,
      src: '',
      contentWindow: cloneWindow,
      remove() {},
    }
    const fakeDocument = {
      createElement: (tag: string) => (tag === 'iframe' ? fakeFrame : { style: {}, setAttribute() {} }),
      body: { appendChild() {} },
    }
    ;(globalThis as Record<string, unknown>).window = fakeWindow
    ;(globalThis as Record<string, unknown>).document = fakeDocument

    const collectPromise = collectDeckLinear('https://server.invalid/docs/p/deck.html', { captureHold: true })
    // The walk attaches its extent listener synchronously, so this dispatch
    // cannot race it.
    const dispatch = dispatchToParent
    dispatch({ type: 'tlda-deck-extent', slides: [{ index: 0, indexh: 0, indexv: 0, id: 's1', contentHeight: 500 }] })

    // Runner: screenshot (read committed DOM) during each hold, then release.
    const pixelsByFrame = new Map<number, string>()
    const seen = new Set<number>()
    const runner = (async () => {
      for (;;) {
        for (const entry of fakeWindow.__tldaLinearizeFrames || []) {
          if (seen.has(entry.key)) continue
          seen.add(entry.key)
          pixelsByFrame.set(entry.frame, committedCaption)
          fakeWindow.__tldaLinearizeRelease = entry.key
        }
        if (pixelsByFrame.size >= 2) break
        await new Promise((r) => setTimeout(r, 10))
      }
    })()

    const linear = await collectPromise
    await runner

    // The race was actually staged: the hold-time read saw the committed
    // frame-2 caption, so a passing test is not vacuously green.
    assert.equal(pixelsByFrame.get(1), CAPTION_1)
    assert.equal(pixelsByFrame.get(2), CAPTION_2)
    assert.equal(linear.frames.length, 2)

    for (const frame of linear.frames) {
      const sidecar = frame.blocks.map((b) => b.text).join('\n')
      assert.equal(
        sidecar,
        pixelsByFrame.get(frame.frame),
        `frame ${frame.frame}: sidecar must describe the screenshotted state`,
      )
      assert.equal(fakeWindow.__tldaLinearizeFrames.find(entry => entry.frame === frame.frame)?.sample?.blocks[0].text,
        pixelsByFrame.get(frame.frame), 'each completed frame exposes its settled text before the whole walk ends')
    }
  } finally {
    globalThis.requestAnimationFrame = priorRaf
    if (priorWindow === undefined) delete (globalThis as Record<string, unknown>).window
    else (globalThis as Record<string, unknown>).window = priorWindow
    if (priorDocument === undefined) delete (globalThis as Record<string, unknown>).document
    else (globalThis as Record<string, unknown>).document = priorDocument
  }
})
