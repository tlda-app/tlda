// @ts-ignore — vanilla JS module
import { effectiveAgentMetadata } from '../fleet/daemon-capabilities.mjs'
import {
  ACTIVITY_HEALTH_BOUNDARIES,
  activityHealthForProjection,
  formatActivityHealthAge,
  activityHealthLastKnownGoodAgeMs,
  isActivityHealthOk,
} from '../../shared/activity-health.mjs'
// @ts-ignore - vanilla JS module
import { fleetRosterCategory } from '../../shared/fleet-runtime-status.mjs'
// @ts-ignore - vanilla JS module
import { pretty_name_plain_text } from '../../shared/pretty_name.mjs'
import { machineOfDaemonKey } from '../../shared/agent-move-target.mjs'
// @ts-ignore - vanilla JS module
import { resolveModelAlias } from '../../shared/model-alias-history.mjs'
import { agentPanelColumnOrder, type AgentPanelSortKeys, type AgentPanelView } from './fleet-agent-panel-order.ts'

const NICK_COLORS = ['#7a9ec8', '#9370db', '#c8956a', '#6aafb0', '#b87a95', '#c8b060']
const nickMap = new Map<string, string>()
let nickIdx = 0

export function getFleetAgentNickColor(id: string, isManager?: boolean): string {
  if (isManager) return '#7ab8a0'
  if (!id) return NICK_COLORS[0]
  if (!nickMap.has(id)) {
    nickMap.set(id, NICK_COLORS[nickIdx % NICK_COLORS.length])
    nickIdx++
  }
  return nickMap.get(id)!
}

const LABEL_COLORS = ['#9370db', '#7ab8a0', '#c8b060', '#7a9ec8', '#c8956a', '#6aafb0', '#b87a95', '#8bc87a']

export function fleetAgentLabelColor(name: string): string {
  let h = 0
  for (let i = 0; i < name.length; i++) h = ((h << 5) - h + name.charCodeAt(i)) | 0
  return LABEL_COLORS[Math.abs(h) % LABEL_COLORS.length]
}

// Whether the agents panel lists this agent. Skip, 2026-09-01 23:21:45: "we
// need to add an agent metadata field 'hidden' which hides agents from the
// agent panel. use it for probes so they don't clutter the panel".
//
// `hidden` is a DISPLAY property and only that. A hidden agent is still
// addressable, still receives mail, still resolves by name, and still appears
// in roster() and in history -- so this rule lives here, in the panel's model,
// and has no counterpart in any query, any filter, or any delivery path. It is
// also not death: see AGENTS.md "DEATH IS A FLAG IN THE DATABASE".
//
// It reads the metadata field rather than the `dev-probe` label the minters
// already set, because that is what he asked for and because a label or name
// pattern eventually catches something that is not a probe.
//
// Death hides the same way, but behind the panel's show-dead toggle
// (tail-11: hiding is a panel option, default off, not the query). Only the
// agents panel passes showDead; every other caller keeps the default, so chat
// filter choices and the unread rail never list the dead.
export function fleetAgentListed(agent: { dead?: unknown; metadata?: { hidden?: unknown } | null } | null | undefined, showDead = false): boolean {
  if (agent?.dead && !showDead) return false
  if (agent?.metadata?.hidden) return false
  return true
}

export function fleetAgentCategory(agent: any): 'awake' | 'hibernating' {
  const category = fleetRosterCategory(agent)
  return category === 'awake' ? 'awake' : 'hibernating'
}

// Compact /api/fleet-table rows back the filter while full live agents are
// being held. Retain their runtime truth: a hibernating match is not dead.
export function fleetTableDeadRowToAgent(row: any): any {
  if (!row) return row
  const human = !!row.human
  const agoMs = typeof row.last_seen_ago_s === 'number' ? row.last_seen_ago_s * 1000 : null
  return {
    id: row.id,
    friendly_name: row.name || row.id,
    parent_agent_id: row.parent_agent_id ?? null,
    human,
    labels: Array.isArray(row.labels) ? row.labels : [],
    dead: row.status === 'dead',
    last_active: row.last_active || null,
    last_seen: agoMs == null ? null : new Date(Date.now() - agoMs).toISOString(),
    registered_at: null,
    metadata: { model: row.model || undefined, project: row.project || undefined, hidden: row.metadata?.hidden || undefined, shell: row.pending || undefined },
    runtime_status: row.runtime_status || (human
      ? { kind: 'human', status: 'away', activity: row.activity || 'unknown' }
      : { kind: 'ai', status: row.status === 'awake' ? 'awake' : row.status === 'dead' ? 'dead' : 'hibernating', activity: row.activity || 'unknown' }),
  }
}

export type SpawnModelCatalogEntry = {
  alias?: string
  id?: string
  description?: string
  group?: string | null
  kind?: string | null
  level?: number | null
}

export type FleetAgentDirectoryFormatOptions = {
  spawnModels?: readonly SpawnModelCatalogEntry[]
}

