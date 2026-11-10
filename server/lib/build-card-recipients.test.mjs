import assert from 'node:assert/strict'
import test from 'node:test'
import { buildCardRecipients } from './build-card-recipients.mjs'

test('a build card goes to the saver and the subscribers, never to an owner address', () => {
  assert.deepEqual(buildCardRecipients({ subscribers: ['fleet:watcher'], editedBy: 'fleet:writer', appLaneAgentId: 'fleet:app-pm' }).sort(),
    ['fleet:watcher', 'fleet:writer'])
})

test('a card for an unattributed save goes to the app lane, with any subscribers', () => {
  assert.deepEqual(buildCardRecipients({ subscribers: [], editedBy: null, appLaneAgentId: 'fleet:app-pm' }), ['fleet:app-pm'])
  assert.deepEqual(buildCardRecipients({ subscribers: ['fleet:watcher'], editedBy: null, appLaneAgentId: 'fleet:app-pm' }).sort(),
    ['fleet:app-pm', 'fleet:watcher'])
})

test('with no saver, no subscriber and no app lane agent, the card has no recipient', () => {
  assert.deepEqual(buildCardRecipients({ subscribers: [], editedBy: null, appLaneAgentId: null }), [])
})

test('a card nobody can be credited with never addresses Skip', () => {
  for (const appLaneAgentId of ['fleet:app-pm', null]) {
    const recipients = buildCardRecipients({ subscribers: [], editedBy: null, appLaneAgentId })
    assert.ok(!recipients.includes('fleet:skip'), `addressed ${recipients.join(', ')}`)
  }
})
