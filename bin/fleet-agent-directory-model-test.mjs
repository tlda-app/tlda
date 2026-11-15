import assert from 'node:assert/strict'

import {
  displayParentAgentId,
  fleetAgentCategory,
  fleetAgentVisibleName,
  formatFleetAgentActivityHealthForAgent,
  formatFleetAgentHoverOptions,
  hasRecordedFleetAgentSpawnOptions,
  isHumanPrincipalAgent,
  isPersistentBotAgent,
  isUnsupportedAgentAccountsError,
  orderFleetAgentsByParent,
  projectFleetAgentAccountLoadResult,
  projectFleetAgentDirectoryFolding,
  projectFleetAgentDirectoryContext,
  toFleetAgentDirectoryRow,
} from '../src/shapes/FleetAgentDirectoryModel.ts'
import {
  ACTIVITY_HEALTH_UNKNOWN,
  ACTIVITY_HEALTH_BOUNDARIES,
  ACTIVITY_HEALTH_UNAVAILABLE,
} from '../shared/activity-health.mjs'

const staleNoTmux = {
  state: ACTIVITY_HEALTH_UNAVAILABLE,
  boundary: ACTIVITY_HEALTH_BOUNDARIES.NO_TMUX,
  reason: 'legacy transport health must not leak to humans',
}

const human = {
  id: 'fleet:skip-test-human',
  friendly_name: 'skip-test-human',
  human: true,
  dead: false,
  metadata: { activityHealth: staleNoTmux },
  registered_at: new Date().toISOString(),
  runtime_status: { kind: 'human', status: 'here' },
}

assert.equal(fleetAgentCategory(human), 'awake')
assert.equal(formatFleetAgentActivityHealthForAgent(human), '')
const humanRow = toFleetAgentDirectoryRow(human)
assert.equal(humanRow.activityHealth, '')
assert(!humanRow.hoverTitle.includes('tmux'))
assert(!humanRow.hoverTitle.includes('no-tmux'))
assert(!humanRow.hoverTitle.includes('not resumable'))

const routableAgent = {
  id: 'fleet:routable-agent',
  friendly_name: 'routable-agent',
  human: false,
  dead: false,
  metadata: { activityHealth: staleNoTmux },
  runtime_status: { kind: 'ai', status: 'awake', route_state: 'routable' },
  session_id: 'session-routable-agent',
  resume_id: 'session-routable-agent',
}

assert.equal(formatFleetAgentActivityHealthForAgent(routableAgent), '')
assert.equal(toFleetAgentDirectoryRow(routableAgent).activityHealth, '')

const disconnectedAgent = {
  ...routableAgent,
  runtime_status: { kind: 'ai', status: 'hibernating', route_state: 'daemon-disconnected' },
}

assert.equal(formatFleetAgentActivityHealthForAgent(disconnectedAgent), '')
assert(!toFleetAgentDirectoryRow(disconnectedAgent).hoverTitle.includes('tmux'))

const watcherFailureAgent = {
  ...routableAgent,
  metadata: {
    activityHealth: {
      state: ACTIVITY_HEALTH_UNKNOWN,
      boundary: ACTIVITY_HEALTH_BOUNDARIES.WATCH_RUNTIME_ERROR,
    },
  },
}

const watcherRow = toFleetAgentDirectoryRow(watcherFailureAgent)
assert.equal(watcherRow.activityHealth, 'activity unavailable:never')
assert(!watcherRow.activityHealth.includes('tmux'))
assert(!watcherRow.activityHealth.includes('daemon'))
assert(!watcherRow.activityHealth.includes('transport'))
assert(!watcherRow.activityHealth.includes('watch'))
assert(!watcherRow.activityHealth.includes('watch-runtime-error'))

const transportFailureAgent = {
  ...routableAgent,
  metadata: {
    activityHealth: {
      state: ACTIVITY_HEALTH_UNAVAILABLE,
      boundary: ACTIVITY_HEALTH_BOUNDARIES.TRANSPORT_DISCONNECTED,
    },
  },
}

const transportRow = toFleetAgentDirectoryRow(transportFailureAgent)
assert.equal(transportRow.activityHealth, 'activity unavailable:never')
assert(!transportRow.activityHealth.includes('daemon'))
assert(!transportRow.activityHealth.includes('transport'))

