/**
 * A `file:line` reference in chat prose is one reference to the whole path.
 *
 * Rendered by the chat's own renderer (src/fleet/utils.mjs) and then by the
 * chat's dereferencer (src/fleet/reference-preview.mjs), in the order the chat
 * runs them. Node has no loader for the renderer's katex stylesheet, so .css
 * imports load as empty modules (same as tests/chat-source-map.test.mjs).
 */

import assert from 'node:assert/strict'
import { register } from 'node:module'
import test from 'node:test'
import { JSDOM } from 'jsdom'

register('data:text/javascript,' + encodeURIComponent(
  "export async function load(url, context, next) {" +
  "  if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };" +
  "  return next(url, context);" +
  "}",
))

const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' })
dom.window.__TLDA_CONFIG__ = {
  name: 'test',
  database: { http: 'http://test.invalid', ws: 'ws://test.invalid' },
  store: { http: 'http://test.invalid', ws: 'ws://test.invalid' },
  licenseKey: '',
  pages: 'store',
}
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.localStorage = dom.window.localStorage
globalThis.NodeFilter = dom.window.NodeFilter
globalThis.Node = dom.window.Node
globalThis.fetch = async () => ({ ok: false, json: async () => ({}) })

const realSetInterval = globalThis.setInterval
globalThis.setInterval = () => ({})
const { renderMarkdown, esc } = await import('../src/fleet/utils.mjs')
const { autoDereferenceChatHtml } = await import('../src/fleet/reference-preview.mjs')
const { markdownChipSource, MARKDOWN_CHIP_SELECTOR } = await import('../src/shapes/markdown-chip-hover.mjs')
globalThis.setInterval = realSetInterval

/** The chat's two passes, in its order (FleetChatShape renders, then dereferences). */
function rendered(source) {
  const body = document.createElement('div')
  body.innerHTML = autoDereferenceChatHtml(renderMarkdown(esc(source)))
  return body
}

function fileLineRefs(body) {
  return [...body.querySelectorAll('.file-line-ref')].map(el => ({
    file: el.dataset.file, line: el.dataset.line, endLine: el.dataset.endLine, text: el.textContent,
  }))
}

test('an absolute hyphenated path with a line is one file-line-ref for the whole path', () => {
  const path = '/Users/you/work/ops/ops/todo-nov23.md'
  const body = rendered(`see ${path}:12 for the list`)
  assert.deepEqual(fileLineRefs(body), [{ file: path, line: '12', endLine: undefined, text: `${path}:12` }])
  // Nothing else claims any part of it.
  assert.equal(body.querySelectorAll('.ref-chip, .md-file-card').length, 0)
  assert.equal(body.textContent, `see ${path}:12 for the list`)
})

test('an absolute plain path with a line range is one file-line-ref', () => {
  const path = '/Users/you/work/notes/plan.md'
  assert.deepEqual(fileLineRefs(rendered(`at ${path}:3-9.`)), [{ file: path, line: '3', endLine: '9', text: `${path}:3-9` }])
})

test('a home-relative path with a line is one file-line-ref', () => {
  assert.deepEqual(fileLineRefs(rendered('at ~/notes/x-y.md:4')), [{ file: '~/notes/x-y.md', line: '4', endLine: undefined, text: '~/notes/x-y.md:4' }])
})

test('a relative hyphenated path with a line is one file-line-ref', () => {
  assert.deepEqual(fileLineRefs(rendered('at notes/x-y.md:4')), [{ file: 'notes/x-y.md', line: '4', endLine: undefined, text: 'notes/x-y.md:4' }])
})

test('existing relative forms are unchanged', () => {
  assert.deepEqual(fileLineRefs(rendered('see foo.md:3 and src/app.mjs:10-20')), [
    { file: 'foo.md', line: '3', endLine: undefined, text: 'foo.md:3' },
    { file: 'src/app.mjs', line: '10', endLine: '20', text: 'src/app.mjs:10-20' },
  ])
  // Quoted, linked and fenced text stays as written.
  assert.deepEqual(fileLineRefs(rendered('`foo.md:3`')).length, 1)
  assert.deepEqual(fileLineRefs(rendered('[x](https://example.com/a.md:3)')), [])
  assert.deepEqual(fileLineRefs(rendered('```\nfoo.md:3\n```')), [])
})

test('a match never starts inside a name or a path', () => {
  assert.deepEqual(fileLineRefs(rendered('see todo-nov23.md:12')), [{ file: 'todo-nov23.md', line: '12', endLine: undefined, text: 'todo-nov23.md:12' }])
  for (const ref of fileLineRefs(rendered('see /a/b/c-d.e-f.md:2 and ~/g-h/i-j.md:5'))) {
    assert.ok(ref.file.startsWith('/') || ref.file.startsWith('~/'), JSON.stringify(ref))
  }
})

