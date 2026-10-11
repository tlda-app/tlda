/**
 * A selection in a rendered chat message maps back to the markdown behind it.
 *
 * Rendered by the chat's own renderer (src/fleet/utils.mjs), not a stand-in:
 * the mapping depends on exactly what that renderer emits — which runs are
 * text, which pieces are atoms, what it records on them. Node has no loader
 * for the renderer's katex stylesheet, so .css imports load as empty modules.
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
// The renderer's imports read the server-injected config at load; a test page
// has to carry one the way a served page does.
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
globalThis.fetch = async () => ({ ok: false, json: async () => ({}) })

// The chat's store graph starts polling intervals at import that would keep
// the process alive after the verdicts; neuter them for the import (same as
// tests/chat-rename-keeps-buffer.test.mjs). Rendering depends on no timer.
const realSetInterval = globalThis.setInterval
globalThis.setInterval = () => ({})
const { renderMarkdown, esc } = await import('../src/fleet/utils.mjs')
const { sourceSpanForRange } = await import('../src/fleet/chat-source-map.mjs')
globalThis.setInterval = realSetInterval

function rendered(source) {
  const body = document.createElement('span')
  body.className = 'message-body'
  body.innerHTML = renderMarkdown(esc(source))
  document.body.replaceChildren(body)
  return body
}

/** The text node that renders `needle`, outside atoms. */
function textNodeWith(body, needle) {
  const walker = document.createTreeWalker(body, 4)
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.parentElement.closest('[data-md-src], template')) continue
    if (n.data.includes(needle)) return n
  }
  throw new Error(`no rendered text contains ${JSON.stringify(needle)}: ${body.innerHTML}`)
}

/** A range over `needle` as it appears in the rendering. */
function selectText(body, needle) {
  const node = textNodeWith(body, needle)
  const at = node.data.indexOf(needle)
  const range = document.createRange()
  range.setStart(node, at)
  range.setEnd(node, at + needle.length)
  return range
}

/** A range from the start of `from` to the end of `to`, across nodes. */
function selectBetween(body, from, to) {
  const a = textNodeWith(body, from)
  const b = textNodeWith(body, to)
  const range = document.createRange()
  range.setStart(a, a.data.indexOf(from))
  range.setEnd(b, b.data.indexOf(to) + to.length)
  return range
}

const yank = (source, range, body) => sourceSpanForRange(body, source, range).text

test('a word of plain prose is exactly that word', () => {
  const source = 'We should cut the matrix slide.'
  const body = rendered(source)
  assert.equal(yank(source, selectText(body, 'matrix slide'), body), 'matrix slide')
})

test('all of a bold run comes back with its asterisks', () => {
  const source = 'keep **this part** please'
  const body = rendered(source)
  assert.equal(yank(source, selectText(body, 'this part'), body), '**this part**')
})

test('part of a bold run is just those characters', () => {
  const source = 'keep **this part** please'
  const body = rendered(source)
  assert.equal(yank(source, selectText(body, 'is pa'), body), 'is pa')
})

test('inline code comes back with its backticks', () => {
  const source = 'run `npm test` first'
  const body = rendered(source)
  assert.equal(yank(source, selectText(body, 'npm test'), body), '`npm test`')
})

test('a link comes back as markdown, target included', () => {
  const source = 'see [the docs](https://example.com/a) here'
  const body = rendered(source)
  assert.equal(yank(source, selectText(body, 'the docs'), body), '[the docs](https://example.com/a)')
})

test('inline math comes back as its TeX source', () => {
  const source = 'so $x^2 + y^2$ is the norm'
  const body = rendered(source)
  const range = document.createRange()
  range.selectNodeContents(body.querySelector('.katex'))
  assert.equal(yank(source, range, body), '$x^2 + y^2$')
})

test('display math written with \\[ \\] comes back with those delimiters', () => {
  const source = 'Then\n\\[ \\int_0^1 f(x)\\,dx \\]\nfollows.'
  const body = rendered(source)
  const range = document.createRange()
  range.selectNodeContents(body.querySelector('.katex-display') || body.querySelector('[data-md-core]'))
  assert.equal(yank(source, range, body), '\\[ \\int_0^1 f(x)\\,dx \\]')
})

test('a selection inside a code block takes the whole fence', () => {
  const source = 'Try:\n\n```js\nconst a = 1\n```\n\ndone'
  const body = rendered(source)
  // Highlighted code is spans of tokens; any text inside it will do.
  const text = document.createTreeWalker(body.querySelector('pre code'), 4).nextNode()
  const range = document.createRange()
  range.setStart(text, 1)
  range.setEnd(text, 3)
  assert.equal(yank(source, range, body), '```js\nconst a = 1\n```')
})

test('prose around math maps exactly on both sides', () => {
  const source = 'the value $\\alpha$ grows fast'
  const body = rendered(source)
  assert.equal(yank(source, selectBetween(body, 'value', 'grows'), body), 'value $\\alpha$ grows')
})

test('a selection across list items keeps the first marker', () => {
  const source = 'Plan:\n\n- first thing\n- second thing\n'
  const body = rendered(source)
  assert.equal(yank(source, selectBetween(body, 'first', 'second thing'), body), '- first thing\n- second thing')
})

test('content the source does not contain widens the span rather than dropping it', () => {
  const source = 'before middle after'
  const body = rendered(source)
  // A chip the renderer added, standing between two runs of real text.
  const chip = document.createElement('span')
  chip.textContent = 'NOT-IN-SOURCE'
  const node = textNodeWith(body, 'middle')
  node.replaceWith(document.createTextNode('before '), chip, document.createTextNode(' after'))
  const range = document.createRange()
  range.selectNodeContents(chip)
  const span = sourceSpanForRange(body, source, range)
  assert.equal(span.exact, false)
  assert.ok(span.text.includes('middle'), `widened span ${JSON.stringify(span.text)} covers the unplaced content`)
})
