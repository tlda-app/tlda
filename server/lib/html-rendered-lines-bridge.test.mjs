import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'

import { injectBridge, injectSlidesBridge } from './html-injector.mjs'
import { pictureOrderWarnings } from '../../src/linearizeDeckExport.ts'

function injectedFunction(html, name) {
  // The declaration may carry a parameter list; match the name and opening
  // paren, then find the body brace below.
  const start = html.indexOf(`function ${name}(`)
  assert.notEqual(start, -1, `${name} is present in the generated bridge`)
  const open = html.indexOf('{', start)
  let depth = 0
  for (let i = open; i < html.length; i++) {
    if (html[i] === '{') depth++
    if (html[i] !== '}') continue
    depth--
    if (depth === 0) return html.slice(start, i + 1)
  }
  throw new Error(`${name} has no closing brace`)
}

const deckCandidates = 'h1, h2, h3, h4, li, p'
const mathTextSelector = '.katex-display, .katex, .math.display, .MathJax, .MathJax_Display, mjx-container, math'

function layoutRect(top, bottom, width = 20) {
  return { top, bottom, left: 0, right: width, width, height: bottom - top }
}

function layoutElement(tagName, { id = '', classes = [], style = {}, rect = layoutRect(0, 10), clientRects = null, attributes = {}, children = [] } = {}) {
  const element = {
    tagName: tagName.toUpperCase(),
    id,
    parentElement: null,
    className: classes.join(' '),
    classList: { contains: name => classes.includes(name) },
    style: { display: 'block', visibility: 'visible', opacity: '1', ...style },
    attributes,
    children,
    rect,
    clientRects,
    getAttribute(name) { return this.attributes[name] ?? null },
    getBoundingClientRect() { return this.rect },
    getClientRects() { return this.clientRects ?? [this.rect] },
    matches(selector) {
      return selector.split(',').some(part => {
        const term = part.trim()
        if (term === '[aria-hidden="true"]') return this.getAttribute('aria-hidden') === 'true'
        const attributeSelector = term.match(/^([a-z][a-z0-9-]*)\[([a-z][a-z0-9-]*)="([^"]*)"\]$/i)
        if (attributeSelector) return this.tagName.toLowerCase() === attributeSelector[1].toLowerCase()
          && this.getAttribute(attributeSelector[2]) === attributeSelector[3]
        if (term.startsWith('.')) return term.slice(1).split('.').every(name => classes.includes(name))
        return this.tagName.toLowerCase() === term.toLowerCase()
      })
    },
    closest(selector) {
      for (let current = this; current; current = current.parentElement) {
        if (current.matches(selector)) return current
      }
      return null
    },
    querySelector(selector) {
      for (const child of this.children) {
        if (child.matches(selector)) return child
        const nested = child.querySelector(selector)
        if (nested) return nested
      }
      return null
    },
    querySelectorAll(selector) {
      const matches = []
      const visit = parent => {
        for (const child of parent.children) {
          if (child.matches(selector)) matches.push(child)
          visit(child)
        }
      }
      visit(this)
      return matches
    },
  }
  for (const child of children) child.parentElement = element
  return element
}

function layoutText(textContent, parentElement, rects) {
  return { nodeType: 3, textContent, parentElement, rects }
}

function measureLayout(source, { root, revealSlide = root, blocks = [], pictures = [], mathNodes = [], textNodes = [], fragments = [] }) {
  const nodesByContainer = new Map([[root, textNodes]])
  for (const block of blocks) nodesByContainer.set(block, block.textNodes ?? [])
  for (const mathNode of mathNodes) nodesByContainer.set(mathNode, mathNode.textNodes ?? [])
  for (const fragment of fragments) nodesByContainer.set(fragment, fragment.textNodes ?? [])
  const visualIdentities = new WeakMap()
  let nextVisualIdentity = 1
  root.querySelectorAll = selector => {
    if (selector === deckCandidates) return blocks
    if (selector === 'img, svg, canvas') return pictures
    if (selector === mathTextSelector) return mathNodes
    if (selector === '.fragment.visible') return fragments
    return []
  }
  return vm.runInNewContext(`(${source})(null, true)`, {
    Reveal: { getCurrentSlide: () => revealSlide },
    window: { location: { href: 'https://example.test/deck' } },
    NodeFilter: { SHOW_TEXT: 4, SHOW_ELEMENT: 1 },
    getComputedStyle: element => element.style,
    document: {
      title: 'Measured deck',
      documentElement: root,
      body: { querySelectorAll: () => [] },
      querySelector: selector => selector === 'main' && revealSlide === null ? root : null,
      // A walk that asks for elements as well as text gets the container's
      // `walkNodes` when it has one: the same text nodes with its BR elements
      // interleaved in document order. Containers without it keep returning
      // text only, so every existing case walks exactly what it did before.
      createTreeWalker: (container, whatToShow) => {
        const wantsElements = ((whatToShow ?? 4) & 1) === 1
        const nodes = (wantsElements && container?.walkNodes) || nodesByContainer.get(container) || []
        let index = 0
        return { nextNode: () => nodes[index++] ?? null }
      },
      createRange: () => {
        let node = null
        return {
          setStart: next => { node = next },
          setEnd: () => {},
          selectNodeContents: next => { node = next },
          getClientRects: () => node?.rects ?? [],
        }
      },
    },
    tldaVisualIdentity: element => {
      if (!element) return null
      let identity = visualIdentities.get(element)
      if (!identity) {
        identity = nextVisualIdentity++
        visualIdentities.set(element, identity)
      }
      return identity
    },
    Array,
    Math,
  })
}

