import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

import { injectBridge } from './html-injector.mjs'

const here = dirname(fileURLToPath(import.meta.url))

// Figure records are addressed by doc-order index, which a rebuild can
// reassign — so each tlda-figures report carries a membership fingerprint
// and the parent retires every record when it changes. Measured on the RV
// chapter: records for figures absent from the current document (one with
// no pane to hide it) painting over the active tab panel indefinitely,
// because skipped inactive-pane indices are never re-reported.

function reportFiguresBody(html) {
  const defn = html.indexOf('function reportFigures()')
  assert.notEqual(defn, -1)
  const end = html.indexOf('function reportMermaidDiagrams()', defn)
  return html.slice(defn, end)
}

test('tlda-figures posts a membership key with the report', () => {
  const html = injectBridge('<html><body><main></main></body></html>')
  const body = reportFiguresBody(html)
  assert.ok(body.includes('var keyParts = []'), 'key accumulator exists')
  assert.ok(
    body.includes("figuresKey: JSON.stringify(keyParts)"),
    'post carries the serialized key',
  )
})

test('every index-taking candidate contributes to the key, including skipped panes', () => {
  // The push must sit beside the figIndex assignment — before the
  // inactive-pane and height skips — so skipped figures still pin the key
  // and a version that moves them invalidates.
  const html = injectBridge('<html><body><main></main></body></html>')
  const body = reportFiguresBody(html)
  const oldStyle = body.indexOf("keyParts.push('u' + img.src)")
  assert.notEqual(oldStyle, -1)
  const oldIdx = body.indexOf('var figIndex = globalIdx++')
  const oldSkip = body.indexOf("if (tabPane && !tabPane.classList.contains('active')) return;")
  assert.ok(oldIdx < oldStyle && oldStyle < oldSkip, 'old-style push between index and skips')
  const inline = body.indexOf("keyParts.push('i' +")
  assert.notEqual(inline, -1)
  const inlineIdx = body.indexOf('var figIndex = globalIdx++', oldSkip)
  const inlineSkip = body.indexOf("if (tabPane && !tabPane.classList.contains('active')) return;", inlineIdx)
  assert.ok(inlineIdx < inline && inline < inlineSkip, 'inline push between index and skips')
})

test('uncounted figures do not contribute to the key', () => {
  // Figures without an SVG img and image-toggle figures never take an
  // index, so they must not pin the key either — both early returns sit
  // above the first push.
  const html = injectBridge('<html><body><main></main></body></html>')
  const body = reportFiguresBody(html)
  const firstPush = body.indexOf('keyParts.push(')
  assert.ok(body.indexOf('if (!img) return;') < firstPush, 'img-less figures excluded')
  assert.ok(body.indexOf("if (fig.closest('.image-toggle')) return;") < firstPush, 'toggle figures excluded')
})

test('an empty result still posts its key', () => {
  // A report with nothing reportable is still authoritative: no figure
  // shapes should exist for it, so the parent must hear the key and clear.
  const html = injectBridge('<html><body><main></main></body></html>')
  const body = reportFiguresBody(html)
  assert.ok(!body.includes('result.length > 0 && window.parent'), 'no non-empty gate on the post')
  assert.ok(body.includes('if (window.parent !== window) {'), 'key posts whenever embedded')
})

// Functional: execute the real reportFigures/getOffsetX/getOffsetY against
// a stub tabset. The slice carries no template interpolation, so what runs
// here is byte-identical to what the bridge ships.
function reportFunctionsSource() {
  const src = readFileSync(join(here, 'html-injector.mjs'), 'utf8')
  const start = src.indexOf('  function getOffsetY(el) {')
  assert.notEqual(start, -1)
  const end = src.indexOf('  function reportMermaidDiagrams()', start)
  assert.notEqual(end, -1)
  return src.slice(start, end)
}

function runReport(specs) {
  // specs: [{ src, pane: { id, active } | null, toggle?: true, h?: number }]
  const posted = []
  const classList = (classes) => ({ contains: (name) => classes.includes(name) })
  const figures = specs.map((spec, i) => {
    const pane = spec.pane
      ? { classList: classList(spec.pane.active ? ['tab-pane', 'active'] : ['tab-pane']), id: spec.pane.id }
      : null
    // The report measures the img (plot box), not the figure (plot plus
    // caption zone) — so the double carries the img's own rect and offset
    // chain, seated at the figure origin as Quarto lays it out.
    const img = {
      src: spec.src,
      id: '',
      style: {},
      getBoundingClientRect: () => ({ width: 372, height: spec.h ?? 296, x: 0, y: 0 }),
      offsetTop: 100 * (i + 1),
      offsetLeft: 0,
      offsetParent: null,
    }
    const fig = {
      id: `fig-${i}`,
      style: {},
      dataset: {},
      querySelector: (sel) => {
        if (sel === 'img[src$=".svg"]') return spec.src ? img : null
        return null
      },
      closest: (sel) => {
        if (sel === '.image-toggle') return spec.toggle ? {} : null
        if (sel === '.tab-pane') return pane
        if (sel === '.panel-tabset') {
          return pane ? { id: '', dataset: {}, querySelectorAll: () => [] } : null
        }
        return null
      },
      getBoundingClientRect: () => ({ width: 372, height: spec.h ?? 329, x: 0, y: 0 }),
      offsetTop: 100 * (i + 1),
      offsetLeft: 0,
      offsetParent: null,
    }
    return fig
  })
  const sandbox = {
    shapeId: 'page-0',
    document: {
      querySelectorAll: (sel) => {
        if (sel === 'figure.figure, figure.quarto-float') return figures
        return []
      },
    },
    window: {},
  }
  sandbox.window.parent = { postMessage: (msg) => posted.push(msg) }
  const script = `var shapeId = 'page-0';\n${reportFunctionsSource()}\nreportFigures();`
  vm.runInNewContext(script, sandbox)
  assert.equal(posted.length, 1)
  return posted[0]
}

test('executed report keys inactive-pane figures it does not send', () => {
  const msg = runReport([
    { src: 'https://x/fig-a.svg', pane: { id: 'tabset-1-1', active: true } },
    { src: 'https://x/fig-b.svg', pane: { id: 'tabset-1-2', active: false } },
  ])
  assert.deepEqual(JSON.parse(JSON.stringify(JSON.parse(msg.figuresKey))), ['uhttps://x/fig-a.svg', 'uhttps://x/fig-b.svg'])
  assert.equal(msg.figures.length, 1)
  assert.equal(msg.figures[0].svgUrl, 'https://x/fig-a.svg')
  assert.equal(msg.figures[0].index, 0)
  assert.equal(msg.figures[0].h, 296)
  assert.equal(msg.figures[0].w, 372)
})

test('executed report key changes when membership changes', () => {
  const before = runReport([
    { src: 'https://x/fig-a.svg', pane: null },
  ])
  const after = runReport([
    { src: 'https://x/fig-a.svg', pane: null },
    { src: 'https://x/fig-b.svg', pane: null },
  ])
  assert.notEqual(before.figuresKey, after.figuresKey)
})

test('executed report posts its key with an empty result while loading', () => {
  // Height-skipped figures are loading, not gone: the key still pins them
  // and the empty result still posts, so the parent clears rather than
  // keeping records from an older document.
  const msg = runReport([
    { src: 'https://x/fig-a.svg', pane: null, h: 5 },
  ])
  assert.deepEqual(JSON.parse(JSON.stringify(msg.figures)), [])
  assert.deepEqual(JSON.parse(JSON.stringify(JSON.parse(msg.figuresKey))), ['uhttps://x/fig-a.svg'])
})
