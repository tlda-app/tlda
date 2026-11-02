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

// The show-dead toggle fetches dead rows from /api/fleet-table, whose rows
// are rowForAgent projections ({name, status, last_seen_ago_s, ...}), not the
// full agent objects the panel otherwise renders. Map one onto the panel's
// row shape. Lossy by design — a dead row is a listing, not a live agent —
// but total: every field the directory row model reads is present, and the
// runtime pair mirrors _hydrateAgent's dead branch (dead humans project
// away, never human→dead, which the runtime assert rejects).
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
    last_seen: agoMs == null ? null : new Date(Date.now() - agoMs).toISOString(),
    registered_at: null,
    metadata: row.model ? { model: row.model } : {},
    runtime_status: human
      ? { kind: 'human', status: 'away', activity: row.activity || 'unknown' }
      : { kind: 'ai', status: 'dead', activity: row.activity || 'unknown' },
  }
}

type SpawnModelCatalogEntry = {
  alias?: string
  id?: string
  description?: string
}

type FleetAgentDirectoryFormatOptions = {
  spawnModels?: SpawnModelCatalogEntry[]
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

export function projectFleetAgentDirectoryContext(agents: any[], showDead = false): { agents: any[]; missingParentIds: string[] } {
  const byId = new Map(agents.map(agent => [agent.id, agent]))
  const listedIds = new Set(agents.filter(agent => fleetAgentListed(agent, showDead)).map(agent => agent.id))
  const missingParentIds = new Set<string>()
  const visit = (agent: any, seen = new Set<string>()) => {
    if (!isNativeFleetSubagent(agent) || seen.has(agent.id)) return
    seen.add(agent.id)
    const parent = byId.get(agent.parent_agent_id)
    if (!parent) {
      missingParentIds.add(agent.parent_agent_id)
      return
    }
    if (parent.metadata?.hidden) return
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
  const meta = agent?.metadata || {}
  const ago = formatFleetAgentRelativeTime(ts)
  const machine = machineOfDaemonKey(agent?.route_daemon_key)
  const project = String(meta.project || meta.doc || agent?.project || '').trim()
  const cwd = String(meta.cwd || agent?.cwd || '').trim()
  const cwdLabel = readablePath(cwd)
  const model = formatFleetAgentModel(meta.model, options)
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
    b.lastActiveAt - a.lastActiveAt || a.displayName.localeCompare(b.displayName)
  )
}

export type FleetAgentDirectoryFolding = {
  visibleAgents: any[]
  childCounts: Map<string, number>
  foldedParentIds: Set<string>
}

export function projectFleetAgentDirectoryFolding(
  agents: any[],
  overrides: Record<string, boolean> = {},
): FleetAgentDirectoryFolding {
  const byId = new Map(agents.map(agent => [agent.id, agent]))
  const childrenByParent = new Map<string, any[]>()
  for (const agent of agents) {
    if (!isNativeFleetSubagent(agent) || !byId.has(agent.parent_agent_id)) continue
    const children = childrenByParent.get(agent.parent_agent_id) || []
    children.push(agent)
    childrenByParent.set(agent.parent_agent_id, children)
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
    let parentId = isNativeFleetSubagent(agent) ? agent.parent_agent_id : null
    const seen = new Set<string>()
    while (parentId && byId.has(parentId) && !seen.has(parentId)) {
      if (foldedParentIds.has(parentId)) return false
      seen.add(parentId)
      const parent = byId.get(parentId)
      parentId = isNativeFleetSubagent(parent) ? parent.parent_agent_id : null
    }
    return true
  })

  return { visibleAgents, childCounts, foldedParentIds }
}
