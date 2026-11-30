import assert from 'node:assert/strict'
import test from 'node:test'

import { isViewedFromViewing } from './build-dispatch.mjs'
import { createViewingPresence } from './viewing-presence.mjs'

const SKIP = 'fleet:skip'

test('a second tab neither overwrites nor erases the tab watching a build', () => {
  const presence = createViewingPresence()
  const tab1 = {}
  const tab2 = {}
  const viewed = project => isViewedFromViewing(presence.connectionContexts(), project)

  presence.report(tab1, SKIP, { doc: 'homework-07' })
  presence.report(tab2, SKIP, { doc: 'other-doc' })
  assert.equal(viewed('homework-07'), true)
  assert.equal(viewed('other-doc'), true)
  // Tab 1 heartbeats after tab 2: still both viewed, and the latest wins the person's view.
  presence.report(tab1, SKIP, { doc: 'homework-07' })
  assert.equal(viewed('other-doc'), true)

  assert.equal(presence.drop(tab2), true)
  assert.equal(viewed('homework-07'), true)
  assert.equal(viewed('other-doc'), false)
  assert.equal(presence.latestFor(SKIP).doc, 'homework-07')

  presence.report(tab1, SKIP, { doc: 'other-doc' })
  assert.equal(viewed('homework-07'), false)
  presence.drop(tab1)
  assert.equal(viewed('other-doc'), false)
  assert.equal(presence.latestFor(SKIP), null)
  assert.equal(presence.drop(tab1), false)
})

test("a person's view is their most recent report across open connections", () => {
  let clock = 1_000
  const presence = createViewingPresence({ now: () => clock })
  const tab1 = {}
  const tab2 = {}
  presence.report(tab1, SKIP, { doc: 'homework-07' })
  clock += 10
  presence.report(tab2, SKIP, { doc: 'other-doc' })
  presence.report({}, 'fleet:someone', { doc: 'third' })
  assert.equal(presence.latestFor(SKIP).doc, 'other-doc')
  assert.equal(presence.latestFor(SKIP).updatedAt, 1_010)
  clock += 10
  presence.report(tab1, SKIP, { doc: 'homework-07' })
  assert.equal(presence.latestFor(SKIP).doc, 'homework-07')
  assert.deepEqual([...presence.latestByAgent().keys()].sort(), ['fleet:skip', 'fleet:someone'])
})

test('a quiet tab that reports last does not hide the tab being used, and the last input is the newest across tabs', () => {
  let clock = 1_000
  const presence = createViewingPresence({ now: () => clock })
  const active = {}
  const quiet = {}
  presence.report(active, SKIP, { doc: 'being-used', lastInputAt: 900 })
  clock += 10
  presence.report(quiet, SKIP, { doc: 'left-open', lastInputAt: 100 })   // reported last, but its input is old
  const view = presence.latestFor(SKIP)
  assert.equal(view.doc, 'being-used', 'the tab with the newest input is the current view, not the newest report')
  assert.equal(view.lastInputAtAny, 900)
  assert.equal(presence.latestByAgent().get(SKIP).lastInputAtAny, 900)
  // Reporting order does not change the answer.
  clock += 10
  presence.report(active, SKIP, { doc: 'being-used', lastInputAt: 900 })
  assert.equal(presence.latestFor(SKIP).doc, 'being-used')
  assert.equal(presence.latestFor(SKIP).lastInputAtAny, 900)
  // New input in the other tab moves the current view and the last input there.
  clock += 10
  presence.report(quiet, SKIP, { doc: 'left-open', lastInputAt: 1_040 })
  assert.equal(presence.latestFor(SKIP).doc, 'left-open')
  assert.equal(presence.latestFor(SKIP).lastInputAtAny, 1_040)
  // Closing the tab that holds the newest input leaves only the older one's.
  presence.drop(quiet)
  assert.equal(presence.latestFor(SKIP).doc, 'being-used')
  assert.equal(presence.latestFor(SKIP).lastInputAtAny, 900)
})

test('tabs that report no input fall back to the newest report, and carry no lastInputAtAny', () => {
  let clock = 1_000
  const presence = createViewingPresence({ now: () => clock })
  presence.report({}, SKIP, { doc: 'first' })
  clock += 10
  presence.report({}, SKIP, { doc: 'second' })
  assert.equal(presence.latestFor(SKIP).doc, 'second')
  assert.equal('lastInputAtAny' in presence.latestFor(SKIP), false)
  // A tab with a reported input wins over one with none.
  clock += 10
  presence.report({}, SKIP, { doc: 'with-input', lastInputAt: 5 })
  clock += 10
  presence.report({}, SKIP, { doc: 'later-without', })
  assert.equal(presence.latestFor(SKIP).doc, 'with-input')
  assert.equal(presence.latestFor(SKIP).lastInputAtAny, 5)
})