assert.equal(fleetAgentVisibleName({
  id: 'fleet:child',
  parent_agent_id: 'fleet:parent',
  route_present: false,
  friendly_name: 'chief13:Plan',
}), ':Plan')
assert.equal(fleetAgentVisibleName({
  id: 'fleet:parent',
  friendly_name: 'chief13',
}), 'chief13')

const parent = {
  id: 'fleet:parent',
  friendly_name: 'chief13',
  runtime_status: { kind: 'ai', status: 'awake', route_state: 'routable' },
}
const awakeChild = {
  id: 'fleet:awake-child',
  parent_agent_id: parent.id,
  route_present: false,
  friendly_name: 'chief13:Plan',
  runtime_status: { kind: 'ai', status: 'awake', route_state: 'routable' },
}
const sleepingChild = {
  id: 'fleet:sleeping-child',
  parent_agent_id: parent.id,
  route_present: false,
  friendly_name: 'chief13:Nash',
  runtime_status: { kind: 'ai', status: 'hibernating', route_state: 'no-current-durable-seat' },
}

const activeFamily = projectFleetAgentDirectoryFolding([parent, awakeChild, sleepingChild])
assert.deepEqual(activeFamily.visibleAgents.map(agent => agent.id), [parent.id, awakeChild.id, sleepingChild.id])
assert.equal(activeFamily.foldedParentIds.has(parent.id), false)
assert.equal(activeFamily.childCounts.get(parent.id), 2)

const independentlyMinted = {
  ...awakeChild,
  id: 'fleet:independent-mint',
  friendly_name: 'independent-mint',
  route_present: true,
}
const noMintTree = projectFleetAgentDirectoryFolding([parent, independentlyMinted])
assert.deepEqual(noMintTree.visibleAgents.map(agent => agent.id), [parent.id, independentlyMinted.id])
assert.equal(noMintTree.childCounts.has(parent.id), false)
assert.equal(fleetAgentVisibleName(independentlyMinted), 'independent-mint')

const routedNative = {
  ...sleepingChild,
  route_present: true,
  metadata: { native_subagent: true },
}
const routedFamily = projectFleetAgentDirectoryFolding([parent, routedNative, independentlyMinted])
assert.equal(routedFamily.childCounts.get(parent.id), 1)
assert.deepEqual(routedFamily.visibleAgents.map(agent => agent.id), [parent.id, independentlyMinted.id])
assert.equal(fleetAgentVisibleName(routedNative), ':Nash')
const orphanFamily = projectFleetAgentDirectoryFolding([routedNative])
assert.deepEqual(orphanFamily.visibleAgents.map(agent => agent.id), [routedNative.id])
const missingParent = projectFleetAgentDirectoryContext([routedNative, independentlyMinted])
assert.deepEqual(missingParent.missingParentIds, [parent.id])
const deadParent = { ...parent, dead: true, runtime_status: { kind: 'ai', status: 'dead' } }
const context = projectFleetAgentDirectoryContext([deadParent, routedNative, independentlyMinted])
assert.equal(context.agents.find(agent => agent.id === parent.id).dead, true)
const formerFamily = projectFleetAgentDirectoryFolding(context.agents)
assert.deepEqual(formerFamily.visibleAgents.map(agent => agent.id), [parent.id, independentlyMinted.id])
assert.equal(formerFamily.childCounts.get(parent.id), 1)
assert.deepEqual(projectFleetAgentDirectoryFolding(context.agents, { [parent.id]: false }).visibleAgents.map(agent => agent.id), [parent.id, routedNative.id, independentlyMinted.id])
assert.deepEqual(projectFleetAgentDirectoryContext([deadParent, independentlyMinted]).agents.map(agent => agent.id), [independentlyMinted.id])

const sleepingFamily = projectFleetAgentDirectoryFolding([parent, sleepingChild])
assert.deepEqual(sleepingFamily.visibleAgents.map(agent => agent.id), [parent.id])
assert.equal(sleepingFamily.foldedParentIds.has(parent.id), true)

const manuallyOpened = projectFleetAgentDirectoryFolding([parent, sleepingChild], { [parent.id]: false })
assert.deepEqual(manuallyOpened.visibleAgents.map(agent => agent.id), [parent.id, sleepingChild.id])

const manuallyFolded = projectFleetAgentDirectoryFolding([parent, awakeChild], { [parent.id]: true })
assert.deepEqual(manuallyFolded.visibleAgents.map(agent => agent.id), [parent.id])

