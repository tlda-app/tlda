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

test('a fresh visible hint boosts ahead of stale and rest, never ahead of the change set', () => {
  assert.deepEqual(
    orderQmdRenderQueue(ROOTS, {
      changedFiles: ['chapters/one.qmd'],
      staleByDependency: ['chapters/two.qmd'],
      visibleSources: ['decks/one-slides.qmd'],
    }),
    ['chapters/one.qmd', 'decks/one-slides.qmd', 'chapters/two.qmd', 'index.qmd'],
  )
  // The hint loses to the change set even when they disagree.
  assert.deepEqual(
    orderQmdRenderQueue(ROOTS, {
      changedFiles: ['chapters/two.qmd'],
      visibleSources: ['chapters/two.qmd', 'index.qmd'],
    })[0],
    'chapters/two.qmd',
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
      visibleSources: ['missing.qmd'],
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
