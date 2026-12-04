import ts from 'typescript'
import { clickColumn, normalizeAgentsView, type AgentPanelSortKeys } from './fleet-agent-panel-order.ts'
import { fleetAgentModelLabel, fleetAgentModelCatalogOrder, orderFleetAgentDirectory, toFleetAgentDirectoryRow } from './FleetAgentDirectoryModel.ts'

// This test lives under the browser tsconfig. Load its Node-only test tools
// dynamically so their ambient timer types do not change the application.
const loadTestTool = (specifier: string) => import(specifier)
const { default: assert } = await loadTestTool('node:assert/strict')
const { readFileSync } = await loadTestTool('node:fs')
const { default: test } = await loadTestTool('node:test')

/**
 * formatFleetAgentModel: the recorded model string is frozen at mint, so a
 * rename leaves old rows holding the retired alias. The panel resolves the
 * recorded string through the alias history before matching the live catalog,
 * so old and new rows show one name with no migration.
 */

function equal(actual: unknown, expected: unknown, label: string) {
  if (actual !== expected) throw new Error(`${label}: expected ${String(expected)}, got ${String(actual)}`)
}

const { formatFleetAgentModel } = await import('./FleetAgentDirectoryModel.ts')

// Live-catalog shape: entries the daemon serves (alias + id, no description).
const catalog = {
  spawnModels: [
    { alias: 'muse', id: 'muse-spark-1.3-contributor' },
    { alias: 'opus', id: 'claude-opus-5' },
    { alias: 'astra', id: 'gpt-6.2-astra', aliasOf: 'astra62' },
    { alias: 'astra62', id: 'gpt-6.2-astra', aliasedBy: 'astra' },
    { alias: 'sol', id: 'gpt-6.2-sol', aliasOf: 'sol62' },
    { alias: 'sol62', id: 'gpt-6.2-sol', aliasedBy: 'sol' },
  ],
}

// A row minted before the rename and a row minted after show one name.
equal(formatFleetAgentModel('muse-meta', catalog), 'muse', 'retired alias resolves to current')
equal(formatFleetAgentModel('muse', catalog), 'muse', 'current alias unchanged')
equal(formatFleetAgentModel('astra62', catalog), 'astra', 'aliased versioned model shows canonical short alias')
equal(formatFleetAgentModel('sol62', catalog), 'sol', 'aliased versioned sol62 shows sol')
equal(formatFleetAgentModel('astra', catalog), 'astra', 'canonical alias unchanged')

// A raw model id still matches the entry by id.
equal(formatFleetAgentModel('muse-spark-1.3-contributor', catalog), 'muse', 'id matches by id')

// Unmatched strings keep the existing fallback (no catalog, unknown model).
equal(formatFleetAgentModel('muse-meta'), 'muse', 'retired alias resolves without a catalog')
equal(formatFleetAgentModel('gemini-4-carbon'), 'carbon', 'raw gemini-4-carbon resolves to carbon without a catalog')
equal(formatFleetAgentModel('gemini-4-argon'), 'argon', 'raw gemini-4-argon resolves to argon without a catalog')
equal(formatFleetAgentModel('gemini-4-hydrogen'), 'hydrogen', 'raw gemini-4-hydrogen resolves to hydrogen without a catalog')
equal(formatFleetAgentModel('opus'), 'opus', 'live alias without a catalog')
equal(formatFleetAgentModel('claude-opus-5-x', catalog), 'opus5x', 'unknown keeps mangled fallback')

// Empty input stays empty.
equal(formatFleetAgentModel(null), '', 'null stays empty')
equal(formatFleetAgentModel(''), '', 'blank stays empty')

const {
  displayParentAgentId,
  isPersistentBotAgent,
  isUnsupportedAgentAccountsError,
  orderFleetAgentsByParent,
  projectFleetAgentAccountLoadResult,
  projectFleetAgentDirectoryContext,
  projectFleetAgentDirectoryFolding,
} = await import('./FleetAgentDirectoryModel.ts')

