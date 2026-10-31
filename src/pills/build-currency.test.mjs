import test from 'node:test'
import assert from 'node:assert/strict'
import { describeBuildCurrency } from './build-currency.mjs'

// A save whose build settled as `not_required` rendered nothing because there
// was nothing for it to render. The pages on screen are the previous
// revision's and are the current ones for that save, so the stamp must not
// call them stale. Measured on `bregman-duality`, which displayed
// `9ff2d79 · not built` over 31 correctly rendered pages.
const sourceOnly = {
  renderedRevision: '56e2650aa0000000000000000000000000000000',
  renderedSeq: 83324,
  savedRevision: '9ff2d79f5c8cc0a63932b710204467d8a1682e75',
  savedSeq: 83325,
  status: 'not_required',
  queued: false,
  lastBuild: '2026-10-31T04:01:28.618Z',
}

test('a settled not_required save is not reported as stale', () => {
  const verdict = describeBuildCurrency(sourceOnly)
  assert.equal(verdict.state, 'source-only')
  assert.equal(verdict.loud, false)
  assert.match(verdict.label, /produced no render/)
})

// The counterfactual: the same divergence without the `not_required` outcome
// must still be loud. If this passes while the test above also passes, the new
// branch is reading the build status rather than silencing divergence.
test('the same divergence with no settled outcome is still loud', () => {
  const verdict = describeBuildCurrency({ ...sourceOnly, status: null })
  assert.equal(verdict.state, 'stale-dead')
  assert.equal(verdict.loud, true)
})

// `not_required` is written transiently before the aggregate settles, so a
// queued build keeps the divergence visible rather than claiming currency.
test('not_required with a queued build is not treated as settled', () => {
  const verdict = describeBuildCurrency({ ...sourceOnly, queued: true })
  assert.notEqual(verdict.state, 'source-only')
})

test('an equal rendered and saved revision is still current', () => {
  const verdict = describeBuildCurrency({
    ...sourceOnly,
    renderedRevision: sourceOnly.savedRevision,
    renderedSeq: sourceOnly.savedSeq,
  })
  assert.equal(verdict.state, 'current')
  assert.equal(verdict.loud, false)
})
