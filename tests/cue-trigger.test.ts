// Each viewer chooses what steps a cue, per format: slides default to a click,
// chapters to hover. The app tells each rendered page its format's choice as
// data-cue-trigger on <html>.
import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

// The preferences module reads the window when it loads.
const host = new JSDOM('<!doctype html><body></body>', { url: 'https://example.test/' })
Object.assign(globalThis, { window: host.window, document: host.window.document, localStorage: host.window.localStorage })
;(host.window as unknown as { __TLDA_CONFIG__: unknown }).__TLDA_CONFIG__ = { database: { http: 'https://app.example.test' }, store: { http: 'https://app.example.test' } }
const { applyIframeCueTrigger, cueTrigger } = await import('../src/iframeCueTrigger')
const { setPref } = await import('../src/preferences')

function frameWith(body: string) {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://example.test/' })
  const iframe = dom.window.document.createElement('iframe')
  dom.window.document.body.append(iframe)
  iframe.contentDocument!.body.innerHTML = body
  return iframe as unknown as HTMLIFrameElement
}
const trigger = (iframe: HTMLIFrameElement) => iframe.contentDocument!.documentElement.getAttribute('data-cue-trigger')

test('slides default to click and chapters to hover; each format keeps its own choice', () => {
  assert.equal(cueTrigger('slides'), 'click')
  assert.equal(cueTrigger('chapters'), 'hover')
  const deck = frameWith('<div class="reveal"><div class="slides"><section>Deck</section></div></div>')
  const chapter = frameWith('<main><p>Chapter</p></main>')
  applyIframeCueTrigger(deck, 'slides')
  applyIframeCueTrigger(chapter, 'chapters')
  assert.equal(trigger(deck), 'click')
  assert.equal(trigger(chapter), 'hover')
  setPref('cue-trigger-slides', 'hover')
  setPref('cue-trigger-chapters', 'click')
  applyIframeCueTrigger(deck, 'slides')
  applyIframeCueTrigger(chapter, 'chapters')
  assert.equal(trigger(deck), 'hover')
  assert.equal(trigger(chapter), 'click')
  // A frame that holds either kind reads its format off the loaded page.
  applyIframeCueTrigger(deck, 'from-document')
  applyIframeCueTrigger(chapter, 'from-document')
  assert.equal(trigger(deck), 'hover')
  assert.equal(trigger(chapter), 'click')
  setPref('cue-trigger-slides', 'click')
  setPref('cue-trigger-chapters', 'hover')
})
