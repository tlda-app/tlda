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

function layoutElement(tagName, { id = '', classes = [], style = {}, rect = layoutRect(0, 10), attributes = {}, children = [] } = {}) {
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
    getAttribute(name) { return this.attributes[name] ?? null },
    getBoundingClientRect() { return this.rect },
    matches(selector) {
      return selector.split(',').some(part => {
        const term = part.trim()
        if (term === '[aria-hidden="true"]') return this.getAttribute('aria-hidden') === 'true'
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
    querySelectorAll() { return [] },
  }
  for (const child of children) child.parentElement = element
  return element
}

function layoutText(textContent, parentElement, rects) {
  return { nodeType: 3, textContent, parentElement, rects }
}

function measureLayout(source, { root, blocks = [], pictures = [], mathNodes = [], textNodes = [] }) {
  const nodesByContainer = new Map([[root, textNodes]])
  for (const block of blocks) nodesByContainer.set(block, block.textNodes ?? [])
  root.querySelectorAll = selector => {
    if (selector === deckCandidates) return blocks
    if (selector === 'img, svg, canvas') return pictures
    if (selector === mathTextSelector) return mathNodes
    return []
  }
  return vm.runInNewContext(`(${source})(null, true)`, {
    Reveal: { getCurrentSlide: () => root },
    window: { location: { href: 'https://example.test/deck' } },
    NodeFilter: { SHOW_TEXT: 4 },
    getComputedStyle: element => element.style,
    document: {
      title: 'Measured deck',
      documentElement: root,
      body: { querySelectorAll: () => [] },
      querySelector: () => null,
      createTreeWalker: container => {
        const nodes = nodesByContainer.get(container) ?? []
        let index = 0
        return { nextNode: () => nodes[index++] ?? null }
      },
      createRange: () => {
        let node = null
        return {
          setStart: next => { node = next },
          setEnd: () => {},
          getClientRects: () => node?.rects ?? [],
        }
      },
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

  assert.deepEqual(JSON.parse(JSON.stringify(result.blocks)), [{
    tag: 'p',
    id: 'sentence',
    text: 'one two three',
    lines: ['one two', 'three'],
  }])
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
    querySelectorAll: selector => selector === 'img, svg, canvas'
      ? [image]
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
        getClientRects: () => [{ top: 45, bottom: 55, height: 10, width: 20 }],
      }),
    },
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
    layoutRect: { top: 10, bottom: 30 },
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
  assert.deepEqual(JSON.parse(JSON.stringify(measured.visibleTextRects)), [{ top: 80, bottom: 90 }])
  assert.deepEqual(JSON.parse(JSON.stringify(pictureOrderWarnings(measured.visibleTextRects, measured.pictures))), [])
})

test('picture lint measures visible text ranges across mixed containers, captions, tables, headings, math, and divs', () => {
  const html = injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section></section></div></div></body></html>')
  const source = injectedFunction(html, 'tldaMeasureRenderedLines')

  const caption = layoutElement('FIGCAPTION')
  const tableCell = layoutElement('TD')
  const tableRow = layoutElement('TR', { children: [tableCell] })
  const table = layoutElement('TABLE', { children: [tableRow] })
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
    children: [caption, table, h5, h6, div, mixedParagraph, math, pictureBelowText],
  })
  const textNodes = [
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
  assert.deepEqual(JSON.parse(JSON.stringify(measured.visibleTextRects)), [{ top: 10, bottom: 20 }])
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

  assert.deepEqual(JSON.parse(JSON.stringify(measured.visibleTextRects)), [{ top: 10, bottom: 20 }])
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
  assert.deepEqual(JSON.parse(JSON.stringify(firstFrame.visibleTextRects)), [{ top: 80, bottom: 90 }])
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
    const addressedSection = { tagName: 'SECTION', querySelectorAll: () => [liBlock] }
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
