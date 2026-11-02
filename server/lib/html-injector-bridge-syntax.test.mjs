import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'
import { JSDOM } from 'jsdom'
import { injectBridge, injectSlidesBridge } from './html-injector.mjs'
import { EMBEDDED_PAGE_CHROME_CSS } from '../../shared/html-snapshot-resources.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const INJECTOR = join(here, 'html-injector.mjs')

/**
 * The injected scripts are STRINGS, so nothing that runs in this repo reads
 * them. `tsc -b` sees a template literal. `eslint` sees a template literal. A
 * syntax error inside one ships silently and the only symptom is that the
 * feature does not happen in the browser — no build failure, no lint finding,
 * no server error.
 *
 * This caught a real break while it was being written: a comment inside the
 * slides bridge used backticks around an identifier, which closed the template
 * literal early. That one at least broke the module too. A stray bracket inside
 * the script would not have, and would have reached a deck.
 *
 * Extraction evaluates the literal rather than unescaping it by hand — a
 * hand-rolled unescape got `\\/` wrong and reported a syntax error in code that
 * was fine, which is the same class of fault as the thing being guarded.
 */
function injectedScripts() {
  const src = readFileSync(INJECTOR, 'utf8')
  const found = []
  const decl = /const ([A-Z0-9_]+_SCRIPT) = `/g
  for (let m = decl.exec(src); m; m = decl.exec(src)) {
    const open = src.indexOf('`', m.index)
    const end = src.indexOf('\n`\n', open)
    if (end === -1) continue
    const raw = src.slice(open + 1, end)
    // Evaluate AS a template literal so the escaping is the runtime's, not ours.
    // The slides bridge interpolates the rendered-lines bridge; stub it like
    // the sibling deck tests do, since syntax is what's under test here.
    const real = new vm.Script('`' + raw + '`').runInNewContext({
      RENDERED_LINE_MEASUREMENT_BRIDGE: '',
      EMBEDDED_PAGE_CHROME_CSS,
    })
    found.push({ name: m[1], text: real })
  }
  return found
}

test('every injected script is syntactically valid JavaScript', () => {
  const scripts = injectedScripts()
  // A zero here would pass vacuously, which is the failure this whole file is
  // about: assert the extractor found something before trusting what it says.
  assert.ok(scripts.length > 0, 'found no injected scripts to check')

  for (const { name, text } of scripts) {
    const js = text.replace(/^\s*<script>/, '').replace(/<\/script>\s*$/, '').trim()
    if (!js) continue
    assert.doesNotThrow(
      () => new vm.Script(js),
      `${name} is not valid JavaScript`,
    )
  }
})

test('the slides bridge still carries its deck-mode coordinate frame', () => {
  const bridge = injectedScripts().find(s => s.name === 'SLIDES_BRIDGE_SCRIPT')
  assert.ok(bridge, 'SLIDES_BRIDGE_SCRIPT not found')

  // Deck mode is what keeps the whole Reveal instance alive instead of locking
  // the iframe to one slide. These are the wire's two ends on this side; the
  // parent half is src/loaders/deckLayout.ts and the shape that posts to it.
  for (const literal of ['tlda-deck-extent', 'tlda-deck-layout', 'applyDeckLayout', 'reportDeckExtent']) {
    assert.ok(bridge.text.includes(literal), `bridge lost ${literal}`)
  }
})

test('every published executable is inert on a plain visit and active on a canvas request', () => {
  const html = '<html><head></head><body class="course"></body></html>'
  for (const output of [injectBridge(html, '', '', { publication: true }), injectSlidesBridge(html, { publication: true })]) {
    const scripts = [...output.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1])
    assert.ok(scripts.length >= 2, 'the actual injector must emit executable scripts')
    for (const script of scripts) {
      for (const embedded of [false, true]) {
        let touched = false
        const effect = () => { touched = true; throw new Error('publication effect') }
        const storage = { reveal: 'stored-position', removeItem() { touched = true } }
        const window = { location: { search: embedded ? '?_tldaShape=shape:test' : '' }, addEventListener: effect }
        const context = { window, URLSearchParams, sessionStorage: storage, document: new Proxy({}, { get: effect }), setTimeout: effect }
        try { new vm.Script(script).runInNewContext(context) }
        catch (error) { assert.equal(error.message, 'publication effect') }
        assert.equal(touched, embedded, 'plain visits have no effects; the same script must activate for a canvas request')
      }
    }
  }
})

test('app deck resize notifications reach wrapper subscribers without re-entering window layout', () => {
  const html = '<html><head></head><body class="quarto"><div class="reveal"></div></body></html>'
  const output = injectSlidesBridge(html)
  const head = [...output.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map(match => match[1]).find(script => script.includes('Object.keys(sessionStorage)'))
  assert.ok(head, 'the actual pre-initialize head script must be exercised')
  for (const appDeck of [true, false]) {
    const dom = new JSDOM(html, { url: `https://example.test/deck${appDeck ? '?_tldaDeck=1' : ''}`, runScripts: 'outside-only' })
    new vm.Script(head).runInContext(dom.getInternalVMContext())
    const { window } = dom
    const wrapper = window.document.querySelector('.reveal')
    window.Reveal = { getRevealElement: () => wrapper }
    let windowLayouts = 0, wrapperNotifications = 0
    wrapper.addEventListener('resize', () => { wrapperNotifications += 1 })
    window.addEventListener('resize', () => {
      windowLayouts += 1
      // The measured Reveal path emits a bubbling layout notification from
      // the wrapper. Bound the counterfactual recursion so a regression fails.
      if (windowLayouts < 3) wrapper.dispatchEvent(new window.Event('resize', { bubbles: true }))
    })
    window.dispatchEvent(new window.Event('resize'))
    assert.equal(windowLayouts, appDeck ? 1 : 3)
    assert.equal(wrapperNotifications, appDeck ? 1 : 2,
      'the wrapper subscribers still receive the layout notification')
    const unrelated = window.document.createElement('div')
    window.document.body.appendChild(unrelated)
    let unrelatedNotifications = 0
    window.addEventListener('resize', event => {
      if (event.target === unrelated) unrelatedNotifications += 1
    })
    unrelated.dispatchEvent(new window.Event('resize', { bubbles: true }))
    assert.equal(unrelatedNotifications, 1, 'unrelated element events still reach window subscribers')
    dom.window.close()
  }
})
