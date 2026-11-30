import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { JSDOM } from 'jsdom'

// Mounted DOM contract for the R6 drop overlay: the real fleet-chat.css plus a
// fixture using the real R6 class names. RED on base (classes/rules absent).
const css = readFileSync(new URL('../src/shapes/fleet-chat.css', import.meta.url), 'utf8')

function styleRules() {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>')
  const style = dom.window.document.createElement('style')
  style.textContent = css
  dom.window.document.head.appendChild(style)
  const rules = []
  for (const sheet of dom.window.document.styleSheets) {
    for (const rule of sheet.cssRules) {
      if (rule.selectorText) rules.push(rule)
    }
  }
  return rules
}

function declarationsFor(rules, className) {
  return rules.filter(rule => rule.selectorText.includes(className))
}

test('R6 overlay stylesheet carries the five zones, divider, and SEE strip', () => {
  const rules = styleRules()
  for (const zone of ['fleet-filter-send-zone', 'fleet-filter-group-zone', 'fleet-filter-dm-zone']) {
    assert.ok(
      declarationsFor(rules, zone).length > 0,
      `stylesheet styles .${zone}`,
    )
  }
  assert.ok(declarationsFor(rules, 'fleet-filter-see-divider').length > 0, 'styles the divider')
  assert.ok(declarationsFor(rules, 'fleet-filter-see-strip').length > 0, 'styles the SEE strip')
  assert.ok(declarationsFor(rules, 'fleet-filter-name-pill').length > 0, 'styles plain-name pills')
})

test('R6 keeps the narrow-safe left column and tiles six equal tracks', () => {
  const rules = styleRules()
  const panes = declarationsFor(rules, 'fleet-filter-drop-panes')
  assert.ok(panes.length > 0, 'drop-panes rule exists')
  const columns = panes.map(rule => rule.style.getPropertyValue('grid-template-columns')).join(' ')
  assert.ok(
    columns.includes('minmax(86px'),
    `left column keeps its 86px narrow clamp (saw: ${columns})`,
  )
  const rows = panes.map(rule => rule.style.getPropertyValue('grid-template-rows')).join(' ')
  assert.ok(
    /repeat\(6, 1fr\)/.test(rows),
    `grid tiles six equal tracks for the right thirds and left halves (saw rows: ${rows})`,
  )
})

test('SEE is one preview centered over the To/From quadrant, with no box, and it cannot blow out narrow widths', () => {
  // Skip, 11-30: "one preview in the center of the to/from quadrant".
  const rules = styleRules()
  const divider = declarationsFor(rules, 'fleet-filter-see-divider')
  const dividerValue = name => divider.map(rule => rule.style.getPropertyValue(name)).join(' ').trim()
  assert.equal(dividerValue('grid-row'), '3 / 7', 'SEE spans the whole To/From quadrant')
  assert.equal(dividerValue('align-items'), 'center', 'SEE is vertically centered in the quadrant')
  assert.equal(dividerValue('border-top'), '', 'SEE draws no line')
  const strip = declarationsFor(rules, 'fleet-filter-see-strip').filter(rule => !rule.selectorText.includes('group-container'))
  assert.ok(strip.length > 0, 'SEE strip rule exists')
  const value = name => strip.map(rule => rule.style.getPropertyValue(name)).join(' ').trim()
  assert.equal(value('border'), '', 'SEE has no border')
  assert.equal(value('background'), '', 'SEE has no background')
  assert.ok(value('max-width').includes('100%'), `SEE never exceeds its track (saw max-width: ${value('max-width')})`)
  assert.ok(value('overflow-x').includes('auto') || value('overflow').includes('auto'), 'SEE scrolls instead of overflowing narrow widths')
})

