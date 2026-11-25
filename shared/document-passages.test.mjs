import test from 'node:test'
import assert from 'node:assert/strict'
import { documentBlocks, documentPassages } from './document-passages.mjs'

const doc = [
  '# Shrinkage',           // 1
  '',                      // 2
  'The estimator is a weighted', // 3
  'combination of the mean and zero.', // 4
  '',                      // 5
  'Its bias grows with mu.', // 6
  '',                      // 7
  'Its variance shrinks.', // 8
  '',                      // 9
  'Unrelated text about plots.', // 10
  '',                      // 11
  'Bias and variance together, again.', // 12
].join('\n')

test('paragraphs are runs of non-blank lines, with their first and last line', () => {
  assert.deepEqual(documentBlocks(doc).map(b => [b.start, b.end]), [[1, 1], [3, 4], [6, 6], [8, 8], [10, 10], [12, 12]])
})

test('a passage is where every term is, at the line it starts', () => {
  const hits = documentPassages(doc, ['bias', 'variance'])
  assert.deepEqual(hits.map(h => [h.line, h.endLine]), [[12, 12], [6, 8]])
})

test('terms more than three paragraphs apart are not a passage', () => {
  assert.deepEqual(documentPassages(doc, ['shrinkage', 'plots']), [])
})

test('the phrase itself ranks first', () => {
  const hits = documentPassages(doc, ['weighted', 'combination'], 'weighted combination')
  assert.equal(hits[0].line, 3)
  assert.ok(hits[0].score >= 80)
})

test('bounded passages preserve later higher scores and earliest ties', () => {
  const text = ['alpha', 'beta', 'beta alpha', ...Array(8).fill('alpha beta')].join('\n\n')
  for (const phrase of ['', 'alpha beta', 'absent']) {
    const all = documentPassages(text, ['alpha', 'beta'], phrase)
    for (const limit of [1, 3, 20]) assert.deepEqual(documentPassages(text, ['alpha', 'beta'], phrase, limit), all.slice(0, limit))
  }
})
