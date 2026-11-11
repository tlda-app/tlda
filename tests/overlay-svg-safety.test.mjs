import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { overlaySvgProblem } from '../shared/overlay-svg.mjs'
import { OVERLAY_DEFS } from '../mcp-server/lib/deck-annotation-overlay.mjs'
import { injectSlidesBridge } from '../server/lib/html-injector.mjs'

test('the overlay the mark builder emits is accepted', () => {
  assert.equal(overlaySvgProblem(OVERLAY_DEFS), null)
  const mark = '<g class="tlda-mark" data-mark="shape:a" data-kind="pen" data-gesture="encircles" data-color="red"><g transform="translate(10 20) scale(1)" fill="none" stroke="#e03131" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" opacity="1"><path d="M0 0 L10 5"/></g></g>'
  assert.equal(overlaySvgProblem(mark), null)
  assert.equal(overlaySvgProblem('<g><path d="M0 0 L1 1" marker-end="url(#tlda-overlay-arrow)"/></g>'), null)
})

test('markup that could run script or reach outside is refused', () => {
  for (const evil of [
    '<g onload="alert(1)"></g>',
    '<svg onload="alert(1)"></svg>',
    '<foreignObject><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject>',
    '<script>alert(1)</script>',
    '<image href="javascript:alert(1)"/>',
    '<g><!-- x --></g>',
    '<path d="M0 0" marker-end="url(https://example.test/a)"/>',
    '<g fill="url(data:image/svg+xml,x)"></g>',
    '<g style="background:url(x)"></g>',
    '<g data-written="&#106;avascript"></g>',
    '<g onload=alert(1)></g>',
  ]) assert.notEqual(overlaySvgProblem(evil), null, evil)
})

test('the deck bridge lays marks only for its parent in a capture clone, and never as markup', () => {
  const html = injectSlidesBridge('<html><head></head><body><div class="reveal"><div class="slides"><section id="a"></section></div></div></body></html>')
  const script = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n')
  const listener = script.slice(script.indexOf("event.data.type !== 'tlda-lay-overlay'"))
  assert.match(listener.slice(0, 600), /event\.source !== window\.parent/)
  assert.match(listener.slice(0, 600), /captureHold/)
  const lay = script.slice(script.indexOf('function tldaLayOverlay('), script.indexOf('function tldaReadSlideMarks('))
  assert.doesNotMatch(lay, /innerHTML/)
  assert.match(lay, /DOMParser/)
  assert.match(script, /TLDA_OVERLAY_ELEMENTS = \["defs"/)
})

test('the capture route refuses an overlay the allowlist rejects', () => {
  const route = readFileSync(new URL('../server/routes/projects.mjs', import.meta.url), 'utf8')
  const body = route.slice(route.indexOf("router.post('/:name/viewer-deck-capture'"))
  assert.match(body.slice(0, 6000), /overlaySvgProblem\(String\(o\?\.svg/)
  assert.match(body.slice(0, 6000), /reason: 'overlay-invalid'/)
})