function readableToken(value: string): string {
  return value.replace(/[_-]+/g, ' ').trim()
}

function readablePath(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) return ''
  const parts = trimmed.split('/').filter(Boolean)
  return parts[parts.length - 1] || trimmed
}

export function formatFleetAgentModel(model: string | null | undefined, options: FleetAgentDirectoryFormatOptions = {}): string {
  if (!model) return ''
  // The recorded string is frozen at mint; a rename leaves old rows holding
  // the retired alias. Resolve through the alias history first so the panel
  // shows the current name for old and new rows alike, with no migration.
  const current = resolveModelAlias(model)
  const catalog = options.spawnModels || []
  const match = catalog.find((entry) => entry.alias === current || entry.id === current)
  if (match) return match.description || match.alias || current
  let s = current.includes('/') ? current.split('/').pop()! : current
  s = s.replace(/^claude-/, '')
  return s.replace(/[.\-]/g, '')
}

/** The model text shared by the visible cell and its sort key. */
export function fleetAgentModelLabel(
  agent: { human?: boolean; metadata?: { model?: string | null } | null; model?: string | null } | null | undefined,
  options: FleetAgentDirectoryFormatOptions = {},
): string {
  if (agent?.human) return ''
  const meta = { ...(effectiveAgentMetadata(agent) || {}), ...(agent?.metadata || {}) }
  return formatFleetAgentModel(meta.model || agent?.model, options)
}

/** Use the same model identity as the displayed cell, including retired aliases. */
export function fleetAgentModelCatalogOrder(
  agent: Parameters<typeof fleetAgentModelLabel>[0],
  options: FleetAgentDirectoryFormatOptions = {},
): { group: string; level: number } | null {
  if (!agent || agent.human) return null
  const meta = { ...(effectiveAgentMetadata(agent) || {}), ...(agent.metadata || {}) }
  const current = resolveModelAlias(meta.model || agent.model || '')
  const match = options.spawnModels?.find(entry => entry.alias === current || entry.id === current)
  if (!match || typeof match.level !== 'number' || !Number.isFinite(match.level)) return null
  return { group: match.group || match.kind || '', level: match.level }
}

export function formatFleetAgentPermission(meta: any): string {
  const grant = meta?.permissionGrant
  if (typeof grant === 'string') return grant
  if (grant?.type === 'permission-intersection' && Array.isArray(grant.profiles)) {
    return grant.profiles.join(' intersection ')
  }
  return ''
}

export function formatFleetAgentEffort(effort: string | null | undefined, _kind?: string | null): string {
  if (!effort) return ''
  return `${effort} effort`
}

function modelOptionsOf(meta: any): Record<string, string> {
  const source = meta?.modelOptions && typeof meta.modelOptions === 'object' && !Array.isArray(meta.modelOptions)
    ? meta.modelOptions
    : {}
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value != null && value !== '') out[key] = String(value)
  }
  if (meta?.effort && !out.effort) out.effort = String(meta.effort)
  return out
}

export function formatFleetAgentSpawnOptions(meta: any): string[] {
  return Object.entries(modelOptionsOf(meta))
    .sort(([a], [b]) => (a === 'effort' ? -1 : b === 'effort' ? 1 : a.localeCompare(b)))
    .map(([key, value]) => key === 'effort'
      ? `${readableToken(value)} effort`
      : `${readableToken(key)}: ${readableToken(value)}`)
}

export function hasRecordedFleetAgentSpawnOptions(meta: any): boolean {
  if (!meta || typeof meta !== 'object') return false
  if (meta.optionsRecorded === true) return true
  if (meta.modelOptions && typeof meta.modelOptions === 'object' && !Array.isArray(meta.modelOptions)) return true
  if (typeof meta.effort === 'string' && meta.effort.trim().length > 0) return true
  if (formatFleetAgentPermission(meta)) return true
  return false
}

export function formatFleetAgentHoverOptions(meta: any): string {
  const parts = [...formatFleetAgentSpawnOptions(meta)]
  const permission = formatFleetAgentPermission(meta)
  if (permission) parts.push(`permission: ${permission}`)
  if (parts.length > 0) return parts.join(' · ')
  return hasRecordedFleetAgentSpawnOptions(meta) ? 'none' : 'not recorded'
}

export function formatFleetAgentRelativeTime(ts: number | undefined): string {
  if (!ts) return ''
  const delta = Date.now() - ts
  if (delta < 60_000) return 'now'
  if (delta < 3600_000) return `${Math.floor(delta / 60_000)}m`
  if (delta < 86400_000) return `${Math.floor(delta / 3600_000)}h`
  return `${Math.floor(delta / 86400_000)}d`
}

export function formatFleetAgentUserActivityHealth(health: any): string {
  if (!health || isActivityHealthOk(health)) return ''
  if (health.boundary === ACTIVITY_HEALTH_BOUNDARIES.NO_TMUX) return ''
  const age = formatActivityHealthAge(activityHealthLastKnownGoodAgeMs(health))
  return `activity unavailable:${age}`
}

