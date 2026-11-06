import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const INJECTOR = join(here, 'html-injector.mjs')

/**
 * Fitting deck slides keep paged reveal's vertical placement; grown,
 * uncentred, and stack slides pin at the top. These tests EXECUTE the
 * shipped applyDeckLayout against stub pages -- source-string checks
 * cannot expose layout-behavior regressions, so there are none here.
 *
 * Two regressions this pins:
 *
 *   1. The unconditional top pin coming back: pinning every section dragged
 *      sparse title/section slides to the top-left corner (measured: "Review"
 *      at y~25 in the app against y~455 static). Fitting centred slides must
 *      take reveal's own (H-contentH)/2 offset.
 *   2. The severed-equation repair going missing: a grown slide whose section
 *      is reveal-centred overshoots its box by (H-1000)/2 and the strip-sized
 *      iframe viewport cuts it there. Grown slides must keep pinning at 0.
 *
 * The grown mark is the parent's own rect taller than authored -- the same
 * numbers deckLayout grew by, not a re-measure -- and the centring condition
 * is reveal's own: config.center, or the slide's .center class.
 */
function extractBridge() {
  const src = readFileSync(INJECTOR, 'utf8')
  const m = /const SLIDES_BRIDGE_SCRIPT = `/.exec(src)
  assert.ok(m, 'SLIDES_BRIDGE_SCRIPT is gone from html-injector.mjs')
  const open = src.indexOf('`', m.index)
  const end = src.indexOf('\n`\n', open)
  assert.notEqual(end, -1, 'could not find the end of SLIDES_BRIDGE_SCRIPT')
  const text = new vm.Script('`' + src.slice(open + 1, end) + '`').runInNewContext({
    RENDERED_LINE_MEASUREMENT_BRIDGE: '',
  })
  return text.replace(/^\s*<script>/, '').replace(/<\/script>\s*$/, '')
}

function extractFunction(src, name) {
  const start = src.indexOf('function ' + name + '(')
  assert.notEqual(start, -1, name + ' is gone from the bridge script')
  const brace = src.indexOf('{', start)
  let depth = 0
  for (let i = brace; i < src.length; i++) {
    if (src[i] === '{') depth++
    if (src[i] === '}') {
      depth--
      if (depth === 0) return src.slice(start, i + 1)
    }
  }
  assert.fail('unbalanced braces in ' + name)
}

function stubStyle(preset = {}, presetPri = {}) {
  const props = { ...preset }
  const pris = { ...presetPri }
  return {
    _props: props,
    setProperty: (k, v, p) => {
      props[k] = String(v)
      if (p) pris[k] = p
      else delete pris[k]
    },
    getPropertyValue: (k) => (k in props ? props[k] : ''),
    getPropertyPriority: (k) => pris[k] || '',
    removeProperty: (k) => {
      delete props[k]
      delete pris[k]
    },
  }
}

function stubSection({ scrollHeight = 100, classes = [], heightPreset, heightPriority } = {}) {
  const style = stubStyle(
    heightPreset !== undefined ? { height: heightPreset } : {},
    heightPriority ? { height: heightPriority } : {},
  )
  const set = new Set(classes)
  return {
    scrollHeight,
    style,
    classList: { contains: (c) => set.has(c) },
  }
}

function stubPage(section) {
  return {
    querySelector: (sel) => (sel === 'section' ? section : null),
    style: stubStyle(),
  }
}

/**
 * Run the shipped applyDeckLayout once against stub pages. `slides` pairs a
 * section stub with its parent rect; `config` is what Reveal.getConfig()
 * answers. Returns the pages (read .style._props) and the stylesheet text
 * the bridge emitted -- what the browser would actually receive.
 */
function runApplyDeckLayout(slides, config = {}, restoreStretchFigures = () => {}) {
  const bridge = extractBridge()
  const src =
    extractFunction(bridge, 'deckSectionOf') + '\n' + extractFunction(bridge, 'applyDeckLayout')
  const pages = slides.map((s) => stubPage(s.section))
  const styleEl = { textContent: '' }
  const sandbox = {
    pendingDeckLayout: null,
    deckLayoutRetry: null,
    deckLayoutStyle: null,
    setTimeout,
    clearTimeout,
    restoreStretchFigures,
    Reveal: {
      isScrollView: () => true,
      getConfig: () => config,
    },
    document: {
      querySelector: (sel) => (sel === '.scroll-page' ? pages[0] || null : null),
      querySelectorAll: (sel) => (sel === '.scroll-page' ? pages : []),
      createElement: () => styleEl,
      head: { appendChild: () => {} },
    },
    __layout: {
      rects: slides.map((s, i) => ({ index: i, indexh: i, indexv: 0, x: i * 1900, y: 0, width: 1290, height: s.rectHeight })),
    },
    __pages: pages,
    __styleEl: styleEl,
  }
  vm.createContext(sandbox)
  vm.runInContext(src + '\napplyDeckLayout(__layout);', sandbox)
  return { pages, css: styleEl.textContent }
}

function sectionTop(page) {
  return page.style._props['--tlda-section-top']
}

test('fitting centred slide takes reveal offset (H-contentH)/2', () => {
  const { pages } = runApplyDeckLayout(
    [{ section: stubSection({ scrollHeight: 110 }), rectHeight: 1000 }],
    { height: 1000 },
  )
  assert.equal(sectionTop(pages[0]), '445px')
  // The rect still applies: positioning is the offset, not instead of it.
  assert.equal(pages[0].style._props.width, '1290px')
  assert.equal(pages[0].style._props.height, '1000px')
})

