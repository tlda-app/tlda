import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const INJECTOR = join(here, 'html-injector.mjs')

/**
 * Fitting deck slides keep paged reveal's vertical centring; grown slides
 * keep the top pin that stops the clipping. Two regressions this pins:
 *
 *   1. The unconditional top pin coming back: pinning every section dragged
 *      sparse title/section slides to the top-left corner (measured: "Review"
 *      at y≈25 in the app against y≈455 static). The pin must reach grown
 *      pages only, and fitting pages must centre like paged reveal.
 *   2. The severed-equation repair going missing: a grown slide whose section
 *      is reveal-centred overshoots its box by (H-1000)/2 and the strip-sized
 *      iframe viewport cuts it there. The grown mark must keep pinning those.
 *
 * The grown mark is the parent's own rect taller than authored -- the same
 * numbers deckLayout grew by, not a re-measure -- so it cannot disagree.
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

const NEUTRALIZE =
  '.reveal-viewport.reveal-scroll .scroll-page-content>section{top:0!important;left:0!important;transform:none!important}'
const CENTER_FITTING =
  '.reveal-viewport.reveal-scroll .scroll-page:not(.tlda-grown) .scroll-page-content>section' +
  '{display:flex!important;flex-direction:column!important;justify-content:center!important}'

test('reveal scroll positioning is neutralized for every page', () => {
  const bridge = extractBridge()
  assert.ok(
    bridge.includes(NEUTRALIZE),
    'missing blanket top/left/transform neutralize rule',
  )
})

test('fitting pages centre their content like paged reveal', () => {
  const bridge = extractBridge()
  assert.ok(
    bridge.includes(CENTER_FITTING),
    'missing fitting-page flex-centre rule (or it lost its :not(.tlda-grown) scope)',
  )
})

test('no unconditional section centring or pinning beyond the two rules', () => {
  // The centre rule must be scoped to fitting pages and the pin to grown
  // ones; a bare section rule doing either job for all pages is one of the
  // two regressions back.
  const bridge = extractBridge()
  const idx = bridge.indexOf('justify-content:center!important}')
  assert.notEqual(idx, -1, 'flex-centre rule is gone from the bridge')
  const ruleStart = bridge.lastIndexOf("'", idx)
  const rule = bridge.slice(ruleStart + 1, idx + 'justify-content:center!important}'.length)
  assert.ok(
    rule.includes(':not(.tlda-grown)'),
    'flex-centre rule must be scoped to fitting pages, got: ' + rule,
  )
})

test('each page is marked grown from the parent rect, both ways', () => {
  const bridge = extractBridge()
  const fn = extractFunction(bridge, 'applyDeckLayout')
  assert.ok(
    fn.includes("classList.toggle('tlda-grown', rect.height > authoredHeight)"),
    'applyDeckLayout must toggle tlda-grown from rect.height vs authored',
  )
  assert.ok(
    fn.includes('authoredHeight'),
    'applyDeckLayout must read the authored height for the comparison',
  )
})

test('the authored height is reveal config, the same call the extent reported', () => {
  // reportDeckExtent posts config.height; comparing the rect against anything
  // else would be a second opinion that can disagree across rebuilds.
  const bridge = extractBridge()
  const fn = extractFunction(bridge, 'applyDeckLayout')
  assert.ok(
    fn.includes('Reveal.getConfig().height'),
    'grown comparison must use Reveal.getConfig().height',
  )
})
