import assert from 'node:assert/strict'
import test from 'node:test'
import { reanimateNotificationText } from './reanimate-notification.mjs'

test('the reanimate notification tells the agent to log in and how much mail waited', () => {
  assert.equal(reanimateNotificationText(39), '📬 You were reanimated. Call login(), then inbox(). 39 messages waited for you while you were away.')
  assert.equal(reanimateNotificationText(1), '📬 You were reanimated. Call login(), then inbox(). 1 message waited for you while you were away.')
  assert.equal(reanimateNotificationText(0), '📬 You were reanimated. Call login(), then inbox().')
})
