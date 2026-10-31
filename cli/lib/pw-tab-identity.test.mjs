import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveMyTab } from './pw.mjs'

// Tab identity after the app under test navigates: the fleet app rewrites
// document.title and drops unknown query parameters on redirect, erasing the
// pwtab marker from BOTH places it is stamped. Before this fallback existed,
// every verb after a goto failed to find the tab it had just navigated and
// claimed a fresh blank one instead. These are the resolution rules that keep
// a navigated tab findable without ever claiming someone else's.

const KEY = 'fleet_test'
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

test('recorded last URL resolves uniquely once the app erased the marker', () => {
  const tabs = [
    tab(0, 'Prediction, Inference, and Causality I', 'https://x.test/static/', true),
    tab(1, 'pwtab=other_agent', 'about:blank'),
  ]
  assert.equal(resolveMyTab(tabs, { key: KEY, lastUrl: 'https://x.test/static/' })?.index, 0)
})

test('recorded last URL matching two tabs resolves nothing (never guess)', () => {
  const tabs = [
    tab(0, 'Book A', 'https://x.test/static/', true),
    tab(1, 'Book B', 'https://x.test/static/'),
  ]
  assert.equal(resolveMyTab(tabs, { key: KEY, lastUrl: 'https://x.test/static/' }), undefined)
})

test('stale recorded URL resolves nothing', () => {
  const tabs = [tab(0, 'Book', 'https://x.test/other', true)]
  assert.equal(resolveMyTab(tabs, { key: KEY, lastUrl: 'https://x.test/static/' }), undefined)
})

test('a live marker beats the recorded URL of a different tab', () => {
  const tabs = [
    tab(0, 'Book A', 'https://x.test/static/'),
    tab(1, 'Classroom', `https://x.test/?pwtab=${KEY}`, true),
  ]
  assert.equal(resolveMyTab(tabs, { key: KEY, lastUrl: 'https://x.test/static/' })?.index, 1)
})

test('another agent\'s marker never resolves as mine', () => {
  const tabs = [tab(0, 'pwtab=someone_else', 'about:blank', true)]
  assert.equal(resolveMyTab(tabs, { key: KEY, lastUrl: null }), undefined)
})