const cyclicParent = { ...parent, id: 'fleet:cyclic-parent', parent_agent_id: 'fleet:cyclic-child', route_present: false }
const cyclicChild = { ...sleepingChild, id: 'fleet:cyclic-child', parent_agent_id: cyclicParent.id }
const cyclicFamily = projectFleetAgentDirectoryFolding([cyclicParent, cyclicChild])
assert.equal(cyclicFamily.childCounts.get(cyclicParent.id), 1)
assert.equal(cyclicFamily.childCounts.has(cyclicChild.id), false)
assert.deepEqual(cyclicFamily.visibleAgents.map(agent => agent.id), [cyclicParent.id])

// Defect #4 regression: two hibernating native subagents in a cycle must not fold each other into an empty visibleAgents list
const natA = { ...sleepingChild, id: 'fleet:nat-a', friendly_name: 'chief13:NatA', parent_agent_id: 'fleet:nat-b' }
const natB = { ...sleepingChild, id: 'fleet:nat-b', friendly_name: 'chief13:NatB', parent_agent_id: 'fleet:nat-a' }
const natCycleFolding = projectFleetAgentDirectoryFolding([natA, natB])
assert.deepEqual(natCycleFolding.visibleAgents.map(agent => agent.id), [natA.id])
assert.equal(natCycleFolding.childCounts.get(natA.id), 1)
assert.equal(natCycleFolding.foldedParentIds.has(natA.id), true)
assert.deepEqual(projectFleetAgentDirectoryFolding([natA, natB], { [natA.id]: false }).visibleAgents.map(agent => agent.id), [natA.id, natB.id])

// Non-human agent-delegated / minted fleet child agents group under their parent
const leadAgent = {
  id: 'fleet:daac9052-lead',
  friendly_name: 'app-lead-carbon',
  human: false,
  route_present: true,
  runtime_status: { kind: 'ai', status: 'awake', route_state: 'routable' },
}
const delegatedWorker = {
  id: 'fleet:7d086e16-worker',
  friendly_name: 'overnight-worker',
  human: false,
  route_present: true,
  runtime_status: { kind: 'ai', status: 'awake', route_state: 'routable' },
}
const metadataSpawnedWorker = {
  id: 'fleet:8899aabb-worker',
  friendly_name: 'spawned-helper',
  human: false,
  route_present: true,
  metadata: { spawned_by: 'app-lead-carbon' },
  runtime_status: { kind: 'ai', status: 'hibernating', route_state: 'routable' },
}
const delegationTasks = [
  { id: 'fleet:7d08-task1', assignee: 'fleet:7d08', delegated_by: 'fleet:daac9052-lead', status: 'in_progress' },
]

assert.equal(displayParentAgentId(delegatedWorker, [leadAgent, delegatedWorker], { tasks: delegationTasks }), leadAgent.id)
assert.equal(displayParentAgentId(metadataSpawnedWorker, [leadAgent, metadataSpawnedWorker]), leadAgent.id)

const orderedDelegated = orderFleetAgentsByParent([delegatedWorker, leadAgent, metadataSpawnedWorker], { tasks: delegationTasks })
assert.deepEqual(orderedDelegated.map(a => a.id), [leadAgent.id, delegatedWorker.id, metadataSpawnedWorker.id])

const delegatedFolding = projectFleetAgentDirectoryFolding(orderedDelegated, {}, { tasks: delegationTasks })
assert.equal(delegatedFolding.childCounts.get(leadAgent.id), 2)
assert.equal(delegatedFolding.foldedParentIds.has(leadAgent.id), false)
assert.equal(delegatedFolding.parentByChildId.get(delegatedWorker.id), leadAgent.id)
assert.equal(delegatedFolding.parentByChildId.get(metadataSpawnedWorker.id), leadAgent.id)

