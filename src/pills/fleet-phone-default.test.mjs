// A test session gets a layout (Skip, 2026-11-29: "the app obviously should give
// a test session a layout"): what a phone gets at a phone viewport, `3-col`
// otherwise. A person keeps their first view: single-chat on a phone, none on a
// desktop. Any fleet shape already owned means no default at all.
import assert from 'node:assert/strict'
import test from 'node:test'
import { selectAutoFleetDefaultLayout } from './fleet-phone-default.ts'

test('a test session gets a layout; a person keeps their first view', () => {
  const pick = (automatedSession, phoneViewport, ownedFleetShapeCount = 0) =>
    selectAutoFleetDefaultLayout({ automatedSession, phoneViewport, ownedFleetShapeCount })
  assert.equal(pick(true, false), '3-col', 'a desktop-sized test session')
  assert.equal(pick(true, true), 'single-chat', 'a phone-sized test session gets what a phone gets')
  assert.equal(pick(false, true), 'single-chat', 'a phone person, unchanged')
  assert.equal(pick(false, false), null, 'a desktop person, unchanged: no default')
  assert.equal(pick(true, false, 6), null, 'nothing is laid out over shapes the session already owns')
})
