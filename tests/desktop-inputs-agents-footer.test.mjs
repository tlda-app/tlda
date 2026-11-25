import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import postcss from 'postcss'

const parse = (path) => postcss.parse(readFileSync(new URL(path, import.meta.url), 'utf8'))

function declsFor(root, selector) {
  const found = []
  root.walkRules(rule => {
    if (!rule.selectors.includes(selector)) return
    const media = rule.parent?.type === 'atrule' ? `@${rule.parent.name} ${rule.parent.params}` : ''
    rule.walkDecls(decl => found.push({ media, prop: decl.prop, value: decl.value, important: decl.important }))
  })
  return found
}

// The iOS anti-zoom 16px floor holds on every page with a coarse pointer (the
// index page has no document panel to set phone-mode) and never reaches a fine
// pointer.
test('every page takes the 16px input floor on a coarse pointer, and only there', () => {
  const root = parse('../src/DocumentPanel.css')
  for (const selector of [
    'body textarea',
    'body select',
    'body input:not([type="checkbox"]):not([type="radio"]):not([type="range"])',
  ]) {
    const sizes = declsFor(root, selector).filter(d => d.prop === 'font-size')
    assert.ok(sizes.length > 0, `${selector} keeps its touch floor`)
    for (const d of sizes) assert.equal(d.media, '@media (pointer: coarse)', `${selector} is gated to coarse pointers`)
  }
  const phone = declsFor(root, 'body.phone-mode textarea').filter(d => d.prop === 'font-size')
  assert.deepEqual(phone.map(d => [d.media, d.value, d.important]), [['', '16px', true]])
})

test('Agents footer wraps instead of overflowing its 20px row on a narrow rail', () => {
  const root = parse('../src/shapes/fleet-chat.css')
  const footer = declsFor(root, '.fleet-agents-shape .fleet-agents-footer')
  assert.ok(footer.some(d => d.prop === 'flex-wrap' && d.value === 'wrap'))
  assert.ok(footer.some(d => d.prop === 'min-height' && d.value === '20px'))
  assert.ok(!footer.some(d => d.prop === 'height'), 'no fixed footer height')
  assert.ok(footer.some(d => d.prop === 'container-type' && d.value === 'inline-size'))

  const scopeBtn = declsFor(root, '.fleet-agents-shape .fleet-agents-scope-btn')
  assert.ok(scopeBtn.some(d => !d.media && d.prop === 'white-space' && d.value === 'nowrap'))

  const spawn = declsFor(root, '.fleet-agents-shape .fleet-agents-spawn-btns')
    .filter(d => !d.media)
  assert.ok(spawn.some(d => d.prop === 'flex' && d.value === '1 1 100%'), 'the spawn controls occupy their own row')
  assert.ok(spawn.some(d => d.prop === 'position' && d.value === 'relative'), 'the row anchors the mint picker')
})
