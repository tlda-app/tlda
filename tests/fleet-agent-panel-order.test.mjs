import test from 'node:test'
import assert from 'node:assert/strict'
import { agentPanelGroups, agentPanelPriority, fleetAgentProject } from '../src/shapes/fleet-agent-panel-order.ts'

const context = { project: 'course', document: 'chapter', conversation: new Set(['builder']), knownProjects: ['course', 'chapter', 'app'] }
const chapter = { id: 'writer', metadata: { project: 'chapter' } }
const course = { id: 'teacher', metadata: { project: 'course' } }
const builder = { id: 'builder', metadata: { project: 'app' } }
const unrelated = { id: 'other', metadata: { project: 'app' }, last_active: '2099-01-01', unread: 99 }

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
