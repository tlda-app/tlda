// App/static parity (docs/spec/spec.md §3): the app canvas shows the static
// content embedded, looking identical, with only the drawing overlay and app
// chrome on top. The bridge is therefore instrumentation only — it must add no
// title card, no navigation footer, no element stripping, and no restyling.
// Quarto's own header, sidebars, title block, and page navigation stay as the
// build wrote them, and the bridge's link interception routes their clicks to
// the parent canvas.
import test from 'node:test'
import assert from 'node:assert/strict'

import { injectBridge } from './html-injector.mjs'

const QUARTO_PAGE = `<!DOCTYPE html>
<html><head><title>Chapter</title></head>
<body>
<header id="quarto-header"><nav class="navbar">nav</nav></header>
<nav id="quarto-sidebar">sidebar</nav>
<div id="quarto-content"><main class="content" id="quarto-document-content">
<header id="title-block-header"><h1 class="title">The Chapter</h1></header>
<p>Body.</p>
</main></div>
<aside id="quarto-margin-sidebar">margin</aside>
<nav class="page-navigation">prev next</nav>
</body></html>`

test('bridged page injects no title card or navigation footer', () => {
  const out = injectBridge(QUARTO_PAGE, '/docs/course/')
  assert.doesNotMatch(out, /tlda-chapter-title/, 'no injected title card')
  assert.doesNotMatch(out, /tlda-chapter-nav/, 'no injected nav footer')
  assert.doesNotMatch(out, /tlda-nav-prev|tlda-nav-next/, 'no injected prev/next controls')
})

test('bridged page keeps every Quarto chrome element', () => {
  const out = injectBridge(QUARTO_PAGE, '/docs/course/')
  for (const marker of [
    'id="quarto-header"',
    'id="quarto-sidebar"',
    'id="quarto-margin-sidebar"',
    'id="title-block-header"',
    '<h1 class="title">The Chapter</h1>',
    'class="page-navigation"',
  ]) {
    assert.ok(out.includes(marker), `bridge keeps ${marker}`)
  }
})

test('bridge script performs no runtime visual mutation', () => {
  const out = injectBridge(QUARTO_PAGE, '/docs/course/')
  // Element stripping.
  assert.doesNotMatch(out, /querySelector\(sel\)/, 'no selector-strip loop')
  assert.doesNotMatch(out, /firstH1/, 'no first-h1 hiding')
  // Layout restyles. Background transparency is the deliberate exception
  // (see the canvas test below): the deck bridge kept its transparent half
  // all along, and without the chapter half the pages paint Quarto white
  // instead of the fog canvas.
  assert.doesNotMatch(out, /page-columns/, 'no column-layout override')
  assert.doesNotMatch(out, /body \{ padding:/, 'no injected gutter schedule')
  // Control and spinner hiding.
  assert.doesNotMatch(out, /image-toggle-controls/, 'no control hiding')
  assert.doesNotMatch(out, /spinner-grow/, 'no spinner dimming')
  assert.doesNotMatch(out, /cm-line/, 'no code-line rewrapping')
})

test('bridge lets the canvas show through the page background', () => {
  const out = injectBridge(QUARTO_PAGE, '/docs/course/')
  assert.match(out, /letCanvasShowThrough\(\)/, 'transparency setup runs on init')
  assert.match(out, /background = 'transparent'/, 'page background goes transparent')
})

test('bridge keeps its instrumentation: links, resize, headings, dark mode', () => {
  const out = injectBridge(QUARTO_PAGE, '/docs/course/')
  assert.match(out, /tlda-navigate/, 'link interception posts tlda-navigate')
  assert.match(out, /tlda-resize/, 'height reporting posts tlda-resize')
  assert.match(out, /tlda-element-position/, 'heading positions are reported')
  assert.match(out, /tlda-dark/, 'dark-mode toggle rules ship (inert until toggled)')
})

test('injected scripts stay clear of the removed title/footer markup', () => {
  // The markdown path (injectChapterTitle) still owns tlda-chapter-title for
  // documents with no static twin; the html bridge must not reintroduce it.
  const out = injectBridge(QUARTO_PAGE, '/docs/course/', 'https://work/own')
  assert.doesNotMatch(out, /tlda-chapter-title-text/, 'no title text even with own-work on')
  assert.match(out, /tlda-own-work-toggle/, 'own-work control still ships when entitled')
})
