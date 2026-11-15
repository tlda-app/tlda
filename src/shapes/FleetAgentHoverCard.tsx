/* eslint-disable react-refresh/only-export-components -- shared hover controller hook lives alongside FleetAgentHoverCard and FleetAgentHoverHost. */
import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { stopEventPropagation, type Editor } from 'tldraw'
import { effectiveAgentMetadata } from '../fleet/daemon-capabilities.mjs'
import { getAgents, getTasks } from '../fleet/fleet-data.mjs'
import { loadTaskReferencePreview } from '../fleet/reference-preview.mjs'
import { labelsForAgent } from '../../shared/fleet-labels.mjs'
import { runtimeStatusName } from '../../shared/fleet-runtime-status.mjs'
import { machineOfDaemonKey } from '../../shared/agent-move-target.mjs'
import { clientPointToPage } from '../wm/viewport-coordinates'
import { openChatRecordReference } from './fleet-chat-markdown-open'
import { dragCoordinator } from './dragCoordinator'
import { hasActiveFleetPill } from './fleet-pill-transient'
import {
  fleetAgentDisplayLabel,
  fleetAgentModelLabel,
  formatFleetAgentActivityHealthForAgent,
  formatFleetAgentHoverOptions,
  formatFleetAgentRelativeTime,
  isHumanPrincipalAgent,
  type SpawnModelCatalogEntry,
} from './FleetAgentDirectoryModel'

type SkillState = {
  read: string[]
  partial?: { skill: string; percent: number }[]
  owed: { skill: string; scope: string; trigger: string | null }[]
  dismissed: { skill: string; reason: string; scope: string; trigger: string | null }[]
  cards?: { drill: string; gradient: string | null; pass: boolean | null; gradedAt?: string }[]
}

export type FleetHoverAgentRecord = {
  id?: string
  friendly_name?: string
  pretty_name?: string | null
  human?: boolean
  dead?: boolean
  labels?: string[]
  model?: string | null
  project?: string | null
  cwd?: string | null
  route_daemon_key?: string | null
  last_active?: string | null
  last_seen?: string | null
  registered_at?: string | null
  _ts?: number
  runtime_status?: { kind?: string; status?: string; activity?: string } | null
  metadata?: Record<string, unknown> | null
}

export type FleetHoverTaskRecord = {
  id?: string
  agent?: string
  title?: string
  description?: string
  status?: string
}

export type FleetAgentHoverRect = {
  left: number
  right?: number
  top: number
  bottom: number
}

export type FleetAgentHoverPayload = {
  agentId: string
  agentName: string
  nowName?: string | null
  agent?: FleetHoverAgentRecord | null
  agentMetadata?: Record<string, unknown> | null
  spawnModels?: readonly SpawnModelCatalogEntry[]
}

type FleetAgentHoverState = FleetAgentHoverPayload & {
  rect: FleetAgentHoverRect
}

type NestedTaskPopoverState = {
  ownerAgentId: string
  taskId: string
  html: string
  left: number
  top: number
  width: number
}

const PSEUDO_STATUS_LABELS = new Set(['here', 'away', 'awake', 'hibernating', 'dead', 'human'])
const PANE_W = 260
const NESTED_TASK_W = 332
const DEFAULT_SHOW_DELAY_MS = 450
const DEFAULT_HIDE_DELAY_MS = 220
const CARD_LEAVE_HIDE_DELAY_MS = 200
const NESTED_TASK_HIDE_DELAY_MS = 200

function drillGradeIcon(g: string | null): string {
  if (g === 'oriented') return '🟢'
  if (g === 'recovers') return '🟡'
  if (g == null) return '⚪️'
  return '🔴'
}

function extractNickLabel(nick: HTMLElement): string {
  if (nick.dataset.agentName) return nick.dataset.agentName.trim()
  let text = ''
  for (const node of Array.from(nick.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) {
      text += node.nodeValue || ''
    } else if (
      node instanceof HTMLElement &&
      !node.classList.contains('agent-mode-glyph') &&
      !node.classList.contains('pretty-glyph') &&
      !node.classList.contains('pretty-glyph-svg')
    ) {
      text += node.textContent || ''
    }
  }
  return text.replace(/:$/, '').trim()
}