test('chapter and deck bridges expose settled-DOM line measurement without screenshots', () => {
  for (const html of [
    injectBridge('<html><body><main><p>one two three</p></main></body></html>'),
    injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section></section></div></div></body></html>'),
  ]) {
    assert.match(html, /tlda-measure-rendered-lines/)
    assert.match(html, /tlda-rendered-lines/)
    assert.match(html, /document\.fonts\?\.ready/)
    assert.match(html, /requestAnimationFrame/)
    assert.doesNotMatch(html, /\.screenshot\s*\(|from\s+['"]playwright['"]/i)
  }
})

test('the browser measurement groups words by their rendered rows', () => {
  const html = injectBridge('<html><body><main><p>one two three</p></main></body></html>')
  const source = injectedFunction(html, 'tldaMeasureRenderedLines')
  const textNode = { textContent: 'one two three', parentElement: { closest: () => null } }
  const block = {
    tagName: 'P',
    id: 'sentence',
    textContent: textNode.textContent,
    closest: () => null,
    querySelector: () => null,
  }
  let rangeStart = 0
  const result = vm.runInNewContext(`(${source})()`, {
    window: { location: { href: 'https://example.test/deck' } },
    NodeFilter: { SHOW_TEXT: 4 },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    document: {
      title: 'Measured deck',
      body: { querySelectorAll: () => [block] },
      querySelector: selector => selector === 'main' ? { querySelectorAll: () => [block] } : null,
      createTreeWalker: () => {
        let returned = false
        return { nextNode: () => returned ? null : (returned = true, textNode) }
      },
      createRange: () => ({
        setStart: (_node, start) => { rangeStart = start },
        setEnd: () => {},
        getClientRects: () => [{
          top: rangeStart < 8 ? 10 : 30,
          height: 10,
          width: 20,
        }],
      }),
    },
    Array,
    Math,
  })

  // An ordinary (non-deck) request keeps exactly the keys it always had: no
  // reflowLines, because only the deck measurement asks for that distinction.
  assert.deepEqual(JSON.parse(JSON.stringify(result.blocks)), [{
    tag: 'p',
    id: 'sentence',
    text: 'one two three',
    lines: ['one two', 'three'],
  }])
})

test('delivery layout measurements ignore clipped MathJax and KaTeX assistive MathML but keep visible math bounds', () => {
  const proseText = layoutText('The displayed estimate is', null, [{ left: 20, right: 150, top: 30, bottom: 42, width: 130, height: 12 }])
  const fragmentText = layoutText('visible equation glyphs', null, [{ left: 120, right: 320, top: 30, bottom: 42, width: 200, height: 12 }])
  const assistiveText = layoutText('assistive MathML beyond the slide', null, [{ left: 980, right: 1059, top: 30, bottom: 42, width: 79, height: 12 }])
  const katexAssistiveText = layoutText('duplicate KaTeX MathML beyond the slide', null, [{ left: 980, right: 1059, top: 30, bottom: 42, width: 79, height: 12 }])
  const proseOwner = layoutElement('span')
  const visibleOwner = layoutElement('span')
  const visibleMath = layoutElement('mjx-container', {
    rect: { left: 110, right: 330, top: 25, bottom: 48, width: 220, height: 23 },
    children: [visibleOwner],
  })
  const assistiveMath = layoutElement('math', {
    rect: { left: 980, right: 1059, top: 25, bottom: 48, width: 79, height: 23 },
  })
  const assistiveHost = layoutElement('mjx-assistive-mml', { children: [assistiveMath] })
  const katexMathmlOwner = layoutElement('mi')
  const katexMathml = layoutElement('math', {
    rect: { left: 980, right: 1059, top: 25, bottom: 48, width: 79, height: 23 },
    children: [katexMathmlOwner],
  })
  const katexMathmlHost = layoutElement('span', {
    classes: ['katex-mathml'],
    style: { width: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)' },
    children: [katexMathml],
  })
  const paragraph = layoutElement('p', { children: [proseOwner, visibleMath, assistiveHost, katexMathmlHost] })
  paragraph.textContent = 'The displayed estimate is visible and assistive math'
  paragraph.textNodes = [proseText, fragmentText, assistiveText, katexAssistiveText]
  const fragment = layoutElement('div', {
    classes: ['fragment', 'visible'],
    attributes: { 'data-fragment-index': '0' },
    children: [paragraph],
  })
  fragment.textNodes = [proseText, fragmentText, assistiveText, katexAssistiveText]
  proseText.parentElement = proseOwner
  fragmentText.parentElement = visibleOwner
  assistiveText.parentElement = assistiveMath
  katexAssistiveText.parentElement = katexMathmlOwner
  const root = layoutElement('section', {
    rect: { left: 0, right: 1000, top: 0, bottom: 500, width: 1000, height: 500 },
    children: [fragment],
  })
  const html = injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section></section></div></div></body></html>')
  const measured = measureLayout(injectedFunction(html, 'tldaMeasureRenderedLines'), {
    root,
    blocks: [paragraph],
    mathNodes: [visibleMath, assistiveMath, katexMathml],
    textNodes: [proseText, fragmentText, assistiveText, katexAssistiveText],
    fragments: [fragment],
  })

  assert.deepEqual(JSON.parse(JSON.stringify(measured.visibleTextRects)), [
    { left: 20, right: 150, top: 30, bottom: 42 },
    { left: 120, right: 320, top: 30, bottom: 42 },
  ])
  assert.equal(measured.overflowXPx, 0)
  assert.deepEqual(JSON.parse(JSON.stringify(measured.visibleTextFragments)), [{
    index: 'index:0', tag: 'div', text: 'The displayed estimate is visible equation glyphs',
  }])
  assert.equal(measured.blocks[0].text, 'The displayed estimate is visible equation glyphs')
})

test('delivery wrap lines exclude nested list items and display-math baselines', () => {
  const ownText = layoutText('Parent point', null, [layoutRect(10, 20)])
  const childText = layoutText('Nested point', null, [layoutRect(30, 40)])
  const numeratorText = layoutText('numerator', null, [layoutRect(55, 65)])
  const denominatorText = layoutText('denominator', null, [layoutRect(75, 85)])
  const wrapLineOne = layoutText('A genuinely wrapped sentence', null, [layoutRect(100, 110)])
  const wrapLineTwo = layoutText('continues on the next line', null, [layoutRect(120, 130)])
  const ownOwner = layoutElement('span')
  const childOwner = layoutElement('span')
  const numeratorOwner = layoutElement('span')
  const denominatorOwner = layoutElement('span')
  const wrapOwnerOne = layoutElement('span')
  const wrapOwnerTwo = layoutElement('span')
  const ownParagraph = layoutElement('p', { children: [ownOwner] })
  ownParagraph.textContent = 'Parent point'
  ownParagraph.textNodes = [ownText]
  const childParagraph = layoutElement('p', { children: [childOwner] })
  childParagraph.textContent = 'Nested point'
  childParagraph.textNodes = [childText]
  const childListItem = layoutElement('li', { children: [childParagraph] })
  childListItem.textContent = 'Nested point'
  childListItem.textNodes = [childText]
  childListItem.querySelectorAll = selector => selector === 'p' ? [childParagraph] : []
  const nestedList = layoutElement('ul', { children: [childListItem] })
  const parentListItem = layoutElement('li', { children: [ownParagraph, nestedList] })
  parentListItem.textContent = 'Parent point Nested point'
  parentListItem.textNodes = [ownText, childText, numeratorText, denominatorText]
  parentListItem.querySelectorAll = selector => selector === 'p' ? [ownParagraph, childParagraph] : []
  const math = layoutElement('mjx-container', { attributes: { display: 'true' }, children: [numeratorOwner, denominatorOwner] })
  const equationParagraph = layoutElement('p', { children: [math] })
  equationParagraph.textContent = 'numerator denominator'
  equationParagraph.textNodes = [numeratorText, denominatorText]
  const wrappedParagraph = layoutElement('p', { children: [wrapOwnerOne, wrapOwnerTwo] })
  wrappedParagraph.textContent = 'A genuinely wrapped sentence continues on the next line'
  wrappedParagraph.textNodes = [wrapLineOne, wrapLineTwo]
  ownText.parentElement = ownOwner
  childText.parentElement = childOwner
  numeratorText.parentElement = numeratorOwner
  denominatorText.parentElement = denominatorOwner
  wrapLineOne.parentElement = wrapOwnerOne
  wrapLineTwo.parentElement = wrapOwnerTwo
  const root = layoutElement('section', {
    rect: { left: 0, right: 1000, top: 0, bottom: 500, width: 1000, height: 500 },
    children: [parentListItem, equationParagraph, wrappedParagraph],
  })
  const html = injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section></section></div></div></body></html>')
  const measured = measureLayout(injectedFunction(html, 'tldaMeasureRenderedLines'), {
    root,
    blocks: [parentListItem, ownParagraph, childListItem, childParagraph, equationParagraph, wrappedParagraph],
    mathNodes: [math],
    textNodes: [ownText, childText, numeratorText, denominatorText, wrapLineOne, wrapLineTwo],
  })

  assert.deepEqual(JSON.parse(JSON.stringify(measured.blocks.map(block => [block.tag, block.lines]))), [
    ['li', []], ['p', ['Parent point']], ['li', []], ['p', ['Nested point']], ['p', []],
    ['p', ['A genuinely wrapped sentence', 'continues on the next line']],
  ])
  assert.equal(measured.blocks[4].text, 'numerator denominator')
})

test('delivery wrap measurement keeps inline math wraps and ignores display math baselines', () => {
  const proseText = layoutText('The estimate uses', null, [layoutRect(10, 20)])
  const katexText = layoutText('x', null, [layoutRect(10, 20)])
  const mathMlText = layoutText('+', null, [layoutRect(10, 20)])
  const inlineMjxText = layoutText('wraps', null, [layoutRect(30, 40)])
  const numeratorText = layoutText('numerator', null, [layoutRect(50, 60)])
  const denominatorText = layoutText('denominator', null, [layoutRect(70, 80)])
  const proseOwner = layoutElement('span')
  const katexOwner = layoutElement('span')
  const mathMlOwner = layoutElement('mi')
  const inlineMjxOwner = layoutElement('mi')
  const numeratorOwner = layoutElement('mi')
  const denominatorOwner = layoutElement('mi')
  const katex = layoutElement('span', { classes: ['katex'], rect: layoutRect(10, 20), children: [katexOwner] })
  const inlineMathMl = layoutElement('math', { rect: layoutRect(10, 20), children: [mathMlOwner] })
  const inlineMjx = layoutElement('mjx-container', { rect: layoutRect(30, 40), children: [inlineMjxOwner] })
  const displayMath = layoutElement('mjx-container', {
    rect: layoutRect(50, 80),
    attributes: { display: 'true' },
    children: [numeratorOwner, denominatorOwner],
  })
  const paragraph = layoutElement('p', { children: [proseOwner, katex, inlineMathMl, inlineMjx, displayMath] })
  paragraph.textContent = 'The estimate uses x + wraps numerator denominator'
  paragraph.textNodes = [proseText, katexText, mathMlText, inlineMjxText, numeratorText, denominatorText]
  katex.textNodes = [katexText]
  inlineMathMl.textNodes = [mathMlText]
  inlineMjx.textNodes = [inlineMjxText]
  displayMath.textNodes = [numeratorText, denominatorText]
  proseText.parentElement = proseOwner
  katexText.parentElement = katexOwner
  mathMlText.parentElement = mathMlOwner
  inlineMjxText.parentElement = inlineMjxOwner
  numeratorText.parentElement = numeratorOwner
  denominatorText.parentElement = denominatorOwner
  const root = layoutElement('section', {
    rect: { left: 0, right: 1000, top: 0, bottom: 500, width: 1000, height: 500 },
    children: [paragraph],
  })
  const html = injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section></section></div></div></body></html>')
  const measured = measureLayout(injectedFunction(html, 'tldaMeasureRenderedLines'), {
    root,
    blocks: [paragraph],
    mathNodes: [katex, inlineMathMl, inlineMjx, displayMath],
    textNodes: [proseText, katexText, mathMlText, inlineMjxText, numeratorText, denominatorText],
  })

  assert.deepEqual(JSON.parse(JSON.stringify(measured.blocks.map(block => block.lines))), [
    ['The estimate uses x +', 'wraps'],
  ])
})

test('delivery wrap measurement keeps inline fractions atomic and follows inline box fragments', () => {
  const proseText = layoutText('The estimate uses today', null, [layoutRect(12, 28)])
  const numeratorText = layoutText('a', null, [layoutRect(8, 16)])
  const denominatorText = layoutText('b', null, [layoutRect(24, 32)])
  const proseOwner = layoutElement('span')
  const numeratorOwner = layoutElement('mi')
  const denominatorOwner = layoutElement('mi')
  const fraction = layoutElement('mjx-container', {
    rect: layoutRect(8, 32, 40),
    clientRects: [layoutRect(8, 32, 40)],
    attributes: { display: 'false' },
    children: [numeratorOwner, denominatorOwner],
  })
  fraction.textNodes = [numeratorText, denominatorText]
  const atomicParagraph = layoutElement('p', { children: [proseOwner, fraction] })
  atomicParagraph.textContent = 'The estimate uses today a b'
  atomicParagraph.textNodes = [proseText, numeratorText, denominatorText]
  proseText.parentElement = proseOwner
  numeratorText.parentElement = numeratorOwner
  denominatorText.parentElement = denominatorOwner

  const wrapText = layoutText('long inline expression', null, [layoutRect(100, 116)])
  const wrapOwner = layoutElement('span')
  const fragmentedKatex = layoutElement('span', {
    classes: ['katex'],
    rect: layoutRect(100, 132),
    clientRects: [layoutRect(100, 116), layoutRect(116, 132)],
    children: [wrapOwner],
  })
  fragmentedKatex.textNodes = [wrapText]
  const wrapParagraph = layoutElement('p', { children: [fragmentedKatex] })
  wrapParagraph.textContent = 'long inline expression'
  wrapParagraph.textNodes = [wrapText]
  wrapText.parentElement = wrapOwner
  const root = layoutElement('section', {
    rect: { left: 0, right: 1000, top: 0, bottom: 500, width: 1000, height: 500 },
    children: [atomicParagraph, wrapParagraph],
  })
  const html = injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section></section></div></div></body></html>')
  const measured = measureLayout(injectedFunction(html, 'tldaMeasureRenderedLines'), {
    root,
    blocks: [atomicParagraph, wrapParagraph],
    mathNodes: [fraction, fragmentedKatex],
    textNodes: [proseText, numeratorText, denominatorText, wrapText],
  })

  assert.deepEqual(JSON.parse(JSON.stringify(measured.blocks.map(block => block.lines))), [
    ['The estimate uses today a b'],
    ['long inline expression', 'long inline expression'],
  ])
})

test('the deck layout request measures picture boxes and leaves default payloads unchanged', () => {
  const html = injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section></section></div></div></body></html>')
  const source = injectedFunction(html, 'tldaMeasureRenderedLines')
  const textNode = { textContent: 'Slide text', parentElement: { closest: () => null } }
  const block = {
    tagName: 'P',
    id: 'copy',
    textContent: textNode.textContent,
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ top: 40, bottom: 60, left: 0, right: 200, width: 200, height: 20 }),
  }
  const image = {
    tagName: 'IMG',
    id: 'deck-photo',
    parentElement: { closest: () => null },
    closest: () => null,
    getAttribute: name => name === 'alt' ? 'A deck photo' : null,
    getBoundingClientRect: () => ({ top: 10, bottom: 30, left: 0, right: 80, width: 80, height: 20 }),
  }
  const root = {
    tagName: 'SECTION',
    getBoundingClientRect: () => ({ left: 0, right: 1000, top: 0, bottom: 1000, width: 1000, height: 1000 }),
    querySelectorAll: selector => selector === 'img, svg, canvas'
      ? [image]
      : selector === 'img[data-src], video[data-src], source[data-src], iframe[data-src]'
        ? []
      : selector === '.fragment.visible'
        ? []
      : selector === mathTextSelector
        ? []
        : [block],
  }
  const run = includePictureLayout => vm.runInNewContext(`(${source})(null, ${includePictureLayout})`, {
    Reveal: { getCurrentSlide: () => root },
    window: { location: { href: 'https://example.test/deck' } },
    NodeFilter: { SHOW_TEXT: 4 },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    document: {
      title: 'Measured deck',
      body: { querySelectorAll: () => [] },
      querySelector: () => null,
      createTreeWalker: () => {
        let returned = false
        return { nextNode: () => returned ? null : (returned = true, textNode) }
      },
      createRange: () => ({
        setStart: () => {},
        setEnd: () => {},
        selectNodeContents: () => {},
        getClientRects: () => [{ top: 45, bottom: 55, height: 10, width: 20 }],
      }),
    },
    tldaVisualIdentity: () => 1,
    Array,
    Math,
  })

  const measured = run(true)
  assert.deepEqual(JSON.parse(JSON.stringify(measured.visibleTextRects)), [{ top: 45, bottom: 55 }])
  assert.equal('layoutRect' in measured.blocks[0], false)
  assert.deepEqual(JSON.parse(JSON.stringify(measured.pictures)), [{
    tag: 'img',
    id: 'deck-photo',
    alt: 'A deck photo',
    kind: 'picture',
    figureIndex: null,
    pictureIndex: 1,
    elementIdentity: 1,
    layoutRect: { x: 0, y: 10, left: 0, right: 80, top: 10, bottom: 30, width: 80, height: 20 },
  }])
  const defaultMeasurement = run(false)
  assert.equal('layoutRect' in defaultMeasurement.blocks[0], false)
  assert.equal('pictures' in defaultMeasurement, false)
  assert.equal('visibleTextRects' in defaultMeasurement, false)
  assert.deepEqual(Object.keys(defaultMeasurement), ['url', 'title', 'blocks'])
})

test('a picture above later text in one paragraph uses the text range, not the paragraph box', () => {
  const html = injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section></section></div></div></body></html>')
  const source = injectedFunction(html, 'tldaMeasureRenderedLines')
  const paragraph = layoutElement('P', {
    id: 'mixed-copy',
    rect: layoutRect(10, 90),
  })
  paragraph.textContent = 'later text'
  const photo = layoutElement('IMG', {
    id: 'photo-above-copy',
    rect: layoutRect(10, 60),
    attributes: { alt: 'A photo' },
  })
  const textNode = layoutText('later text', paragraph, [layoutRect(80, 90)])
  paragraph.children.push(photo)
  photo.parentElement = paragraph
  paragraph.textNodes = [textNode]
  const root = layoutElement('SECTION', { children: [paragraph] })
  const measured = measureLayout(source, {
    root,
    blocks: [paragraph],
    pictures: [photo],
    textNodes: [textNode],
  })

  assert.equal(measured.blocks.length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(measured.visibleTextRects)), [{ left: 0, right: 20, top: 80, bottom: 90 }])
  assert.deepEqual(JSON.parse(JSON.stringify(pictureOrderWarnings(measured.visibleTextRects, measured.pictures))), [])
})

