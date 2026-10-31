import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveMyTab, probeCandidate, tabStamp, isMyStamp } from './pw.mjs'

// Tab identity after the app under test navigates: the fleet app rewrites
// document.title and drops unknown query parameters on redirect, erasing the
// pwtab marker from BOTH places it is stamped. Ownership is therefore never
// inferred from a URL — a recorded URL matched another agent's tab that
// happened to sit at it. The durable identity is the recorded tab index
// plus a per-claim nonce stamped into that tab's window.name: the index
// says which single tab may be probed, the stamp read back from it proves
// it is still the claimed tab.

const KEY = 'fleet_test'
const NONCE = 'abc123nonce'
const tab = (index, title, url, current = false) => ({ index, title, url, current })

test('marker in title (freshly claimed blank tab) resolves', () => {
  const tabs = [tab(0, 'Some Book', 'https://x.test/'), tab(1, `pwtab=${KEY}`, 'about:blank', true)]
  assert.equal(resolveMyTab(tabs, { key: KEY })?.index, 1)
})

test('marker in URL query resolves after a goto that preserved it', () => {
  const tabs = [tab(0, 'Classroom', `https://x.test/?pwtab=${KEY}&pw=1`, true)]
  assert.equal(resolveMyTab(tabs, { key: KEY })?.index, 0)
})

test('name parameter (setup-stamped identity) resolves', () => {
  const tabs = [tab(0, 'Book', `https://x.test/?project=p&name=${KEY}`, true)]
  assert.equal(resolveMyTab(tabs, { key: KEY })?.index, 0)
})

test('an unmarked tab never resolves by URL alone', () => {
  const tabs = [tab(0, 'Prediction, Inference, and Causality I', 'https://x.test/static/', true)]
  assert.equal(resolveMyTab(tabs, { key: KEY }), undefined)
})

test('explicit foreign ownership at the recorded index and URL is never probed or claimed', () => {
  // The exact regression from review: sole tab is another agent's, at the
  // very URL and index my record holds.
  const tabs = [tab(7, 'pwtab=other_agent', 'https://example.test/course', true)]
  assert.equal(resolveMyTab(tabs, { key: KEY }), undefined)
  assert.equal(probeCandidate(tabs, { key: KEY, lastIndex: 7 }), undefined)
})

test('closed-owner replacement: an unrelated unmarked tab at my recorded index is only a probe candidate, and only my nonce accepts it', () => {
  // My tab closed; an unrelated tab now occupies its index at the same URL.
  const tabs = [tab(3, 'Some Book', 'https://x.test/static/', true)]
  assert.equal(resolveMyTab(tabs, { key: KEY }), undefined, 'no marker, no claim')
  assert.equal(probeCandidate(tabs, { key: KEY, lastIndex: 3 })?.index, 3, 'the recorded index may be probed')
  // Its window.name is empty or foreign: the probe must not accept it.
  assert.equal(isMyStamp('""', KEY, NONCE), false, 'empty window.name is not my stamp')
  assert.equal(isMyStamp(`"${tabStamp('other_agent', NONCE)}"`, KEY, NONCE), false, 'another agent\'s stamp is not mine')
  assert.equal(isMyStamp(`"pwtab:${KEY}"`, KEY, NONCE), false, 'a nonce-less stamp is not this claim\'s')
  assert.equal(isMyStamp(`"${tabStamp(KEY, 'stale_nonce')}"`, KEY, NONCE), false, 'a previous claim\'s stamp is not this claim\'s')
  // And the genuine tab, still carrying this claim's stamp, is accepted.
  assert.equal(isMyStamp(`"${tabStamp(KEY, NONCE)}"`, KEY, NONCE), true)
})

test('probe candidate excludes free parked windows and unrecorded indexes', () => {
  const tabs = [tab(2, '', 'about:blank'), tab(4, 'Book', 'https://x.test/')]
  assert.equal(probeCandidate(tabs, { key: KEY, lastIndex: 2 }), undefined, 'parked pool stock is claimed via the pool, not probed')
  assert.equal(probeCandidate(tabs, { key: KEY, lastIndex: 9 }), undefined, 'no tab at the recorded index')
  assert.equal(probeCandidate(tabs, { key: KEY, lastIndex: null }), undefined, 'no recorded index, no probe')
  assert.equal(probeCandidate(tabs, { key: KEY, lastIndex: 4 })?.index, 4)
})

test('another agent\'s marker never resolves as mine', () => {
  const tabs = [tab(0, 'pwtab=someone_else', 'about:blank', true)]
  assert.equal(resolveMyTab(tabs, { key: KEY }), undefined)
})

test('no nonce recorded, no stamp can match', () => {
  assert.equal(tabStamp(KEY, null), null)
  assert.equal(isMyStamp(`"pwtab:${KEY}:"`, KEY, null), false)
})
