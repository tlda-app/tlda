import assert from 'node:assert/strict'
import test from 'node:test'

import { buildCompletionForUnits } from './build-worker.mjs'

// The worker records the build phase after the final publish. A queue that
// drained with failed units published what rendered and left the rest
// standing: recording `built` for that reads success on the served surface,
// which is how a fully-stubbed book reported green on 2026-09-29.
test('a build with no failed units completes built', () => {
  assert.deepEqual(buildCompletionForUnits([]), { state: 'built', result: { ok: true } })
  assert.deepEqual(buildCompletionForUnits(null), { state: 'built', result: { ok: true } })
})

test('a build with failed units completes partial and names them', () => {
  const completion = buildCompletionForUnits(['chapters/one.qmd', 'decks/two-slides.qmd'])
  assert.equal(completion.state, 'partial')
  assert.equal(completion.result.ok, false)
  assert.deepEqual(completion.result.failedUnits, ['chapters/one.qmd', 'decks/two-slides.qmd'])
  assert.match(completion.result.reason, /chapters\/one\.qmd/)
})