export function formatFleetAgentActivityHealth(meta: any): string {
  return formatFleetAgentUserActivityHealth(activityHealthForProjection(meta || {}))
}

export function formatFleetAgentActivityHealthForAgent(agent: any): string {
  if (agent?.human) return ''
  return formatFleetAgentUserActivityHealth(activityHealthForProjection(effectiveAgentMetadata(agent)))
}

export function fleetAgentDisplayLabel(agent: any): string {
  if (!agent) return '[unknown]'
  return (pretty_name_plain_text(agent.pretty_name ?? agent.friendly_name) || agent.id || '').replace(/^fleet:/, '')
}

export function fleetAgentExactName(agent: any): string {
  if (!agent) return ''
  return agent.friendly_name || agent.id || ''
}

export function isNativeFleetSubagent(agent: any): boolean {
  return !!agent?.parent_agent_id
    && (agent?.metadata?.native_subagent === true || agent?.route_present === false)
}

export function isPersistentBotAgent(agent: any): boolean {
  if (!agent) return false
  if (
    agent?.bot === true ||
    agent?.metadata?.bot === true ||
    agent?.metadata?.kind === 'bot' ||
    String(agent?.local_agent_id || '').startsWith('bot:')
  ) {
    return true
  }
  return Array.isArray(agent?.labels)
    && agent.labels.some((label: unknown) => String(label).trim().toLowerCase() === 'bot')
}

export function isHumanPrincipalAgent(agent: any, fallbackIdOrName?: string | null): boolean {
  if (agent?.human || agent?.runtime_status?.kind === 'human') return true
  const id = String(agent?.id || fallbackIdOrName || '').trim().toLowerCase()
  const name = String(agent?.friendly_name || '').trim().toLowerCase()
  return id === 'fleet:skip' || id === 'skip' || name === 'skip'
}

export type FleetAgentParentOptions = {
  tasks?: readonly any[]
  byName?: ReadonlyMap<string, any>
  byShortId?: ReadonlyMap<string, any | null>
  orderIndex?: ReadonlyMap<string, number>
  delegatedParentByAgentId?: ReadonlyMap<string, string>
}

type PreparedParentLookup = {
  byId: ReadonlyMap<string, any>
  byName: ReadonlyMap<string, any>
  byShortId: ReadonlyMap<string, any | null>
  orderIndex: ReadonlyMap<string, number>
  delegatedParentByAgentId: ReadonlyMap<string, string>
}

function resolveAgentInLookup(
  ref: unknown,
  byId: ReadonlyMap<string, any>,
  byName: ReadonlyMap<string, any>,
  byShortId: ReadonlyMap<string, any | null>,
): any | null {
  const key = String(ref || '').trim()
  if (!key) return null
  if (byId.has(key)) return byId.get(key) || null
  const lower = key.toLowerCase()
  if (byName.has(lower)) return byName.get(lower) || null
  const match = /^(fleet:[0-9a-f]{4,8})(?:-|$)/i.exec(key)
  if (match) {
    return byShortId.get(match[1].toLowerCase()) || null
  }
  return null
}