test('placement restores authored stretch size before measuring the centred section', () => {
  const section = stubSection({ scrollHeight: 0 })
  let restores = 0
  const { pages } = runApplyDeckLayout(
    [{ section, rectHeight: 1000 }],
    { height: 1000 },
    () => { restores++; section.scrollHeight = 110 },
  )
  assert.equal(restores, 1)
  assert.equal(sectionTop(pages[0]), '445px')
})

test('grown slide pins at 0 (severed-equation repair intact)', () => {
  const { pages } = runApplyDeckLayout(
    [{ section: stubSection({ scrollHeight: 1500 }), rectHeight: 1500 }],
    { height: 1000 },
  )
  assert.equal(sectionTop(pages[0]), '0px')
})

test('center:false deck pins fitting slides (authored setting honored)', () => {
  const { pages } = runApplyDeckLayout(
    [{ section: stubSection({ scrollHeight: 110 }), rectHeight: 1000 }],
    { height: 1000, center: false },
  )
  assert.equal(sectionTop(pages[0]), '0px')
})

test('.center class centres despite center:false (reveal condition mirrored)', () => {
  const { pages } = runApplyDeckLayout(
    [{ section: stubSection({ scrollHeight: 110, classes: ['center'] }), rectHeight: 1000 }],
    { height: 1000, center: false },
  )
  assert.equal(sectionTop(pages[0]), '445px')
})

test('stack sections pin (reveal stack exception mirrored)', () => {
  const { pages } = runApplyDeckLayout(
    [{ section: stubSection({ scrollHeight: 110, classes: ['stack'] }), rectHeight: 1000 }],
    { height: 1000 },
  )
  assert.equal(sectionTop(pages[0]), '0px')
})

test('overflowing content in a fitting rect clamps to 0, never negative', () => {
  // Stale rect or unmeasured growth: the offset must degrade to the pin,
  // not lift the slide above its frame.
  const { pages } = runApplyDeckLayout(
    [{ section: stubSection({ scrollHeight: 1400 }), rectHeight: 1000 }],
    { height: 1000 },
  )
  assert.equal(sectionTop(pages[0]), '0px')
})

test('the measure dance restores the previous inline height exactly', () => {
  const section = stubSection({ scrollHeight: 110, heightPreset: '500px' })
  runApplyDeckLayout([{ section, rectHeight: 1000 }], { height: 1000 })
  assert.equal(section.style.getPropertyValue('height'), '500px')
  assert.equal(section.style.getPropertyPriority('height'), '')
  const important = stubSection({ scrollHeight: 110, heightPreset: '500px', heightPriority: 'important' })
  runApplyDeckLayout([{ section: important, rectHeight: 1000 }], { height: 1000 })
  assert.equal(important.style.getPropertyValue('height'), '500px')
  assert.equal(important.style.getPropertyPriority('height'), 'important')
  const bare = stubSection({ scrollHeight: 110 })
  runApplyDeckLayout([{ section: bare, rectHeight: 1000 }], { height: 1000 })
  assert.equal(bare.style.getPropertyValue('height'), '')
})

test('emitted stylesheet positions via the var, restyles nothing', () => {
  // What the browser receives: the section top reads the per-page custom
  // property with a 0 default (the pin), and no rule touches display --
  // slide contents keep their authored layout semantics.
  const { css } = runApplyDeckLayout(
    [{ section: stubSection({ scrollHeight: 110 }), rectHeight: 1000 }],
    { height: 1000 },
  )
  assert.ok(
    css.includes('section{top:var(--tlda-section-top,0px)!important;left:0!important;transform:none!important}'),
    'missing var-driven neutralize rule in emitted CSS',
  )
  // The strip rules legitimately set display on containers; no rule may
  // restyle the slide section itself -- its layout semantics stay authored.
  assert.ok(
    !/section\{[^}]*display\s*:/.test(css),
    'emitted CSS must not restyle section display, got: ' + css,
  )
})

test('deck wrappers and iframe host never clip overflowing slide content, and r-stack fragments pin to top', () => {
  const { css } = runApplyDeckLayout(
    [{ section: stubSection({ scrollHeight: 110 }), rectHeight: 1000 }],
    { height: 1000 },
  )
  assert.match(css, /\.scroll-page\{[^}]*overflow:visible!important[^}]*max-height:none!important/)
  assert.match(css, /\.scroll-page-sticky\{[^}]*overflow:visible!important[^}]*max-height:none!important/)
  assert.match(css, /\.scroll-page-content\{[^}]*overflow:visible!important[^}]*max-height:none!important/)
  assert.match(css, /\.slides section,\.reveal-viewport\.reveal-scroll \.slides section\.scrollable\{overflow:visible!important;max-height:none!important\}/)
  assert.match(css, /\.reveal \.r-stack>\*\{margin-top:0!important\}/)

  const shapeSrc = readFileSync(join(here, '../../src/shapes/HtmlPageShape.tsx'), 'utf8')
  assert.match(shapeSrc, /width:\s*isDeckShape\s*\?\s*shape\.props\.w\s*\+\s*4000\s*:\s*'100%'/)
  assert.match(shapeSrc, /height:\s*isDeckShape\s*\?\s*shape\.props\.h\s*\+\s*4000\s*:\s*'100%'/)
})
