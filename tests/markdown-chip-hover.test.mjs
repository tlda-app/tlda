import assert from 'node:assert/strict'
import test from 'node:test'
import { findMarkdownChipShape } from '../src/shapes/markdown-chip-hover.mjs'

const page = (id, source, project = 'notes', meta = {}) => ({ id, type: 'html-page', props: { source, url: `/docs/${project}/index.html?t=123` }, meta })

test('markdown hover finds the existing project document with its exact source identity', () => {
  const wanted = page('wanted', 'chapters/notes.md')
  const shapes = [page('other', 'notes.md'), page('other-project', 'chapters/notes.md', 'other'), wanted]
  assert.equal(findMarkdownChipShape(shapes, './chapters/notes.md', 'notes'), wanted)
  assert.equal(findMarkdownChipShape(shapes, '/checkout/chapters/notes.md', 'notes', '/checkout'), wanted)
  assert.equal(findMarkdownChipShape(shapes, '/another/chapters/notes.md', 'notes', '/checkout'), null)
  assert.equal(findMarkdownChipShape(shapes, 'missing/notes.md', 'notes'), null)
})

test('exact shared source metadata works without a checkout lookup; ambiguous or non-markdown references do not', () => {
  const wanted = page('shared', 'imports/document.md', 'notes', { sharedDocPath: '/remote/document.md' })
  assert.equal(findMarkdownChipShape([wanted], '/remote/document.md', 'notes'), wanted)
  assert.equal(findMarkdownChipShape([wanted, { ...wanted, id: 'duplicate' }], '/remote/document.md', 'notes'), null)
  assert.equal(findMarkdownChipShape([page('text', 'notes.txt')], 'notes.txt', 'notes'), null)
  assert.equal(findMarkdownChipShape([page('bad', '../notes.md')], '../notes.md', 'notes'), null)
})

test('click-materialized files retain their original absolute source and exact output identity', () => {
  const clicked = page('clicked', 'imports/notes.md', 'notes', {
    materializedDoc: 'notes', materializedFile: 'imports/notes.html', materializedSourcePath: '/authors/work/notes.md',
  })
  assert.equal(findMarkdownChipShape([clicked], '/authors/work/notes.md', 'notes'), clicked)
  assert.equal(findMarkdownChipShape([clicked], '/others/work/notes.md', 'notes'), null)
  assert.equal(findMarkdownChipShape([clicked], '/authors/work/notes.md', 'other'), null)
  const old = { ...clicked, props: {}, meta: { materializedDoc: 'notes', materializedFile: 'imports/notes.html' } }
  assert.equal(findMarkdownChipShape([old], 'imports/notes.md', 'notes'), old)
})

// Skip, 2026-11-23, on a bare `todo-nov23.md` path in chat: "that garbage …
// sure as fuck isn't an annotation viewer." Every chip kind that names a
// Markdown file goes to the viewer, not to the raw-lines file preview.
test('every chat chip kind that names a Markdown file routes to the Markdown viewer', async () => {
  const { JSDOM } = await import('jsdom')
  const { markdownChipSource, MARKDOWN_CHIP_SELECTOR } = await import('../src/shapes/markdown-chip-hover.mjs')
  const { autoDereferenceChatHtml } = await import('../src/fleet/reference-preview.mjs')
  const { document } = new JSDOM('<!doctype html><body></body>').window
  const chipFor = html => {
    document.body.innerHTML = html
    return document.body.querySelector(MARKDOWN_CHIP_SELECTOR)
  }
  // The chips the chat renderer makes from a bare path, as in his message.
  const bare = chipFor(autoDereferenceChatHtml('see /Users/you/work/ops/todo-nov23.md.'))
  assert.deepEqual(markdownChipSource(bare), { path: '/Users/you/work/ops/todo-nov23.md', url: undefined })
  const withLine = chipFor(autoDereferenceChatHtml('see notes/plan.md:12'))
  assert.equal(markdownChipSource(withLine)?.path, 'notes/plan.md')
  assert.equal(markdownChipSource(chipFor('<span class="file-line-ref" data-file="notes/plan.md" data-line="12">notes/plan.md:12</span>'))?.path, 'notes/plan.md')
  assert.deepEqual(markdownChipSource(chipFor('<span class="ref-chip ref-chip-doc" data-path="/r/a.md" data-url="/api/file?path=%2Fu%2Fa.md">a.md</span>')), { path: '/r/a.md', url: '/api/file?path=%2Fu%2Fa.md' })
  assert.equal(markdownChipSource(chipFor('<span class="md-file-card" data-path="/r/b.markdown"><span class="md-file-chip">b</span></span>'))?.path, '/r/b.markdown')
  // Other files keep their own preview.
  assert.equal(markdownChipSource(chipFor(autoDereferenceChatHtml('see src/app.mjs:4'))), null)
  assert.equal(markdownChipSource(chipFor('<span class="file-line-ref" data-file="a.py" data-line="1">a.py:1</span>')), null)
})