// Human principals and persistent bots are never parents or children in panel folding
const skipHuman = {
  id: 'fleet:skip',
  friendly_name: 'skip',
  human: true,
  runtime_status: { kind: 'human', status: 'here' },
}
const humanMintedWorker = {
  id: 'fleet:11223344-worker',
  friendly_name: 'skip-minted-worker',
  human: false,
  parent_agent_id: 'fleet:skip',
  route_present: true,
  metadata: { spawned_by: 'fleet:skip' },
  runtime_status: { kind: 'ai', status: 'awake', route_state: 'routable' },
}
const persistentBot = {
  id: 'fleet:bot-librarian',
  friendly_name: 'librarian-bot',
  human: false,
  labels: ['bot'],
  metadata: { spawned_by: leadAgent.id },
  runtime_status: { kind: 'ai', status: 'awake', route_state: 'routable' },
}
const botDelegatedWorker = {
  id: 'fleet:bot-child',
  friendly_name: 'bot-child',
  human: false,
  metadata: { spawned_by: persistentBot.id },
  runtime_status: { kind: 'ai', status: 'awake', route_state: 'routable' },
}
assert.equal(isHumanPrincipalAgent(skipHuman), true)
assert.equal(isPersistentBotAgent(persistentBot), true)
assert.equal(isPersistentBotAgent({ id: 'fleet:bot-meta-kind', metadata: { kind: 'bot' } }), true)
assert.equal(isPersistentBotAgent({ id: 'fleet:bot-local-id', local_agent_id: 'bot:town-crier' }), true)
assert.equal(displayParentAgentId(humanMintedWorker, [skipHuman, humanMintedWorker], {
  tasks: [{ assignee: humanMintedWorker.id, delegated_by: 'fleet:skip', status: 'in_progress' }],
}), null)
assert.equal(displayParentAgentId(persistentBot, [leadAgent, persistentBot]), null)
assert.equal(displayParentAgentId(botDelegatedWorker, [persistentBot, botDelegatedWorker]), null)
assert.equal(displayParentAgentId(
  { id: 'fleet:bot-meta-child', metadata: { spawned_by: 'fleet:bot-meta-kind' } },
  [{ id: 'fleet:bot-meta-kind', metadata: { kind: 'bot' } }, { id: 'fleet:bot-meta-child', metadata: { spawned_by: 'fleet:bot-meta-kind' } }],
), null)
assert.equal(displayParentAgentId(
  { id: 'fleet:bot-local-child', metadata: { spawned_by: 'fleet:bot-local-id' } },
  [{ id: 'fleet:bot-local-id', local_agent_id: 'bot:town-crier' }, { id: 'fleet:bot-local-child', metadata: { spawned_by: 'fleet:bot-local-id' } }],
), null)

// Defect #2 regression: full 8-hex parent ID must NOT truncate to 4-hex prefix and attach onto an unrelated live agent
const liveSame4Hex = {
  id: 'fleet:548d9999',
  friendly_name: 'unrelated-live',
  human: false,
  route_present: true,
  runtime_status: { kind: 'ai', status: 'awake', route_state: 'routable' },
}
const orphanWithUnloaded8HexParent = {
  id: 'fleet:99990001',
  friendly_name: 'orphan-child',
  human: false,
  parent_agent_id: 'fleet:548d1111',
  route_present: false,
  runtime_status: { kind: 'ai', status: 'awake', route_state: 'routable' },
}
assert.equal(displayParentAgentId(orphanWithUnloaded8HexParent, [liveSame4Hex, orphanWithUnloaded8HexParent]), null)
const missing8HexCtx = projectFleetAgentDirectoryContext([liveSame4Hex, orphanWithUnloaded8HexParent])
assert.deepEqual(missing8HexCtx.missingParentIds, ['fleet:548d1111'])

// Defect #3 regression: mutual task delegation (lead <-> worker) + subworker keeps lead as root, worker under lead, and subworker under worker
const mutualLead = {
  id: 'fleet:aaaa1111',
  friendly_name: 'lead-alpha',
  human: false,
  route_present: true,
  runtime_status: { kind: 'ai', status: 'awake', route_state: 'routable' },
}
const mutualWorker = {
  id: 'fleet:bbbb2222',
  friendly_name: 'worker-beta',
  human: false,
  route_present: true,
  runtime_status: { kind: 'ai', status: 'awake', route_state: 'routable' },
}
const subworker = {
  id: 'fleet:cccc3333',
  friendly_name: 'worker-beta:sub',
  human: false,
  parent_agent_id: mutualWorker.id,
  route_present: false,
  runtime_status: { kind: 'ai', status: 'awake', route_state: 'routable' },
}
const mutualTasks = [
  { id: 't1', assignee: mutualWorker.id, delegated_by: mutualLead.id, status: 'in_progress', delegated_at: '2026-11-13T00:00:00Z' },
  { id: 't2', assignee: mutualLead.id, delegated_by: mutualWorker.id, status: 'in_progress', delegated_at: '2026-11-13T00:05:00Z' },
]
assert.equal(displayParentAgentId(mutualLead, [mutualLead, mutualWorker, subworker], { tasks: mutualTasks }), null)
assert.equal(displayParentAgentId(mutualWorker, [mutualLead, mutualWorker, subworker], { tasks: mutualTasks }), mutualLead.id)
assert.equal(displayParentAgentId(subworker, [mutualLead, mutualWorker, subworker], { tasks: mutualTasks }), mutualWorker.id)
const mutualOrdered = orderFleetAgentsByParent([subworker, mutualWorker, mutualLead], { tasks: mutualTasks })
assert.deepEqual(mutualOrdered.map(a => a.id), [mutualLead.id, mutualWorker.id, subworker.id])