test('picture lint measures visible text ranges across mixed containers, captions, tables, headings, math, and divs', () => {
  const html = injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section></section></div></div></body></html>')
  const source = injectedFunction(html, 'tldaMeasureRenderedLines')

  const caption = layoutElement('FIGCAPTION')
  const tableCell = layoutElement('TD')
  const tableRow = layoutElement('TR', { children: [tableCell] })
  const table = layoutElement('TABLE', { children: [tableRow] })
  const slideTitle = layoutElement('H2')
  const h5 = layoutElement('H5')
  const h6 = layoutElement('H6')
  const div = layoutElement('DIV')
  const chartSvg = layoutElement('SVG', { id: 'chart', rect: layoutRect(0, 5) })
  const mixedParagraph = layoutElement('P', { id: 'mixed-copy', children: [chartSvg] })
  mixedParagraph.textContent = 'text after inline chart'
  const mathSvg = layoutElement('SVG', { id: 'math-glyphs', rect: layoutRect(130, 145) })
  const math = layoutElement('MJX-CONTAINER', { rect: layoutRect(130, 145), children: [mathSvg] })
  const pictureBelowText = layoutElement('IMG', {
    id: 'photo',
    rect: layoutRect(150, 165),
    attributes: { alt: 'A photograph' },
  })
  const root = layoutElement('SECTION', {
    classes: ['slide', 'level2'],
    children: [slideTitle, caption, table, h5, h6, div, mixedParagraph, math, pictureBelowText],
  })
  const textNodes = [
    layoutText('Slide title', slideTitle, [layoutRect(5, 15)]),
    layoutText('Figure caption', caption, [layoutRect(10, 20)]),
    layoutText('table value', tableCell, [layoutRect(30, 40)]),
    layoutText('fifth level', h5, [layoutRect(50, 60)]),
    layoutText('sixth level', h6, [layoutRect(70, 80)]),
    layoutText('div copy', div, [layoutRect(90, 100)]),
    layoutText('copy beside svg', mixedParagraph, [layoutRect(110, 120)]),
    layoutText('chart lettering', chartSvg, [layoutRect(1, 4)]),
    layoutText('math lettering', mathSvg, [layoutRect(132, 140)]),
  ]
  const measured = measureLayout(source, {
    root,
    blocks: [mixedParagraph],
    pictures: [chartSvg, mathSvg, pictureBelowText],
    mathNodes: [math],
    textNodes,
  })

  assert.equal(measured.blocks.length, 0, 'the existing wrapped-line export still skips this SVG-containing block')
  assert.deepEqual(
    JSON.parse(JSON.stringify(measured.visibleTextRects.map(rect => rect.top).sort((a, b) => a - b))),
    [10, 30, 50, 70, 90, 110, 130],
  )
  assert.deepEqual(JSON.parse(JSON.stringify(measured.pictures.map(picture => picture.id))), ['chart', 'photo'], 'math SVG is not a separate picture')
  assert.deepEqual(JSON.parse(JSON.stringify(pictureOrderWarnings(measured.visibleTextRects, measured.pictures))), [
    'WARNING: Picture 2 is not above all text on this slide.',
  ])
})

