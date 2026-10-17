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
  // The end marker is searched from the start of the rules block, not from the
  // top of the bridge: other features build their own <style> earlier in the
  // script (ensureGestaltStyle, for the mid-zoom deck sketch), and an unanchored
  // search finds one of those and slices backwards to an empty string, which
  // passes every content assertion below for the wrong reason.
  const rulesStart = out.indexOf('var styleRules = [')
  const rulesBlock = out.slice(rulesStart, out.indexOf('var style = document.createElement', rulesStart))
  assert.match(rulesBlock, /overflow: visible/, 'layout rules still unconditional')
  assert.doesNotMatch(rulesBlock, /\.reveal \.controls/, 'no unconditional controls hide')
  assert.match(out, /if \(!deckMode\) styleRules = styleRules\.concat\(tldaNavHideRules\)/, 'legacy path keeps its hide')
})

test('deck bridge restores native config when the navigator goes away', () => {
  const out = injectSlidesBridge(deckHtml)
  assert.match(out, /tldaNativeConfig/, 'pre-existing config captured for restore')
  assert.match(out, /tldaNavStyle\) \{ tldaNavStyle\.remove/, 'hide style removed on release')
})
