// A reference in chat with an address is a real link, so right-click gives the
// browser's link menu. Skip, 2026-11-11 (chat#10332347): "i want them as links
// with fking working right click behavior"; "the left click behavior isnt
// meant to change".
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { renderChatLine } from '../src/fleet/chat-render.mjs'

const ctx = {
  agentLabel: id => id,
  getNickClass: () => '',
  isHumanId: id => id === 'fleet:skip',
  getAgents: () => [],
  getTasks: () => [],
  tldaToken: null,
  renderMarkdown: html => html.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>'),
}

const line = (overrides) => renderChatLine({
  from: 'fleet:writer', to: 'fleet:skip', timestamp: '2026-11-11T05:40:00.000Z', _dbId: 1, text: '', ...overrides,
}, ctx)

test('a Markdown file link stays a real link with its address', () => {
  const html = line({ text: 'See [notes](/api/file?path=%2Ftmp%2Fnotes.md).' })
  assert.match(html, /<a href="\/api\/file\?path=%2Ftmp%2Fnotes\.md" draggable="false" class="ref-chip ref-chip-doc"/)
})

test('a message source with an uploaded copy links to it', () => {
  const html = line({ text: 'body', metadata: { source: { file: '/Users/x/plan.md', url: '/api/file?path=%2Fup%2Fplan.md' } } })
  assert.match(html, /<a href="\/api\/file\?path=%2Fup%2Fplan\.md" draggable="false" class="ref-chip ref-chip-doc src-chip"/)
})

test('a source with no address has nothing to link to and stays a plain reference', () => {
  const html = line({ text: 'body', metadata: { source: { file: '/Users/x/plan.md' } } })
  assert.match(html, /<span class="ref-chip ref-chip-doc src-chip"/)
})

test('a plain left-click on a reference link does not navigate; a modified click is the browser\'s', () => {
  const chatShape = readFileSync(new URL('../src/shapes/FleetChatShape.tsx', import.meta.url), 'utf8')
  const onClick = chatShape.slice(chatShape.indexOf('const onClick = (e: Event) => {'), chatShape.indexOf("el.addEventListener('pointerdown', onPointerDown)"))
  assert.match(onClick, /closest\?\.\('a\.ref-chip'\)/)
  assert.match(onClick, /metaKey[\s\S]*return[\s\S]*e\.preventDefault\(\)/)
  assert.ok(onClick.indexOf('e.preventDefault()') < onClick.indexOf('suppressNativeChipClickUntilRef'),
    'the navigation is cancelled before any early return')
})