test('picture order ignores the slide title but still rejects body text above a picture', () => {
  const html = injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section></section></div></div></body></html>')
  const source = injectedFunction(html, 'tldaMeasureRenderedLines')
  const title = layoutElement('H2')
  const picture = layoutElement('IMG', { rect: layoutRect(40, 70) })
  const body = layoutElement('P')
  const titleText = layoutText('Detecting Success', title, [layoutRect(5, 15)])
  const bodyText = layoutText('Visible body copy', body, [layoutRect(80, 95)])
  title.textNodes = [titleText]
  body.textNodes = [bodyText]
  const correctlyOrdered = layoutElement('SECTION', { classes: ['slide', 'level2'], children: [title, picture, body] })
  const good = measureLayout(source, {
    root: correctlyOrdered,
    blocks: [title, body],
    pictures: [picture],
    textNodes: [titleText, bodyText],
  })
  assert.deepEqual(JSON.parse(JSON.stringify(good.visibleTextRects)), [{ left: 0, right: 20, top: 80, bottom: 95 }])
  assert.deepEqual(JSON.parse(JSON.stringify(pictureOrderWarnings(good.visibleTextRects, good.pictures))), [])

  const leadingBody = layoutElement('H3')
  const leadingText = layoutText('Body subheading before the picture', leadingBody, [layoutRect(25, 35)])
  leadingBody.textNodes = [leadingText]
  const incorrectlyOrdered = layoutElement('SECTION', { classes: ['slide', 'level2'], children: [title, leadingBody, picture, body] })
  const bad = measureLayout(source, {
    root: incorrectlyOrdered,
    blocks: [title, leadingBody, body],
    pictures: [picture],
    textNodes: [titleText, leadingText, bodyText],
  })
  assert.deepEqual(
    JSON.parse(JSON.stringify(pictureOrderWarnings(bad.visibleTextRects, bad.pictures))),
    ['WARNING: Picture 1 is not above all text on this slide.'],
  )

  const overlappingBody = layoutElement('P')
  const overlappingText = layoutText('Body text overlapping the picture', overlappingBody, [layoutRect(60, 80)])
  overlappingBody.textNodes = [overlappingText]
  const overlapSlide = layoutElement('SECTION', { classes: ['slide', 'level2'], children: [title, picture, overlappingBody] })
  const overlap = measureLayout(source, {
    root: overlapSlide,
    blocks: [title, overlappingBody],
    pictures: [picture],
    textNodes: [titleText, overlappingText],
  })
  assert.deepEqual(
    JSON.parse(JSON.stringify(pictureOrderWarnings(overlap.visibleTextRects, overlap.pictures))),
    ['WARNING: Picture 1 is not above all text on this slide.'],
  )
})

test('a titleless Reveal slide keeps its first body heading in picture-order measurement', () => {
  const html = injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section></section></div></div></body></html>')
  const source = injectedFunction(html, 'tldaMeasureRenderedLines')
  const bodyHeading = layoutElement('H3')
  const picture = layoutElement('IMG', { rect: layoutRect(40, 70) })
  const headingText = layoutText('Body heading', bodyHeading, [layoutRect(10, 25)])
  bodyHeading.textNodes = [headingText]
  const root = layoutElement('SECTION', { classes: ['slide', 'level2'], children: [bodyHeading, picture] })
  const measured = measureLayout(source, { root, blocks: [bodyHeading], pictures: [picture], textNodes: [headingText] })

  assert.deepEqual(JSON.parse(JSON.stringify(measured.visibleTextRects)), [{ left: 0, right: 20, top: 10, bottom: 25 }])
  assert.deepEqual(JSON.parse(JSON.stringify(pictureOrderWarnings(measured.visibleTextRects, measured.pictures))), [
    'WARNING: Picture 1 is not above all text on this slide.',
  ])
})