function prepareParentLookup(
  byIdOrAgents: ReadonlyMap<string, any> | readonly any[],
  options: FleetAgentParentOptions | readonly any[] = {},
): PreparedParentLookup {
  const opts: FleetAgentParentOptions = Array.isArray(options) ? { tasks: options } : ((options as FleetAgentParentOptions) || {})
  const byId: ReadonlyMap<string, any> = byIdOrAgents instanceof Map
    ? byIdOrAgents
    : new Map((Array.isArray(byIdOrAgents) ? byIdOrAgents : []).filter(Boolean).map(agent => [agent.id, agent]))

  let orderIndex = opts.orderIndex
  if (!orderIndex) {
    const idxMap = new Map<string, number>()
    let idx = 0
    for (const id of byId.keys()) {
      idxMap.set(id, idx++)
    }
    orderIndex = idxMap
  }

  let byName = opts.byName
  if (!byName) {
    const nameMap = new Map<string, any>()
    for (const agent of byId.values()) {
      if (!agent) continue
      const friendly = String(agent.friendly_name || '').trim().toLowerCase()
      if (friendly && !nameMap.has(friendly)) nameMap.set(friendly, agent)
    }
    byName = nameMap
  }

  let byShortId = opts.byShortId
  if (!byShortId) {
    const shortMap = new Map<string, any | null>()
    const registerShortKey = (shortKey: string, agent: any) => {
      if (!shortKey) return
      const existing = shortMap.get(shortKey)
      if (existing !== undefined && existing !== agent) {
        shortMap.set(shortKey, null)
      } else {
        shortMap.set(shortKey, agent)
      }
    }
    for (const agent of byId.values()) {
      const id = String(agent?.id || '')
      const match = /^(fleet:[0-9a-f]{4,8})(?:-|$)/i.exec(id)
      if (!match) continue
      const shortKey = match[1].toLowerCase()
      registerShortKey(shortKey, agent)
      if (shortKey.length === 14) {
        registerShortKey(shortKey.slice(0, 10), agent)
      }
    }
    byShortId = shortMap
  }

  let delegatedParentByAgentId = opts.delegatedParentByAgentId
  if (!delegatedParentByAgentId) {
    const taskMap = new Map<string, string>()
    const createsTaskCycle = (childId: string, parentId: string): boolean => {
      let cur: string | undefined = parentId
      const seen = new Set<string>([childId])
      while (cur) {
        if (seen.has(cur)) return true
        seen.add(cur)
        cur = taskMap.get(cur)
      }
      return false
    }
    const rawTasks = Array.isArray(opts.tasks) ? opts.tasks : []
    if (rawTasks.length > 0) {
      const candidates = rawTasks
        .filter(task => task && task.status !== 'retracted')
        .slice()
        .sort((a, b) => {
          const aDone = a.status === 'done' ? 1 : 0
          const bDone = b.status === 'done' ? 1 : 0
          if (aDone !== bDone) return aDone - bDone
          const aAt = Date.parse(a.delegated_at || a.created_at || '') || 0
          const bAt = Date.parse(b.delegated_at || b.created_at || '') || 0
          return aAt - bAt
        })
      for (const task of candidates) {
        const assigneeRef = task.agent ?? task.assignee
        const delegatorRef = task.delegated_by ?? task.delegatedBy
        if (!assigneeRef || !delegatorRef) continue
        const child = resolveAgentInLookup(assigneeRef, byId, byName, byShortId)
        const childId = child?.id || (typeof assigneeRef === 'string' && assigneeRef.startsWith('fleet:') ? assigneeRef : '')
        if (!childId || taskMap.has(childId)) continue
        const parent = resolveAgentInLookup(delegatorRef, byId, byName, byShortId)
        if (parent) {
          if (parent.id === childId || isHumanPrincipalAgent(parent, String(delegatorRef)) || isPersistentBotAgent(parent)) continue
          if (createsTaskCycle(childId, parent.id)) continue
          taskMap.set(childId, parent.id)
        } else if (typeof delegatorRef === 'string' && delegatorRef.startsWith('fleet:') && !isHumanPrincipalAgent(null, delegatorRef) && delegatorRef !== childId) {
          if (createsTaskCycle(childId, delegatorRef)) continue
          taskMap.set(childId, delegatorRef)
        }
      }
    }
    delegatedParentByAgentId = taskMap
  }

  return {
    byId,
    byName,
    byShortId,
    orderIndex,
    delegatedParentByAgentId,
  }
}

function rawParentReferenceForAgent(agent: any, lookup: PreparedParentLookup): string | null {
  if (!agent?.id || isHumanPrincipalAgent(agent) || isPersistentBotAgent(agent)) return null
  const meta = agent.metadata && typeof agent.metadata === 'object' ? agent.metadata : {}
  const nativeOrUnroutedParent = agent.parent_agent_id
    && (agent.route_present !== true || meta.native_subagent === true)
    ? String(agent.parent_agent_id).trim()
    : ''
  // Only real subagent ownership or active task delegation nests a row under a
  // parent. Independent routed agents minted/spawned by another agent stand on
  // their own instead of getting folded and hidden inside their minter when
  // they hibernate.
  const candidates = [
    nativeOrUnroutedParent,
    meta.parent_agent_id,
    meta.delegated_by,
    meta.owner_id,
    meta.ownerId,
    meta.retiredNoticeOwner?.id,
    agent.delegated_by,
    lookup.delegatedParentByAgentId.get(agent.id),
  ]
  for (const candidate of candidates) {
    const ref = String(candidate || '').trim()
    if (!ref || ref === agent.id || isHumanPrincipalAgent(null, ref)) continue
    return ref
  }
  return null
}

function rawParentAgentInLookup(agent: any, lookup: PreparedParentLookup): any | null {
  const ref = rawParentReferenceForAgent(agent, lookup)
  if (!ref) return null
  const parent = resolveAgentInLookup(ref, lookup.byId, lookup.byName, lookup.byShortId)
  if (!parent || !parent.id || parent.id === agent.id) return null
  if (isHumanPrincipalAgent(parent, ref) || isPersistentBotAgent(parent) || parent.metadata?.hidden) return null
  // An awake agent stands on its own rather than under a parent that is not
  // awake. A standing task from a predecessor that has since hibernated made
  // that predecessor the parent, and the family sorted where the hibernating
  // root did: app-lead-carbon, awake and active now, sat hundreds of rows down
  // under a two-day-old row (2026-11-14). A native subagent keeps its parent.
  if (!isNativeFleetSubagent(agent) && fleetAgentCategory(agent) === 'awake' && fleetAgentCategory(parent) !== 'awake') return null
  return parent
}

