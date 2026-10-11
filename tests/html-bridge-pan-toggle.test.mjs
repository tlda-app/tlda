// The mouse side buttons (3 and 4) toggle pan mode in the parent window. Over a rendered page
// the press happens inside the page's iframe, which the parent cannot see, so the page bridge
// forwards it. These tests run the GENERATED bridge script, not a copy of its logic.
import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { injectBridge, injectSlidesBridge } from '../server/lib/html-injector.mjs'

const windows = []
// The bridge starts timers; a window left open keeps the test process alive.
test.after(() => { for (const w of windows) { try { w.close() } catch { /* already closed */ } } })

async function load(html) {
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1])
  const dom = new JSDOM('<!doctype html><html><body><p>text</p></body></html>', {
    url: 'https://app.test/docs/p/page.html?_tldaShape=shape:probe-0',
    runScripts: 'outside-only',
  })
  windows.push(dom.window)
  const posted = []
  Object.defineProperty(dom.window, 'parent', { value: { postMessage: (data, target) => posted.push({ data, target }) } })
  for (const script of scripts) {
    try { dom.window.eval(script) } catch { /* a script that needs a browser-only API is not the one under test */ }
  }
  // The bridge installs its listeners when the document has loaded.
  if (dom.window.document.readyState !== 'complete') await new Promise(resolve => dom.window.addEventListener('load', resolve))
  await new Promise(resolve => setTimeout(resolve, 20))
  return { dom, posted }
}

function press(dom, type, button, target = dom.window.document.querySelector('p')) {
  const event = new dom.window.MouseEvent(type, { button, bubbles: true, cancelable: true, clientX: 12, clientY: 34 })
  target.dispatchEvent(event)
  return event
}

test('chapter bridge: side buttons 3 and 4 are forwarded to the parent with the shape and position, and claimed', async () => {
  const { dom, posted } = await load(injectBridge('<html><head></head><body><p>x</p></body></html>', ''))
  for (const button of [3, 4]) {
    posted.length = 0
    const down = press(dom, 'mousedown', button)
    assert.equal(down.defaultPrevented, true, `mousedown ${button} is claimed`)
    assert.equal(posted.length, 1, `mousedown ${button} posts once`)
    assert.deepEqual(JSON.parse(JSON.stringify(posted[0].data)), { type: 'tlda-pan-toggle', shapeId: 'shape:probe-0', clientX: 12, clientY: 34 })
    assert.equal(posted[0].target, '*')
    assert.equal(press(dom, 'mouseup', button).defaultPrevented, true, `mouseup ${button} is claimed so history does not move`)
    assert.equal(press(dom, 'auxclick', button).defaultPrevented, true, `auxclick ${button} is claimed`)
    assert.equal(posted.length, 1, 'only the press posts')
  }
})

test('chapter bridge: ordinary buttons are left alone', async () => {
  const { dom, posted } = await load(injectBridge('<html><head></head><body><p>x</p></body></html>', ''))
  // A control that can fail: the same script must claim a side button, or "left alone" proves nothing.
  assert.equal(press(dom, 'mousedown', 3).defaultPrevented, true, 'the bridge is live in this window')
  posted.length = 0
  for (const button of [0, 1, 2]) {
    assert.equal(press(dom, 'mousedown', button).defaultPrevented, false, `button ${button} is not claimed`)
    assert.equal(press(dom, 'mouseup', button).defaultPrevented, false, `mouseup ${button} is not claimed`)
  }
  assert.equal(posted.filter(p => p.data.type === 'tlda-pan-toggle').length, 0)
})

// The slides bridge needs a Reveal runtime that jsdom does not have, so it is checked as text:
// it parses, and it carries the same forwarder once, for both pointer-up events it must claim.
test('slides bridge: carries the side-button forwarder once and still parses', () => {
  const out = injectSlidesBridge('<html><head></head><body><div class="reveal"></div></body></html>')
  const scripts = [...out.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1])
  for (const script of scripts) assert.doesNotThrow(() => new Function(script))
  const text = scripts.join('\n')
  assert.equal((text.match(/tlda-pan-toggle/g) || []).length, 1)
  assert.match(text, /e\.button === 3 \|\| e\.button === 4/)
  assert.match(text, /\['mouseup', 'auxclick'\]\.forEach/)
})