test('standalone math in an identified Reveal title does not re-enter picture-order measurement', () => {
  const html = injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section></section></div></div></body></html>')
  const source = injectedFunction(html, 'tldaMeasureRenderedLines')
  const title = layoutElement('H2')
  const math = layoutElement('MJX-CONTAINER', { rect: layoutRect(5, 20) })
  const picture = layoutElement('IMG', { rect: layoutRect(40, 70) })
  title.children.push(math)
  math.parentElement = title
  const root = layoutElement('SECTION', { classes: ['slide', 'level2'], children: [title, picture] })
  const measured = measureLayout(source, { root, blocks: [title], pictures: [picture], mathNodes: [math] })

  assert.deepEqual(JSON.parse(JSON.stringify(measured.visibleTextRects)), [])
  assert.deepEqual(JSON.parse(JSON.stringify(pictureOrderWarnings(measured.visibleTextRects, measured.pictures))), [])
})

test('the title exception does not change headings in an ordinary main document', () => {
  const html = injectSlidesBridge('<html><head></head><body><main></main></body></html>')
  const source = injectedFunction(html, 'tldaMeasureRenderedLines')
  const heading = layoutElement('H2')
  const picture = layoutElement('IMG', { rect: layoutRect(40, 70) })
  const headingText = layoutText('Document heading', heading, [layoutRect(10, 25)])
  heading.textNodes = [headingText]
  const root = layoutElement('MAIN', { children: [heading, picture] })
  const measured = measureLayout(source, {
    root,
    revealSlide: null,
    blocks: [heading],
    pictures: [picture],
    textNodes: [headingText],
  })

  assert.deepEqual(JSON.parse(JSON.stringify(measured.visibleTextRects)), [{ left: 0, right: 20, top: 10, bottom: 25 }])
  assert.deepEqual(JSON.parse(JSON.stringify(pictureOrderWarnings(measured.visibleTextRects, measured.pictures))), [
    'WARNING: Picture 1 is not above all text on this slide.',
  ])
})

test('picture lint includes visibly rendered text with aria-hidden', () => {
  const html = injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section></section></div></div></body></html>')
  const source = injectedFunction(html, 'tldaMeasureRenderedLines')
  const text = layoutElement('P', {
    id: 'aria-hidden-copy',
    attributes: { 'aria-hidden': 'true' },
  })
  text.textContent = 'visibly rendered text'
  const photo = layoutElement('IMG', {
    id: 'photo-below-aria-hidden-text',
    rect: layoutRect(40, 70),
    attributes: { alt: 'A visible photo' },
  })
  const textNode = layoutText('visibly rendered text', text, [layoutRect(10, 20)])
  text.textNodes = [textNode]
  const root = layoutElement('SECTION', { children: [text, photo] })
  const measured = measureLayout(source, {
    root,
    blocks: [text],
    pictures: [photo],
    textNodes: [textNode],
  })

  assert.equal(measured.blocks.length, 0, 'the existing exported-block path still omits aria-hidden block text')
  assert.deepEqual(JSON.parse(JSON.stringify(measured.visibleTextRects)), [{ left: 0, right: 20, top: 10, bottom: 20 }])
  assert.deepEqual(JSON.parse(JSON.stringify(measured.pictures.map(picture => picture.id))), ['photo-below-aria-hidden-text'])
  assert.deepEqual(JSON.parse(JSON.stringify(pictureOrderWarnings(measured.visibleTextRects, measured.pictures))), [
    'WARNING: Picture 1 is not above all text on this slide.',
  ])
})

test('picture lint includes a visibly rendered picture with aria-hidden', () => {
  const html = injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section></section></div></div></body></html>')
  const source = injectedFunction(html, 'tldaMeasureRenderedLines')
  const paragraph = layoutElement('P', { id: 'visible-copy' })
  paragraph.textContent = 'visible copy'
  const photo = layoutElement('IMG', {
    id: 'aria-hidden-photo-below-copy',
    rect: layoutRect(40, 70),
    attributes: { alt: 'A visible photo', 'aria-hidden': 'true' },
  })
  const textNode = layoutText('visible copy', paragraph, [layoutRect(10, 20)])
  paragraph.textNodes = [textNode]
  const root = layoutElement('SECTION', { children: [paragraph, photo] })
  const measured = measureLayout(source, {
    root,
    blocks: [paragraph],
    pictures: [photo],
    textNodes: [textNode],
  })

  assert.deepEqual(JSON.parse(JSON.stringify(measured.visibleTextRects)), [{ left: 0, right: 20, top: 10, bottom: 20 }])
  assert.deepEqual(JSON.parse(JSON.stringify(measured.pictures.map(picture => picture.id))), ['aria-hidden-photo-below-copy'])
  assert.deepEqual(JSON.parse(JSON.stringify(pictureOrderWarnings(measured.visibleTextRects, measured.pictures))), [
    'WARNING: Picture 1 is not above all text on this slide.',
  ])
})

test('picture lint excludes text and pictures in an opacity-zero fragment state', () => {
  const html = injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section></section></div></div></body></html>')
  const source = injectedFunction(html, 'tldaMeasureRenderedLines')
  const visibleParagraph = layoutElement('P', { id: 'visible-copy' })
  visibleParagraph.textContent = 'visible copy'
  const hiddenText = layoutElement('SPAN', { rect: layoutRect(10, 20) })
  const hiddenPhoto = layoutElement('IMG', {
    id: 'hidden-photo',
    rect: layoutRect(100, 130),
    attributes: { alt: 'Another frame photo' },
  })
  const hiddenFragment = layoutElement('DIV', {
    classes: ['fragment'],
    style: { opacity: '0' },
    children: [hiddenText, hiddenPhoto],
  })
  const visiblePhoto = layoutElement('IMG', {
    id: 'visible-photo',
    rect: layoutRect(10, 30),
    attributes: { alt: 'Visible photo' },
  })
  const root = layoutElement('SECTION', { children: [visibleParagraph, hiddenFragment, visiblePhoto] })
  const visibleTextNode = layoutText('visible copy', visibleParagraph, [layoutRect(80, 90)])
  const hiddenTextNode = layoutText('later copy', hiddenText, [layoutRect(10, 20)])

  const measure = () => measureLayout(source, {
    root,
    blocks: [visibleParagraph],
    pictures: [visiblePhoto, hiddenPhoto],
    textNodes: [visibleTextNode, hiddenTextNode],
  })

  const firstFrame = measure()
  assert.deepEqual(JSON.parse(JSON.stringify(firstFrame.visibleTextRects)), [{ left: 0, right: 20, top: 80, bottom: 90 }])
  assert.deepEqual(JSON.parse(JSON.stringify(firstFrame.pictures.map(picture => picture.id))), ['visible-photo'])
  assert.deepEqual(JSON.parse(JSON.stringify(pictureOrderWarnings(firstFrame.visibleTextRects, firstFrame.pictures))), [])

  hiddenFragment.style.opacity = '1'
  const laterFrame = measure()
  assert.deepEqual(
    JSON.parse(JSON.stringify(laterFrame.visibleTextRects.map(rect => rect.top).sort((a, b) => a - b))),
    [10, 80],
  )
  assert.deepEqual(JSON.parse(JSON.stringify(laterFrame.pictures.map(picture => picture.id))), ['visible-photo', 'hidden-photo'])
  assert.equal(JSON.parse(JSON.stringify(pictureOrderWarnings(laterFrame.visibleTextRects, laterFrame.pictures))).length, 2)
})

