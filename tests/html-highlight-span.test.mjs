import assert from 'node:assert/strict'
import test from 'node:test'
import { locateSpanInLine, normalizeWithMap, spanFromCharHits } from '../src/htmlHighlightSpan.mjs'
import { formatAnnotationRef } from '../mcp-server/format-annotation.mjs'

// Skip's instance: in a markdown doc he marked the span
// "their history; and source ranges" inside a longer paragraph.
// The annotation captured the whole enclosing paragraph instead.
const PARAGRAPH = 'Projects keep their history; and source ranges tell agents where to look when something breaks.'
const SPAN = 'their history; and source ranges'

test('locateSpanInLine finds the exact marked span inside the paragraph', () => {
  const found = locateSpanInLine(PARAGRAPH, SPAN)
  assert.ok(found, 'span should be found')
  assert.equal(PARAGRAPH.slice(found.hlStart, found.hlEnd), SPAN)
  assert.equal(found.hlStart, PARAGRAPH.indexOf(SPAN))
})

test('locateSpanInLine tolerates whitespace differences between selection and line', () => {
  const found = locateSpanInLine(PARAGRAPH, 'their   history;\nand source  ranges')
  assert.ok(found, 'span with different whitespace should still be found')
  assert.equal(PARAGRAPH.slice(found.hlStart, found.hlEnd), SPAN)
})

test('locateSpanInLine returns null when the span is absent (fallback keeps whole line)', () => {
  assert.equal(locateSpanInLine(PARAGRAPH, 'no such span here'), null)
})

test('locateSpanInLine flags repeated spans as ambiguous rather than reading as exact', () => {
  const found = locateSpanInLine('cats and cats and cats', 'cats')
  assert.ok(found)
  assert.equal(found.occurrences, 3)
})

test('spanFromCharHits maps stroke hits to columns of the full line text', () => {
  const raw = PARAGRAPH
  const start = PARAGRAPH.indexOf(SPAN)
  const hits = raw.split('').map((_, i) => i >= start && i < start + SPAN.length)
  const result = spanFromCharHits(raw, hits)
  assert.equal(result.content, PARAGRAPH)
  assert.equal(result.hlStart, start)
  assert.equal(result.hlEnd, start + SPAN.length)
  assert.equal(result.span, SPAN)
})

test('spanFromCharHits normalizes whitespace the same way rendered text does', () => {
  const raw = 'Projects  keep\ntheir   history;  and source ranges.'
  const { text } = normalizeWithMap(raw)
  assert.equal(text, 'Projects keep their history; and source ranges.')
  const spanStart = text.indexOf('their history;')
  // Mark every raw char that survives into the normalized span region.
  const { rawIndexOf } = normalizeWithMap(raw)
  const hits = raw.split('').map(() => false)
  rawIndexOf.forEach((rawIdx, normIdx) => {
    if (normIdx >= spanStart && normIdx < spanStart + 'their history;'.length) hits[rawIdx] = true
  })
  const result = spanFromCharHits(raw, hits)
  assert.equal(result.content, text)
  assert.equal(result.span, 'their history;')
})

test('spanFromCharHits with no hits leaves columns absent (whole-line fallback)', () => {
  const result = spanFromCharHits(PARAGRAPH, PARAGRAPH.split('').map(() => false))
  assert.equal(result.content, PARAGRAPH)
  assert.equal(result.hlStart, null)
  assert.equal(result.hlEnd, null)
})

test('annotation display brackets only the marked span in context, not the paragraph', () => {
  const found = locateSpanInLine(PARAGRAPH, SPAN)
  assert.ok(found)
  const refData = {
    type: 'highlight',
    color: 'yellow',
    file: 'README.md',
    sourceLines: [{
      line: 36,
      content: PARAGRAPH,
      file: 'README.md',
      highlighted: true,
      hlStart: found.hlStart,
      hlEnd: found.hlEnd,
    }],
  }
  const out = formatAnnotationRef(refData)
  assert.match(out, /⟦their history; and source ranges⟧/)
  // The whole paragraph must NOT be wrapped: context stays outside the brackets.
  assert.doesNotMatch(out, new RegExp(`⟦${PARAGRAPH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}⟧`))
})

test('annotation display without span columns captures the whole paragraph (the reported bug)', () => {
  const refData = {
    type: 'highlight',
    color: 'yellow',
    file: 'README.md',
    sourceLines: [{ line: 36, content: PARAGRAPH, file: 'README.md', highlighted: true }],
  }
  const out = formatAnnotationRef(refData)
  assert.match(out, new RegExp(`⟦${PARAGRAPH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}⟧`))
})
