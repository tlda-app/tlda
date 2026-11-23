import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'
import { PREVIEW_EYE_BRIDGE } from './html-injector.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const INJECTOR = join(here, 'html-injector.mjs')
const NAVIGATOR = join(here, '..', '..', 'src', 'SlidesNavigator.tsx')

/**
 * Decks take the chapter background treatment: containers transparent, canvas
 * shows through, one path for book and solo. Three regressions this pins:
 *
 *   1. The quarto/his-source white on .reveal coming back (the styleRules must
 *      transparent-ize .reveal with !important, since both whites lose to it).
 *   2. The solo canvas re-whitening when nothing reports a color (all three
 *      #fff defaults — read fallback, report fallback, paint fallback — must
 *      be transparent so an uncolored deck shows the canvas like a chapter).
 *   3. The theme var (--r-background-color) leaking into the report: it names
 *      what the deck would paint opaque, not what shows once transparent, and
 *      reporting it re-colors solo away from book.
 *
 * Per-slide authored backgrounds on section are deliberately NOT transparent:
 * the containers go clear, slide content keeps what its author set.
 */
function extractBridge() {
  const src = readFileSync(INJECTOR, 'utf8')
  const m = /const SLIDES_BRIDGE_SCRIPT = `/.exec(src)
  assert.ok(m, 'SLIDES_BRIDGE_SCRIPT is gone from html-injector.mjs')
  const open = src.indexOf('`', m.index)
  const end = src.indexOf('\n`\n', open)
  assert.notEqual(end, -1, 'could not find the end of SLIDES_BRIDGE_SCRIPT')
  const text = new vm.Script('`' + src.slice(open + 1, end) + '`').runInNewContext({
    RENDERED_LINE_MEASUREMENT_BRIDGE: '', PREVIEW_EYE_BRIDGE,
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

function runReadSlideBackground(backgrounds) {
  const bridge = extractBridge()
  const fn = extractFunction(bridge, 'readSlideBackground')
  const isVisibleSrc = extractFunction(bridge, 'isVisibleColor')
  const els = {
    '.reveal': backgrounds.reveal ?? null,
    '.reveal .slides': backgrounds.slides ?? null,
  }
  const sandbox = {
    document: {
      querySelector: (sel) => (els[sel] === null || els[sel] === undefined ? null : { _bg: els[sel] }),
      body: { _bg: backgrounds.body ?? null },
      documentElement: { _bg: backgrounds.html ?? null },
    },
    getComputedStyle: (el) => ({
      backgroundColor: el._bg === null || el._bg === undefined ? 'rgba(0, 0, 0, 0)' : el._bg,
      getPropertyValue: () => backgrounds.var ?? '',
    }),
  }
  vm.createContext(sandbox)
  vm.runInContext(isVisibleSrc + '\n' + fn + '\nthis.__result = readSlideBackground();', sandbox)
  return sandbox.__result
}

test('deck containers go transparent (quarto white and his forced white both lose)', () => {
  const bridge = extractBridge()
  assert.ok(
    bridge.includes('.reveal { background: transparent !important; }'),
    'missing transparent .reveal rule',
  )
  assert.ok(
    bridge.includes('background: transparent !important; }') &&
      bridge.includes('html, body { overflow: visible'),
    'missing transparent html/body rule',
  )
})

test('the slide frame is parent-drawn, not a bridge outline', () => {
  // The iframe viewport is exactly strip-sized, so a .scroll-page outline
  // falls outside the viewport and clips on every outer edge (measured:
  // vertical lines only). Frames are canvas overlay divs in HtmlPageShape;
  // the bridge paints none — outline or border, both would clip alike.
  const bridge = extractBridge()
  assert.ok(!bridge.includes('.scroll-page { outline:'), 'bridge must not paint slide frames')
  assert.ok(!bridge.includes('.scroll-page { border'), 'bridge must not paint slide frames')
})

test('per-slide authored backgrounds are left alone (no section rule)', () => {
  const bridge = extractBridge()
  assert.ok(!bridge.includes('section { background:'), 'must not transparent-ize section')
  assert.ok(!bridge.includes('section{background:'), 'must not transparent-ize section')
})

test('uncolored deck reports transparent, never #fff', () => {
  assert.equal(runReadSlideBackground({}), 'transparent')
  assert.equal(
    runReadSlideBackground({ reveal: 'rgba(0, 0, 0, 0)', var: 'rgb(237, 242, 245)' }),
    'transparent',
  )
})

test('theme var alone does not leak into the report', () => {
  // His deck: quarto sets --r-background-color while everything effective is
  // transparent. Reporting the var re-grays solo away from book white.
  assert.equal(runReadSlideBackground({ var: 'rgb(237, 242, 245)' }), 'transparent')
})

test('a visible container color still reports', () => {
  assert.equal(runReadSlideBackground({ reveal: 'rgb(10, 20, 30)' }), 'rgb(10, 20, 30)')
})

test('background is read after the transparent rules apply, not before', () => {
  // The +50ms report posts whatever the single init-time read cached. Reading
  // before the style element appends sees quarto's own body background and
  // that stale color sticks forever (measured live: solo gray vs book white).
  const bridge = extractBridge()
  const appendAt = bridge.indexOf('document.head.appendChild(style);')
  assert.notEqual(appendAt, -1, 'style append is gone from the bridge')
  const readAt = bridge.indexOf('slideBackground = slideBackground || readSlideBackground();')
  assert.notEqual(readAt, -1, 'background read is gone from the bridge')
  assert.ok(readAt > appendAt, 'background read must come after the style append')
  assert.equal(
    bridge.indexOf('slideBackground = slideBackground || readSlideBackground();'),
    bridge.lastIndexOf('slideBackground = slideBackground || readSlideBackground();'),
    'exactly one init-time read (no pre-rule second read)',
  )
})

test('report and paint fallbacks are transparent, not #fff', () => {
  const bridge = extractBridge()
  assert.ok(
    bridge.includes("color: slideBackground || 'transparent'"),
    'report fallback must be transparent',
  )
  const nav = readFileSync(NAVIGATOR, 'utf8')
  assert.ok(
    nav.includes('background: var(--tlda-slide-background, transparent) !important;'),
    'solo canvas paint fallback must be transparent',
  )
})