test('the browser measurement keeps slide-level aria-hidden text but still skips node-level hidden text', () => {
  const html = injectBridge('<html><body><main><p>deck line</p></main></body></html>')
  const source = injectedFunction(html, 'tldaMeasureRenderedLines')
  const run = (hiddenAncestor) => {
    const root = { querySelectorAll: () => [block] }
    const textNode = { textContent: 'deck line', parentElement: { closest: () => hiddenAncestor(root) } }
    const block = {
      tagName: 'P',
      id: '',
      textContent: textNode.textContent,
      closest: () => null,
      querySelector: () => null,
    }
    return vm.runInNewContext(`(${source})()`, {
      window: { location: { href: 'https://example.test/deck' } },
      NodeFilter: { SHOW_TEXT: 4 },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
      document: {
        title: 'Deck scroll view',
        body: { querySelectorAll: () => [block] },
        querySelector: selector => selector === 'main' ? root : null,
        createTreeWalker: () => {
          let returned = false
          return { nextNode: () => returned ? null : (returned = true, textNode) }
        },
        createRange: () => ({
          setStart: () => {},
          setEnd: () => {},
          getClientRects: () => [{ top: 10, height: 10, width: 20 }],
        }),
      },
      Array,
      Math,
    })
  }
  // Slide-level aria-hidden IS the measured root (scroll-view non-present
  // slide): the single line survives.
  const slideKept = run(root => root)
  assert.equal(slideKept.blocks.length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(slideKept.blocks[0].lines)), ['deck line'])
  // Node-level aria-hidden strictly inside the root (MathJax-style rendering):
  // the block is discarded.
  const nodeSkipped = run(() => ({}))
  assert.equal(nodeSkipped.blocks.length, 0)
})

test('the browser measurement roots at the addressed slide when present is stale', () => {
  const html = injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section></section></div></div></body></html>')
  const source = injectedFunction(html, 'tldaMeasureRenderedLines')
  const textFor = (text, hiddenAncestor) => ({ textContent: text, parentElement: { closest: () => hiddenAncestor } })
  const blockFor = (tag, text) => ({
    tagName: tag,
    id: '',
    textContent: text,
    closest: () => null,
    querySelector: () => null,
  })
  const run = (reveal) => {
    const titleBlock = blockFor('H1', 'Random Variables and Moments')
    const liBlock = blockFor('LI', 'Observations as random variables with a long second line of prose here')
    const presentSection = { querySelectorAll: () => [titleBlock] }
    const addressedSection = { tagName: 'SECTION', querySelectorAll: selector =>
      selector === 'img[data-src], video[data-src], source[data-src], iframe[data-src]' ? [] : [liBlock] }
    const titleText = textFor(titleBlock.textContent, null)
    const liText = textFor(liBlock.textContent, addressedSection)
    return vm.runInNewContext(`(${source})()`, {
      ...(reveal === undefined ? {} : { Reveal: reveal(addressedSection) }),
      window: { location: { href: 'https://example.test/deck' } },
      NodeFilter: { SHOW_TEXT: 4 },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
      document: {
        title: 'Deck scroll view',
        body: { querySelectorAll: () => [] },
        querySelector: selector => selector === '.reveal .slides section.present' ? presentSection : null,
        createTreeWalker: (block) => {
          let returned = false
          const node = block === liBlock ? liText : titleText
          return { nextNode: () => returned ? null : (returned = true, node) }
        },
        createRange: () => ({
          setStart: () => {},
          setEnd: () => {},
          getClientRects: () => [{ top: 10, height: 10, width: 20 }],
        }),
      },
      Array,
      Math,
    })
  }
  // Addressed slide wins over stale present: the li is measured, the title is not.
  const addressed = run(section => ({ getCurrentSlide: () => section }))
  assert.equal(addressed.blocks.length, 1)
  assert.equal(JSON.parse(JSON.stringify(addressed.blocks[0])).tag, 'li')
  // No Reveal (chapter path): present keeps its old meaning.
  const fallback = run(undefined)
  assert.equal(fallback.blocks.length, 1)
  assert.equal(JSON.parse(JSON.stringify(fallback.blocks[0])).tag, 'h1')
  // Reveal present but failing (pre-init): same fallback, no throw.
  const failing = run(() => ({ getCurrentSlide: () => { throw new Error('not ready') } }))
  assert.equal(failing.blocks.length, 1)
  assert.equal(JSON.parse(JSON.stringify(failing.blocks[0])).tag, 'h1')
})

test('a rendered line reads in slide order when inline math is collected after the prose', () => {
  // KaTeX marks its visible rendering aria-hidden and keeps MathML for screen
  // readers, so an equation's text nodes are skipped by the text walk and the
  // container is only picked up by the trailing inline-math sweep. Here that
  // is modelled by a math container the walk never reaches: it carries no
  // registered text nodes, so its word is appended after both prose runs.
  const spanRect = (left, right) => ({ top: 10, bottom: 20, left, right, width: right - left, height: 10 })
  const leadText = layoutText('Does', null, [spanRect(0, 40)])
  const tailText = layoutText('treated men give us enough power?', null, [spanRect(120, 400)])
  const leadOwner = layoutElement('span', { rect: spanRect(0, 40) })
  const tailOwner = layoutElement('span', { rect: spanRect(120, 400) })
  const katexInner = layoutElement('span', { rect: spanRect(50, 110) })
  const katex = layoutElement('span', { classes: ['katex'], rect: spanRect(50, 110), children: [katexInner] })
  katex.textContent = 'n = 185'
  const mathText = layoutText('n = 185', null, [spanRect(50, 110)])
  mathText.parentElement = katexInner
  katex.textNodes = [mathText]
  const paragraph = layoutElement('p', { children: [leadOwner, katex, tailOwner] })
  paragraph.textContent = 'Does n = 185 treated men give us enough power?'
  paragraph.textNodes = [leadText, tailText]
  leadText.parentElement = leadOwner
  tailText.parentElement = tailOwner
  const root = layoutElement('section', {
    rect: { left: 0, right: 1000, top: 0, bottom: 500, width: 1000, height: 500 },
    children: [paragraph],
  })
  const html = injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section></section></div></div></body></html>')
  const measured = measureLayout(injectedFunction(html, 'tldaMeasureRenderedLines'), {
    root,
    blocks: [paragraph],
    mathNodes: [katex],
    textNodes: [leadText, tailText],
  })

  assert.deepEqual(JSON.parse(JSON.stringify(measured.blocks.map(block => block.lines))), [
    ['Does n = 185 treated men give us enough power?'],
  ])
})

test('an author\'s line break is reported as an authored boundary, and reflow within a segment is not', () => {
  // Quarto renders a trailing backslash as BR. The two runs land on their own
  // baselines exactly as a wrap would, so only document order distinguishes
  // them. The third run continues the second by reflow, in the same segment.
  const rect = (top, left, right) => ({ top, bottom: top + 10, left, right, width: right - left, height: 10 })
  const questionText = layoutText('Does it have enough power?', null, [rect(10, 0, 300)])
  const answerText = layoutText('No. Only 64% of intervals lie above orange', null, [rect(30, 0, 400)])
  const runOnText = layoutText('on this slide', null, [rect(50, 0, 120)])
  const questionOwner = layoutElement('span', { rect: rect(10, 0, 300) })
  const answerOwner = layoutElement('span', { rect: rect(30, 0, 400) })
  const runOnOwner = layoutElement('span', { rect: rect(50, 0, 120) })
  const lineBreak = layoutElement('br', { rect: rect(20, 300, 300) })
  const paragraph = layoutElement('p', { children: [questionOwner, lineBreak, answerOwner, runOnOwner] })
  paragraph.textContent = 'Does it have enough power? No. Only 64% of intervals lie above orange on this slide'
  paragraph.textNodes = [questionText, answerText, runOnText]
  paragraph.walkNodes = [questionText, lineBreak, answerText, runOnText]
  questionText.parentElement = questionOwner
  answerText.parentElement = answerOwner
  runOnText.parentElement = runOnOwner
  const root = layoutElement('section', {
    rect: { left: 0, right: 1000, top: 0, bottom: 500, width: 1000, height: 500 },
    children: [paragraph],
  })
  const html = injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section></section></div></div></body></html>')
  const measured = measureLayout(injectedFunction(html, 'tldaMeasureRenderedLines'), {
    root,
    blocks: [paragraph],
    textNodes: [questionText, answerText, runOnText],
  })

  const block = JSON.parse(JSON.stringify(measured.blocks[0]))
  assert.deepEqual(block.lines, [
    'Does it have enough power?',
    'No. Only 64% of intervals lie above orange',
    'on this slide',
  ])
  // Line 2 begins a new authored segment; line 3 continues line 2 by reflow.
  assert.deepEqual(block.reflowLines, [2])
})