// ---- Shared single-instance hover controller ----

type HoverStoreSnapshot = {
  hover: FleetAgentHoverState | null
  primaryHostId: symbol | null
  spawnModels: readonly SpawnModelCatalogEntry[]
}

let activeHoverState: FleetAgentHoverState | null = null
let pendingShowTimer: ReturnType<typeof setTimeout> | null = null
let pendingHideTimer: ReturnType<typeof setTimeout> | null = null
let sharedSpawnModels: readonly SpawnModelCatalogEntry[] = []
const stateListeners = new Set<() => void>()
const portalHosts: symbol[] = []
let cachedStoreSnapshot: HoverStoreSnapshot = {
  hover: null,
  primaryHostId: null,
  spawnModels: sharedSpawnModels,
}

function updateStoreSnapshot() {
  const nextPrimary = portalHosts[0] ?? null
  if (
    cachedStoreSnapshot.hover === activeHoverState &&
    cachedStoreSnapshot.primaryHostId === nextPrimary &&
    cachedStoreSnapshot.spawnModels === sharedSpawnModels
  ) {
    return
  }
  cachedStoreSnapshot = {
    hover: activeHoverState,
    primaryHostId: nextPrimary,
    spawnModels: sharedSpawnModels,
  }
  for (const listener of stateListeners) listener()
}

function subscribeHoverStore(listener: () => void): () => void {
  stateListeners.add(listener)
  return () => {
    stateListeners.delete(listener)
  }
}

function getHoverStoreSnapshot(): HoverStoreSnapshot {
  return cachedStoreSnapshot
}

function isHoverSuppressed(): boolean {
  return Boolean(dragCoordinator.isActive || hasActiveFleetPill())
}

function clearPendingShow() {
  if (pendingShowTimer !== null) {
    clearTimeout(pendingShowTimer)
    pendingShowTimer = null
  }
}

function clearPendingHide() {
  if (pendingHideTimer !== null) {
    clearTimeout(pendingHideTimer)
    pendingHideTimer = null
  }
}

function setHoverState(next: FleetAgentHoverState | null) {
  if (activeHoverState === next) return
  activeHoverState = next
  updateStoreSnapshot()
}

function dismissHover() {
  clearPendingShow()
  clearPendingHide()
  setHoverState(null)
}

function scheduleHover(
  anchorEl: HTMLElement,
  payload: FleetAgentHoverPayload,
  delayMs = DEFAULT_SHOW_DELAY_MS,
) {
  if (isHoverSuppressed()) return
  const targetId = payload.agentId || payload.agentName
  if (!targetId) return
  if (activeHoverState && (activeHoverState.agentId === payload.agentId || activeHoverState.agentName === payload.agentName)) {
    clearPendingHide()
  }
  clearPendingShow()
  pendingShowTimer = setTimeout(() => {
    pendingShowTimer = null
    if (isHoverSuppressed()) return
    if (!anchorEl.isConnected || !anchorEl.matches(':hover')) return
    clearPendingHide()
    const r = anchorEl.getBoundingClientRect()
    setHoverState({
      ...payload,
      rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom },
    })
  }, delayMs)
}

function scheduleHoverHide(delayMs = DEFAULT_HIDE_DELAY_MS) {
  clearPendingShow()
  clearPendingHide()
  pendingHideTimer = setTimeout(() => {
    pendingHideTimer = null
    setHoverState(null)
  }, delayMs)
}

function cancelHoverHide() {
  clearPendingHide()
}

function setHoverSpawnModels(models: readonly SpawnModelCatalogEntry[]) {
  if (sharedSpawnModels === models) return
  sharedSpawnModels = models
  updateStoreSnapshot()
}

function registerPortalHost(hostId: symbol) {
  if (!portalHosts.includes(hostId)) {
    portalHosts.push(hostId)
    updateStoreSnapshot()
  }
}