// Even if explicit metadata forms a mutual cycle (lead <-> worker), subworker -> worker stays attached to worker and worker stays under lead
const metaCycleLead = { ...mutualLead, metadata: { spawned_by: mutualWorker.id } }
const metaCycleWorker = { ...mutualWorker, metadata: { spawned_by: mutualLead.id } }
assert.equal(displayParentAgentId(metaCycleLead, [metaCycleLead, metaCycleWorker, subworker]), null)
assert.equal(displayParentAgentId(metaCycleWorker, [metaCycleLead, metaCycleWorker, subworker]), metaCycleLead.id)
assert.equal(displayParentAgentId(subworker, [metaCycleLead, metaCycleWorker, subworker]), metaCycleWorker.id)

// Self-parenting and 3-way cycle protection
const selfParented = {
  id: 'fleet:self-parent',
  friendly_name: 'self-parent',
  parent_agent_id: 'fleet:self-parent',
  route_present: false,
  runtime_status: { kind: 'ai', status: 'awake', route_state: 'routable' },
}
assert.equal(displayParentAgentId(selfParented, [selfParented]), null)

const cycleA = { id: 'fleet:cycle-a', friendly_name: 'cycle-a', metadata: { spawned_by: 'fleet:cycle-c' }, runtime_status: { kind: 'ai', status: 'awake' } }
const cycleB = { id: 'fleet:cycle-b', friendly_name: 'cycle-b', metadata: { spawned_by: 'fleet:cycle-a' }, runtime_status: { kind: 'ai', status: 'awake' } }
const cycleC = { id: 'fleet:cycle-c', friendly_name: 'cycle-c', metadata: { spawned_by: 'fleet:cycle-b' }, runtime_status: { kind: 'ai', status: 'awake' } }
const cycleOrdered = orderFleetAgentsByParent([cycleA, cycleB, cycleC])
assert.deepEqual(cycleOrdered.map(a => a.id), [cycleA.id, cycleB.id, cycleC.id])
const cycleFolded = projectFleetAgentDirectoryFolding(cycleOrdered)
assert.equal(cycleFolded.visibleAgents.length, 3)

// Pre-upgrade daemon rollout guard for agent-accounts RPC
assert.equal(isUnsupportedAgentAccountsError('unknown op: agent-accounts'), true)
assert.equal(isUnsupportedAgentAccountsError('daemon offline'), false)
assert.deepEqual(
  projectFleetAgentAccountLoadResult('worker-beta', { accounts: [], current: null, unsupported: true }),
  { accounts: null, message: '' },
)
assert.deepEqual(
  projectFleetAgentAccountLoadResult('worker-beta', null, new Error('unknown op: agent-accounts')),
  { accounts: null, message: '' },
)
assert.deepEqual(
  projectFleetAgentAccountLoadResult('worker-beta', null, new Error('daemon offline')),
  { accounts: null, message: "Could not read worker-beta's accounts: daemon offline" },
)
assert.deepEqual(
  projectFleetAgentAccountLoadResult('worker-beta', {
    accounts: [{ name: 'max', available: true }, { name: 'team', available: false, reason: 'missing credentials' }],
    current: 'max',
  }),
  {
    accounts: {
      accounts: [{ name: 'max', available: true }, { name: 'team', available: false, reason: 'missing credentials' }],
      current: 'max',
    },
    message: '',
  },
)