const parentAgent = {
  id: 'fleet:parent-1',
  friendly_name: 'chief-alpha',
  human: false,
  route_present: true,
  runtime_status: { kind: 'ai', status: 'awake' },
}
const childAgent = {
  id: 'fleet:child-1',
  friendly_name: 'worker-beta',
  human: false,
  route_present: true,
  runtime_status: { kind: 'ai', status: 'awake' },
}
const subagent = {
  id: 'fleet:sub-1',
  friendly_name: 'chief-alpha:Verifier',
  parent_agent_id: 'fleet:parent-1',
  human: false,
  route_present: false,
  metadata: { native_subagent: true },
  runtime_status: { kind: 'ai', status: 'awake' },
}
const tasks = [{ id: 'task-1', assignee: 'fleet:child-1', delegated_by: 'chief-alpha', status: 'in_progress' }]
equal(displayParentAgentId(childAgent, [parentAgent, childAgent], { tasks }), null, 'delegated task does not fold an independent agent under delegator')
equal(displayParentAgentId(subagent, [parentAgent, subagent]), 'fleet:parent-1', 'harness subagent resolves parent id')
const ordered = orderFleetAgentsByParent([subagent, parentAgent])
equal(ordered[0].id, 'fleet:parent-1', 'parent ordered before harness subagent')
equal(ordered[1].id, 'fleet:sub-1', 'harness subagent ordered immediately after parent')
const folded = projectFleetAgentDirectoryFolding(ordered, {})
equal(folded.childCounts.get('fleet:parent-1'), 1, 'parent childCount includes harness subagent')

// 8-hex parent IDs do not truncate to 4-hex prefix
const live548d = { id: 'fleet:548d9999', friendly_name: 'live-548d', human: false, runtime_status: { kind: 'ai', status: 'awake' } }
const orphan548d = { id: 'fleet:99990001', friendly_name: 'orphan', parent_agent_id: 'fleet:548d1111', route_present: false, runtime_status: { kind: 'ai', status: 'awake' } }
equal(displayParentAgentId(orphan548d, [live548d, orphan548d]), null, '8-hex parent id does not collide on 4-hex prefix')
const ctx548d = projectFleetAgentDirectoryContext([live548d, orphan548d])
equal(ctx548d.missingParentIds.includes('fleet:548d1111'), true, 'missing 8-hex parent id is reported')

// Bot shapes: metadata.kind === 'bot' and local_agent_id: 'bot:...'
equal(isPersistentBotAgent({ id: 'fleet:b1', metadata: { kind: 'bot' } }), true, 'metadata.kind === bot is persistent bot')
equal(isPersistentBotAgent({ id: 'fleet:b2', local_agent_id: 'bot:mayor' }), true, 'local_agent_id bot:* is persistent bot')

// Independent routed agents minted by an older agent are never folded under their minter
const minter = {
  id: 'fleet:221aed54', friendly_name: 'kittens-jr', human: false, route_present: true,
  last_active: '2026-12-03T08:29:32.057Z', runtime_status: { kind: 'ai', status: 'hibernating' },
}
const minted = {
  id: 'fleet:cc9157fa', friendly_name: 'cornfield-options-carbon', human: false, route_present: true,
  metadata: { minted_by: 'fleet:221aed54', model: 'carbon' },
  last_active: '2026-12-04T00:39:22.000Z', runtime_status: { kind: 'ai', status: 'hibernating' },
}
const nativeSub = {
  id: 'fleet:bcab4a28', friendly_name: 'cornfield-options-carbon:Independent-Taste-Critic', human: false,
  parent_agent_id: 'fleet:cc9157fa', route_present: false,
  last_active: '2026-12-04T01:37:24.861Z', runtime_status: { kind: 'ai', status: 'hibernating' },
}
equal(displayParentAgentId(minted, [minter, minted, nativeSub]), null, 'independent minted agent is not nested under minter')
equal(displayParentAgentId(nativeSub, [minter, minted, nativeSub]), 'fleet:cc9157fa', 'native subagent stays nested under its parent')
const mintedFolding = projectFleetAgentDirectoryFolding([minted, nativeSub, minter])
equal(mintedFolding.visibleAgents.some((a: any) => a.id === minted.id), true, 'hibernating minted agent stays visible at top level')
equal(mintedFolding.childCounts.has(minter.id), false, 'minter does not swallow independent minted agent')
equal(mintedFolding.childCounts.get(minted.id), 1, 'parent keeps native subagent folded under it')

// Pre-upgrade daemon rollout guard for agent-accounts RPC
equal(isUnsupportedAgentAccountsError('unknown op: agent-accounts'), true, 'unknown op: agent-accounts recognized as unsupported')
equal(isUnsupportedAgentAccountsError(new Error('unknown op: agent-accounts')), true, 'Error instance unknown op: agent-accounts recognized as unsupported')
equal(isUnsupportedAgentAccountsError('daemon offline'), false, 'daemon offline is a real error, not unsupported op')

const unsupportedReply = projectFleetAgentAccountLoadResult('worker-beta', { accounts: [], current: null, unsupported: true })
equal(unsupportedReply.accounts, null, 'unsupported reply hides accounts')
equal(unsupportedReply.message, '', 'unsupported reply shows no error message')

