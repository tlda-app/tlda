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

test('R6 keeps the narrow-safe left column and tiles four right-column tracks', () => {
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
    rows.split(/\s+/).filter(Boolean).length >= 4,
    `grid tiles send/to/divider/from tracks (saw rows: ${rows})`,
  )
})

test('SEE is the divider row: its own grid row, no box, and it cannot blow out narrow widths', () => {
  // Skip, 11-29: the See preview "doesn't need a box", and "it is the divider".
  const rules = styleRules()
  const strip = declarationsFor(rules, 'fleet-filter-see-strip').filter(rule => !rule.selectorText.includes(' :is('))
  assert.ok(strip.length > 0, 'SEE strip rule exists')
  const value = name => strip.map(rule => rule.style.getPropertyValue(name)).join(' ').trim()
  assert.ok(!value('position').includes('absolute'), `SEE sits in its own row, not over a line (saw position: ${value('position')})`)
  assert.equal(value('border'), '', 'SEE has no border')
  assert.equal(value('background'), '', 'SEE has no background')
  assert.ok(value('max-width').includes('100%'), `SEE never exceeds its track (saw max-width: ${value('max-width')})`)
  assert.ok(value('overflow-x').includes('auto') || value('overflow').includes('auto'), 'SEE scrolls instead of overflowing narrow widths')
  const inner = declarationsFor(rules, 'fleet-filter-see-strip :is(')
  assert.ok(inner.some(rule => rule.selectorText.includes('fleet-filter-chip') && /border: (none|medium)(;|$)/.test(rule.style.cssText)),
    'terms inside SEE are quiet text, without chip borders')
})

test('Send, To and From take equal thirds; the divider row draws no line; the added-candidate mark stays', () => {
  const rules = styleRules()
  const panes = declarationsFor(rules, 'fleet-filter-drop-panes').map(rule => rule.style.getPropertyValue('grid-template-rows')).join(' ')
  assert.ok(/1fr 1fr auto 1fr/.test(panes), `equal Send / To / From thirds with the See row between To and From (saw: ${panes})`)
  const divider = declarationsFor(rules, 'fleet-filter-see-divider')
  assert.ok(divider.length > 0, 'divider rule exists')
  assert.equal(divider.map(rule => rule.style.getPropertyValue('border-top')).join('').trim(), '', 'the See row draws no line')
  const dashed = declarationsFor(rules, 'is-dashed')
  assert.ok(dashed.length > 0, 'dashed-candidate rule exists')
  const borderStyle = dashed.map(rule => rule.style.getPropertyValue('border-style')).join(' ')
  assert.ok(borderStyle.includes('dashed'), `candidate mark is dashed outside SEE (saw: ${borderStyle})`)
  const seeMark = declarationsFor(rules, 'fleet-filter-chip-ghost').filter(rule => rule.selectorText.includes('fleet-filter-see-strip'))
  assert.ok(seeMark.some(rule => rule.style.getPropertyValue('text-decoration').includes('dashed')), 'an added term in SEE keeps a dashed underline')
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
