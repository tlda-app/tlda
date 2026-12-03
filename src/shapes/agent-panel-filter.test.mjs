import test from 'node:test'
import assert from 'node:assert/strict'
import { EMPTY_AGENT_PANEL_FILTER, agentPanelFilterQuery, hasAgentPanelFilter } from './agent-panel-filter.ts'
import { fleetTableDeadRowToAgent, fleetAgentListed, fleetAgentCategory } from './FleetAgentDirectoryModel.ts'

test('empty filter preserves default display and combined filters reach the server', () => {
  assert.equal(hasAgentPanelFilter(EMPTY_AGENT_PANEL_FILTER), false)
  const query = agentPanelFilterQuery({ ...EMPTY_AGENT_PANEL_FILTER, name: 'hibernating-worker', model: 'gpt-6', project: 'course',
    activeSince: '2026-11-14T00:00:00Z', activeUntil: '2026-11-15T00:00:00Z', talkedToMe: true }, 'fleet:human', true)
  assert.equal(query.get('filter'), 'hibernating-worker & model:gpt-6 & (dead | !dead)')
  assert.equal(query.get('project'), 'course')
  assert.equal(query.get('activeSince'), '2026-11-14T00:00:00.000Z')
  assert.equal(query.get('activeUntil'), '2026-11-15T00:00:00.000Z')
  assert.equal(query.get('talkedWith'), 'fleet:human')
})

test('invalid activity bounds and unresolved human do not broaden search', () => {
  assert.throws(() => agentPanelFilterQuery({ ...EMPTY_AGENT_PANEL_FILTER, activeSince: '2026-11-15', activeUntil: '2026-11-14' }, '', false), /start must precede/)
  assert.throws(() => agentPanelFilterQuery({ ...EMPTY_AGENT_PANEL_FILTER, talkedToMe: true }, '', false), /identity/)
  assert.throws(() => agentPanelFilterQuery({ ...EMPTY_AGENT_PANEL_FILTER, name: 'alice | dead' }, '', false), /grammar/)
})

test('off-page compact matches preserve hibernating, awake, hidden and activity before hydration', () => {
  for (const status of ['hibernating', 'awake']) {
    const row = fleetTableDeadRowToAgent({ id: 'fleet:match', name: 'match', status, last_active: '2026-11-15T00:00:00Z', project: 'course',
      runtime_status: { kind: 'ai', status, activity: 'idle' } })
    assert.equal(fleetAgentListed(row), true)
    assert.equal(fleetAgentCategory(row), status)
    assert.equal(row.last_active, '2026-11-15T00:00:00Z')
    assert.equal(row.metadata.project, 'course')
  }
  assert.equal(fleetAgentListed(fleetTableDeadRowToAgent({ id: 'hidden', metadata: { hidden: true }, status: 'awake' })), false)
  assert.equal(fleetAgentListed(fleetTableDeadRowToAgent({ id: 'dead', status: 'dead' })), false)
  assert.equal(fleetAgentListed(fleetTableDeadRowToAgent({ id: 'pending', pending: true, status: 'hibernating' })), true)
})

test('a filter the person cleared or set seeds the panel; with none stored, the default scope does', async () => {
  // Skip, 2026-11-30: "I have hit clear filter like a million times". A clear
  // lived only in component state, so every remount re-seeded project scope.
  const { initialAgentPanelFilter } = await import('./agent-panel-filter.ts')
  assert.deepEqual(initialAgentPanelFilter({ ...EMPTY_AGENT_PANEL_FILTER }, 'validity-dec01', 'project'), EMPTY_AGENT_PANEL_FILTER, 'a cleared filter stays cleared')
  assert.deepEqual(initialAgentPanelFilter({ name: 'class-content-lead' }, 'validity-dec01', 'project'),
    { ...EMPTY_AGENT_PANEL_FILTER, name: 'class-content-lead' }, 'a set filter stays set, completed with empty fields')
  assert.deepEqual(initialAgentPanelFilter(null, 'validity-dec01', 'project'), { ...EMPTY_AGENT_PANEL_FILTER, project: 'validity-dec01' })
  assert.deepEqual(initialAgentPanelFilter(null, 'validity-dec01', 'all'), EMPTY_AGENT_PANEL_FILTER)
})

test('every AgentPanelFilterPicker button prevents mousedown blur so Clear filter and choices fire on macOS', async () => {
  const React = await import('react')
  Object.assign(globalThis, { React })
  const { AgentPanelFilterPicker } = await import('./AgentPanelFilterPicker.tsx')
  const collectButtons = (node, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) { for (const child of node) collectButtons(child, out); return out }
    if (node.type === 'button') out.push(node)
    if (node.props?.children) collectButtons(node.props.children, out)
    return out
  }
  for (const field of ['activity', 'talked', 'project']) {
    let applied = null
    let closed = false
    const tree = AgentPanelFilterPicker({
      filter: { ...EMPTY_AGENT_PANEL_FILTER, project: 'validity-dec01' },
      field,
      query: '',
      options: { names: ['a'], models: ['carbon'], projects: ['validity-dec01'] },
      currentProject: 'validity-dec01',
      loading: false,
      error: '',
      onField: () => {},
      onChange: value => { applied = value },
      onClose: () => { closed = true },
    })
    const buttons = collectButtons(tree)
    assert.ok(buttons.length > 0)
    for (const btn of buttons) {
      let prevented = false
      assert.equal(typeof btn.props.onMouseDown, 'function', `button ${JSON.stringify(btn.props.children)} must define onMouseDown`)
      btn.props.onMouseDown({ preventDefault() { prevented = true } })
      assert.equal(prevented, true, `button ${JSON.stringify(btn.props.children)} must call preventDefault on mousedown`)
    }
    const clearBtn = buttons.find(b => b.props.children === 'Clear filter')
    assert.ok(clearBtn, 'Clear filter button present')
    clearBtn.props.onClick()
    assert.deepEqual(applied, EMPTY_AGENT_PANEL_FILTER)
    assert.equal(closed, true)
  }
  void React
})
