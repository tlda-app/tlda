import test from 'node:test'
import assert from 'node:assert/strict'
import { agentPanelSortDescription, agentPanelActivityOrder, agentPanelColumnOrder, clickColumn, fleetAgentProject, firstClickAscending, normalizeAgentsView, shouldPageMoreAgentRows } from '../src/shapes/fleet-agent-panel-order.ts'

test('a stored view from before the table sorted by its headers reads as the default', () => {
  // The two shapes stored on testing on 2026-11-14.
  assert.deepEqual(normalizeAgentsView({ sort: 'active', foldProjects: false }), { sort: 'active', asc: false, scope: 'all' })
  assert.deepEqual(normalizeAgentsView({ sort: 'priority', foldProjects: false }), { sort: 'active', asc: false, scope: 'all' })
  for (const old of ['contact', 'status']) assert.equal(normalizeAgentsView({ sort: old }).sort, 'active')
  assert.deepEqual(normalizeAgentsView(null), { sort: 'active', asc: false, scope: 'all' })
  assert.deepEqual(normalizeAgentsView({ sort: 'model', asc: false, scope: 'awake' }), { sort: 'model', asc: false, scope: 'awake' })
  assert.deepEqual(normalizeAgentsView({ sort: 'name' }), { sort: 'name', asc: true, scope: 'all' }, 'a missing direction is the column\'s natural one')
})

test('a header click sorts names A→Z and quantities biggest first; a second click reverses', () => {
  for (const sort of ['name', 'model', 'project']) assert.equal(firstClickAscending(sort), true, sort)
  for (const sort of ['active', 'ctx', 'task']) assert.equal(firstClickAscending(sort), false, sort)
  const view = { sort: 'active', asc: false, scope: 'awake' }
  const byName = clickColumn(view, 'name')
  assert.deepEqual(byName, { sort: 'name', asc: true, scope: 'awake' })
  assert.deepEqual(clickColumn(byName, 'name'), { sort: 'name', asc: false, scope: 'awake' })
  assert.deepEqual(clickColumn(byName, 'ctx'), { sort: 'ctx', asc: false, scope: 'awake' })
})

const agents = [
  { id: 'a', name: 'alpha', model: 'sonnet', ctx: 40, task: { rank: 1, text: 'later' }, project: 'paper', _ts: 30, _band: '1m', _bandEnteredAt: 30 },
  { id: 'b', name: 'bravo', model: '', ctx: null, task: null, project: '', _ts: 50, _band: 'now', _bandEnteredAt: 50 },
  { id: 'c', name: 'charlie', model: 'fable', ctx: 90, task: { rank: 0, text: 'now' }, project: 'course', _ts: 10, _band: '2m', _bandEnteredAt: 10 },
  { id: 'd', name: 'delta', model: 'opus', ctx: undefined, task: null, project: 'app', _ts: 0, _band: '', _bandEnteredAt: 0 },
]

test('Model header reverses catalog order like the other headers and ignores retired modes', () => {
  let view = { sort: 'active', asc: false, scope: 'all' }
  const descriptions = []
  for (let i = 0; i < 3; i++) {
    view = clickColumn(view, 'model')
    descriptions.push(agentPanelSortDescription(view))
  }
  assert.deepEqual(descriptions, [
    'Model · catalog first–last (group, then level; unknown last)',
    'Model · catalog last–first (group, then level; unknown last)',
    'Model · catalog first–last (group, then level; unknown last)',
  ])
  for (const modelOrder of ['catalog', 'name', 'price']) {
    assert.deepEqual(normalizeAgentsView({ sort: 'model', modelOrder, asc: false }), { sort: 'model', asc: false, scope: 'all' })
  }
  for (const sort of ['name', 'active', 'ctx', 'task', 'project']) {
    assert.notEqual(agentPanelSortDescription({ sort, asc: true }), agentPanelSortDescription({ sort, asc: false }))
  }
})
const keys = { name: a => a.name, model: a => a.model, ctx: a => a.ctx, task: a => a.task, project: a => a.project }
const order = (sort, asc) => [...agents].sort((x, y) => agentPanelColumnOrder(x, y, { sort, asc }, keys)).map(a => a.id)

test('each column orders by what it shows, and blank cells sort last in either direction', () => {
  assert.deepEqual(order('name', true), ['a', 'b', 'c', 'd'])
  assert.deepEqual(order('name', false), ['d', 'c', 'b', 'a'])
  assert.deepEqual(order('model', true), ['c', 'd', 'a', 'b'], 'fable, opus, sonnet, then the blank model')
  assert.deepEqual(order('model', false), ['a', 'd', 'c', 'b'])
  assert.deepEqual(order('ctx', false), ['c', 'a', 'b', 'd'], 'highest context first, unknown last')
  assert.deepEqual(order('ctx', true), ['a', 'c', 'b', 'd'])
  assert.deepEqual(order('task', false), ['c', 'a', 'b', 'd'], 'an awake agent\'s task, then a hibernating one\'s, then none')
  assert.deepEqual(order('task', true), ['a', 'c', 'b', 'd'], 'reversed among those with a task; none still last')
  assert.deepEqual(order('project', true), ['d', 'c', 'a', 'b'])
  assert.deepEqual(order('project', false), ['a', 'c', 'd', 'b'])
  assert.deepEqual(order('active', false), ['b', 'a', 'c', 'd'], 'newest first')
  assert.deepEqual(order('active', true), ['d', 'c', 'a', 'b'])
})

test('equal displayed activity buckets keep their order until an agent enters a new one', () => {
  const row = (id, ts, band = 'now', entered = ts) => ({ id, _ts: ts, _band: band, _bandEnteredAt: entered })
  const enteredLater = row('later', 100, 'now', 300)
  assert.ok(agentPanelActivityOrder(enteredLater, row('b', 200)) < 0, 'same-bucket entry order is preserved')
  assert.ok(agentPanelActivityOrder(row('older', 10, '1m', 500), row('b', 200)) > 0, 'different buckets use recency, not entry time')
})

test('the project an agent is labelled with', () => {
  assert.equal(fleetAgentProject({ labels: ['project:course'] }), 'course')
  assert.equal(fleetAgentProject({ labels: ['chapter'] }, ['course', 'chapter']), 'chapter')
  assert.equal(fleetAgentProject({ metadata: { cwd: '/work/course' } }, ['course']), 'course')
})

test('endReached pages once per new row count', () => {
  assert.equal(shouldPageMoreAgentRows([], -1), false)
  const rows = [{ type: 'agent' }, { type: 'agent' }]
  assert.equal(shouldPageMoreAgentRows(rows, -1), true)
  assert.equal(shouldPageMoreAgentRows(rows, rows.length), false, 'a page that added no rows stops paging')
  assert.equal(shouldPageMoreAgentRows([...rows, { type: 'agent' }], rows.length), true)
})