test('a block with no authored break reports every later line as reflow', () => {
  const rect = (top, left, right) => ({ top, bottom: top + 10, left, right, width: right - left, height: 10 })
  const firstText = layoutText('The sampling distribution of the', null, [rect(10, 0, 300)])
  const secondText = layoutText('sample mean is approximately normal', null, [rect(30, 0, 320)])
  const firstOwner = layoutElement('span', { rect: rect(10, 0, 300) })
  const secondOwner = layoutElement('span', { rect: rect(30, 0, 320) })
  const paragraph = layoutElement('p', { children: [firstOwner, secondOwner] })
  paragraph.textContent = 'The sampling distribution of the sample mean is approximately normal'
  paragraph.textNodes = [firstText, secondText]
  paragraph.walkNodes = [firstText, secondText]
  firstText.parentElement = firstOwner
  secondText.parentElement = secondOwner
  const root = layoutElement('section', {
    rect: { left: 0, right: 1000, top: 0, bottom: 500, width: 1000, height: 500 },
    children: [paragraph],
  })
  const html = injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section></section></div></div></body></html>')
  const measured = measureLayout(injectedFunction(html, 'tldaMeasureRenderedLines'), {
    root,
    blocks: [paragraph],
    textNodes: [firstText, secondText],
  })

  assert.deepEqual(JSON.parse(JSON.stringify(measured.blocks[0].reflowLines)), [1])
})

test('a BR removed from layout opens no segment, so reflow around it is still a wrap', () => {
  // A BR under display:none breaks nothing. Counting it would open a segment
  // across text that in fact reflowed, and the boundary comparison would then
  // exempt a real wrap.
  const rect = (top, left, right) => ({ top, bottom: top + 10, left, right, width: right - left, height: 10 })
  const firstText = layoutText('The sampling distribution of the', null, [rect(10, 0, 300)])
  const secondText = layoutText('sample mean is approximately normal', null, [rect(30, 0, 320)])
  const firstOwner = layoutElement('span', { rect: rect(10, 0, 300) })
  const secondOwner = layoutElement('span', { rect: rect(30, 0, 320) })
  const removedBreak = layoutElement('br', { style: { display: 'none' }, rect: rect(20, 300, 300) })
  const paragraph = layoutElement('p', { children: [firstOwner, removedBreak, secondOwner] })
  paragraph.textContent = 'The sampling distribution of the sample mean is approximately normal'
  paragraph.textNodes = [firstText, secondText]
  paragraph.walkNodes = [firstText, removedBreak, secondText]
  firstText.parentElement = firstOwner
  secondText.parentElement = secondOwner
  const root = layoutElement('section', {
    rect: { left: 0, right: 1000, top: 0, bottom: 500, width: 1000, height: 500 },
    children: [paragraph],
  })
  const html = injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section></section></div></div></body></html>')
  const measured = measureLayout(injectedFunction(html, 'tldaMeasureRenderedLines'), {
    root,
    blocks: [paragraph],
    textNodes: [firstText, secondText],
  })

  assert.deepEqual(JSON.parse(JSON.stringify(measured.blocks[0].reflowLines)), [1])
})

test('a BR that is only invisible still breaks the line it sits on', () => {
  // visibility:hidden and a zero opacity stop an element being painted; they
  // do not remove its break from layout. Treating it as removed would call an
  // authored break a wrap.
  const rect = (top, left, right) => ({ top, bottom: top + 10, left, right, width: right - left, height: 10 })
  const questionText = layoutText('Does it have enough power?', null, [rect(10, 0, 300)])
  const answerText = layoutText('No.', null, [rect(30, 0, 60)])
  const questionOwner = layoutElement('span', { rect: rect(10, 0, 300) })
  const answerOwner = layoutElement('span', { rect: rect(30, 0, 60) })
  const unpaintedBreak = layoutElement('br', { style: { visibility: 'hidden', opacity: '0' }, rect: rect(20, 300, 300) })
  const paragraph = layoutElement('p', { children: [questionOwner, unpaintedBreak, answerOwner] })
  paragraph.textContent = 'Does it have enough power? No.'
  paragraph.textNodes = [questionText, answerText]
  paragraph.walkNodes = [questionText, unpaintedBreak, answerText]
  questionText.parentElement = questionOwner
  answerText.parentElement = answerOwner
  const root = layoutElement('section', {
    rect: { left: 0, right: 1000, top: 0, bottom: 500, width: 1000, height: 500 },
    children: [paragraph],
  })
  const html = injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section></section></div></div></body></html>')
  const measured = measureLayout(injectedFunction(html, 'tldaMeasureRenderedLines'), {
    root,
    blocks: [paragraph],
    textNodes: [questionText, answerText],
  })

  assert.deepEqual(JSON.parse(JSON.stringify(measured.blocks[0].reflowLines)), [])
})

test('a rendered line of only inline math keeps its place above the authored break', () => {
  // Reviewer probe (barriers-to-access-pm, chat#10147221): an equation alone on
  // the first line, an authored break, prose below. Every KaTeX container
  // arrives in the trailing sweep after all prose, and lines are emitted in
  // word-arrival order, so the math line is appended after the prose line it
  // sits above — inverting the two and reporting the authored break as a wrap.
  const rect = (top, left, right) => ({ top, bottom: top + 10, left, right, width: right - left, height: 10 })
  const mathText = layoutText('x = 1', null, [rect(10, 0, 60)])
  const proseText = layoutText('then the text', null, [rect(30, 0, 140)])
  const katexInner = layoutElement('span', { rect: rect(10, 0, 60) })
  const katex = layoutElement('span', { classes: ['katex'], rect: rect(10, 0, 60), children: [katexInner] })
  katex.textContent = 'x = 1'
  katex.textNodes = [mathText]
  mathText.parentElement = katexInner
  const proseOwner = layoutElement('span', { rect: rect(30, 0, 140) })
  proseText.parentElement = proseOwner
  const lineBreak = layoutElement('br', { rect: rect(20, 60, 60) })
  const paragraph = layoutElement('p', { children: [katex, lineBreak, proseOwner] })
  paragraph.textContent = 'x = 1 then the text'
  paragraph.textNodes = [proseText]
  paragraph.walkNodes = [katex, lineBreak, proseText]
  const root = layoutElement('section', {
    rect: { left: 0, right: 1000, top: 0, bottom: 500, width: 1000, height: 500 },
    children: [paragraph],
  })
  const html = injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section></section></div></div></body></html>')
  const measured = measureLayout(injectedFunction(html, 'tldaMeasureRenderedLines'), {
    root,
    blocks: [paragraph],
    mathNodes: [katex],
    textNodes: [proseText],
  })

  const block = JSON.parse(JSON.stringify(measured.blocks[0]))
  assert.deepEqual(block.lines, ['x = 1', 'then the text'])
  assert.deepEqual(block.reflowLines, [])
})

test('a BR removed from layout by an ancestor, not by its own style, opens no segment', () => {
  // The shipped cases set the style on the BR itself. breaksLayoutLine walks
  // ancestors, so a wrapper carrying the removal must behave the same way.
  const rect = (top, left, right) => ({ top, bottom: top + 10, left, right, width: right - left, height: 10 })
  const firstText = layoutText('The sampling distribution of the', null, [rect(10, 0, 300)])
  const secondText = layoutText('sample mean is approximately normal', null, [rect(30, 0, 320)])
  const firstOwner = layoutElement('span', { rect: rect(10, 0, 300) })
  const secondOwner = layoutElement('span', { rect: rect(30, 0, 320) })
  const removedBreak = layoutElement('br', { rect: rect(20, 300, 300) })
  const removedWrapper = layoutElement('span', { style: { display: 'none' }, rect: rect(20, 300, 300), children: [removedBreak] })
  removedBreak.parentElement = removedWrapper
  const paragraph = layoutElement('p', { children: [firstOwner, removedWrapper, secondOwner] })
  paragraph.textContent = 'The sampling distribution of the sample mean is approximately normal'
  paragraph.textNodes = [firstText, secondText]
  paragraph.walkNodes = [firstText, removedBreak, secondText]
  firstText.parentElement = firstOwner
  secondText.parentElement = secondOwner
  const root = layoutElement('section', {
    rect: { left: 0, right: 1000, top: 0, bottom: 500, width: 1000, height: 500 },
    children: [paragraph],
  })
  const html = injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section></section></div></div></body></html>')
  const measured = measureLayout(injectedFunction(html, 'tldaMeasureRenderedLines'), {
    root,
    blocks: [paragraph],
    textNodes: [firstText, secondText],
  })

  assert.deepEqual(JSON.parse(JSON.stringify(measured.blocks[0].reflowLines)), [1])
})