// 2026-11-14: app-lead-carbon, awake and active now, holds a standing task
// delegated two days ago by a predecessor that has since hibernated. The
// predecessor became its parent, and the family sorted where the hibernating
// root did, hundreds of rows down. An awake agent never stands under a parent
// that is not awake.
{
  const now = Date.now()
  const predecessor = {
    id: 'fleet:548dc1cb', friendly_name: 'app-lead-old', human: false, route_present: true,
    last_active: new Date(now - 2 * 86400_000).toISOString(),
    runtime_status: { kind: 'ai', status: 'hibernating', route_state: 'routable' },
  }
  const lead = {
    id: 'fleet:daac9052', friendly_name: 'app-lead-carbon', human: false, route_present: true,
    last_active: new Date(now).toISOString(),
    runtime_status: { kind: 'ai', status: 'awake', route_state: 'routable' },
  }
  const quietAwake = {
    id: 'fleet:11112222', friendly_name: 'quiet-awake', human: false, route_present: true,
    last_active: new Date(now - 3600_000).toISOString(),
    runtime_status: { kind: 'ai', status: 'awake', route_state: 'routable' },
  }
  const standing = [{ id: 'fleet:548d-mwc0udx2', agent: lead.id, delegated_by: predecessor.id, status: 'pending' }]
  assert.equal(displayParentAgentId(lead, [predecessor, lead], { tasks: standing }), null,
    'a hibernating delegator does not parent an awake agent')
  // Sorted newest first, as the Active column shows: the lead stays at the top.
  const ordered = orderFleetAgentsByParent([lead, quietAwake, predecessor], { tasks: standing })
  assert.deepEqual(ordered.map(agent => agent.id), [lead.id, quietAwake.id, predecessor.id])

  // An awake parent still groups its children, awake or hibernating, and a
  // family sorts where its best member does, parent first.
  const awakeParent = { ...quietAwake, id: 'fleet:33334444', friendly_name: 'awake-parent' }
  const busyChild = { ...lead, id: 'fleet:55556666', friendly_name: 'busy-child', metadata: { spawned_by: 'fleet:33334444' } }
  const sleepyChild = { ...predecessor, id: 'fleet:77778888', friendly_name: 'sleepy-child', metadata: { spawned_by: 'fleet:33334444' } }
  const other = { ...quietAwake, id: 'fleet:9999aaaa', friendly_name: 'other', last_active: new Date(now - 60_000).toISOString() }
  const family = orderFleetAgentsByParent([busyChild, other, awakeParent, sleepyChild])
  assert.deepEqual(family.map(agent => agent.id), [awakeParent.id, busyChild.id, sleepyChild.id, other.id],
    'the quiet awake parent leads its family at its busy child\'s place')
  // A hibernating parent still groups a hibernating child.
  const hibernatingChild = { ...predecessor, id: 'fleet:bbbbcccc', friendly_name: 'old-helper', metadata: { spawned_by: 'fleet:548dc1cb' } }
  assert.equal(displayParentAgentId(hibernatingChild, [predecessor, hibernatingChild]), predecessor.id)
}

// Hover options formatting: recorded options, default/none vs genuinely unrecorded
{
  assert.equal(hasRecordedFleetAgentSpawnOptions(null), false)
  assert.equal(hasRecordedFleetAgentSpawnOptions({ cwd: '/Users/skip/work/tlda', model: 'astra' }), false)
  assert.equal(formatFleetAgentHoverOptions({ cwd: '/Users/skip/work/tlda', model: 'astra' }), 'not recorded')

  assert.equal(hasRecordedFleetAgentSpawnOptions({ optionsRecorded: true, modelOptions: {} }), true)
  assert.equal(formatFleetAgentHoverOptions({ optionsRecorded: true, modelOptions: {} }), 'none')

  assert.equal(
    formatFleetAgentHoverOptions({
      optionsRecorded: true,
      effort: 'xhigh',
      modelOptions: { fast: 'true' },
      permissionGrant: 'app-dev',
    }),
    'xhigh effort · fast: true · permission: app-dev',
  )
  assert.equal(
    formatFleetAgentHoverOptions({
      permissionGrant: { type: 'permission-intersection', profiles: ['wd', 'ops'] },
    }),
    'permission: wd intersection ops',
  )

  const topLevelModelRow = toFleetAgentDirectoryRow({
    id: 'fleet:top-model',
    friendly_name: 'top-model',
    model: 'opus48',
    metadata: {},
  })
  assert.equal(topLevelModelRow.model, 'opus48')
}

console.log('fleet-agent-directory-model-test: ok')
