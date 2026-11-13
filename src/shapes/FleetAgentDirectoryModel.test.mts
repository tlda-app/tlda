/**
 * formatFleetAgentModel: the recorded model string is frozen at mint, so a
 * rename leaves old rows holding the retired alias. The panel resolves the
 * recorded string through the alias history before matching the live catalog,
 * so old and new rows show one name with no migration.
 */

function equal(actual: unknown, expected: unknown, label: string) {
  if (actual !== expected) throw new Error(`${label}: expected ${String(expected)}, got ${String(actual)}`)
}

const { formatFleetAgentModel } = await import('./FleetAgentDirectoryModel')

// Live-catalog shape: entries the daemon serves (alias + id, no description).
const catalog = {
  spawnModels: [
    { alias: 'muse', id: 'muse-spark-1.3-contributor' },
    { alias: 'opus', id: 'claude-opus-5' },
  ],
}

// A row minted before the rename and a row minted after show one name.
equal(formatFleetAgentModel('muse-meta', catalog), 'muse', 'retired alias resolves to current')
equal(formatFleetAgentModel('muse', catalog), 'muse', 'current alias unchanged')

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
} = await import('./FleetAgentDirectoryModel')

const parentAgent = {
  id: 'fleet:parent-1',
  friendly_name: 'chief-alpha',
  human: false,
  runtime_status: { kind: 'ai', status: 'awake' },
}
const childAgent = {
  id: 'fleet:child-1',
  friendly_name: 'worker-beta',
  human: false,
  runtime_status: { kind: 'ai', status: 'awake' },
}
const tasks = [{ id: 'task-1', assignee: 'fleet:child-1', delegated_by: 'chief-alpha', status: 'in_progress' }]
equal(displayParentAgentId(childAgent, [parentAgent, childAgent], { tasks }), 'fleet:parent-1', 'delegated child resolves parent id')
const ordered = orderFleetAgentsByParent([childAgent, parentAgent], { tasks })
equal(ordered[0].id, 'fleet:parent-1', 'parent ordered before delegated child')
equal(ordered[1].id, 'fleet:child-1', 'delegated child ordered immediately after parent')
const folded = projectFleetAgentDirectoryFolding(ordered, {}, { tasks })
equal(folded.childCounts.get('fleet:parent-1'), 1, 'parent childCount includes delegated child')

// 8-hex parent IDs do not truncate to 4-hex prefix
const live548d = { id: 'fleet:548d9999', friendly_name: 'live-548d', human: false, runtime_status: { kind: 'ai', status: 'awake' } }
const orphan548d = { id: 'fleet:99990001', friendly_name: 'orphan', parent_agent_id: 'fleet:548d1111', route_present: false, runtime_status: { kind: 'ai', status: 'awake' } }
equal(displayParentAgentId(orphan548d, [live548d, orphan548d]), null, '8-hex parent id does not collide on 4-hex prefix')
const ctx548d = projectFleetAgentDirectoryContext([live548d, orphan548d])
equal(ctx548d.missingParentIds.includes('fleet:548d1111'), true, 'missing 8-hex parent id is reported')

// Bot shapes: metadata.kind === 'bot' and local_agent_id: 'bot:...'
equal(isPersistentBotAgent({ id: 'fleet:b1', metadata: { kind: 'bot' } }), true, 'metadata.kind === bot is persistent bot')
equal(isPersistentBotAgent({ id: 'fleet:b2', local_agent_id: 'bot:mayor' }), true, 'local_agent_id bot:* is persistent bot')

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

console.log('FleetAgentDirectoryModel: 28/28 ok')
