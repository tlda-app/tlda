import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveViewAnchors, selectViewBlocks } from './document-view.mjs'

const blocks = [
  { tag: 'h2', text: 'Section', sourceLine: 10, sourceEndLine: 10 },
  { tag: 'p', text: 'First paragraph', sourceLine: 12, sourceEndLine: 14 },
  { tag: 'p', text: 'Included paragraph', sourceFile: 'include.qmd', sourceLine: 13, sourceEndLine: 16 },
  { tag: 'p', text: 'Second paragraph', sourceLine: 16, sourceEndLine: 18 },
  { tag: 'h3', text: 'Child', sourceLine: 20, sourceEndLine: 20 },
  { tag: 'h2', text: 'Next section', sourceLine: 25, sourceEndLine: 25 },
]

test('an interior source line selects its paragraph, not the enclosing heading or included file', () => {
  assert.deepEqual(selectViewBlocks(blocks, { startLine: 13, endLine: 13 }).blocks, [blocks[1]])
  assert.deepEqual(resolveViewAnchors(blocks, { startLine: 17, endLine: 17 }), { startIndex: 3, endIndex: 4 })
  assert.deepEqual(selectViewBlocks(blocks, { startLine: 12, endLine: 18 }).blocks, blocks.slice(1, 4))
})

test('missing or nonoverlapping source anchors refuse instead of selecting the whole document', () => {
  assert.match(resolveViewAnchors(blocks.map(({ tag, text }) => ({ tag, text })), { startLine: 13, endLine: 13 }).error,
    /no source-line anchors/)
  assert.match(resolveViewAnchors(blocks, { startLine: 23, endLine: 23 }).error, /no rendered source block/)
})

test('heading selection keeps the full section and requires an unambiguous heading', () => {
  assert.deepEqual(selectViewBlocks(blocks, { heading: 'Section' }).blocks, blocks.slice(0, 5))
  assert.match(resolveViewAnchors([...blocks, blocks[0]], { heading: 'Section' }).error, /matches 2 headings/)
})
