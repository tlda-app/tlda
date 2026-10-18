import assert from 'node:assert/strict'
import test from 'node:test'
import { EMBED_BASE_MS, EMBED_MAX_MS, embedBudgetMs, embedFailure } from '../src/sticky/embedBudget'

test('the embed budget grows with the element count and is capped', () => {
  assert.equal(embedBudgetMs(0), EMBED_BASE_MS)
  assert.ok(embedBudgetMs(4127) > embedBudgetMs(1000))
  assert.equal(embedBudgetMs(1_000_000), EMBED_MAX_MS)
})

test('a timed-out embed reports what it measured, other failures pass through', () => {
  const timeout = embedFailure(new Error('Carried document layout timed out.'), { elements: 4127, budgetMs: 225_080 }, 225_100.4)
  assert.match((timeout as Error).message, /4127 elements, 225100 ms elapsed of a 225080 ms budget/)
  const other = new Error('A carried document font failed to render.')
  assert.equal(embedFailure(other, { elements: 1, budgetMs: 1 }, 1), other)
})
