import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { JSDOM } from 'jsdom'

function selectors(text) {
  const result = []
  let start = 0, depth = 0
  for (let i = 0; i < text.length; i++) {
    if ('(['.includes(text[i])) depth++
    else if (')]'.includes(text[i])) depth--
    else if (text[i] === ',' && depth === 0) { result.push(text.slice(start, i)); start = i + 1 }
  }
  return [...result, text.slice(start)]
}

// jsdom applies stylesheet order but does not rank selector specificity. For
// these simple HUD selectors, rank the actual matching declarations explicitly;
// fail rather than silently approximate if a matching selector grows a pseudo.
function pointerValue(window, element) {
  const matches = []
  let order = 0
  for (const sheet of window.document.styleSheets) for (const rule of sheet.cssRules) {
    const value = rule.style?.getPropertyValue('pointer-events')
    if (!value || !rule.selectorText) continue
    for (const selector of selectors(rule.selectorText)) {
      order++
      if (!element.matches(selector)) continue
      const attributes = selector.match(/\[[^\]]*\]/g) || []
      const plain = selector.replace(/\[[^\]]*\]/g, '')
      assert.ok(!plain.includes(':'), `unsupported pseudo in matching selector: ${selector}`)
      const ids = plain.match(/#[\w-]+/g) || []
      const classes = plain.match(/\.[\w-]+/g) || []
      const types = plain.replace(/[#.][\w-]+/g, '').match(/[\w-]+/g) || []
      matches.push({ value, rank: [Number(rule.style.getPropertyPriority('pointer-events') === 'important'), ids.length, classes.length + attributes.length, types.length, order] })
    }
  }
  matches.sort((a, b) => {
    for (let i = 0; i < a.rank.length; i++) if (a.rank[i] !== b.rank[i]) return b.rank[i] - a.rank[i]
    return 0
  })
  return matches[0]?.value
}

const hud = readFileSync(new URL('../src/overlays/FleetHUD.css', import.meta.url), 'utf8')
const chat = readFileSync(new URL('../src/shapes/fleet-chat.css', import.meta.url), 'utf8')
const tiers = readFileSync(new URL('../src/tldrawChrome.css', import.meta.url), 'utf8')
const overlays = readFileSync(new URL('../src/index.css', import.meta.url), 'utf8')
const maximized = readFileSync(new URL('../src/overlays/FleetMaximizedPanel.css', import.meta.url), 'utf8')
for (const reverse of [false, true]) for (const drag of [false, true]) {
  test(`empty chrome anchor passes pointers, real controls retain them (drag=${drag}, reverse styles=${reverse})`, () => {
    const dom = new JSDOM(`<div class="tl-container"><div class="tl-canvas__in-front"><div class="fleet-hud-wrap"><div class="clip-panel-fullvp">
      <div class="tl-shape ${drag ? 'fleet-drag-mode' : ''}" data-shape-type="fleet-search">
        <div class="fleet-shape"><div class="fleet-btn-group" data-fleet-chrome-anchor aria-hidden="true"></div>
        <button id="content">Open in chat</button><div class="fleet-btn-group"><button id="inline">Maximize</button></div></div>
      </div></div></div><div class="fleet-hud-chrome-context"><div class="fleet-btn-group fleet-hud-chrome-strip"><button id="portal">Maximize</button></div></div>
      <div class="managed-surface-overlay-owner"></div></div><div class="fleet-maximized-panel"></div></div>`)
    try {
      for (const css of [tiers, overlays, maximized, ...(reverse ? [hud, chat] : [chat, hud])]) {
        const style = dom.window.document.createElement('style'); style.textContent = css; dom.window.document.head.append(style)
      }
      const doc = dom.window.document
      assert.equal(pointerValue(dom.window, doc.querySelector('[data-fleet-chrome-anchor]')), 'none')
      assert.equal(pointerValue(dom.window, doc.querySelector('#inline')), 'auto', 'inline controls stay interactive')
      assert.equal(pointerValue(dom.window, doc.querySelector('#content')), drag ? 'none' : 'auto', 'drag-mode content routing stays unchanged')
      assert.equal(dom.window.getComputedStyle(doc.querySelector('#portal')).pointerEvents, 'auto', 'portaled controls remain interactive')
      assert.equal(dom.window.getComputedStyle(doc.querySelector('.fleet-hud-chrome-context')).display, 'contents', 'the overlay-context wrapper adds no panel box')
      assert.equal(dom.window.getComputedStyle(doc.querySelector('.fleet-hud-chrome-strip')).zIndex, 'var(--tlda-z-top-control)', 'only the strip uses the existing control tier')
      const rootStyle = dom.window.getComputedStyle(doc.documentElement)
      const tier = name => Number(rootStyle.getPropertyValue(name))
      assert.ok(tier('--tlda-z-managed-surface') < tier('--tlda-z-top-control'), 'shared-context controls clear the navigator')
      const popover = dom.window.getComputedStyle(doc.querySelector('.managed-surface-overlay-owner')).zIndex
      assert.equal(popover, 'var(--tlda-z-top-control-popover)')
      assert.ok(tier('--tlda-z-top-control') < tier('--tlda-z-top-control-popover'), 'shared-context annotation popovers retain precedence')
      assert.equal(dom.window.getComputedStyle(doc.querySelector('.fleet-maximized-panel')).zIndex, 'var(--tlda-z-modal)')
      assert.ok(tier('--tlda-z-top-control-popover') < tier('--tlda-z-modal'))
    } finally { dom.window.close() }
  })
}
