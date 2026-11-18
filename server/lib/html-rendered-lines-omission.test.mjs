import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { injectSlidesBridge } from './html-injector.mjs'

// Execute the shipped function and message handler. The controlled font promise
// and RAF queue make an early reply or skipped media activation observable.
function bridge() {
  const html = injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section></section></div></div></body></html>')
  const start = html.indexOf('  function tldaMeasureRenderedLines(')
  const handler = html.indexOf("  window.addEventListener('message', function(event) {\n    if (event.data?.type !== 'tlda-measure-rendered-lines') return;", start)
  const end = html.indexOf('\n  });', handler) + '\n  });'.length
  assert.ok(start > 0 && handler > start && end > handler)
  let fontsReady, listener
  const frames = [], replies = [], operations = []
  const lazy = { attributes: { 'data-src': 'plot.svg' },
    getAttribute(name) { return this.attributes[name] },
    setAttribute(name, value) { operations.push('activate'); this.attributes[name] = value } }
  const existing = { getAttribute: name => name === 'src' ? 'current.svg' : 'unused.svg',
    setAttribute() { throw Error('Existing media source changed') } }
  const root = { tagName: 'SECTION', classList: { contains: () => false },
    querySelectorAll(selector) {
      if (selector === 'img[data-src], video[data-src], source[data-src], iframe[data-src]') {
        operations.push('media'); return [lazy, existing]
      }
      operations.push('diagnostics'); return []
    },
    getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 }),
  }
  const stalePresent = { querySelectorAll() { throw Error('Measured stale present slide') } }
  const context = {
    Promise,
    shapeId: 'capture',
    Reveal: { getCurrentSlide: () => { operations.push('addressed'); return root } },
    window: { location: { href: 'https://example.test/deck' }, addEventListener(_type, fn) { listener = fn } },
    document: { title: 'Deck', documentElement: root, body: stalePresent,
      fonts: { ready: new Promise(resolve => { fontsReady = resolve }) },
      querySelector: selector => selector === '.reveal .slides section.present' ? stalePresent : null,
      createTreeWalker: () => { operations.push('diagnostics'); return { nextNode: () => null } },
      createRange: () => { throw Error('Empty slide has no ranges') },
    },
    requestAnimationFrame: fn => { frames.push(fn) },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    NodeFilter: { SHOW_TEXT: 4, SHOW_ELEMENT: 1 },
  }
  vm.runInNewContext(html.slice(start, end), context)
  const request = includeDiagnostics => listener({
    data: { type: 'tlda-measure-rendered-lines', requestId: 'measure-1', includePictureLayout: true,
      ...(includeDiagnostics === undefined ? {} : { includeDiagnostics }) },
    source: { postMessage(reply) { operations.push('reply'); replies.push(reply) } },
  })
  return { request, fontsReady, frames, replies, operations, lazy }
}

test('Pictures omission preserves fonts, two frames and addressed lazy media before replying unmeasured', async () => {
  const b = bridge()
  b.request(false)
  assert.deepEqual(b.operations, [])
  assert.equal(b.frames.length, 0, 'font readiness must precede scheduling')
  b.fontsReady()
  await Promise.resolve(); await Promise.resolve()
  assert.equal(b.frames.length, 1)
  b.frames.shift()()
  assert.deepEqual(b.operations, [], 'first frame does not activate media or reply')
  assert.equal(b.frames.length, 1)
  b.frames.shift()()
  assert.deepEqual(b.operations, ['addressed', 'media', 'activate', 'reply'])
  assert.equal(b.lazy.attributes.src, 'plot.svg')
  assert.equal(b.replies.length, 1)
  assert.equal(b.replies[0].type, 'tlda-rendered-lines')
  assert.equal(b.replies[0].requestId, 'measure-1')
  assert.equal(b.replies[0].measurement, null, 'omitted evidence must not look like zero violations')
})

test('absent or true diagnostics still traverse and return the complete empty-slide evidence', async () => {
  for (const option of [undefined, true]) {
    const b = bridge()
    b.request(option); b.fontsReady()
    await Promise.resolve(); await Promise.resolve()
    b.frames.shift()(); b.frames.shift()()
    assert.ok(b.operations.includes('diagnostics'), 'positive control must execute traversal')
    assert.ok(b.operations.indexOf('activate') < b.operations.indexOf('diagnostics'))
    assert.equal(b.replies[0].measurement.overflowXPx, 0, 'a measured empty slide has known zero overflow')
    for (const key of ['blocks', 'visibleTextRects', 'pictures', 'visibleTextFragments', 'figureFragmentText', 'boldText']) {
      assert.ok(Array.isArray(b.replies[0].measurement[key]), key)
    }
  }
})