export function displayParentAgentId(
  agent: any,
  byIdOrAgents: ReadonlyMap<string, any> | readonly any[],
  options: FleetAgentParentOptions | readonly any[] = {},
): string | null {
  if (!agent?.id || isHumanPrincipalAgent(agent) || isPersistentBotAgent(agent)) return null
  const lookup = prepareParentLookup(byIdOrAgents, options)
  const firstParent = rawParentAgentInLookup(agent, lookup)
  if (!firstParent) return null

  const path: any[] = [agent]
  const indexById = new Map<string, number>([[agent.id, 0]])
  let cur: any = firstParent
  while (cur) {
    const cycleStart = indexById.get(cur.id)
    if (cycleStart !== undefined) {
      if (cycleStart > 0) {
        // The cycle is higher up in the ancestor chain; `agent` itself is not
        // part of the cycle and keeps `firstParent.id`.
        return firstParent.id
      }
      // `agent` is inside the cycle `path`. Choose a deterministic root for the
      // cycle so one node stays root (`null`) and every other node in the cycle
      // stays attached under it in a strict DAG.
      let canonicalRoot = path[0]
      const rank = (node: any) => ({
        awake: fleetAgentCategory(node) === 'awake' ? 0 : 1,
        order: lookup.orderIndex.get(node.id) ?? Number.MAX_SAFE_INTEGER,
        id: String(node.id || ''),
      })
      for (let i = 1; i < path.length; i++) {
        const candidate = path[i]
        const a = rank(candidate)
        const b = rank(canonicalRoot)
        if (
          a.awake !== b.awake
            ? a.awake < b.awake
            : a.order !== b.order
              ? a.order < b.order
              : a.id.localeCompare(b.id) < 0
        ) {
          canonicalRoot = candidate
        }
      }
      return agent.id === canonicalRoot.id ? null : firstParent.id
    }
    indexById.set(cur.id, path.length)
    path.push(cur)
    cur = rawParentAgentInLookup(cur, lookup)
  }
  return firstParent.id
}

export function orderFleetAgentsByParent(
  agents: any[],
  options: FleetAgentParentOptions | readonly any[] = {},
): any[] {
  const lookup = prepareParentLookup(agents, options)
  const childrenByParent = new Map<string, any[]>()
  const parentByChild = new Map<string, string>()
  for (const agent of agents) {
    const parentId = displayParentAgentId(agent, lookup.byId, {
      byName: lookup.byName,
      byShortId: lookup.byShortId,
      orderIndex: lookup.orderIndex,
      delegatedParentByAgentId: lookup.delegatedParentByAgentId,
    })
    if (!parentId || !lookup.byId.has(parentId)) continue
    parentByChild.set(agent.id, parentId)
    const children = childrenByParent.get(parentId) || []
    children.push(agent)
    childrenByParent.set(parentId, children)
  }
  const visited = new Set<string>()
  const families: any[][] = []
  const appendFamily = (agent: any, family: any[]) => {
    if (!agent || visited.has(agent.id)) return
    visited.add(agent.id)
    family.push(agent)
    for (const child of childrenByParent.get(agent.id) || []) appendFamily(child, family)
  }
  // A family sorts where its best-ranked member sorts: walk the incoming
  // (already sorted) order and emit each member's whole family at its first
  // appearance, root first, so a quieter parent never drags a more active
  // child down to the parent's place.
  const rootOf = (agent: any): any => {
    const seen = new Set<string>()
    let cur = agent
    while (parentByChild.has(cur.id) && !seen.has(cur.id)) {
      seen.add(cur.id)
      const parent = lookup.byId.get(parentByChild.get(cur.id)!)
      if (!parent) break
      cur = parent
    }
    return parentByChild.has(cur.id) ? agent : cur
  }
  for (const agent of agents) {
    const root = rootOf(agent)
    if (visited.has(root.id)) continue
    const family: any[] = []
    appendFamily(root, family)
    families.push(family)
  }
  // Keep malformed/cyclic lineage visible instead of dropping rows.
  for (const agent of agents) {
    if (visited.has(agent.id)) continue
    const family: any[] = []
    appendFamily(agent, family)
    families.push(family)
  }
  return families.flat()
}

export function orderFleetAgentDirectory<T extends { id: string }>(
  agents: T[],
  view: Pick<AgentPanelView, 'sort' | 'asc'>,
  keys: AgentPanelSortKeys,
  options: FleetAgentParentOptions = {},
): T[] {
  const sorted = [...agents].sort((a, b) => agentPanelColumnOrder(a, b, view, keys))
  // Active retains its family order; an explicit column sort must stay in
  // that column's order even when a child sorts before its parent.
  return view.sort === 'active' ? orderFleetAgentsByParent(sorted, options) : sorted
}