const unknownOpThrow = projectFleetAgentAccountLoadResult('worker-beta', null, new Error('unknown op: agent-accounts'))
equal(unknownOpThrow.accounts, null, 'unknown op throw hides accounts')
equal(unknownOpThrow.message, '', 'unknown op throw shows no error message')

const realErrorThrow = projectFleetAgentAccountLoadResult('worker-beta', null, new Error('daemon offline'))
equal(realErrorThrow.accounts, null, 'real error hides accounts')
equal(realErrorThrow.message, "Could not read worker-beta's accounts: daemon offline", 'real error surfaces message')

const validAccounts = projectFleetAgentAccountLoadResult('worker-beta', {
  accounts: [{ name: 'max', available: true }, { name: 'team', available: true }],
  current: 'max',
})
equal(validAccounts.accounts?.current, 'max', 'valid accounts preserves current')
equal(validAccounts.accounts?.accounts.length, 2, 'valid accounts preserves choices')
equal(validAccounts.message, '', 'valid accounts has empty message')

test('model ordering uses exactly the displayed catalog labels, aliases and runtime fallback', () => {
  const options = { spawnModels: [
    { alias: 'z-model', id: 'raw-z', description: 'Alpha' },
    { alias: 'a-model', id: 'raw-a', description: 'Zulu' },
  ] }
  const agents = [
    { id: '1', friendly_name: 'old', metadata: { model: 'raw-a' } },
    { id: '2', friendly_name: 'new', model: 'raw-z' },
    { id: '3', friendly_name: 'missing' },
    { id: '4', friendly_name: 'human', human: true, metadata: { model: 'raw-z' } },
    { id: '5', friendly_name: 'alias', metadata: { model: 'z-model' } },
  ]
  for (const agent of agents) {
    assert.equal(fleetAgentModelLabel(agent, options), toFleetAgentDirectoryRow(agent, options).model)
  }
  assert.equal(fleetAgentModelLabel({ metadata: { model: 'muse-meta' } }, catalog), 'muse')
  const keys: AgentPanelSortKeys = {
    name: a => a.friendly_name,
    model: a => fleetAgentModelLabel(a, options),
    task: () => null, project: () => '',
  }
  assert.deepEqual(orderFleetAgentDirectory(agents, { sort: 'model', asc: true }, keys).map(a => a.id), ['5', '2', '1', '4', '3'])
  assert.deepEqual(orderFleetAgentDirectory(agents, { sort: 'model', asc: false }, keys).map(a => a.id), ['1', '5', '2', '4', '3'])
  const renamed = { spawnModels: [{ alias: 'z-model', id: 'raw-z', description: 'Zzz' }] }
  assert.equal(fleetAgentModelLabel(agents[1], renamed), 'Zzz')
})

test('catalog model ordering uses configured groups and levels for live and hibernating filtered rows', () => {
  const options = { spawnModels: [
    { alias: 'muse', id: 'raw-muse', description: 'Muse', group: 'beta', level: 1 },
    { alias: 'z-model', id: 'raw-z', description: 'Z model', group: 'alpha', level: 1 },
    { alias: 'a-model', id: 'raw-a', description: 'A model', group: 'alpha', level: 2 },
  ] }
  const rows = [
    { id: 'a', friendly_name: 'later', metadata: { model: 'raw-a' }, runtime_status: { kind: 'ai', status: 'awake' } },
    { id: 'z', friendly_name: 'sleeping', model: 'raw-z', runtime_status: { kind: 'ai', status: 'hibernating' } },
    { id: 'm', friendly_name: 'renamed', metadata: { model: 'muse-meta' } },
    { id: 'u', friendly_name: 'unknown', metadata: { model: 'not-in-catalog' } },
    { id: 'b', friendly_name: 'blank' },
  ]
  const keys: AgentPanelSortKeys = {
    name: a => a.friendly_name,
    model: a => fleetAgentModelLabel(a, options),
    modelCatalog: a => fleetAgentModelCatalogOrder(a, options),
    task: () => null, project: () => '',
  }
  assert.deepEqual(fleetAgentModelCatalogOrder(rows[2], options), { group: 'beta', level: 1 })
  assert.equal(fleetAgentModelCatalogOrder({ ...rows[0], human: true }, options), null)
  const ordered = (input: typeof rows, asc: boolean) => orderFleetAgentDirectory(input, { sort: 'model', asc }, keys).map(a => a.id)
  assert.deepEqual(ordered(rows, true), ['z', 'a', 'm', 'u', 'b'])
  assert.deepEqual(ordered(rows, false), ['m', 'a', 'z', 'u', 'b'], 'unconfigured and blank models remain last')
  assert.deepEqual(ordered(rows.filter(a => ['a', 'z'].includes(a.id)), true), ['z', 'a'], 'filtering keeps the same comparator and includes the hibernating row')
})

