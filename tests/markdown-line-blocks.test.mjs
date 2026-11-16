import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { renderMarkdownColumnHtml } from '../server/lib/build-markdown.mjs'
import { htmlSourceLineElement } from '../src/htmlSourceAnchors.ts'

// The structure of the proposal a line link failed on (testing, 2026-11-16):
// a wrapped numbered list whose item 3 runs over lines 29–32, the paragraph
// after the list at 37 and the next heading at 41. Line 30, inside item 3,
// opened the card at the paragraph and heading after the list.
const source = [
  '# Title', '',
  'Status line one', 'status line two', 'status line three', '',
  '## First section', '',
  'Para a1', 'para a2', 'para a3', 'para a4', '',
  'Para b1', 'para b2', 'para b3', 'para b4', '',
  '## Second section', '',
  '1. Item one, line 21', '   item one, line 22', '   item one, line 23',
  '2. Item two, line 24', '   item two, line 25', '   item two, line 26', '   item two, line 27', '   item two, line 28',
  '3. Item three, line 29', '   item three, line 30', '   item three, line 31', '   item three, line 32',
  '4. Item four, line 33', '   item four, line 34', '   item four, line 35', '',
  'After the list, line 37', 'line 38', 'line 39', '',
  '## Third section, line 41', '',
].join('\n')

const doc = new JSDOM(renderMarkdownColumnHtml({ source, title: 'doc', isTaskDoc: false })).window.document
const lineOf = el => Number(el?.id.match(/^line-(\d+)$/)?.[1] ?? el?.getAttribute('data-source-line'))

test('a line inside a wrapped list item resolves to that item, not to the block after the list', () => {
  const el = htmlSourceLineElement(doc, 'doc.md', 'doc.md', 30)
  assert.equal(el?.tagName, 'LI')
  assert.equal(lineOf(el), 29)
  assert.match(el.textContent, /Item three/)
})

test('a line inside a wrapped paragraph resolves to the paragraph', () => {
  const el = htmlSourceLineElement(doc, 'doc.md', 'doc.md', 11)
  assert.equal(el?.tagName, 'P')
  assert.equal(lineOf(el), 9)
})

test('a block start still resolves to its own marker, and a heading to the heading', () => {
  assert.equal(htmlSourceLineElement(doc, 'doc.md', 'doc.md', 21)?.tagName, 'OL')
  assert.equal(lineOf(htmlSourceLineElement(doc, 'doc.md', 'doc.md', 41)), 41)
  assert.equal(htmlSourceLineElement(doc, 'doc.md', 'doc.md', 41)?.tagName, 'H2')
})

test('a blank line between blocks belongs to no block', () => {
  assert.equal(htmlSourceLineElement(doc, 'doc.md', 'doc.md', 40), null)
})