export function projectFleetAgentDirectoryContext(
  agents: any[],
  showDead = false,
  options: FleetAgentParentOptions | readonly any[] = {},
): { agents: any[]; missingParentIds: string[] } {
  const lookup = prepareParentLookup(agents, options)
  const { byId } = lookup
  const listedIds = new Set(agents.filter(agent => fleetAgentListed(agent, showDead)).map(agent => agent.id))
  const missingParentIds = new Set<string>()
  const visit = (agent: any, seen = new Set<string>()) => {
    if (!agent?.id || seen.has(agent.id)) return
    seen.add(agent.id)
    const parentId = displayParentAgentId(agent, byId, {
      byName: lookup.byName,
      byShortId: lookup.byShortId,
      orderIndex: lookup.orderIndex,
      delegatedParentByAgentId: lookup.delegatedParentByAgentId,
    })
    if (!parentId) {
      const rawRef = rawParentReferenceForAgent(agent, lookup)
      if (rawRef && rawRef.startsWith('fleet:') && !byId.has(rawRef) && !isHumanPrincipalAgent(null, rawRef)) {
        missingParentIds.add(rawRef)
      }
      return
    }
    const parent = byId.get(parentId)
    if (!parent) {
      missingParentIds.add(parentId)
      return
    }
    if (parent.metadata?.hidden || isHumanPrincipalAgent(parent)) return
    listedIds.add(parent.id)
    visit(parent, seen)
  }
  for (const agent of agents) if (listedIds.has(agent.id)) visit(agent)
  return {
    agents: agents.filter(agent => listedIds.has(agent.id)),
    missingParentIds: [...missingParentIds],
  }
}

export function fleetAgentVisibleName(agent: any): string {
  if (!isNativeFleetSubagent(agent)) return agent?.pretty_name ?? agent?.friendly_name ?? agent?.id ?? ''
  const exactName = fleetAgentExactName(agent)
  const childName = exactName.slice(exactName.lastIndexOf(':') + 1)
  return `:${childName}`
}

function agentTimestamp(agent: any): number {
  if (typeof agent._ts === 'number') return agent._ts
  const raw = agent.last_active || agent.last_seen || agent.registered_at
  const parsed = raw ? new Date(raw).getTime() : 0
  return Number.isFinite(parsed) ? parsed : 0
}

export type FleetAgentDirectoryRowModel = {
  agent: any
  /** Set when the Active cell shows another agent's time (placedActivityCell). */
  agoTitle?: string
  id: string
  exactName: string
  displayName: string
  prettyName: string
  color: string
  labels: string[]
  lastActiveAt: number
  ago: string
  dimmed: boolean
  nameOpacity: number
  machine: string
  project: string
  cwd: string
  cwdLabel: string
  model: string
  /** A human has no model. See the model cell in FleetAgentDirectoryRow. */
  human: boolean
  spawnOptions: string[]
  permission: string
  subscriptions: FleetAgentSubscription[]
  activityHealth: string
  hoverTitle: string
}

export type FleetAgentSubscription = {
  id: number
  query: string
  policy: string
  policyKind: FleetAgentSubscriptionPolicyKind
  origin: FleetAgentSubscriptionOrigin
}

// Where a subscription came from, which is the difference between one the agent
// chose and one it cannot lose. `floor` is delivery to itself — computed per
// event from the agent existing, never stored; `granted` comes from a named set
// in daemon.yaml; `held` is a row the agent (or someone) created. Only `held`
// can be unsubscribed, and an agent showing no subscriptions at all would be a
// lie about why it is reachable.
export type FleetAgentSubscriptionOrigin = 'floor' | 'granted' | 'held'

// The three delivery policies the server accepts — immediate, hold, and
// batch(<duration>) — carried as the colour of the chip. A policy outside those
// three has no colour rather than a fourth one.
export type FleetAgentSubscriptionPolicyKind = 'immediate' | 'batch' | 'hold' | ''

export function fleetAgentSubscriptionPolicyKind(policy: string): FleetAgentSubscriptionPolicyKind {
  if (policy === 'immediate') return 'immediate'
  if (policy === 'hold') return 'hold'
  if (/^batch\(.+\)$/.test(policy)) return 'batch'
  return ''
}

type FleetAgentSubscriptionRow = {
  subscription_id?: number | null
  query?: string
  notification_policy?: string
  origin?: string
}

function fleetAgentSubscriptionOrigin(origin: string | undefined): FleetAgentSubscriptionOrigin {
  return origin === 'floor' || origin === 'granted' ? origin : 'held'
}

export function fleetAgentSubscriptions(agent: any): FleetAgentSubscription[] {
  if (!Array.isArray(agent?.subscriptions)) return []
  return (agent.subscriptions as FleetAgentSubscriptionRow[])
    .filter((row) => !!row?.query)
    .map((row) => {
      const policy = String(row.notification_policy || '')
      return {
        // Floor and granted subscriptions are not rows and have no id. `id` is
        // only ever used to unsubscribe, which is exactly what they don't allow.
        id: Number(row.subscription_id ?? -1),
        query: String(row.query),
        policy,
        policyKind: fleetAgentSubscriptionPolicyKind(policy),
        origin: fleetAgentSubscriptionOrigin(row.origin),
      }
    })
}

