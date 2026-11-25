import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { renderActivityGroup } from '../src/fleet/activity-render.mjs'

// Every fold carries the mount point for the chat's one collapse control -- the
// floating `.semantic-operation-collapse` (useFloatingCollapse) the thread and
// delegate cards already use -- so an open fold can be closed from its bottom.
// The events are recorded ones (tests/fixtures/fold-collapse-recorded-events.json);
// tests/fold-collapse-reachable.browser.mjs checks the same folds in the app.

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

// The opening tag of the first element carrying `cls`, and the markup up to
// the end of that tag's first child, so "the shell is directly inside the fold"
// is a check on the fold itself and not on anything nearby.
function foldOpening(html, cls) {
  const at = html.search(new RegExp(`<div class="[^"]*\\b${cls}\\b`))
  assert.notEqual(at, -1, `no ${cls} in the rendered event`)
  return html.slice(at, at + 400)
}

function assertShell(opening, kind) {
  assert.match(opening, /^<div class="[^"]*\bfold-collapsible\b/, 'the fold is not marked as carrying the collapse control')
  assert.match(opening, new RegExp(`^<div[^>]*>\\s*<div class="semantic-operation-expanded-shell fold-collapse-shell" data-fold-kind="${kind}"></div>`),
    'the floating collapse mount is not the first child of the fold')
}

test('Antigravity thinking (activity#10669115) folds with the floating collapse', () => {
  const html = renderActivityGroup([item(10669115)], ctx)
  assert.match(html, /show all \(10 lines\)/)
  assertShell(foldOpening(html, 'activity-reasoning-folded'), 'reasoning')
  assert.match(css, /\.activity-reasoning-block\.fold-collapsible:not\(\.activity-reasoning-folded\) > \.fold-collapse-shell/)
})

test('a shortened tool-call row (activity#10669117) folds with the floating collapse', () => {
  const html = renderActivityGroup([item(10669117)], ctx)
  const opening = foldOpening(html, 'tool-line-expandable')
  assert.match(opening, /^<div class="[^"]*\bfold-collapsible\b/)
  assert.match(html, /<div class="semantic-operation-expanded-shell fold-collapse-shell" data-fold-kind="tool-line"><\/div><span class="drag-handle"/)
  // The row's own click toggles it; a press on the control must not reach it.
  assert.match(html, /onclick="if\(event\.target\.closest\('\.fold-collapse-shell'\)\)return;/)
  assert.match(css, /\.tool-line\.fold-collapsible\.tool-line-expanded > \.fold-collapse-shell/)
})

test('a long bash command (activity#10680918) folds with the floating collapse', () => {
  const html = renderActivityGroup([item(10680918)], ctx)
  assert.match(html, /20 lines — show all/)
  assertShell(foldOpening(html, 'code-block-wrap'), 'code')
  assert.match(css, /\.code-block-wrap\.fold-collapsible:not\(:has\(> \.code-collapsed\)\) > \.fold-collapse-shell/)
})

test('the fold control is the thread card\'s control, mounted for every fold', () => {
  const source = readFileSync(new URL('../src/shapes/FleetChatShape.tsx', import.meta.url), 'utf8')
  assert.match(source, /function mountFoldCollapses\(root: HTMLElement, expandedRows: Set<string>\)/)
  assert.match(source, /<LcCollapseButton\s+host=\{fold\}/)
  assert.match(source, /const foldRoots = mountFoldCollapses\(el, expanded\)/)
  assert.match(source, /const roots = mountFoldCollapses\(root, expandedRows\)/)
  assert.match(source, /build-result-card \$\{statusCls\}\$\{openCls\}\$\{hasDetails \? ' fold-collapsible' : ''\}/)
})
