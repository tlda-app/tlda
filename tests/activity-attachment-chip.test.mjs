import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { renderActivityGroup } from '../src/fleet/activity-render.mjs'
import { attachmentTokenHtml } from '../src/fleet/chat-render.mjs'

// Adapted from recorded chat event 10674030 (2026-11-23). No affected tool
// recording was located; the PM explicitly approved using a real chat's inline
// attachments in a tool row. Keep its two-file/index-1 shape; redact identities,
// machine paths and upload URLs. This is not claimed as the original tool event.
const attachments = [
  { type: 'file', id: 0, path: '/workspace/proposal.png', name: 'proposal.png', url: '/api/file?path=proposal.png', size: 133319, mimeType: 'image/png' },
  { type: 'file', id: 1, path: '/workspace/proposal.md', name: 'proposal.md', url: '/api/file?path=proposal.md', size: 2591, mimeType: 'text/markdown' },
]
const ctx = { agentLabel: () => 'worker', getNickClass: () => '', getAgents: () => [], renderMarkdown: s => s }
const call = (tool, input, result) => ({ from: 'fleet:worker', _toolName: tool, _toolInput: input, _toolResult: result, _inlineAttachments: attachments, _toolStatus: 'completed' })

test('a tool argument uses the same attachment chip as chat, including hover/open attributes', () => {
  const row = call('mcp__tlda__thread', { file: '{{att:1}}' })
  const doc = new JSDOM(renderActivityGroup([row], ctx)).window.document
  const chip = doc.querySelector('.tool-arg .ref-chip[data-path][data-url]')
  assert.ok(chip, 'tool argument must retain chat’s actionable attachment chip')
  assert.equal(chip.outerHTML, attachmentTokenHtml(row, attachments, '1').html)
  assert.equal(chip.dataset.path, '/workspace/proposal.md')
  assert.equal(chip.textContent, '📄proposal.md')
  assert.equal(doc.querySelector('.md-file-chip'), null)
})

test('a Read result act line resolves the marker after it replaces the input arguments', () => {
  const row = call('Read', { file_path: '{{att:1}}', offset: 29, limit: 256 }, { read: { file: '{{att:1}}', start: 29, end: 284, total: 285 } })
  const doc = new JSDOM(renderActivityGroup([row], ctx)).window.document
  assert.equal(doc.querySelector('.tool-arg .ref-chip')?.dataset.url, '/api/file?path=proposal.md')
  assert.ok(doc.querySelector('.tool-arg').textContent.includes('lines 29–284 of 285'))
})

test('argument expansion preserves attachment chips and chip clicks do not toggle the row', () => {
  const row = call('Example', { file: '{{att:1}}', message: 'x'.repeat(100) })
  const doc = new JSDOM(renderActivityGroup([row], ctx), { runScripts: 'dangerously' }).window.document
  const line = doc.querySelector('.tool-line-expandable')
  assert.ok(line)
  line.click()
  assert.ok(line.classList.contains('tool-line-expanded'))
  const chip = line.querySelector('.ref-chip[data-url]')
  assert.ok(chip)
  chip.click()
  assert.ok(line.classList.contains('tool-line-expanded'))
  line.click()
  assert.ok(line.querySelector('.ref-chip[data-url]'))
})