export function toFleetAgentDirectoryRow(agent: any, options: FleetAgentDirectoryFormatOptions = {}): FleetAgentDirectoryRowModel {
  const id = agent?.id || ''
  const exactName = fleetAgentExactName(agent)
  const displayName = fleetAgentDisplayLabel(agent)
  const ts = agentTimestamp(agent)
  const meta = { ...(effectiveAgentMetadata(agent) || {}), ...(agent?.metadata || {}) }
  const ago = formatFleetAgentRelativeTime(ts)
  const machine = machineOfDaemonKey(agent?.route_daemon_key)
  const project = String(meta.project || meta.doc || agent?.project || '').trim()
  const cwd = String(meta.cwd || agent?.cwd || '').trim()
  const cwdLabel = readablePath(cwd)
  const model = fleetAgentModelLabel(agent, options)
  const spawnOptions = formatFleetAgentSpawnOptions(meta)
  const permission = formatFleetAgentPermission(meta)
  const activityHealth = formatFleetAgentActivityHealthForAgent(agent)
  const secsAgo = ts ? (Date.now() - ts) / 1000 : Infinity
  const nameOpacity = secsAgo < 120 ? 1.0 : secsAgo < 600 ? 0.85 : 0.65
  const folderTitle = project ? `project:${project}` : cwd ? `cwd:${cwd}` : ''
  const hoverTitle = [displayName, machine && `machine: ${machine}`, folderTitle, model && `model: ${model}`, spawnOptions.length && spawnOptions.join(' · '), activityHealth && `activity ${activityHealth}`, ago && `seen ${ago}`]
    .filter(Boolean)
    .join('  ·  ')
  return {
    agent,
    id,
    exactName,
    displayName,
    prettyName: fleetAgentVisibleName(agent),
    color: getFleetAgentNickColor(id, agent?.is_manager),
    labels: Array.isArray(agent?.labels) ? agent.labels : [],
    lastActiveAt: ts,
    ago,
    dimmed: fleetAgentCategory(agent) === 'hibernating',
    nameOpacity,
    machine,
    project,
    cwd,
    cwdLabel,
    model,
    human: !!agent?.human,
    spawnOptions,
    permission,
    subscriptions: fleetAgentSubscriptions(agent),
    activityHealth,
    hoverTitle,
  }
}

export function getFleetAgentDirectoryRows(agents: any[], options: FleetAgentDirectoryFormatOptions = {}): FleetAgentDirectoryRowModel[] {
  return agents
    .filter((agent) => fleetAgentListed(agent))
    .map((agent) => toFleetAgentDirectoryRow(agent, options))
    .filter((row) => !!row.exactName)
}

export function sortFleetAgentDirectoryRows(rows: FleetAgentDirectoryRowModel[]): FleetAgentDirectoryRowModel[] {
  return [...rows].sort((a, b) => a.displayName.localeCompare(b.displayName))
}

export function sortFleetAgentDirectoryRowsByRecency(rows: FleetAgentDirectoryRowModel[]): FleetAgentDirectoryRowModel[] {
  return [...rows].sort((a, b) =>
    b.lastActiveAt - a.lastActiveAt || a.displayName.localeCompare(b.displayName) || a.id.localeCompare(b.id)
  )
}

export type FleetAgentDirectoryFolding = {
  visibleAgents: any[]
  childCounts: Map<string, number>
  foldedParentIds: Set<string>
  parentByChildId: Map<string, string>
}

export function projectFleetAgentDirectoryFolding(
  agents: any[],
  overrides: Record<string, boolean> = {},
  options: FleetAgentParentOptions | readonly any[] = {},
): FleetAgentDirectoryFolding {
  const lookup = prepareParentLookup(agents, options)
  const { byId } = lookup
  const childrenByParent = new Map<string, any[]>()
  const parentByChildId = new Map<string, string>()
  for (const agent of agents) {
    const parentId = displayParentAgentId(agent, byId, {
      byName: lookup.byName,
      byShortId: lookup.byShortId,
      orderIndex: lookup.orderIndex,
      delegatedParentByAgentId: lookup.delegatedParentByAgentId,
    })
    if (!parentId || !byId.has(parentId)) continue
    parentByChildId.set(agent.id, parentId)
    const children = childrenByParent.get(parentId) || []
    children.push(agent)
    childrenByParent.set(parentId, children)
  }

  const descendants = (parentId: string): any[] => {
    const out: any[] = []
    const seen = new Set<string>([parentId])
    const visit = (id: string) => {
      for (const child of childrenByParent.get(id) || []) {
        if (seen.has(child.id)) continue
        seen.add(child.id)
        out.push(child)
        visit(child.id)
      }
    }
    visit(parentId)
    return out
  }

  const childCounts = new Map<string, number>()
  const foldedParentIds = new Set<string>()
  for (const parentId of childrenByParent.keys()) {
    const familyChildren = descendants(parentId)
    childCounts.set(parentId, familyChildren.length)
    const folded = Object.prototype.hasOwnProperty.call(overrides, parentId)
      ? overrides[parentId]
      : familyChildren.every(child => fleetAgentCategory(child) === 'hibernating')
    if (folded) foldedParentIds.add(parentId)
  }

  const visibleAgents = agents.filter(agent => {
    let parentId = parentByChildId.get(agent.id) || null
    const seen = new Set<string>([agent.id])
    while (parentId && byId.has(parentId) && !seen.has(parentId)) {
      if (foldedParentIds.has(parentId)) return false
      seen.add(parentId)
      parentId = parentByChildId.get(parentId) || null
    }
    return true
  })

  return { visibleAgents, childCounts, foldedParentIds, parentByChildId }
}