test('Send, To and From take equal thirds; DM sits above Group; the added-candidate mark stays', () => {
  const rules = styleRules()
  const rowOf = cls => declarationsFor(rules, cls).map(rule => rule.style.getPropertyValue('grid-row')).join(' ').trim()
  const paneRow = cls => declarationsFor(rules, cls).filter(rule => !rule.selectorText.includes('active'))
    .map(rule => rule.style.getPropertyValue('grid-row')).join(' ').trim()
  const panes = declarationsFor(rules, 'fleet-filter-drop-panes').map(rule => rule.style.getPropertyValue('grid-template-rows')).join(' ')
  assert.ok(/repeat\(6, 1fr\)/.test(panes), `six equal tracks (saw: ${panes})`)
  assert.equal(rowOf('fleet-filter-send-zone'), '1 / 3', 'Send is the top third')
  assert.equal(paneRow('fleet-filter-pane-to'), '3 / 5', 'To is the middle third')
  assert.equal(paneRow('fleet-filter-pane-from'), '5 / 7', 'From is the bottom third')
  // Skip, 11-30: "DM and group chat should swap places".
  assert.equal(rowOf('fleet-filter-dm-zone'), '1 / 4', 'DM is the top half of the left column')
  assert.equal(rowOf('fleet-filter-group-zone'), '4 / 7', 'Group is the bottom half of the left column')
  const dashed = declarationsFor(rules, 'is-dashed')
  assert.ok(dashed.length > 0, 'dashed-candidate rule exists')
  const borderStyle = dashed.map(rule => rule.style.getPropertyValue('border-style')).join(' ')
  assert.ok(borderStyle.includes('dashed'), `candidate mark is dashed (saw: ${borderStyle})`)
})

function mountFixture(width) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>')
  const { document } = dom.window
  const panes = document.createElement('div')
  panes.className = 'fleet-filter-drop-panes'
  panes.innerHTML = `
    <div class="fleet-filter-group-zone"><span class="fleet-filter-pane-label">Group</span></div>
    <div class="fleet-filter-dm-zone"><span class="fleet-filter-pane-label">DM</span></div>
    <div class="fleet-filter-send-zone"><span class="fleet-filter-pane-label">Send</span></div>
    <div class="fleet-filter-drop-pane fleet-filter-pane-to"><span class="fleet-filter-pane-label">to</span></div>
    <div class="fleet-filter-see-divider"><div class="fleet-filter-see-strip"><span class="fleet-filter-see-label">See</span></div></div>
    <div class="fleet-filter-drop-pane fleet-filter-pane-from"><span class="fleet-filter-pane-label">from</span></div>`
  document.body.appendChild(panes)
  return { document, panes }
}

test('mounted zones resolve hits at desktop and narrow widths (SEE steals none)', async () => {
  const mod = await import('../src/shapes/fleet-filter-drop-preview.ts')
  assert.equal(typeof mod.hitTestFleetDropZone, 'function', 'exports hitTestFleetDropZone')
  for (const width of [900, 320]) {
    const { document } = mountFixture(width)
    const leftW = Math.round(width / 3)
    const rectOf = (selector, rect) => {
      const el = document.querySelector(selector)
      assert.ok(el, `${selector} mounts at ${width}px`)
      el.getBoundingClientRect = () => ({ ...rect, toJSON: () => rect })
      return rect
    }
    // SEE sits on the divider but owns no hits: the panes tile beneath it.
    const rects = {
      group: rectOf('.fleet-filter-group-zone', { x: 0, y: 0, width: leftW, height: 280 }),
      replace: rectOf('.fleet-filter-dm-zone', { x: 0, y: 280, width: leftW, height: 320 }),
      send: rectOf('.fleet-filter-send-zone', { x: leftW, y: 0, width: width - leftW, height: 120 }),
      to: rectOf('.fleet-filter-pane-to', { x: leftW, y: 120, width: width - leftW, height: 230 }),
      from: rectOf('.fleet-filter-pane-from', { x: leftW, y: 360, width: width - leftW, height: 240 }),
    }
    const boundsOf = rect => ({ x: rect.x, y: rect.y, w: rect.width, h: rect.height })
    const hitRects = Object.fromEntries(Object.entries(rects).map(([k, r]) => [k, boundsOf(r)]))
    const cx = leftW + Math.round((width - leftW) / 2)
    const cases = [
      [{ x: Math.round(leftW / 2), y: 100 }, 'group'],
      [{ x: Math.round(leftW / 2), y: 400 }, 'replace'],
      [{ x: cx, y: 60 }, 'send'],
      [{ x: cx, y: 200 }, 'to'],
      [{ x: cx, y: 500 }, 'from'],
      // On the divider band where SEE straddles: still a pane, never null.
      [{ x: cx, y: 355 }, 'to'],
    ]
    for (const [point, zone] of cases) {
      assert.equal(mod.hitTestFleetDropZone(hitRects, point), zone, `${width}px ${JSON.stringify(point)}`)
    }
    assert.equal(mod.hitTestFleetDropZone(hitRects, { x: -50, y: -50 }), null, `${width}px outside`)
  }
})