function unregisterPortalHost(hostId: symbol) {
  const idx = portalHosts.indexOf(hostId)
  if (idx >= 0) portalHosts.splice(idx, 1)
  if (portalHosts.length === 0) {
    clearPendingShow()
    clearPendingHide()
    activeHoverState = null
  }
  updateStoreSnapshot()
}

const FLEET_AGENT_HOVER_ACTIONS = {
  schedule: scheduleHover,
  scheduleHide: scheduleHoverHide,
  cancelHide: cancelHoverHide,
  dismiss: dismissHover,
  setSpawnModels: setHoverSpawnModels,
  extractNickLabel,
} as const

export function useFleetAgentHoverActions() {
  return FLEET_AGENT_HOVER_ACTIONS
}

export function FleetAgentHoverHost() {
  const [hostId] = useState(() => Symbol('fleet-agent-hover-host'))
  const { hover, primaryHostId, spawnModels } = useSyncExternalStore(
    subscribeHoverStore,
    getHoverStoreSnapshot,
    getHoverStoreSnapshot,
  )

  useEffect(() => {
    registerPortalHost(hostId)
    return () => {
      unregisterPortalHost(hostId)
    }
  }, [hostId])

  const isPrimaryHost = primaryHostId === hostId

  useEffect(() => {
    if (!isPrimaryHost || !hover) return
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target instanceof HTMLElement ? e.target : null
      if (target?.closest('.fleet-skill-hover-pane, .fleet-agent-task-hover-popover')) return
      dismissHover()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') dismissHover()
    }
    const onVisibilityChange = () => {
      if (document.hidden) dismissHover()
    }
    document.addEventListener('pointerdown', onPointerDown, { capture: true })
    document.addEventListener('keydown', onKeyDown, { capture: true })
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('blur', dismissHover)
    window.addEventListener('pagehide', dismissHover)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, { capture: true })
      document.removeEventListener('keydown', onKeyDown, { capture: true })
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('blur', dismissHover)
      window.removeEventListener('pagehide', dismissHover)
    }
  }, [isPrimaryHost, hover])

  // Also wire global pointerdown cancellation while a show timer is pending before hover mounts
  useEffect(() => {
    if (!isPrimaryHost) return
    const cancelPendingOnPointerDown = (e: PointerEvent) => {
      if (pendingShowTimer === null) return
      const target = e.target instanceof HTMLElement ? e.target : null
      if (target?.closest('.fleet-skill-hover-pane, .fleet-agent-task-hover-popover')) return
      clearPendingShow()
    }
    document.addEventListener('pointerdown', cancelPendingOnPointerDown, { capture: true })
    return () => document.removeEventListener('pointerdown', cancelPendingOnPointerDown, { capture: true })
  }, [isPrimaryHost])

  if (!isPrimaryHost || !hover) return null

  return (
    <FleetAgentHoverCard
      agentId={hover.agentId}
      agentName={hover.agentName}
      nowName={hover.nowName}
      agent={hover.agent}
      agentMetadata={hover.agentMetadata}
      spawnModels={hover.spawnModels ?? spawnModels}
      anchorRect={hover.rect}
      onMouseEnter={cancelHoverHide}
      onMouseLeave={() => scheduleHoverHide(CARD_LEAVE_HIDE_DELAY_MS)}
      onDismiss={dismissHover}
    />
  )
}

