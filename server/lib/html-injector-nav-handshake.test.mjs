import assert from 'node:assert/strict'
import test from 'node:test'

import { injectSlidesBridge } from './html-injector.mjs'

const deckHtml = '<html><head></head><body class="quarto-light"><div class="reveal"><div class="slides"></div></div></body></html>'

// A deck-mode iframe hides Reveal's native controls only once tlda's own
// navigator is up to replace them. The default state of a deck is native
// controls visible; the parent posts {type:'tlda-nav-active'} on navigator
// mount/unmount and whenever the iframe reports ready. No navigator, no hiding.

test('deck bridge hides native controls only on the navigator handshake', () => {
  const out = injectSlidesBridge(deckHtml)
  assert.match(out, /tlda-nav-active/, 'handshake listener present')
  assert.match(out, /function setTldaNavActive/, 'handshake setter present')
  assert.match(out, /setTldaNavActive\(tldaNavWanted\)/, 'init applies the stored handshake state')
  // init's unconditional style block carries layout rules only — the hiding
  // rules join it solely on the legacy per-slide path.
  const rulesBlock = out.slice(out.indexOf('var styleRules = ['), out.indexOf('var style = document.createElement'))
  assert.match(rulesBlock, /overflow: visible/, 'layout rules still unconditional')
  assert.doesNotMatch(rulesBlock, /\.reveal \.controls/, 'no unconditional controls hide')
  assert.match(out, /if \(!deckMode\) styleRules = styleRules\.concat\(tldaNavHideRules\)/, 'legacy path keeps its hide')
})

test('deck bridge restores native config when the navigator goes away', () => {
  const out = injectSlidesBridge(deckHtml)
  assert.match(out, /tldaNativeConfig/, 'pre-existing config captured for restore')
  assert.match(out, /tldaNavStyle\) \{ tldaNavStyle\.remove/, 'hide style removed on release')
})