/**
 * Which member placed each family under the Active sort: for each root whose
 * most-extreme-timestamp descendant beats the root's own timestamp in the
 * current sort direction (`!asc` = newest first, `asc` = oldest first), that
 * descendant. Works on either pre-grouping or post-grouping (`shownAgents`,
 * root-first) arrays, so a parent placed by a subagent always shows that
 * subagent's time, starred.
 */
export function familyPlacementLeads(
  ordered: readonly any[],
  parentByChildId: ReadonlyMap<string, string>,
  asc = false,
): Map<string, any> {
  const rootOf = (id: string): string => {
    const seen = new Set<string>([id])
    let cur = id
    for (let parent = parentByChildId.get(cur); parent && !seen.has(parent); parent = parentByChildId.get(cur)) {
      seen.add(parent)
      cur = parent
    }
    return cur
  }
  const byRoot = new Map<string, { rootAgent: any | null; best: any; bestTs: number }>()
  for (const agent of ordered) {
    const root = rootOf(agent.id)
    const ts = agentTimestamp(agent)
    const entry = byRoot.get(root)
    if (!entry) {
      byRoot.set(root, { rootAgent: agent.id === root ? agent : null, best: agent, bestTs: ts })
      continue
    }
    if (agent.id === root) entry.rootAgent = agent
    const beats = asc ? ts < entry.bestTs : ts > entry.bestTs
    if (beats) {
      entry.best = agent
      entry.bestTs = ts
    }
  }
  const leads = new Map<string, any>()
  for (const [root, entry] of byRoot) {
    if (entry.best.id === root) continue
    const rootTs = entry.rootAgent ? agentTimestamp(entry.rootAgent) : (asc ? Infinity : -Infinity)
    const strictlyBeatsRoot = asc ? entry.bestTs < rootTs : entry.bestTs > rootTs
    if (strictlyBeatsRoot) leads.set(root, entry.best)
  }
  return leads
}

/**
 * The Active cell of a parent placed by a subagent: that subagent's time,
 * starred, with a title saying whose activity it is. Null when the times read
 * the same, so a tie shows nothing extra.
 */
export function placedActivityCell(ownAgo: string, leadTs: number, leadName: string): { text: string, title: string } | null {
  const leadAgo = formatFleetAgentRelativeTime(leadTs)
  if (!leadAgo || leadAgo === ownAgo) return null
  return {
    text: `${leadAgo}*`,
    title: `Placed here by ${leadName}, active ${leadAgo}${ownAgo ? `; this agent itself ${ownAgo}` : ''}`,
  }
}

export type FleetAgentAccountChoice = {
  name: string
  available: boolean
  reason?: string
}

export type FleetAgentAccounts = {
  accounts: FleetAgentAccountChoice[]
  current: string | null
}

export type FleetAgentAccountsReply = {
  accounts?: FleetAgentAccountChoice[]
  current?: string | null
  error?: string
  unsupported?: boolean
}

export function isUnsupportedAgentAccountsError(errorText: unknown): boolean {
  const text = errorText instanceof Error ? errorText.message : String(errorText || '')
  return /unknown op:\s*agent-accounts/i.test(text)
}

export function projectFleetAgentAccountLoadResult(
  exactName: string,
  result?: FleetAgentAccountsReply | null,
  error?: unknown,
): { accounts: FleetAgentAccounts | null; message: string } {
  if (error != null) {
    const message = error instanceof Error ? error.message : String(error)
    if (isUnsupportedAgentAccountsError(message)) {
      return { accounts: null, message: '' }
    }
    return {
      accounts: null,
      message: `Could not read ${exactName}'s accounts: ${message}`,
    }
  }
  if (result?.unsupported || isUnsupportedAgentAccountsError(result?.error)) {
    return { accounts: null, message: '' }
  }
  if (result?.error) {
    return {
      accounts: null,
      message: `Could not read ${exactName}'s accounts: ${result.error}`,
    }
  }
  if (Array.isArray(result?.accounts) && result.accounts.length > 0) {
    return {
      accounts: {
        accounts: result.accounts,
        current: result.current || null,
      },
      message: '',
    }
  }
  return { accounts: null, message: '' }
}
