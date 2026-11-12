import assert from 'node:assert/strict'
import test from 'node:test'
import { buildCardRecipients, createUnattributedNotice, projectAgentIds, workingAgentIdsFromStore } from './build-card-recipients.mjs'

const agents = [
  { id: 'fleet:writer', cwd: '/Users/skip/work/teaching/qtm285-materials/_projects/nsw-precision-nov05', runtime_status: 'awake' },
  { id: 'fleet:asleep', cwd: '/Users/skip/work/teaching/qtm285-materials/_projects/nsw-precision-nov05', runtime_status: 'hibernating' },
  { id: 'fleet:elsewhere', cwd: '/Users/skip/work/tlda', runtime_status: 'awake' },
  { id: 'fleet:skip', human: true, cwd: '/Users/skip/work/teaching/qtm285-materials/_projects/nsw-precision-nov05', runtime_status: 'awake' },
]

test('a diagnostic build card goes to agent subscribers and the saver, never a human monitor', () => {
  assert.deepEqual(buildCardRecipients({ subscribers: [{ id: 'fleet:watcher' }, { id: 'fleet:reader', human: true }], diagnostic: true, editedBy: 'fleet:writer', projectAgentIds: ['fleet:other'] }).sort(),
    ['fleet:watcher', 'fleet:writer'])
})

test('a successful build still reaches an explicit human monitor', () => {
  assert.deepEqual(buildCardRecipients({ subscribers: [{ id: 'fleet:reader', human: true }], editedBy: 'fleet:writer' }).sort(),
    ['fleet:reader', 'fleet:writer'])
})

test('with no saver, the card goes to the awake agents working on the project, never a human or a sleeping agent', () => {
  const ids = projectAgentIds(agents, 'nsw-precision-nov05')
  assert.deepEqual(ids, ['fleet:writer'])
  assert.deepEqual(buildCardRecipients({ subscribers: [], editedBy: null, projectAgentIds: ids }), ['fleet:writer'])
})

test('a card nobody can be credited with never addresses Skip', () => {
  const recipients = buildCardRecipients({ subscribers: [], editedBy: null, projectAgentIds: projectAgentIds(agents, 'nsw-precision-nov05') })
  assert.ok(!recipients.includes('fleet:skip'))
  assert.deepEqual(buildCardRecipients({ subscribers: [], editedBy: null, projectAgentIds: [] }), [])
})

test('the app lane hears about unattributed saves once per project per window', () => {
  let t = 0
  const notice = createUnattributedNotice({ windowMs: 1000, now: () => t })
  assert.equal(notice('deck'), true)
  assert.equal(notice('deck'), false)
  assert.equal(notice('other'), true)
  t = 1500
  assert.equal(notice('deck'), true)
})

test('the working agents are read from a store that answers with a Promise', async () => {
  const store = { getAliveAgents: async () => agents }
  assert.deepEqual(await workingAgentIdsFromStore(store, 'nsw-precision-nov05'), ['fleet:writer'])
})

// 2026-11-11: once the browser editor names its editor, a person's own save
// must still not reach them. It goes to the agents working on the project.
test('a person who saved does not get the card; the project agents do', () => {
  const ids = projectAgentIds(agents, 'nsw-precision-nov05')
  const recipients = buildCardRecipients({ subscribers: [], editedBy: 'fleet:skip', editorIsHuman: true, projectAgentIds: ids })
  assert.deepEqual(recipients, ['fleet:writer'])
})

test('the app lane is whoever holds the on-call label, not a name', async () => {
  const { appLaneAgentIds } = await import('./build-card-recipients.mjs')
  // 2026-11-11: app-pm was renamed app-ops and the name went to a different
  // agent, so everything addressed to "app-pm" reached a PM instead.
  const agents = [
    { id: 'fleet:ops', friendly_name: 'app-ops', labels: ['on-call'] },
    { id: 'fleet:pm', friendly_name: 'app-pm', labels: [] },
    { id: 'fleet:gone', labels: ['on-call'], dead: true },
    { id: 'fleet:todd', labels: ['on-call', 'bot'] },
    { id: 'fleet:skip', labels: ['on-call'], human: true },
  ]
  assert.deepEqual(appLaneAgentIds(agents), ['fleet:ops'])
  assert.deepEqual(appLaneAgentIds([{ id: 'fleet:pm', labels: [] }]), [], 'no holder: nobody, so the caller logs')
})
