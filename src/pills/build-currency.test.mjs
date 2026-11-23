import test from 'node:test'
import assert from 'node:assert/strict'
import { describeBuildCurrency, describeVersionEntry } from './build-currency.mjs'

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

test('the wheel distinguishes queued, running and absent outcomes for the same save', () => {
  assert.equal(describeVersionEntry({ ...sourceOnly, status: 'building' }).text, 'latest save · building…')
  assert.equal(describeVersionEntry({ ...sourceOnly, status: 'building', renderedRevision: sourceOnly.savedRevision }).text, 'latest save · building…')
  assert.equal(describeVersionEntry({ ...sourceOnly, status: 'building', queued: true }).text, 'latest save · queued')
  assert.equal(describeVersionEntry({ ...sourceOnly, status: null }).text, 'latest save · no build recorded')
  assert.equal(describeVersionEntry({ ...sourceOnly, status: 'success' }).text, 'latest save · built, not yet showing here')
  assert.equal(describeVersionEntry({ ...sourceOnly, status: 'success', renderedRevision: sourceOnly.savedRevision }), null)
  assert.equal(describeVersionEntry(sourceOnly), null)
  assert.equal(describeVersionEntry({ ...sourceOnly, status: 'building', renderedRevision: null, renderedSeq: null }).text, 'latest save · building…')
})

test('only recorded supersession gets that word, with behind-head kept distinct', () => {
  assert.equal(describeVersionEntry({ ...sourceOnly, status: 'superseded', reasonCode: 'superseded' }).text, 'latest save · superseded by a newer save')
  assert.equal(describeVersionEntry({ ...sourceOnly, status: 'superseded', reasonCode: 'needs-rebase' }).text, 'latest save · stopped: revision is behind the project head')
  assert.equal(describeVersionEntry({ ...sourceOnly, status: 'unresolved' }).text, 'latest save · build state unavailable')
  assert.equal(describeVersionEntry({ ...sourceOnly, status: 'cancelled', reason: 'operator cancelled' }).text, 'latest save · stopped: operator cancelled')
  assert.equal(describeVersionEntry({ ...sourceOnly, status: 'partial' }).text, 'latest save · some documents failed')
})

test('a compiler error must match both the latest revision and attempt', () => {
  const failure = { ...sourceOnly, status: 'error', reason: 'LaTeX produced 1 error(s)', diagnostics: {
    sourceRevision: sourceOnly.savedRevision, acceptSeq: sourceOnly.savedSeq,
    errorsJson: JSON.stringify([{ message: 'Command \\theHassumption undefined.\nMore detail' }]),
  } }
  assert.equal(describeVersionEntry(failure).text, 'latest save · failed: Command \\theHassumption undefined.')
  assert.equal(describeVersionEntry({ ...failure, diagnostics: { ...failure.diagnostics, sourceRevision: sourceOnly.renderedRevision } }).text, 'latest save · failed: LaTeX produced 1 error(s)')
  assert.equal(describeVersionEntry({ ...failure, savedSeq: sourceOnly.savedSeq + 1 }).text, 'latest save · failed: LaTeX produced 1 error(s)')
  assert.equal(describeVersionEntry({ ...failure, diagnostics: { ...failure.diagnostics, errorsJson: '{' } }).text, 'latest save · failed: LaTeX produced 1 error(s)')
})