test('the fixed reference and a bare absolute path both route to the Markdown viewer with the whole path', () => {
  const withLine = rendered('see /Users/you/work/ops/ops/todo-nov23.md:12').querySelector(MARKDOWN_CHIP_SELECTOR)
  assert.deepEqual(markdownChipSource(withLine), { path: '/Users/you/work/ops/ops/todo-nov23.md', url: undefined })
  const bare = rendered('see /Users/you/work/ops/ops/todo-nov23.md now').querySelector(MARKDOWN_CHIP_SELECTOR)
  assert.ok(bare?.matches('.ref-chip[data-file-ref]'), bare?.outerHTML)
  assert.deepEqual(markdownChipSource(bare), { path: '/Users/you/work/ops/ops/todo-nov23.md', url: undefined })
})

const { convertChatEvent } = await import('../src/fleet/convert-chat-event.mjs')
const { renderActivityGroup } = await import('../src/fleet/activity-render.mjs')
const ctx = { agentLabel: id => id, getNickClass: () => '', getAgents: () => [], renderMarkdown }

// A later activity shares the card. The cited file belongs to the actual text event.
function activityBody(arg, attachments = []) {
  const event = (id, arg, inline_attachments = []) => convertChatEvent({
    id, type: 'activity', from: 'fleet:reviewer', timestamp: '2026-01-01T12:00:00Z',
    metadata: { tool: '_text', arg, inline_attachments },
  })
  const body = document.createElement('div')
  body.innerHTML = autoDereferenceChatHtml(renderActivityGroup([event(41, arg, attachments), event(42, 'Later activity.')], ctx))
  return body
}

const leanPath = '/Users/example/work/second-project/scratch/Example.lean'
const citation = leanPath + ':23'

test('the italicized Lean citation opens the whole path at its cited line on the sending event', () => {
  const body = activityBody('The reviewer reports a checked result. *' + citation + '*')
  const anchor = body.querySelector('em a[href]')
  assert.ok(anchor, body.querySelector('.pretty-msg-body')?.innerHTML)
  assert.equal(anchor.textContent, citation)
  assert.deepEqual(Object.fromEntries(new URL(anchor.href).searchParams), {
    path: leanPath, event: '41', render: 'lean', line: '23',
  })
  assert.equal(new URL(anchor.href).hash, '#L23')
})

test('stored missing-literal-filename Lean attachment opens at the location on its own event', () => {
  const att = { type: 'file', id: 0, label: 'Lean declaration', name: 'Example.lean:23',
    path: citation, broken: true, error: 'no file at ' + citation + ' as seen from this process (cwd /app)' }
  const body = activityBody('The reviewer reports a checked result. {{att:0}}', [att])
  const anchor = body.querySelector('.pretty-msg-body a[href]')
  assert.ok(anchor, body.querySelector('.pretty-msg-body')?.innerHTML)
  assert.equal(new URL(anchor.href).searchParams.get('event'), '41')
  assert.equal(new URL(anchor.href).searchParams.get('path'), leanPath)
  assert.equal(new URL(anchor.href).hash, '#L23')
  assert.equal(activityBody('{{att:0}}', [{ ...att, error: 'upload refused' }]).querySelector('.pretty-msg-body a'), null)
})

test('ordinary chat keeps the exact source location and excludes external links and fenced examples', async () => {
  const { renderChatLine } = await import('../src/fleet/chat-render.mjs')
  const body = document.createElement('div')
  const message = convertChatEvent({ id: 65, type: 'chat', from: 'fleet:reviewer',
    timestamp: '2026-01-01T12:00:00Z',
    text: `*${citation}* and [external](https://example.test/Proof.lean:12)\n\n\`\`\`\n${citation}\n\`\`\`` })
  body.innerHTML = autoDereferenceChatHtml(renderChatLine(message, {
    ...ctx, isHumanId: () => false, getTasks: () => [], sendTargets: [],
  }))
  const citations = body.querySelectorAll('a.file-line-ref')
  assert.equal(citations.length, 1)
  assert.equal(new URL(citations[0].href).searchParams.get('event'), '65')
  assert.equal(citations[0].dataset.fileEvent, '65')
  assert.ok(body.querySelector('a[href="https://example.test/Proof.lean:12"]'))
  assert.ok(body.querySelector('pre')?.textContent.includes(citation))
})