export function FleetAgentHoverCard({
  agentId,
  agentName,
  nowName,
  agent,
  agentMetadata,
  spawnModels,
  anchorRect,
  onMouseEnter,
  onMouseLeave,
  onDismiss,
  getAgentsFn = getAgents,
  getTasksFn = getTasks,
  fetchFn = fetch,
  loadTaskPreviewFn = loadTaskReferencePreview,
  openRecordFn = openChatRecordReference,
  editorOverride,
}: {
  agentId: string
  agentName: string
  nowName?: string | null
  agent?: FleetHoverAgentRecord | null
  agentMetadata?: Record<string, unknown> | null
  spawnModels?: readonly SpawnModelCatalogEntry[]
  anchorRect: FleetAgentHoverRect
  onMouseEnter?: () => void
  onMouseLeave?: () => void
  onDismiss?: () => void
  getAgentsFn?: () => FleetHoverAgentRecord[]
  getTasksFn?: () => FleetHoverTaskRecord[]
  fetchFn?: typeof fetch
  loadTaskPreviewFn?: (taskId: string, agents: FleetHoverAgentRecord[], fetcher?: typeof fetch) => Promise<string>
  openRecordFn?: (editor: Editor, point: { x: number; y: number }, reference: string) => Promise<unknown>
  editorOverride?: Editor | null
}) {
  const paneRef = useRef<HTMLDivElement>(null)
  const unmountedRef = useRef(false)
  const taskHoverSeqRef = useRef(0)
  const taskHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [loadedSkills, setLoadedSkills] = useState<{ key: string; data: SkillState | null } | null>(null)
  const [nestedTask, setNestedTask] = useState<NestedTaskPopoverState | null>(null)

  const rosterAgents = (getAgentsFn() || []) as FleetHoverAgentRecord[]
  const liveAgent =
    rosterAgents.find(a => a && (a.id === agentId || (agentName && a.friendly_name === agentName))) ||
    agent ||
    null
  const effectiveId = liveAgent?.id || agentId
  const mergedMeta: Record<string, unknown> = {
    ...(liveAgent ? effectiveAgentMetadata(liveAgent) : {}),
    ...(agent ? effectiveAgentMetadata(agent) : {}),
    ...(agent?.metadata || {}),
    ...(liveAgent?.metadata || {}),
    ...(agentMetadata || {}),
  }

  const isHuman = isHumanPrincipalAgent(liveAgent, effectiveId || agentName)
  const liveDisplayName = liveAgent ? fleetAgentDisplayLabel(liveAgent) : ''
  const displayName =
    agentName && !agentName.startsWith('fleet:')
      ? agentName
      : liveDisplayName || agentName || effectiveId
  const resolvedNowName =
    nowName && nowName !== displayName
      ? nowName
      : liveDisplayName && liveDisplayName !== displayName && (!agentName || !agentName.startsWith('fleet:'))
        ? liveDisplayName
        : null

  const rawTs =
    typeof liveAgent?._ts === 'number'
      ? liveAgent._ts
      : Date.parse(String(liveAgent?.last_active || liveAgent?.last_seen || liveAgent?.registered_at || '')) || 0
  const ago = rawTs ? formatFleetAgentRelativeTime(rawTs) : ''
  const status = liveAgent
    ? liveAgent.dead
      ? 'dead'
      : runtimeStatusName(liveAgent) || (isHuman ? 'away' : 'awake')
    : null

  const machine = liveAgent ? machineOfDaemonKey(liveAgent.route_daemon_key) : ''
  const project = String(mergedMeta.project || mergedMeta.doc || liveAgent?.project || '').trim()
  const cwd = String(mergedMeta.cwd || liveAgent?.cwd || '').trim()
  const cwdParts = cwd.split('/').filter(Boolean)
  const cwdLabel = cwdParts[cwdParts.length - 1] || cwd
  const locationParts = [
    machine ? `machine: ${machine}` : '',
    project ? `project: ${project}` : cwdLabel ? `cwd: ${cwdLabel}` : '',
  ].filter(Boolean)

  const exactName = liveAgent?.friendly_name || agentName
  const roleLabels = liveAgent
    ? (labelsForAgent(liveAgent) as string[]).filter(
        (l: string) =>
          l !== effectiveId &&
          l !== agentId &&
          l !== agentName &&
          l !== exactName &&
          !PSEUDO_STATUS_LABELS.has(l) &&
          l !== `project:${project}` &&
          l !== `cwd:${cwd}`,
      )
    : []

  const effectiveSpawnModels = spawnModels ?? sharedSpawnModels
  const model = !isHuman
    ? fleetAgentModelLabel(
        {
          ...(liveAgent || {}),
          human: false,
          metadata: mergedMeta as { model?: string | null },
          model: String(mergedMeta.model || liveAgent?.model || '') || null,
        },
        { spawnModels: effectiveSpawnModels },
      )
    : ''
  const optionsLabel = !isHuman ? formatFleetAgentHoverOptions(mergedMeta) : ''
  const activityHealth = !isHuman && liveAgent ? formatFleetAgentActivityHealthForAgent(liveAgent) : ''

  const activeTasks = ((getTasksFn() || []) as FleetHoverTaskRecord[]).filter(
    t =>
      t &&
      (t.agent === effectiveId ||
        t.agent === agentId ||
        (exactName && t.agent === exactName) ||
        (agentName && t.agent === agentName)) &&
      t.status !== 'done' &&
      t.status !== 'retracted',
  )

  useEffect(() => {
    unmountedRef.current = false
    return () => {
      unmountedRef.current = true
      if (taskHideTimerRef.current !== null) {
        clearTimeout(taskHideTimerRef.current)
        taskHideTimerRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    if (isHuman || !effectiveId) return
    let cancelled = false
    fetchFn(`/api/education/skills/${encodeURIComponent(effectiveId)}`)
      .then(r => (r.ok ? r.json() : null))
      .then((d: SkillState | null) => {
        if (!cancelled) setLoadedSkills({ key: effectiveId, data: d })
      })
      .catch(() => {
        if (!cancelled) setLoadedSkills({ key: effectiveId, data: null })
      })
    return () => {
      cancelled = true
    }
  }, [effectiveId, isHuman, fetchFn])

  const left = Math.max(6, Math.min(anchorRect.left, window.innerWidth - PANE_W - 6))
  const spaceBelow = window.innerHeight - anchorRect.bottom
  const placeAbove = spaceBelow < 160
  const style: React.CSSProperties = placeAbove
    ? { left, bottom: Math.max(6, window.innerHeight - anchorRect.top + 4), width: PANE_W }
    : { left, top: anchorRect.bottom + 4, width: PANE_W }

  const clearTaskHideTimer = () => {
    if (taskHideTimerRef.current !== null) {
      clearTimeout(taskHideTimerRef.current)
      taskHideTimerRef.current = null
    }
  }

  const scheduleTaskPopoverHide = () => {
    clearTaskHideTimer()
    const leaveSeq = ++taskHoverSeqRef.current
    taskHideTimerRef.current = setTimeout(() => {
      taskHideTimerRef.current = null
      if (leaveSeq === taskHoverSeqRef.current && !unmountedRef.current) {
        setNestedTask(null)
      }
    }, NESTED_TASK_HIDE_DELAY_MS)
  }

  const handleTaskRowEnter = (taskId: string, rowEl: HTMLElement) => {
    clearTaskHideTimer()
    onMouseEnter?.()
    const seq = ++taskHoverSeqRef.current
    const paneRect = paneRef.current?.getBoundingClientRect()
    const rowRect = rowEl.getBoundingClientRect()
    const cardLeft = paneRect && paneRect.width > 0 ? paneRect.left : left
    const cardRight = paneRect && paneRect.width > 0 ? paneRect.right : left + PANE_W
    const rawRowTop = rowRect.height > 0 ? rowRect.top : placeAbove ? anchorRect.top - 48 : anchorRect.bottom + 40
    const nestedLeft =
      cardRight + 340 <= window.innerWidth
        ? cardRight + 4
        : Math.max(6, Math.min(cardLeft - NESTED_TASK_W - 4, window.innerWidth - NESTED_TASK_W - 6))
    const nestedTop = Math.max(6, Math.min(rawRowTop - 4, Math.max(6, window.innerHeight - 210)))

    void loadTaskPreviewFn(taskId, rosterAgents, fetchFn).then(html => {
      if (seq !== taskHoverSeqRef.current || unmountedRef.current) return
      setNestedTask({
        ownerAgentId: effectiveId,
        taskId,
        html,
        left: nestedLeft,
        top: nestedTop,
        width: NESTED_TASK_W,
      })
    })
  }

  const handleTaskRowLeave = (e: React.MouseEvent) => {
    const related = e.relatedTarget instanceof HTMLElement ? e.relatedTarget : null
    if (related?.closest('.fleet-agent-task-hover-popover')) return
    scheduleTaskPopoverHide()
  }

  const handleNestedPopoverEnter = () => {
    clearTaskHideTimer()
    onMouseEnter?.()
  }

  const handleNestedPopoverLeave = (e: React.MouseEvent) => {
    const related = e.relatedTarget instanceof HTMLElement ? e.relatedTarget : null
    if (related?.closest('.fleet-skill-hover-pane')) {
      scheduleTaskPopoverHide()
      return
    }
    scheduleTaskPopoverHide()
    onMouseLeave?.()
  }

  const handleTaskRowPrimaryClick = (taskId: string, rowEl: HTMLElement) => {
    const win = window as Window & { __tldraw_editor__?: Editor }
    const mainEditor = editorOverride ?? win.__tldraw_editor__
    if (mainEditor) {
      const paneRect = paneRef.current?.getBoundingClientRect()
      const rowRect = rowEl.getBoundingClientRect()
      const cardRight = paneRect && paneRect.width > 0 ? paneRect.right : left + PANE_W
      const rowTop = rowRect.height > 0 ? rowRect.top : anchorRect.bottom + 4
      const point = clientPointToPage(mainEditor, { x: cardRight + 16, y: rowTop })
      void openRecordFn(mainEditor, point, taskId)
    }
    setNestedTask(null)
    onDismiss?.()
  }

  const visibleNestedTask = nestedTask?.ownerAgentId === effectiveId ? nestedTask : null
  const loading = !isHuman && loadedSkills?.key !== effectiveId
  const skillData = !isHuman && loadedSkills?.key === effectiveId ? loadedSkills.data : null
  const read = skillData?.read || []
  const partial = skillData?.partial || []
  const owed = skillData?.owed || []
  const dismissed = skillData?.dismissed || []
  const cards = skillData?.cards || []
  const empty =
    !isHuman &&
    !loading &&
    read.length === 0 &&
    partial.length === 0 &&
    owed.length === 0 &&
    dismissed.length === 0 &&
    cards.length === 0

  return (
    <>
      {createPortal(
        <div className="fleet-chat-shape" style={{ display: 'contents' }}>
          <div
            ref={paneRef}
            className="fleet-skill-hover-pane"
            data-agent-hover-id={effectiveId}
            style={style}
            onMouseEnter={() => {
              onMouseEnter?.()
            }}
            onMouseLeave={(e) => {
              const related = e.relatedTarget instanceof HTMLElement ? e.relatedTarget : null
              if (related?.closest('.fleet-agent-task-hover-popover')) return
              onMouseLeave?.()
            }}
            onPointerDown={stopEventPropagation}
          >
            <div className="fleet-skill-hover-head">
              {displayName} ({effectiveId}){resolvedNowName ? ` · now ${resolvedNowName}` : ''}
            </div>
            <div className="fleet-skill-hover-section">
              {(status || ago) && (
                <div>
                  status: {status || 'unknown'}
                  {ago ? ` · seen ${ago}` : ''}
                </div>
              )}
              {locationParts.length > 0 && <div>{locationParts.join(' · ')}</div>}
              {roleLabels.length > 0 && <div>labels: {roleLabels.join(' · ')}</div>}
              {!isHuman && <div>model: {model || 'not recorded'}</div>}
              {!isHuman && <div>options: {optionsLabel}</div>}
              {activityHealth && <div className="fleet-agents-health">{activityHealth}</div>}
            </div>
            {activeTasks.length > 0 && (
              <div className="fleet-skill-hover-section">
                <div className="fleet-skill-hover-label read">active tasks ({activeTasks.length})</div>
                {activeTasks.map((t, index) => {
                  const taskId = String(t.id || '')
                  const oneLineSummary = String(t.title || t.description || '')
                    .replace(/\s+/g, ' ')
                    .trim()
                  return (
                    <div
                      key={taskId || `task-${index}`}
                      className="fleet-skill-hover-task-row"
                      data-task-id={taskId || undefined}
                      onMouseEnter={(e) => {
                        if (taskId) handleTaskRowEnter(taskId, e.currentTarget)
                      }}
                      onMouseLeave={handleTaskRowLeave}
                      onClick={(e) => {
                        if (e.button !== 0 || !taskId) return
                        e.stopPropagation()
                        handleTaskRowPrimaryClick(taskId, e.currentTarget)
                      }}
                    >
                      {taskId ? <code>{taskId}</code> : null}
                      {taskId && oneLineSummary ? `: ${oneLineSummary}` : oneLineSummary}
                    </div>
                  )
                })}
              </div>
            )}
            {loading && <div className="fleet-skill-hover-empty">…</div>}
            {empty && <div className="fleet-skill-hover-empty">no skill activity yet</div>}
            {cards.length > 0 && (
              <div className="fleet-skill-hover-section">
                <div className="fleet-skill-hover-label read">drills ({cards.length})</div>
                <div className="fleet-skill-hover-chips">
                  {cards.map(c => (
                    <span key={c.drill} className="fleet-skill-chip read">
                      {drillGradeIcon(c.gradient)} {c.drill}
                    </span>
                  ))}
                </div>
              </div>
            )}
            {owed.length > 0 && (
              <div className="fleet-skill-hover-section">
                <div className="fleet-skill-hover-label owed">skills owed ({owed.length})</div>
                <div className="fleet-skill-hover-chips">
                  {owed.map(o => (
                    <span key={o.skill} className="fleet-skill-chip owed">
                      {o.skill}
                    </span>
                  ))}
                </div>
              </div>
            )}
            {partial.length > 0 && (
              <div className="fleet-skill-hover-section">
                <div className="fleet-skill-hover-label owed">skills partial ({partial.length})</div>
                <div className="fleet-skill-hover-chips">
                  {partial.map(p => (
                    <span key={p.skill} className="fleet-skill-chip owed">
                      {p.skill} {p.percent}%
                    </span>
                  ))}
                </div>
              </div>
            )}
            {dismissed.length > 0 && (
              <div className="fleet-skill-hover-section">
                <div className="fleet-skill-hover-label dismissed">skills dismissed ({dismissed.length})</div>
                {dismissed.map(d => (
                  <div key={d.skill} className="fleet-skill-dismissed-row">
                    <span className="fleet-skill-chip dismissed">{d.skill}</span>
                    {d.reason && <span className="fleet-skill-reason">“{d.reason}”</span>}
                  </div>
                ))}
              </div>
            )}
            {read.length > 0 && (
              <div className="fleet-skill-hover-section">
                <div className="fleet-skill-hover-label read">skills read ({read.length})</div>
                <div className="fleet-skill-hover-chips">
                  {read.map(s => (
                    <span key={s} className="fleet-skill-chip read">
                      {s}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>,
        document.body,
      )}
      {visibleNestedTask &&
        createPortal(
          <div
            className="chip-hover-popover fleet-chat-shape fleet-agent-task-hover-popover"
            data-task-preview-id={visibleNestedTask.taskId}
            style={{
              position: 'fixed',
              left: visibleNestedTask.left,
              top: visibleNestedTask.top,
              width: visibleNestedTask.width,
              maxWidth: visibleNestedTask.width,
              maxHeight: Math.max(120, Math.min(240, window.innerHeight - visibleNestedTask.top - 8)),
              zIndex: 10001,
            }}
            onMouseEnter={handleNestedPopoverEnter}
            onMouseLeave={handleNestedPopoverLeave}
            onPointerDown={stopEventPropagation}
            dangerouslySetInnerHTML={{ __html: visibleNestedTask.html }}
          />,
          document.body,
        )}
    </>
  )
}
