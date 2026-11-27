/**
 * **A source window's Open original goes where its reader can go.**
 *
 * The workspace route `/docs/<source>/app/<page>` admits only a reader who
 * passes `requireRead` (an operator identity). A classroom reader whom the
 * Part admits gets the source's own served page `/docs/<source>/<page>`;
 * a workspace reader keeps `/app/`. Which link is shown is all this decides.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { sourcePartHeader, sourcePartOriginalHref } from './source-part-window.mjs'

const column = { storage: { project: 'notes source', path: 'ch/one.md' } }
const href = html => /class="tlda-open-original" href="([^"]+)"/.exec(html)[1]

test('a reader without workspace rights is linked to the served page, not the workspace', () => {
  const html = sourcePartHeader(column, 'a'.repeat(40), 'ch/one.html', { workspace: false })
  assert.equal(href(html), '/docs/notes%20source/ch/one.html')
  assert.doesNotMatch(href(html), /\/app\//)
})

test('a workspace reader keeps the workspace link', () => {
  const html = sourcePartHeader(column, 'a'.repeat(40), 'ch/one.html', { workspace: true })
  assert.equal(href(html), '/docs/notes%20source/app/ch/one.html')
})

test('the header still names the source, path and revision', () => {
  const html = sourcePartHeader(column, 'b'.repeat(40), 'ch/one.html', { workspace: false })
  assert.match(html, /Live from <b>notes source<\/b> · ch\/one\.md · bbbbbbbbb · read-only/)
  assert.equal(sourcePartOriginalHref({ source: 's', page: 'a b.html', workspace: false }), '/docs/s/a%20b.html')
})
