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
