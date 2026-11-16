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
