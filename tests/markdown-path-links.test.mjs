import assert from 'node:assert/strict'
import test from 'node:test'
import { renderMarkdownColumnHtml } from '../server/lib/build-markdown.mjs'

// A Markdown file named in a Markdown document's prose is linked by the
// renderer's linkify, which reads `.md` as a country domain. The link must
// name the project's page for that file, the target the document preview's
// eye and click already handle, never a web host called `notes.md`.
test('a bare .md file name in prose links to the project page, not a web host', () => {
  const source = [
    '# Notes',
    '',
    'See md-11k.md and md-74k.md:12, or https://example.org/notes.md.',
    '',
  ].join('\n')
  const html = renderMarkdownColumnHtml({ source, title: 'Notes', projectName: 'md-check', sourceFile: 'main.md', mainFile: 'main.md' })
  const hrefs = [...html.matchAll(/<a href="([^"]+)">([^<]+)<\/a>/g)].map(m => [m[2], m[1]])
  assert.deepEqual(hrefs, [
    ['md-11k.md', '/docs/md-check/md-11k.html'],
    ['md-74k.md:12', '/docs/md-check/md-74k.html'],
    ['https://example.org/notes.md', 'https://example.org/notes.md'],
  ])
})
