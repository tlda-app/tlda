import test from 'node:test'
import assert from 'node:assert/strict'
import { agentPanelGroups, agentPanelPriority, agentPanelPriorityOrder, agentPanelActivityOrder, fleetAgentProject, shouldPageMoreAgentRows } from '../src/shapes/fleet-agent-panel-order.ts'

const context = { project: 'course', document: 'chapter', conversation: new Set(['builder']), knownProjects: ['course', 'chapter', 'app'] }
const chapter = { id: 'writer', metadata: { project: 'chapter' } }
const course = { id: 'teacher', metadata: { project: 'course' } }
const builder = { id: 'builder', metadata: { project: 'app' } }
const unrelated = { id: 'other', metadata: { project: 'app' }, last_active: '2099-01-01', unread: 99 }

test('priority ties follow contact, stable activity order, then full name', () => {
  const row = (id, name, ts, band = 'now', entered = ts) => ({ id, name, _ts: ts, _band: band, _bandEnteredAt: entered })
  const agents = [row('a', 'Alpha', 100), row('z', 'Zulu', 10), row('b', 'Beta', 200), row('c', 'Charlie', 200)]
  const priority = new Map(agents.map(a => [a.id, 1]))
  const contacts = new Map([['z', 20], ['a', 10]])
  const sorted = () => [...agents].sort((a, b) => agentPanelPriorityOrder(a, b, priority, contacts, a => a.name)).map(a => a.id)
  assert.deepEqual(sorted(), ['z', 'a', 'b', 'c'], 'contact wins over activity and alphabetical order')
  contacts.clear()
  assert.deepEqual(sorted(), ['b', 'c', 'a', 'z'], 'activity wins without contact; names settle exact ties')
  priority.set('z', 4)
  assert.deepEqual(sorted(), ['z', 'b', 'c', 'a'], 'context priority still wins over activity')
  const enteredLater = row('later', 'Later', 100, 'now', 300)
  assert.ok(agentPanelActivityOrder(enteredLater, agents[2]) < 0, 'same-bucket entry order is preserved')
  assert.ok(agentPanelActivityOrder(row('older', 'Older', 10, '1m', 500), agents[2]) > 0,
    'different activity buckets use recency, not entry time')
})

test('priority uses the viewed document, current project and current conversation only', () => {
  assert.deepEqual([chapter, course, builder, unrelated].map(a => agentPanelPriority(a, context)), [2, 1, 4, 0])
  assert.equal(agentPanelPriority({ id: 'author' }, { ...context, documentAuthor: 'author' }), 2)
})

test('priority folds unrelated agents but lets the reader expand them', () => {
  const agents = [builder, chapter, course, unrelated]
  const options = { sort: 'priority', foldProjects: false, project: 'course', knownProjects: context.knownProjects,
    priority: new Map(agents.map(a => [a.id, agentPanelPriority(a, context)])), overrides: {} }
  const groups = agentPanelGroups(agents, options)
  assert.deepEqual(groups.map(g => [g.key, g.folded, g.agents.map(a => a.id)]), [
    ['priority', false, ['builder', 'writer', 'teacher']], ['other', true, ['other']],
  ])
  assert.equal(agentPanelGroups(agents, { ...options, overrides: { other: false } })[1].folded, false)
})

test('project folding opens the current project first and preserves agents with no project', () => {
  const agents = [unrelated, chapter, course, { id: 'none' }]
  const groups = agentPanelGroups(agents, { sort: 'project', foldProjects: true, project: 'course',
    knownProjects: context.knownProjects, priority: new Map(), overrides: {} })
  assert.equal(groups[0].title, 'course')
  assert.equal(groups[0].folded, false)
  assert.ok(groups.slice(1).every(g => g.folded))
  assert.equal(groups.flatMap(g => g.agents).length, agents.length)
  assert.equal(fleetAgentProject({ labels: ['project:course'] }), 'course')
  assert.equal(fleetAgentProject({ labels: ['chapter'] }, context.knownProjects), 'chapter')
})

test('endReached paging stops on a folded tail group or a page that adds zero visible rows', () => {
  assert.equal(shouldPageMoreAgentRows([], -1), false, 'empty list does not page')
  const foldedOtherTail = [
    { type: 'agent', agent: builder },
    { type: 'group', key: 'other', title: 'Other agents', count: 100, folded: true },
  ]
  assert.equal(shouldPageMoreAgentRows(foldedOtherTail, -1), false,
    'folded tail group refuses pagination even when shorter than the viewport')

  const unfoldedOtherPage1 = [
    { type: 'agent', agent: builder },
    { type: 'group', key: 'other', title: 'Other agents', count: 2, folded: false },
    { type: 'agent', agent: chapter },
    { type: 'agent', agent: unrelated },
  ]
  assert.equal(shouldPageMoreAgentRows(unfoldedOtherPage1, -1), true,
    'unfolded tail group pages when reached for the first time')
  assert.equal(shouldPageMoreAgentRows(unfoldedOtherPage1, unfoldedOtherPage1.length), false,
    'a page that only grew folded groups without increasing visible rowItems stops paging')

  const unfoldedOtherPage2 = [...unfoldedOtherPage1, { type: 'agent', agent: course }]
  assert.equal(shouldPageMoreAgentRows(unfoldedOtherPage2, unfoldedOtherPage1.length), true,
    'normal unfolded scrolling pages again once visible rowItems grows')
})

test('agentPanelGroups keeps child subagents and delegated children grouped with their parent across priority and project folding', () => {
  const parentInConversation = { id: 'fleet:parent', metadata: { project: 'course' } }
  const childWithoutProject = { id: 'fleet:child', parent_agent_id: 'fleet:parent', route_present: false, metadata: {} }
  const delegatedChildInProject = { id: 'fleet:delegated', metadata: { project: 'course' } }
  const quietParent = { id: 'fleet:quiet-parent', metadata: { project: 'app' } }
  const parentByChildId = new Map([
    [childWithoutProject.id, parentInConversation.id],
    [delegatedChildInProject.id, quietParent.id],
  ])

  const priorityGroups = agentPanelGroups(
    [parentInConversation, childWithoutProject, quietParent, delegatedChildInProject, unrelated],
    {
      sort: 'priority',
      foldProjects: false,
      project: 'course',
      knownProjects: context.knownProjects,
      priority: new Map([
        [parentInConversation.id, 4],
        [childWithoutProject.id, 0],
        [quietParent.id, 0],
        [delegatedChildInProject.id, 1],
        [unrelated.id, 0],
      ]),
      overrides: {},
      parentByChildId,
    },
  )
  assert.deepEqual(
    priorityGroups.map(g => [g.key, g.agents.map(a => a.id)]),
    [
      ['priority', [parentInConversation.id, childWithoutProject.id, quietParent.id, delegatedChildInProject.id]],
      ['other', [unrelated.id]],
    ],
    'children stay attached to their parent in priority view whether the parent or the child carries priority',
  )

  const projectGroups = agentPanelGroups(
    [parentInConversation, childWithoutProject, quietParent, delegatedChildInProject],
    {
      sort: 'project',
      foldProjects: true,
      project: 'course',
      knownProjects: context.knownProjects,
      priority: new Map(),
      overrides: {},
      parentByChildId,
    },
  )
  assert.deepEqual(
    projectGroups.map(g => [g.key, g.agents.map(a => a.id)]),
    [
      ['project:course', [parentInConversation.id, childWithoutProject.id]],
      ['project:app', [quietParent.id, delegatedChildInProject.id]],
    ],
    'children stay in their root parent project group when folding by project',
  )
})
