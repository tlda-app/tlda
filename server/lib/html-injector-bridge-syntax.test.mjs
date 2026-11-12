import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'
import { JSDOM } from 'jsdom'
import { injectBridge, injectSlidesBridge } from './html-injector.mjs'
import { EMBEDDED_PAGE_CHROME_CSS } from '../../shared/html-snapshot-resources.mjs'
import { OVERLAY_SVG_ATTRIBUTES, OVERLAY_SVG_ELEMENTS } from '../../shared/overlay-svg.mjs'
import { readSlideMarks } from '../../shared/slide-marks.mjs'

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

function renderedLineMeasurementBridge() {
  const src = readFileSync(INJECTOR, 'utf8')
  const marker = 'const RENDERED_LINE_MEASUREMENT_BRIDGE = `'
  const start = src.indexOf(marker)
  assert.notEqual(start, -1, 'RENDERED_LINE_MEASUREMENT_BRIDGE not found')
  const contentStart = start + marker.length
  const end = src.indexOf('\n`', contentStart)
  assert.notEqual(end, -1, 'RENDERED_LINE_MEASUREMENT_BRIDGE is unterminated')
  return new vm.Script('`' + src.slice(contentStart, end) + '`').runInNewContext({
    OVERLAY_SVG_ELEMENTS,
    OVERLAY_SVG_ATTRIBUTES,
    readSlideMarks,
  })
}

function fakeElement(tagName, classNames, rect) {
  const classes = new Set(classNames)
  return {
    tagName: tagName.toUpperCase(),
    classList: { contains: name => classes.has(name) },
    parentElement: null,
    matches(selector) {
      return String(selector).split(',').some(part => {
        const token = part.trim()
        const tag = token.match(/^[a-z][a-z0-9-]*/i)?.[0]
        const requiredClasses = [...token.matchAll(/\.([a-z0-9_-]+)/gi)].map(match => match[1])
        return (!tag || tag.toLowerCase() === this.tagName.toLowerCase())
          && requiredClasses.every(name => classes.has(name))
      })
    },
    closest(selector) {
      for (let current = this; current; current = current.parentElement) {
        if (current.matches(selector)) return current
      }
      return null
    },
    contains(other) {
      for (let current = other; current; current = current.parentElement) if (current === this) return true
      return false
    },
    getBoundingClientRect() { return rect },
    getAttribute() { return null },
    querySelectorAll() { return [] },
  }
}

function measurePathOnlyMath({ nestedInGraphic = false } = {}) {
  const slideRect = { left: 0, top: 0, right: 1000, bottom: 600, width: 1000, height: 600 }
  const html = fakeElement('html', [], slideRect)
  const slide = fakeElement('section', ['present'], slideRect)
  slide.parentElement = html
  const figure = fakeElement('figure', [], { left: 40, top: 40, right: 960, bottom: 300, width: 920, height: 260 })
  figure.parentElement = slide
  const fragment = fakeElement('div', ['fragment', 'visible'], slideRect)
  fragment.parentElement = figure
  const image = fakeElement('img', [], { left: 50, top: 50, right: 950, bottom: 260, width: 900, height: 210 })
  image.parentElement = fragment
  const outerGraphic = nestedInGraphic ? fakeElement('svg', [], image.getBoundingClientRect()) : null
  if (outerGraphic) outerGraphic.parentElement = fragment
  const math = fakeElement('mjx-container', [], { left: 300, top: 100, right: 430, bottom: 132, width: 130, height: 32 })
  math.parentElement = outerGraphic || fragment
  const mathSvg = fakeElement('svg', [], math.getBoundingClientRect())
  mathSvg.parentElement = math
  const path = fakeElement('path', [], math.getBoundingClientRect())
  path.parentElement = mathSvg
  mathSvg.querySelectorAll = selector => selector === 'path' ? [path] : []

  const mathSelector = '.katex-display, .katex, .math.display, .MathJax, .MathJax_Display, mjx-container, math'
  const graphics = [image, ...(outerGraphic ? [outerGraphic] : []), mathSvg]
  const query = selector => {
    if (selector === mathSelector) return [math]
    if (selector === 'img, svg, canvas') return graphics
    return []
  }
  fragment.querySelectorAll = query
  slide.querySelectorAll = selector => {
    if (selector === 'h1, h2, h3, h4, li, p') return []
    if (selector === '.fragment.visible') return [fragment]
    if (selector === 'figure, .quarto-figure, .cell-output-display') return [figure]
    return query(selector)
  }
  const document = {
    body: slide,
    documentElement: html,
    title: 'MathJax path-only control',
    querySelector: () => slide,
    createTreeWalker: () => ({ nextNode: () => null }),
  }
  const window = { location: { href: 'https://deck.invalid/slide' }, addEventListener() {} }
  const style = { display: 'block', visibility: 'visible', contentVisibility: 'visible', opacity: '1', fontWeight: '400' }
  const script = `${renderedLineMeasurementBridge()}\ntldaMeasureRenderedLines(null, true, true)`
  const measurement = new vm.Script(script).runInNewContext({
    window,
    document,
    NodeFilter: { SHOW_TEXT: 4 },
    getComputedStyle: () => style,
  })
  return { measurement, pathCount: mathSvg.querySelectorAll('path').length }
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
  for (const literal of ['tlda-deck-extent', 'tlda-deck-layout', 'applyDeckLayout', 'reportDeckExtent', 'captureWidth', 'deckContentWidths', 'widthsMoved']) {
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
        const window = { location: { search: embedded ? '?_tldaShape=shape:test&token=viewer-placeholder' : '' }, addEventListener: effect }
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

test('a path-only standalone MathJax equation beside a figure is measured as figure-fragment text', () => {
  const standalone = measurePathOnlyMath()
  assert.equal(standalone.pathCount, 1)
  assert.match(standalone.measurement.figureFragmentText[0]?.text || '', /visible standalone math/)
  assert.match(standalone.measurement.visibleTextFragments[0]?.text || '', /rendered glyph text unavailable/)

  const intrinsic = measurePathOnlyMath({ nestedInGraphic: true })
  assert.equal(intrinsic.pathCount, 1)
  assert.equal(intrinsic.measurement.figureFragmentText.length, 0)
})