test('explicit non-time sorts keep children in column order; Active retains family grouping', () => {
  const parent = { ...parentAgent, friendly_name: 'Zulu', _ts: 100, _band: '2m', _bandEnteredAt: 100 }
  const child = { ...subagent, friendly_name: 'Alpha', parent_agent_id: parent.id, _ts: 300, _band: 'now', _bandEnteredAt: 300 }
  const other = { id: 'fleet:other', friendly_name: 'Middle', _ts: 200, _band: '1m', _bandEnteredAt: 200 }
  const input = [parent, child, other]
  const keys: AgentPanelSortKeys = {
    name: a => a.friendly_name, model: a => a.friendly_name,
    task: a => ({ rank: 0, text: a.friendly_name }), project: a => a.friendly_name,
  }
  for (const sort of ['name', 'model', 'task', 'project'] as const) {
    assert.deepEqual(orderFleetAgentDirectory(input, { sort, asc: true }, keys).map(a => a.id), [child.id, other.id, parent.id], sort)
  }
  for (const sort of ['name', 'model', 'project'] as const) {
    assert.deepEqual(orderFleetAgentDirectory(input, { sort, asc: false }, keys).map(a => a.id), [parent.id, other.id, child.id], sort)
  }
  assert.deepEqual(orderFleetAgentDirectory(input, { sort: 'active', asc: false }, keys).map(a => a.id), [parent.id, child.id, other.id])
  assert.deepEqual(orderFleetAgentDirectory(input, { sort: 'active', asc: true }, keys).map(a => a.id), [parent.id, child.id, other.id])
  const oldest = { ...other, id: 'fleet:oldest', _ts: 1, _band: '1d', _bandEnteredAt: 1 }
  assert.deepEqual(orderFleetAgentDirectory([...input, oldest], { sort: 'active', asc: false }, keys).map(a => a.id), [parent.id, child.id, other.id, oldest.id])
  assert.deepEqual(orderFleetAgentDirectory([...input, oldest], { sort: 'active', asc: true }, keys).map(a => a.id), [oldest.id, parent.id, child.id, other.id])
  assert.deepEqual(input, [parent, child, other], 'ordering does not mutate the roster')
})

test('Active remains the default and header clicks track the chosen column and direction', () => {
  const initial = normalizeAgentsView(undefined)
  assert.deepEqual(initial, { sort: 'active', asc: false })
  assert.deepEqual(clickColumn(initial, 'active'), { ...initial, asc: true })
  const byModel = clickColumn(initial, 'model')
  assert.deepEqual(byModel, { sort: 'model', asc: true })
  assert.deepEqual(clickColumn(byModel, 'model'), { ...byModel, asc: false })
  assert.deepEqual(clickColumn(byModel, 'active'), initial)
})

test('row drag initiation ignores right and middle buttons, while primary still claims the gesture', () => {
  // Execute the actual callback with gesture collaborators, without loading a
  // second application or substituting a hand-built UI for the real surface.
  const source = readFileSync(new URL('./FleetAgentsShape.tsx', import.meta.url), 'utf8')
  const file = ts.createSourceFile('FleetAgentsShape.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let callback: ts.Node | undefined
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === 'startDrag' && node.initializer && ts.isCallExpression(node.initializer)) callback = node.initializer.arguments[0]
    ts.forEachChild(node, visit)
  }
  visit(file)
  if (!callback) throw new Error('the real startDrag callback must be found')
  const js = ts.transpileModule(`const start = ${callback.getText(file)}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  let stops = 0
  let cleanups = 0
  let claims = 0
  const start = new Function('stopEventPropagation', 'pendingTouchCleanupRef', 'claimActiveDrag', `${js}; return start`)(
    () => stops++, { current: () => cleanups++ }, () => claims++,
  )
  for (const button of [1, 2]) start({ button, pointerType: 'mouse' }, 'agent', 'worker', 'Worker', '#fff', () => assert.fail('secondary tap'))
  assert.deepEqual([stops, cleanups, claims], [0, 0, 0])
  let prevented = false
  start({ button: 0, pointerType: 'mouse', preventDefault: () => { prevented = true } }, 'agent', 'worker', 'Worker', '#fff')
  assert.deepEqual([stops, cleanups, claims, prevented], [1, 1, 1, true])
})
