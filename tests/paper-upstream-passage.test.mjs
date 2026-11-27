// The published reader's labels for what a card shows. A check's badge names
// the revision its evidence is for; another project's passage is the current
// revision when published, an author mapping, never checked.
import assert from 'node:assert/strict'
import test from 'node:test'
import { leanCheckSummary, leanInterfacePage, upstreamPassagePage } from '../src/classroom/paperLeanSource.tsx'

const A = 'a1'.repeat(20), B = 'b2'.repeat(20), UP = '7'.repeat(40)
const check = (over = {}) => ({ status: 'checked', label: 'thm:x', name: 'Claims.x', statement: 'True', assumes: [], admitted: false, part: null, error: null,
  toolchain: 'leanprover/lean4:v4.36.0', checkedRevision: A, checkedSha256: 'e'.repeat(64), checkedAt: '2026-11-27T10:00:00Z', currentSha256: 'e'.repeat(64), currentRevision: B, ...over })

test('a checked badge names the revision it was checked at, and never a later one', () => {
  assert.equal(leanCheckSummary(check()).text, `Checked at ${A.slice(0, 12)}`)
  assert.equal(leanCheckSummary(check({ assumes: ['Claims.y'] })).text, `Checked at ${A.slice(0, 12)} · assumes Claims.y`)
  const view = leanInterfacePage({ check: check(), name: 'Theorem 1', label: 'thm:x', revision: B })
  assert.match(view.html, new RegExp(`data-status="checked">Checked at ${A.slice(0, 12)}<`))
  assert.ok(!view.html.includes(`Checked at ${B.slice(0, 12)}`), 'the paper\'s own later revision is never named as checked')
  assert.match(leanCheckSummary(check({ status: 'stale' })).text, new RegExp(`^Stale: checked at revision ${A.slice(0, 12)}; the Lean file has changed since$`))
})

test('another project\'s passage is labelled current when published, an author mapping, not checked', () => {
  const passage = { project: 'up-proj', label: 'thm:base', revision: UP, number: '2', page: 2, file: `upstream/up-proj@7777777/main-page-2.svg`, sha256: 'f'.repeat(64), yTop: 74.9, yBottom: 104.9 }
  const view = upstreamPassagePage({ passage, svg: '<svg viewBox="0 0 612 792"><text>upstream page two</text></svg>' })
  assert.equal(view.title, 'up-proj · #2')
  assert.equal(view.line, `current revision ${UP.slice(0, 12)} when published · author mapping, not checked`)
  assert.match(view.html, new RegExp(`data-upstream-revision="${UP}"`))
  assert.match(view.html, /src="data:image\/svg\+xml;base64,/)
  assert.doesNotMatch(view.html.replace('not checked', ''), /checked/i, 'nothing on the card calls it checked')
})
