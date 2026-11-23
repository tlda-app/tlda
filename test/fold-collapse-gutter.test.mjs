import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { JSDOM } from 'jsdom'

import { renderActivityGroup } from '../src/fleet/activity-render.mjs'

// A fold reserves the floating collapse's left gutter only while it is open:
// collapsed, it lays out exactly as it did before it carried the control.
// The folds are the recorded events tests/fold-collapse-reachable.browser.mjs
// opens in the app, rendered through the chat's own renderer and styled by the
// chat's own stylesheet. jsdom's getComputedStyle cascades by source order and
// ignores specificity, so it cannot say which padding wins here; instead the
// test asks which of the stylesheet's gutter-reserving rules match the element,
// using jsdom's real selector matching (including :has). Those rules outrank
// the base padding they override; the browser check measures the result.

const recorded = JSON.parse(readFileSync(new URL('../tests/fixtures/fold-collapse-recorded-events.json', import.meta.url), 'utf8')).events
const css = readFileSync(new URL('../src/shapes/fleet-chat.css', import.meta.url), 'utf8')

const ctx = {
  agentLabel: id => id,
  getNickClass: () => 'nick-agent-0',
  getAgents: () => [],
  getTasks: () => [],
  renderMarkdown: html => html,
  highlightSyntax: html => html,
  langFromFilePath: () => '',
}

function item(id) {
  const ev = recorded.find(e => e.id === id)
  return {
    from: ev.agent,
    timestamp: ev.ts,
    _toolName: ev.tool,
    _toolArg: ev.arg,
    _toolInput: ev.input,
    _toolStatus: ev.status,
  }
}

function chat(html) {
  const dom = new JSDOM(`<!doctype html><style>${css}</style><div class="fleet-chat-shape">${html}</div>`, { runScripts: 'dangerously' })
  const doc = dom.window.document
  const rules = []
  const walk = list => {
    for (const r of list) {
      if (r.cssRules) walk(r.cssRules)
      if (r.selectorText && /--chat-collapse-gutter/.test(`${r.style.paddingLeft} ${r.style.padding}`)) rules.push(r.selectorText)
    }
  }
  walk(doc.styleSheets[0].cssRules)
  assert.ok(rules.length > 0, 'found no rule in fleet-chat.css that reserves --chat-collapse-gutter as padding')
  // Every gutter rule matching `el`, one selector at a time.
  const gutterRules = el => rules.flatMap(t => t.split(/,(?![^(]*\))/).map(x => x.trim())).filter(sel => el.matches(sel))
  return { doc, gutterRules }
}

function assertGutter(gutterRules, el, open, what) {
  const matched = gutterRules(el)
  if (open) assert.ok(matched.length > 0, `${what} is open but no gutter rule matches it`)
  else assert.deepEqual(matched, [], `${what} is collapsed but these gutter rules match it`)
}

test('Antigravity thinking (activity#10669115) reserves the gutter only while open', () => {
  const { doc, gutterRules } = chat(renderActivityGroup([item(10669115)], ctx))
  const fold = doc.querySelector('.activity-reasoning-block.fold-collapsible')
  assert.ok(fold.classList.contains('activity-reasoning-folded'))
  assertGutter(gutterRules, fold, false, 'the thinking fold')
  fold.querySelector('.reasoning-expand').click()
  assert.ok(!fold.classList.contains('activity-reasoning-folded'), 'show all did not open the fold')
  assertGutter(gutterRules, fold, true, 'the thinking fold')
})

test('a shortened tool-call row (activity#10669117) reserves the gutter only while open, and only on that row', () => {
  // A second, ordinary row in the same card shows that opening one row does
  // not indent its neighbours.
  const { doc, gutterRules } = chat(renderActivityGroup([item(10669117), item(10680918)], ctx))
  const fold = doc.querySelector('.tool-line.fold-collapsible')
  const card = fold.closest('.tool-run-card')
  const others = [...card.querySelectorAll('.tool-line')].filter(l => l !== fold)
  assert.ok(others.length > 0, 'the card has no second row to check')
  assertGutter(gutterRules, fold, false, 'the tool-call row')
  for (const l of others) assertGutter(gutterRules, l, false, 'a neighbouring tool-call row')
  fold.click()
  assert.ok(fold.classList.contains('tool-line-expanded'), 'clicking the row did not open it')
  assertGutter(gutterRules, fold, true, 'the tool-call row')
  for (const l of others) assertGutter(gutterRules, l, false, 'a neighbouring tool-call row of an open row')
})

test('a long bash command (activity#10680918) reserves the gutter only while open', () => {
  const { doc, gutterRules } = chat(renderActivityGroup([item(10680918)], ctx))
  const fold = doc.querySelector('.code-block-wrap.fold-collapsible')
  assert.ok(fold.querySelector(':scope > .code-collapsed'))
  assertGutter(gutterRules, fold, false, 'the bash fold')
  fold.querySelector('.code-block-toggle').click()
  assert.ok(!fold.querySelector(':scope > .code-collapsed'), 'show all did not open the fold')
  assertGutter(gutterRules, fold, true, 'the bash fold')
})

test('a build card with details reserves the gutter only while open', () => {
  // The card's classes as FleetChatShape renders them; its header click
  // toggles build-result-expanded.
  const { doc, gutterRules } = chat('<div class="build-result-card build-result-ok fold-collapsible"></div>')
  const fold = doc.querySelector('.build-result-card')
  assertGutter(gutterRules, fold, false, 'the build card')
  fold.classList.add('build-result-expanded')
  assertGutter(gutterRules, fold, true, 'the build card')
})