test('content-visibility hidden removes a break the same way display none does', () => {
  const rect = (top, left, right) => ({ top, bottom: top + 10, left, right, width: right - left, height: 10 })
  const firstText = layoutText('The sampling distribution of the', null, [rect(10, 0, 300)])
  const secondText = layoutText('sample mean is approximately normal', null, [rect(30, 0, 320)])
  const firstOwner = layoutElement('span', { rect: rect(10, 0, 300) })
  const secondOwner = layoutElement('span', { rect: rect(30, 0, 320) })
  const removedBreak = layoutElement('br', { style: { contentVisibility: 'hidden' }, rect: rect(20, 300, 300) })
  const paragraph = layoutElement('p', { children: [firstOwner, removedBreak, secondOwner] })
  paragraph.textContent = 'The sampling distribution of the sample mean is approximately normal'
  paragraph.textNodes = [firstText, secondText]
  paragraph.walkNodes = [firstText, removedBreak, secondText]
  firstText.parentElement = firstOwner
  secondText.parentElement = secondOwner
  const root = layoutElement('section', {
    rect: { left: 0, right: 1000, top: 0, bottom: 500, width: 1000, height: 500 },
    children: [paragraph],
  })
  const html = injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section></section></div></div></body></html>')
  const measured = measureLayout(injectedFunction(html, 'tldaMeasureRenderedLines'), {
    root,
    blocks: [paragraph],
    textNodes: [firstText, secondText],
  })

  assert.deepEqual(JSON.parse(JSON.stringify(measured.blocks[0].reflowLines)), [1])
})

test('standalone KaTeX display-math paragraphs stay in deck blocks with empty wrap lines', () => {
  const leadText = layoutText('Picture to come.', null, [layoutRect(10, 22, 140)])
  const eqPartOne = layoutText('shuffle randomization ~ coin flip randomization', null, [layoutRect(40, 56, 360)])
  const eqPartTwo = layoutText('= ordinary sampling with replacement', null, [layoutRect(58, 74, 320)])
  const assistiveEq = layoutText('duplicate katex mathml annotation', null, [layoutRect(40, 74, 360)])
  const tailText = layoutText('Stratified proportional random assignment follows.', null, [layoutRect(100, 112, 380)])

  const leadOwner = layoutElement('span')
  const katexHtmlOwner = layoutElement('span', { classes: ['katex-html'], attributes: { 'aria-hidden': 'true' } })
  const katexMathmlOwner = layoutElement('math')
  const katexMathmlHost = layoutElement('span', {
    classes: ['katex-mathml'],
    children: [katexMathmlOwner],
  })
  const katexInner = layoutElement('span', {
    classes: ['katex'],
    rect: layoutRect(40, 74, 680),
    children: [katexMathmlHost, katexHtmlOwner],
  })
  const katexDisplay = layoutElement('span', {
    classes: ['katex-display'],
    rect: layoutRect(40, 74, 680),
    children: [katexInner],
  })
  const mathDisplay = layoutElement('span', {
    classes: ['math', 'display'],
    rect: layoutRect(40, 74, 680),
    children: [katexDisplay],
  })
  const tailOwner = layoutElement('span')

  const leadParagraph = layoutElement('p', { children: [leadOwner] })
  leadParagraph.textContent = 'Picture to come.'
  leadParagraph.textNodes = [leadText]

  const equationParagraph = layoutElement('p', { children: [mathDisplay] })
  equationParagraph.textContent = 'shuffle randomization ~ coin flip randomization = ordinary sampling with replacement'
  equationParagraph.textNodes = [eqPartOne, eqPartTwo, assistiveEq]
  mathDisplay.textNodes = [eqPartOne, eqPartTwo, assistiveEq]
  katexDisplay.textNodes = [eqPartOne, eqPartTwo, assistiveEq]

  const tailParagraph = layoutElement('p', { children: [tailOwner] })
  tailParagraph.textContent = 'Stratified proportional random assignment follows.'
  tailParagraph.textNodes = [tailText]

  leadText.parentElement = leadOwner
  eqPartOne.parentElement = katexHtmlOwner
  eqPartTwo.parentElement = katexHtmlOwner
  assistiveEq.parentElement = katexMathmlOwner
  tailText.parentElement = tailOwner

  const root = layoutElement('section', {
    rect: { left: 0, right: 1000, top: 0, bottom: 500, width: 1000, height: 500 },
    children: [leadParagraph, equationParagraph, tailParagraph],
  })
  const html = injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section></section></div></div></body></html>')
  const measured = measureLayout(injectedFunction(html, 'tldaMeasureRenderedLines'), {
    root,
    blocks: [leadParagraph, equationParagraph, tailParagraph],
    mathNodes: [mathDisplay, katexDisplay, katexInner, katexMathmlOwner],
    textNodes: [leadText, eqPartOne, eqPartTwo, assistiveEq, tailText],
  })

  assert.deepEqual(JSON.parse(JSON.stringify(measured.blocks)), [
    {
      tag: 'p',
      id: null,
      text: 'Picture to come.',
      lines: ['Picture to come.'],
      reflowLines: [],
    },
    {
      tag: 'p',
      id: null,
      text: 'shuffle randomization ~ coin flip randomization = ordinary sampling with replacement',
      lines: [],
      reflowLines: [],
    },
    {
      tag: 'p',
      id: null,
      text: 'Stratified proportional random assignment follows.',
      lines: ['Stratified proportional random assignment follows.'],
      reflowLines: [],
    },
  ])
})

test('tldaSerializeFigures includes visible slide img figures and skips math and hidden SVGs', async () => {
  const html = injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section></section></div></div></body></html>')
  const source = injectedFunction(html, 'tldaSerializeFigures')
  const rPlotImg = layoutElement('img', {
    rect: { left: 20, right: 620, top: 40, bottom: 240, width: 600, height: 200 },
    attributes: { src: 'conditioning-nov12_files/figure-revealjs/unnamed-chunk-9-1.svg' },
  })
  const hiddenImg = layoutElement('img', {
    style: { opacity: '0' },
    rect: { left: 20, right: 620, top: 40, bottom: 240, width: 600, height: 200 },
    attributes: { src: 'hidden.svg' },
  })
  const mathSvg = layoutElement('svg', {
    rect: { left: 20, right: 120, top: 260, bottom: 290, width: 100, height: 30 },
  })
  const mathContainer = layoutElement('mjx-container', {
    children: [mathSvg],
  })
  const slide = layoutElement('section', {
    children: [rPlotImg, hiddenImg, mathContainer],
  })
  slide.querySelectorAll = selector => selector === 'img, svg, canvas' ? [rPlotImg, hiddenImg, mathSvg] : []
  const figures = await vm.runInNewContext(`(${source})()`, {
    Reveal: { getCurrentSlide: () => slide },
    getComputedStyle: element => element.style,
    document: {
      documentElement: slide,
      querySelector: () => slide,
      createElement: () => ({
        getContext: () => ({
          drawImage: () => {},
        }),
        toDataURL: () => 'data:image/png;base64,iVBORw0KGgo=',
      }),
    },
    Promise,
    Math,
  })
  assert.deepEqual(JSON.parse(JSON.stringify(figures)), [
    {
      kind: 'img',
      png: 'data:image/png;base64,iVBORw0KGgo=',
      width: 600,
      height: 200,
      note: null,
    },
  ])
})
