import assert from 'node:assert/strict'
import test from 'node:test'

import { orderQmdRenderQueue } from './incremental-qmd-build.mjs'

const ROOTS = [
  'index.qmd',
  'chapters/one.qmd',
  'chapters/two.qmd',
  'decks/one-slides.qmd',
]

test('the triggering change set drains first, in book order', () => {
  assert.deepEqual(
    orderQmdRenderQueue(ROOTS, { changedFiles: ['chapters/two.qmd', 'index.qmd'] }),
    ['index.qmd', 'chapters/two.qmd', 'chapters/one.qmd', 'decks/one-slides.qmd'],
  )
})

test('stale-by-dependency drains before untouched roots', () => {
  assert.deepEqual(
    orderQmdRenderQueue(ROOTS, { staleByDependency: ['decks/one-slides.qmd'] }),
    ['decks/one-slides.qmd', 'index.qmd', 'chapters/one.qmd', 'chapters/two.qmd'],
  )
})

test('an empty signal keeps book order, and unknown files never enter the queue', () => {
  assert.deepEqual(orderQmdRenderQueue(ROOTS), ROOTS)
  assert.deepEqual(
    orderQmdRenderQueue(ROOTS, {
      changedFiles: ['notes.txt'],
      staleByDependency: ['shared/code.qmd'],
    }),
    ROOTS,
  )
})

test('comparison is by normalized source, so prefixed and handout forms meet', () => {
  assert.deepEqual(
    orderQmdRenderQueue(ROOTS, { changedFiles: ['./chapters/two.qmd'] })[0],
    'chapters/two.qmd',
  )
  assert.deepEqual(
    orderQmdRenderQueue(['chapters/hw.qmd'], { changedFiles: ['chapters/hw.handout.qmd'] }),
    ['chapters/hw.qmd'],
  )
})
