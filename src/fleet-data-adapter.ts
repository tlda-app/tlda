/**
 * fleet-data-adapter.ts — React hooks wrapping fleet-data.mjs
 *
 * Lazy-inits on first use. Each hook subscribes via fleet-data's
 * subscribe() and re-renders on updates. One SSE connection shared
 * across all fleet shapes.
 */
import { sameEntries } from './fleet/same-entries'
import { useMemo, useState, useEffect, useCallback, useRef, useSyncExternalStore } from 'react'
import {
  init,
  subscribe,
  getAgents,
  getFleetHttpBase,
  getAgentTotals,
  getTasks,
  getItems,
  getHumanId,
  getHumanName,
  isIdentityResolved,
  loadNextAgentsPage,
  holdFleetAgentsForFilter,
  ensureFleetAgentsHeld,
  needsIdentity as _needsIdentity,
  login as _login,
  registerHuman as _registerHuman,
  sendMessage as _sendMessage,
  receiveFilterEvents,
  matchesFilter,
  resolveFilter,
  respawnAgent as _respawnAgent,
  killSession as _killSession,
  hibernateSession as _hibernateSession,
  spawnAgent as _spawnAgent,
  isConnected as _isConnected,
  injectOptimisticEvent as _injectOptimisticEvent,
  updateOptimisticEvent as _updateOptimisticEvent,
  removeOptimisticEvent as _removeOptimisticEvent,
  reconcileOptimistic as _reconcileOptimistic,
  fleetEphemeral as _fleetEphemeral,
  fleetDurable as _fleetDurable,
  dismissItem as _dismissItem,
  // @ts-ignore — vanilla JS module
} from './fleet/fleet-data.mjs'
import {
  fleetFilterHasMatchingAgent,
  getAwakeFleetAgentCount,
  getFleetAgents,
  getFleetEvents,
  getFilteredFleetEvents,
  getResolvedFleetAgentIdsForLabel,
  getResolvedFleetAgentIds,
  subscribeFleetAgents,
  viewFleetEvents,
  type FleetEvent,
} from './fleet/fleet-data.ts'
import { resolveFleetFilter } from '../shared/filter-semantics.mjs'
import { applyAppBadge, coalesceAsyncRefresh } from './appBadge'
import { collectNewItems, shouldNotifyForItem, showWebNotification } from './webNotifications'
import { getPref } from './preferences'
// @ts-ignore — vanilla JS module
import { subscribeChat } from './fleet/chat-subscription.mjs'
import {
  getPlaybackData,
  subscribePlayback,
  getPlaybackChatEvents,
  getPlaybackAgents,
} from './playback-context'
import { log } from './logger'
import { fetchBookCollections, type BookCollection } from './pageSource'
import { noteSnapshot, forgetSnapshot } from './fleet/chat-freeze-probe.mjs'
import { getLastEventId } from './fleet/fleet-data.mjs'
import { loadPrefs } from './preferences'
import { createChatAgentsSnapshotStore } from './fleet/chat-agent-signature'
import { fleetIdentityStateFromEvent } from './fleet/identity-event'

// Load prefs whenever the user's fleet identity is established
subscribe('identity', null, (ev: any) => {
  const userId = ev.id || getHumanId()
  if (userId) void loadPrefs(userId).catch(() => {
    // loadPrefs handles failures internally so startup waiters still settle.
  })
})

// --- Lazy initialization ---

let initPromise: Promise<void> | null = null

function ensureInit(): Promise<void> {
  if (!initPromise) {
    initPromise = init()
  }
  return initPromise!
}

// --- Page Visibility gating ---
//
// When a browser tab is hidden, fleet SSE events still arrive and React state
// setters fire, causing re-renders in all mounted shapes even though nothing
// is visible. This wastes CPU, especially when playwright has a second tab
// open to the same doc.
//
// Strategy: skip state updates while hidden. On tab restore, all registered
// refresh functions run once to bring hooks back to current state.

let _tabVisible = typeof document !== 'undefined' ? !document.hidden : true
const _refreshRegistry = new Set<() => void>()

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    _tabVisible = !document.hidden
    if (_tabVisible) {
      for (const fn of _refreshRegistry) fn()
    }
  })
}

/**
 * Wraps a state-setter so it only fires when the tab is visible.
 * Pass `refresh` — a function that re-reads current state — to be called
 * on tab restore. The returned cleanup removes the refresh registration.
 */
function visibilityGate(update: () => void, refresh: () => void): [() => void, () => void] {
  _refreshRegistry.add(refresh)
  const gated = () => { if (_tabVisible) update() }
  const cleanup = () => _refreshRegistry.delete(refresh)
  return [gated, cleanup]
}

/**
 * Returns a debounced version of `fn` that waits 16ms (one frame) before
 * calling. Multiple calls within the window coalesce into one.
 * Returns a cleanup that cancels any pending timer.
 */
function debounce16(fn: () => void): [() => void, () => void] {
  let timer: ReturnType<typeof setTimeout> | null = null
  const debounced = () => {
    if (!timer) timer = setTimeout(() => { timer = null; fn() }, 16)
  }
  const cancel = () => { if (timer !== null) { clearTimeout(timer); timer = null } }
  return [debounced, cancel]
}

// --- Hooks ---

export function useFleetAgents(frameId?: string): any[] {
  const [agents, setAgents] = useState<any[]>([])

  useEffect(() => {
    let liveUnsub: (() => void) | null = null
    let playbackUnsub: (() => void) | null = null
    let cancelled = false
    let isPlaybackMode = false

    function setupLive() {
      if (cancelled) return
      ensureInit().then(() => {
        if (cancelled || isPlaybackMode) return
        const publish = () => setAgents(current => {
          const next = getAgents()
          return sameEntries(current, next) ? current : [...next]
        })
        publish()
        const refresh = () => { if (!cancelled) publish() }
        const [debounced, cancelDebounce] = debounce16(refresh)
        const [gated, cleanupGate] = visibilityGate(debounced, refresh)
        const rawUnsub = subscribe('agents', null, gated)
        liveUnsub = () => { rawUnsub(); cleanupGate(); cancelDebounce() }
      })
    }

    if (frameId && frameId.startsWith('shape:')) {
      const pb = getPlaybackData(frameId)
      if (pb) {
        isPlaybackMode = true
        setAgents(getPlaybackAgents(pb))
      } else {
        setupLive()
      }

      playbackUnsub = subscribePlayback(frameId, () => {
        const pb = getPlaybackData(frameId)
        if (pb) {
          isPlaybackMode = true
          liveUnsub?.()
          liveUnsub = null
          setAgents(getPlaybackAgents(pb))
        }
      })
    } else {
      setupLive()
    }

    return () => {
      cancelled = true
      liveUnsub?.()
      playbackUnsub?.()
    }
  }, [frameId])

  return agents
}

export function useFleetAgentTotals(frameId?: string): { awake: number; hibernating: number; total: number } {
  const [totals, setTotals] = useState(getAgentTotals)

  useEffect(() => {
    if (frameId?.startsWith('shape:')) return
    let cancelled = false
    void ensureInit().then(() => {
      if (cancelled) return
      setTotals(getAgentTotals())
    })
    return subscribe('agents', null, () => {
      if (!cancelled) setTotals(getAgentTotals())
    })
  }, [frameId])

  return totals
}

export { loadNextAgentsPage, ensureFleetAgentsHeld }

// Discover already-awake agents outside the first held page once per card.
// Wait for the initial replacement before hydrating missing full rows; the
// shared lookup then protects them against concurrent deltas and removals.
export async function loadAwakeFleetAgents(): Promise<void> {
  await ensureInit()
  let cursor: string | null = null
  do {
    const query = new URLSearchParams({ filter: 'awake & !human', limit: '200' })
    if (cursor) query.set('cursor', cursor)
    const response = await fetch(`${getFleetHttpBase()}/api/fleet-table?${query}`)
    if (!response.ok) throw new Error(`awake agent lookup http-${response.status}`)
    const page = await response.json()
    if (!Array.isArray(page.agents)) throw new Error('awake agent lookup returned no agents array')
    ensureFleetAgentsHeld(page.agents.filter((agent: any) => !agent.pending).map((agent: any) => agent.id))
    cursor = page.nextCursor || null
  } while (cursor)
}

// The held agents as they are now, for code that reads them at the moment
// something happens rather than rendering from them.
export function getHeldFleetAgents(): any[] {
  return getAgents() || []
}

// The held agents a component actually reads, chosen by `select`, published
// only when the selected agent objects change. A component that reads a few
// agents (running bots, a project's agents, unread senders) then does not
// re-render on every agents update. `deps` are what `select` closes over.
export function useFleetAgentsSelection(select: (agents: readonly any[]) => any[], deps: readonly unknown[]): any[] {
  const selectRef = useRef(select)
  selectRef.current = select
  const [selected, setSelected] = useState<any[]>(() => select(getAgents() || []))
  const lastRef = useRef(selected)

  useEffect(() => {
    let cancelled = false
    const publish = () => {
      if (cancelled) return
      const next = selectRef.current(getAgents() || [])
      if (sameEntries(lastRef.current, next)) return
      lastRef.current = next
      setSelected(next)
    }
    publish()
    let unsubscribe: (() => void) | null = null
    void ensureInit().then(() => {
      if (cancelled) return
      publish()
      const [debounced, cancelDebounce] = debounce16(publish)
      const [gated, cleanupGate] = visibilityGate(debounced, publish)
      const rawUnsub = subscribe('agents', null, gated)
      unsubscribe = () => { rawUnsub(); cleanupGate(); cancelDebounce() }
    })
    return () => { cancelled = true; unsubscribe?.() }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `deps` are the caller's select inputs
  }, deps)

  return selected
}

const _liveChatAgentsStore = createChatAgentsSnapshotStore<any>()
const _liveChatAgentsSubs = new Set<(agents: any[]) => void>()
let _liveChatAgentsUnsub: (() => void) | null = null

function syncLiveChatAgentsSnapshot(): any[] {
  return _liveChatAgentsStore.update(getAgents() || []).snapshot
}

function publishLiveChatAgents(): void {
  const { changed, snapshot } = _liveChatAgentsStore.update(getAgents() || [])
  if (changed) {
    for (const sub of _liveChatAgentsSubs) sub(snapshot)
  }
}

function subscribeLiveChatAgents(listener: (agents: any[]) => void): () => void {
  _liveChatAgentsSubs.add(listener)
  if (_liveChatAgentsSubs.size === 1 && !_liveChatAgentsUnsub) {
    const refresh = () => { if (_liveChatAgentsSubs.size > 0) publishLiveChatAgents() }
    const [debounced, cancelDebounce] = debounce16(refresh)
    const [gated, cleanupGate] = visibilityGate(debounced, refresh)
    const rawUnsub = subscribe('agents', null, gated)
    _liveChatAgentsUnsub = () => {
      rawUnsub()
      cleanupGate()
      cancelDebounce()
      _liveChatAgentsUnsub = null
    }
  }
  return () => {
    _liveChatAgentsSubs.delete(listener)
    if (_liveChatAgentsSubs.size === 0 && _liveChatAgentsUnsub) {
      _liveChatAgentsUnsub()
    }
  }
}

export function useFleetChatAgents(frameId?: string): any[] {
  const isShapeFrame = !!(frameId && frameId.startsWith('shape:'))
  const [agents, setAgents] = useState<any[]>(() => isShapeFrame ? [] : syncLiveChatAgentsSnapshot())
  const playbackStoreRef = useRef<ReturnType<typeof createChatAgentsSnapshotStore<any>> | null>(null)

  useEffect(() => {
    let liveUnsub: (() => void) | null = null
    let playbackUnsub: (() => void) | null = null
    let cancelled = false
    let isPlaybackMode = false

    const publishPlayback = (nextAgents: any[]) => {
      if (!playbackStoreRef.current) {
        playbackStoreRef.current = createChatAgentsSnapshotStore<any>()
      }
      const { changed, snapshot } = playbackStoreRef.current.update(nextAgents)
      if (changed) setAgents(snapshot)
    }

    function setupLive() {
      if (cancelled) return
      liveUnsub = subscribeLiveChatAgents(setAgents)
      setAgents(syncLiveChatAgentsSnapshot())
      ensureInit().then(() => {
        if (cancelled || isPlaybackMode) return
        publishLiveChatAgents()
        setAgents(_liveChatAgentsStore.getSnapshot())
      })
    }

    if (frameId && frameId.startsWith('shape:')) {
      const pb = getPlaybackData(frameId)
      if (pb) {
        isPlaybackMode = true
        publishPlayback(getPlaybackAgents(pb))
      } else {
        setupLive()
      }

      playbackUnsub = subscribePlayback(frameId, () => {
        const pb = getPlaybackData(frameId)
        if (pb) {
          isPlaybackMode = true
          liveUnsub?.()
          liveUnsub = null
          publishPlayback(getPlaybackAgents(pb))
        }
      })
    } else {
      setupLive()
    }

    return () => {
      cancelled = true
      liveUnsub?.()
      playbackUnsub?.()
    }
  }, [frameId])

  return agents
}

export function useFleetRosterTruth(): any | null {
  const [truth, setTruth] = useState<any | null>(null)

  useEffect(() => {
    let cancelled = false
    const refresh = () => {
      _fleetEphemeral('fleet-roster-truth', { limit: 1 })
        .then((data: any) => { if (!cancelled) setTruth(data) })
        .catch(() => { if (!cancelled) setTruth(null) })
    }
    refresh()
    const timer = setInterval(refresh, 30000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [])

  return truth
}


export function useFleetTasks(frameId?: string): any[] {
  const [tasks, setTasks] = useState<any[]>([])

  useEffect(() => {
    // Playback mode: no task data (tasks not in recording)
    if (frameId && getPlaybackData(frameId)) return

    let unsub: (() => void) | null = null
    let cancelled = false

    ensureInit().then(() => {
      if (cancelled) return
      setTasks([...getTasks()])
      const refresh = () => { if (!cancelled) setTasks([...getTasks()]) }
      const [debounced, cancelDebounce] = debounce16(refresh)
      const [gated, cleanupGate] = visibilityGate(debounced, refresh)
      const rawUnsub = subscribe('tasks', null, gated)
      unsub = () => { rawUnsub(); cleanupGate(); cancelDebounce() }
    })

    return () => {
      cancelled = true
      unsub?.()
    }
  }, [frameId])

  return tasks
}

/**
 * Subscribe to fleet chat events, optionally filtered.
 * Accepts a DNF filter: string[][] (OR of ANDs), or null for all.
 */

export function useFleetEvents(dnfFilter?: [string, string][][] | null, frameId?: string, bufferKey?: string | null): any[] {
  const [playbackEvents, setPlaybackEvents] = useState<any[]>([])
  const [isPlaybackMode, setIsPlaybackMode] = useState(false)
  const filterKey = dnfFilter ? JSON.stringify(dnfFilter) : ''
  const eventViewKey = `${filterKey}\n${bufferKey || ''}`
  const filter = useMemo(() => dnfFilter && dnfFilter.length > 0 ? dnfFilter : null, [filterKey])
  const liveSnapshotRef = useRef<{ key: string; list: readonly FleetEvent[] } | null>(null)
  const liveMatcher = useCallback(
    (f: unknown, ev: FleetEvent) => matchesFilter(f as [string, string][][] | null, ev),
    [],
  )
  const getLiveSnapshot = useCallback(() => {
    const cached = liveSnapshotRef.current
    if (cached?.key === eventViewKey) return cached.list
    const list = getFilteredFleetEvents(filter, { matchesFilter: liveMatcher, bufferKey })
    liveSnapshotRef.current = { key: eventViewKey, list }
    // A recompute that yields the reference-identical array is React being handed
    // "nothing changed" — a frozen panel, at the React boundary. Only reported
    // when the transport has moved on meanwhile; see chat-freeze-probe.mjs.
    noteSnapshot(eventViewKey, list, getLastEventId(), 'recompute')
    return list
  }, [filter, eventViewKey, liveMatcher, bufferKey])
  const subscribeLive = useCallback((onStoreChange: () => void) => {
    const liveView = viewFleetEvents(filter, {
      key: eventViewKey || 'all',
      matchesFilter: liveMatcher,
      bufferKey,
    })
    liveSnapshotRef.current = { key: eventViewKey, list: liveView.get() }
    const unsubscribe = liveView.subscribe((list) => {
      liveSnapshotRef.current = { key: eventViewKey, list }
      onStoreChange()
    })
    // A filter can match agents by label, so an agents change can change which
    // events match. Recompute here and publish only a list that differs: most
    // agents updates leave the matching events as they were.
    const unsubscribeAgents = subscribe('agents', null, () => {
      const next = getFilteredFleetEvents(filter, { matchesFilter: liveMatcher, bufferKey })
      const cached = liveSnapshotRef.current
      if (cached?.key === eventViewKey && sameEntries(cached.list, next)) return
      liveSnapshotRef.current = { key: eventViewKey, list: next }
      onStoreChange()
    })
    return () => {
      unsubscribe()
      unsubscribeAgents()
      liveView.dispose()
      forgetSnapshot(eventViewKey)
      if (liveSnapshotRef.current?.key === eventViewKey) liveSnapshotRef.current = null
    }
  }, [filter, eventViewKey, liveMatcher, bufferKey])
  const liveEvents = useSyncExternalStore(subscribeLive, getLiveSnapshot, getLiveSnapshot)

  // Single effect handles both playback and live modes.
  // If frameId is a shape ID: subscribe to the playback registry first.
  // When registry data arrives, switch to playback events.
  // If no registry data, fall through to live SSE.
  useEffect(() => {
    let liveUnsub: (() => void) | null = null
    let playbackUnsub: (() => void) | null = null
    let liveUnsync: (() => void) | null = null
    let releaseHeldAgents: (() => void) | null = null
    let cancelled = false

    // Clear stale state from previous filter immediately
    setPlaybackEvents([])
    setIsPlaybackMode(false)

    function setupLive() {
      if (cancelled) return
      ensureInit().then(() => {
        if (cancelled) return
        setIsPlaybackMode(false)
        releaseHeldAgents ??= holdFleetAgentsForFilter(filter)
      })
    }

    function setupPlayback(pb: ReturnType<typeof getPlaybackData>) {
      if (!pb) return false
      setIsPlaybackMode(true)
      // Tear down live subscription if it was running
      liveUnsub?.()
      liveUnsub = null
      setPlaybackEvents(getPlaybackChatEvents(pb, filter))
      return true
    }

    // If frameId looks like a shape (not a page), check the playback registry
    if (frameId && frameId.startsWith('shape:')) {
      // Try to use playback data immediately if already registered
      const pb = getPlaybackData(frameId)
      if (!setupPlayback(pb)) {
        // Not registered yet — start live while waiting
        setupLive()
      }

      // Subscribe to registry: when PlaybackFrame loads, switch sources
      playbackUnsub = subscribePlayback(frameId, () => {
        const pb = getPlaybackData(frameId)
        if (pb) {
          // Cancel live, switch to playback
          liveUnsub?.()
          liveUnsub = null
          liveUnsync?.()
          liveUnsync = null
          setPlaybackEvents(getPlaybackChatEvents(pb, filter))
          setIsPlaybackMode(true)
        }
      })
    } else {
      setupLive()
    }

    return () => {
      cancelled = true
      liveUnsub?.()
      liveUnsync?.()
      playbackUnsub?.()
      releaseHeldAgents?.()
    }
  }, [frameId, filter, filterKey])

  return isPlaybackMode ? playbackEvents : [...liveEvents]
}

type FleetStatusTargets = {
  statusTargetIds: Set<string> | null
  hibernatingAgents: Set<string>
}

const EMPTY_STATUS_TARGETS: FleetStatusTargets = {
  statusTargetIds: null,
  hibernatingAgents: new Set<string>(),
}

function statusTargetKey(targetIds: readonly string[], hibernatingIds: readonly string[]): string {
  return `${[...targetIds].sort().join(',')}\n${[...hibernatingIds].sort().join(',')}`
}

function makeStatusTargets(targetIds: readonly string[], hibernatingIds: readonly string[]): FleetStatusTargets {
  return {
    statusTargetIds: new Set(targetIds),
    hibernatingAgents: new Set(hibernatingIds),
  }
}

export function useFleetStatusTargets(dnfFilter?: [string, string][][] | null, frameId?: string): FleetStatusTargets {
  const filterKey = dnfFilter ? JSON.stringify(dnfFilter) : ''
  const filter = useMemo(() => dnfFilter && dnfFilter.length > 0 ? dnfFilter : null, [filterKey])
  const snapshotRef = useRef<{ key: string; value: FleetStatusTargets } | null>(null)

  const computeSnapshot = useCallback((): FleetStatusTargets => {
    if (!filter) return EMPTY_STATUS_TARGETS
    const playback = frameId && frameId.startsWith('shape:') ? getPlaybackData(frameId) : null
    const playbackAgents = playback ? (getPlaybackAgents(playback) as any[]) : null
    const targetIds: readonly string[] = playbackAgents
      ? [...((resolveFleetFilter as any)(filter, { agents: playbackAgents, humanId: getHumanId(), humanName: getHumanName() }) as Set<string>)]
      : getResolvedFleetAgentIds(filter)
    const hibernatingIds: readonly string[] = playbackAgents
      ? targetIds.filter((id) => playbackAgents.some((agent: any) => agent.id === id && agent.runtime_status?.status === 'hibernating'))
      : getResolvedFleetAgentIds(filter, { status: 'hibernating' })
    const key = `${filterKey}\n${statusTargetKey(targetIds, hibernatingIds)}`
    const cached = snapshotRef.current
    if (cached?.key === key) return cached.value
    const value = makeStatusTargets(targetIds, hibernatingIds)
    snapshotRef.current = { key, value }
    return value
  }, [filter, filterKey, frameId])

  const subscribeTargets = useCallback((onStoreChange: () => void) => {
    if (!filter) return () => {}
    const playbackFrame = frameId && frameId.startsWith('shape:') ? frameId : null
    if (playbackFrame && getPlaybackData(playbackFrame)) {
      return subscribePlayback(playbackFrame, () => {
        snapshotRef.current = null
        onStoreChange()
      })
    }
    void ensureInit()
    return subscribeFleetAgents(() => {
      const before = snapshotRef.current?.key ?? ''
      computeSnapshot()
      const after = snapshotRef.current?.key ?? ''
      if (before !== after) onStoreChange()
    })
  }, [computeSnapshot, filter, frameId])

  useEffect(() => {
    if (filter) void ensureInit()
  }, [filter])

  return useSyncExternalStore(subscribeTargets, computeSnapshot, computeSnapshot)
}

export function resolveFleetAgentLabelIds(label: string): string[] {
  if (!label) return []
  if (label.startsWith('fleet:')) return [label]
  return [...getResolvedFleetAgentIdsForLabel(label)]
}

export function useFleetFilterHasMatchingAgent(dnfFilter?: [string, string][][] | null, frameId?: string): boolean {
  const filterKey = dnfFilter ? JSON.stringify(dnfFilter) : ''
  const filter = useMemo(() => dnfFilter && dnfFilter.length > 0 ? dnfFilter : null, [filterKey])
  const snapshotRef = useRef<{ key: string; value: boolean } | null>(null)

  const computeSnapshot = useCallback((): boolean => {
    if (!filter) return true
    const playback = frameId && frameId.startsWith('shape:') ? getPlaybackData(frameId) : null
    if (playback) {
      return (resolveFleetFilter as any)(filter, {
        agents: getPlaybackAgents(playback),
        humanId: getHumanId(),
        humanName: getHumanName(),
      }).size > 0
    }
    const value = fleetFilterHasMatchingAgent(filter, { id: getHumanId(), name: getHumanName() })
    const key = `${filterKey}\n${value ? '1' : '0'}`
    const cached = snapshotRef.current
    if (cached?.key === key) return cached.value
    snapshotRef.current = { key, value }
    return value
  }, [filter, filterKey, frameId])

  const subscribeMatches = useCallback((onStoreChange: () => void) => {
    if (!filter) return () => {}
    const playbackFrame = frameId && frameId.startsWith('shape:') ? frameId : null
    if (playbackFrame && getPlaybackData(playbackFrame)) {
      return subscribePlayback(playbackFrame, () => {
        snapshotRef.current = null
        onStoreChange()
      })
    }
    void ensureInit()
    return subscribeFleetAgents(() => {
      const before = snapshotRef.current?.key ?? ''
      computeSnapshot()
      const after = snapshotRef.current?.key ?? ''
      if (before !== after) onStoreChange()
    })
  }, [computeSnapshot, filter, frameId])

  useEffect(() => {
    if (filter) void ensureInit()
  }, [filter])

  return useSyncExternalStore(subscribeMatches, computeSnapshot, computeSnapshot)
}

export function currentFleetAgents(): any[] {
  return [...getFleetAgents()]
}

export function currentFleetEvents(): any[] {
  return [...getFleetEvents()]
}

export function useAwakeFleetAgentCount(frameId?: string): number {
  const snapshotRef = useRef<{ key: string; value: number } | null>(null)

  const computeSnapshot = useCallback((): number => {
    const playback = frameId && frameId.startsWith('shape:') ? getPlaybackData(frameId) : null
    if (playback) return getPlaybackAgents(playback).filter((agent: any) => !agent.dead && !agent.human && agent.runtime_status?.status === 'awake').length
    const value = getAwakeFleetAgentCount()
    const key = String(value)
    const cached = snapshotRef.current
    if (cached?.key === key) return cached.value
    snapshotRef.current = { key, value }
    return value
  }, [frameId])

  const subscribeCount = useCallback((onStoreChange: () => void) => {
    const playbackFrame = frameId && frameId.startsWith('shape:') ? frameId : null
    if (playbackFrame && getPlaybackData(playbackFrame)) {
      return subscribePlayback(playbackFrame, () => {
        snapshotRef.current = null
        onStoreChange()
      })
    }
    void ensureInit()
    return subscribeFleetAgents(() => {
      const before = snapshotRef.current?.key ?? ''
      computeSnapshot()
      const after = snapshotRef.current?.key ?? ''
      if (before !== after) onStoreChange()
    })
  }, [computeSnapshot, frameId])

  useEffect(() => {
    void ensureInit()
  }, [])

  return useSyncExternalStore(subscribeCount, computeSnapshot, computeSnapshot)
}


/**
 * Subscribe to thinking/status events for agents matching the filter.
 * Returns a Map of agentId → timestamp when thinking started (ms).
 */
export function useFleetThinking(dnfFilter?: string[][] | [string,string][][] | null, frameId?: string): Map<string, number> {
  const [thinking, setThinking] = useState<Map<string, number>>(new Map())
  const filterKey = dnfFilter ? JSON.stringify(dnfFilter) : ''

  useEffect(() => {
    // Playback mode: no live thinking indicators
    if (frameId && getPlaybackData(frameId)) return

    let unsubStatus: (() => void) | null = null
    let cancelled = false
    const filter = dnfFilter && dnfFilter.length > 0 ? dnfFilter : null

    ensureInit().then(() => {
      if (cancelled) return

      // null filter = all agents; non-null = only agents matching the current chat filter
      function inFilter(agentId: string): boolean {
        if (!filter) return true
        return matchesFilter(filter, { agent: agentId, from: agentId })
      }

      setThinking(new Map(getAgents()
        .filter((agent: any) => inFilter(agent.id) && agent.runtime_status?.activity === 'thinking')
        .map((agent: any) => [agent.id, Date.parse(agent.runtime_status?.evidence?.activity_at) || Date.now()])))

      unsubStatus = subscribe('status', null, (data: any) => {
        if (!inFilter(data.agent)) return
        setThinking(prev => {
          const has = prev.has(data.agent)
          if (data.activity === 'thinking') {
            if (has) return prev
            const next = new Map(prev)
            next.set(data.agent, Date.parse(data.ts) || Date.now())
            log.info('thinking-line', 'edge true', { agent: data.agent })
            return next
          }
          if (!has) return prev
          const next = new Map(prev)
          next.delete(data.agent)
          log.info('thinking-line', 'edge false', { agent: data.agent })
          return next
        })
      })
    })

    return () => {
      cancelled = true
      unsubStatus?.()
      setThinking(new Map())
    }
  }, [filterKey])

  return thinking
}

/**
 * Subscribe to compacting events for agents matching the filter.
 * Returns a Map of agentId → timestamp when compacting started (ms).
 */
export function useFleetCompacting(dnfFilter?: string[][] | [string,string][][] | null, frameId?: string): Map<string, number> {
  const [compacting, setCompacting] = useState<Map<string, number>>(new Map())
  const filterKey = dnfFilter ? JSON.stringify(dnfFilter) : ''

  useEffect(() => {
    // Playback mode: no live compacting indicators
    if (frameId && getPlaybackData(frameId)) return

    let unsubStatus: (() => void) | null = null
    let cancelled = false
    const filter = dnfFilter && dnfFilter.length > 0 ? dnfFilter : null

    ensureInit().then(() => {
      if (cancelled) return

      function inFilter(agentId: string): boolean {
        return matchesFilter(filter, { agent: agentId, from: agentId })
      }

      setCompacting(new Map(getAgents()
        .filter((agent: any) => inFilter(agent.id) && agent.runtime_status?.activity === 'compacting')
        .map((agent: any) => [agent.id, Date.parse(agent.runtime_status?.evidence?.activity_at) || Date.now()])))

      unsubStatus = subscribe('status', null, (data: any) => {
        if (!inFilter(data.agent)) return
        setCompacting(prev => {
          const next = new Map(prev)
          if (data.activity === 'compacting') next.set(data.agent, Date.parse(data.ts) || Date.now())
          else next.delete(data.agent)
          return next
        })
      })
    })

    return () => {
      cancelled = true
      unsubStatus?.()
      setCompacting(new Map())
    }
  }, [filterKey])

  return compacting
}

export type PresentConfig = {
  chat: true
  hud?: boolean
  list?: boolean
}

export type ItemAction = {
  label: string
  command?: string
  target?: string
  clientAction?: string
}

export type Item = {
  id: string
  kind: 'bounce' | 'modal' | 'status' | 'task' | 'suggest' | 'info' | string
  from?: string
  title: string
  body?: string
  actions?: ItemAction[]
  payload?: any
  present: PresentConfig
  dropTarget?: 'doc' | 'chat' | 'any' | string
  ttl?: number
  priority?: 'low' | 'normal' | 'high' | string
  ts: number
  targetId?: string
  label?: string
  text?: string
  command?: string | null
  group?: string
  messageId?: string | number | null
}

// A suggestion chip any agent can push to the bottom of the chat. Suggestion is
// now an additive narrowing of Item; the live /api/suggestions route remains the
// write/clear path for replace-semantics.
export type Suggestion = Item & { kind: 'suggest', label: string, targetId?: string, from?: string, text: string, command?: string | null, group?: string, messageId?: string | number | null, msgCount?: number, taskId?: string, optionIndex?: number }

export function useItems(role: 'hud' | 'list' | 'chat' | 'suggest' = 'chat'): Item[] {
  const [items, setItems] = useState<Item[]>([])

  useEffect(() => {
    let unsub: (() => void) | null = null
    let cancelled = false

    ensureInit().then(() => {
      if (cancelled) return
      setItems(getItems())
      const humanId = getHumanId()
      _fleetEphemeral('items', humanId ? { userId: humanId } : {})
        .then((j: any) => { if (!cancelled) setItems(j.items || []) })
        .catch(() => {})
      unsub = subscribe('items', null, (data: any) => {
        setItems(data.items || getItems())
      })
    })

    return () => { cancelled = true; unsub?.() }
  }, [])

  return items.filter((item: Item) => {
    if (role === 'chat') return item.present?.chat
    if (role === 'suggest') return item.kind === 'suggest'
    return !!item.present?.[role]
  })
}

type ChoiceInput = { optionIndex: number } | { text: string }

export function answerChoiceTask(taskId: string, choiceAnswer: ChoiceInput) {
  return _fleetDurable('report-close', {
    agent: getHumanId(), task_id: taskId, choiceAnswer, close: true,
  })
}

export function useSuggestions(): Suggestion[] {
  const [suggestions, setSuggestions] = useState<Suggestion[]>([])

  useEffect(() => {
    let unsub: (() => void) | null = null
    let cancelled = false

    ensureInit().then(() => {
      if (cancelled) return
      _fleetEphemeral('suggestions-get')
        .then((j: any) => { if (!cancelled) setSuggestions(j.suggestions || []) })
        .catch(() => {})
      unsub = subscribe('suggestions', null, (data: any) => {
        setSuggestions(data.suggestions || [])
      })
    })

    return () => { cancelled = true; unsub?.() }
  }, [])

  return suggestions.map((s: Suggestion) => ({
    ...s,
    kind: 'suggest',
    label: s.label,
    text: s.text || '',
    command: s.command ?? null,
    // An authored choice replies to its author. Older MCPs put the original
    // message's recipient in targetId. Standalone actions can target a third party.
    targetId: s.messageId != null ? s.from : s.targetId || s.from,
  })) as Suggestion[]
}

export const dismissItem = _dismissItem

// Taking an option (click) or dismissing (✕) resolves ONE group. Clear just that
// group by re-posting the agent's set minus the group's options (replace-
// semantics — no dedicated endpoint). Other groups from the same agent stay.
// A group is the shared `group` tag, or a lone suggestion's own id.
export async function clearGroup(agentId: string, groupKey: string) {
  try {
    const j = await _fleetEphemeral('suggestions-get')
    const remaining = (j.suggestions || []).filter((s: Suggestion) =>
      suggestionOwnerId(s) === agentId && suggestionGroupKey(s) !== groupKey)
    await _fleetDurable('suggestions-set', { agentId, suggestions: remaining })
  } catch (e) {
    console.warn('clearGroup failed', e)
  }
}

function suggestionGroupKey(s: Suggestion) {
  return `${s.messageId || ''}::${s.group || String(s.id)}`
}

function suggestionOwnerId(s?: Suggestion) {
  return s?.from || s?.targetId || ''
}

/**
 * Subscribe to context-percent events for agents matching the filter.
 * Returns a Map of agentId → percent remaining (0–100).
 */
export function useFleetContext(dnfFilter?: string[][] | [string,string][][] | null, frameId?: string): Map<string, number> {
  const [context, setContext] = useState<Map<string, number>>(new Map())
  const filterKey = dnfFilter ? JSON.stringify(dnfFilter) : ''

  useEffect(() => {
    if (frameId && getPlaybackData(frameId)) return

    let unsub: (() => void) | null = null
    let cancelled = false
    const filter = dnfFilter && dnfFilter.length > 0 ? dnfFilter : null

    ensureInit().then(() => {
      if (cancelled) return

      function inFilter(agentId: string): boolean {
        if (!filter) return true
        return matchesFilter(filter, { agent: agentId, from: agentId })
      }

      unsub = subscribe('context', null, (data: any) => {
        if (!inFilter(data.agent)) return
        setContext(prev => {
          const next = new Map(prev)
          next.set(data.agent, data.percent)
          return next
        })
      })
    })

    return () => {
      cancelled = true
      unsub?.()
      setContext(new Map())
    }
  }, [filterKey])

  return context
}

// --- Search API ---

const DASHBOARD_URL = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:5176'

export interface FleetSearchFilters {
  agent?: string       // explicit fleet id (or array) — exact match
  agentIdentityQuery?: boolean // emit resolved identity rows for agent: selectors only
  me?: string          // current syntax user; resolves `me` in message filters
  agentQuery?: string  // typed name fragment — server resolves to ids (substring, dawn-aware)
  agentResolve?: {
    fragment: string
    scope?: 'any' | 'from' | 'to'
    expansion?: 'stack' | 'self'
    match?: 'auto' | 'exact' | 'substring'
    position?: number
    range?: { from: number | null; to: number | null }
  }
  naturalAgentQuery?: string // bare term also resolved as involved-agent union
  naturalAgentQueries?: string[]
  naturalTextQuery?: string
  fromOnly?: boolean   // agentQuery refers to the SENDER only (from:)
  role?: string
  since?: string
  before?: string
  filterExpression?: string
  eventType?: string
  eventTypes?: string[]
  eventOnly?: boolean
  historyOnly?: boolean
  excludeToolActivity?: boolean
  currentProject?: string
  throwOnError?: boolean
}

export interface FleetSearchContinuation {
  autoWindowSince: string | null
  nextBefore: string | null
  morePossible: boolean
}

export function getFleetSearchContinuation(results: unknown): FleetSearchContinuation {
  if (!results || typeof results !== 'object') {
    return { autoWindowSince: null, nextBefore: null, morePossible: false }
  }
  const meta = results as { autoWindowSince?: unknown; nextBefore?: unknown; morePossible?: unknown }
  const autoWindowSince = typeof meta.autoWindowSince === 'string' && meta.autoWindowSince ? meta.autoWindowSince : null
  const nextBefore = typeof meta.nextBefore === 'string' && meta.nextBefore ? meta.nextBefore : autoWindowSince
  return {
    autoWindowSince,
    nextBefore,
    morePossible: Boolean(meta.morePossible || nextBefore),
  }
}

export async function searchFleet(query: string, limit = 50, filters: FleetSearchFilters = {}): Promise<any[]> {
  await ensureInit()
  try {
    const payload: Record<string, any> = { query, limit }
    const me = filters.me || getHumanId()
    if (me) payload.me = me
    if (filters.agent) payload.agent = filters.agent
    if (filters.agentIdentityQuery) payload.agentIdentityQuery = true
    if (filters.agentQuery) payload.agentQuery = filters.agentQuery
    if (filters.agentResolve) payload.agentResolve = filters.agentResolve
    if (filters.naturalAgentQuery) payload.naturalAgentQuery = filters.naturalAgentQuery
    if (filters.naturalAgentQueries?.length) payload.naturalAgentQueries = filters.naturalAgentQueries
    if (filters.naturalTextQuery) payload.naturalTextQuery = filters.naturalTextQuery
    if (filters.fromOnly) payload.fromOnly = true
    if (filters.role) payload.role = filters.role
    if (filters.since) payload.since = filters.since
    if (filters.before) payload.before = filters.before
    if (filters.filterExpression) payload.filterExpression = filters.filterExpression
    if (filters.eventType) payload.eventType = filters.eventType
    if (filters.eventTypes?.length) payload.eventTypes = filters.eventTypes
    if (filters.eventOnly) payload.eventOnly = true
    if (filters.historyOnly) payload.historyOnly = true
    if (filters.excludeToolActivity) payload.excludeToolActivity = true
    if (filters.currentProject) payload.currentProject = filters.currentProject
    const data = await _fleetEphemeral('fleet-search', payload)
    if (filters.throwOnError) {
      if (!Array.isArray(data?.results)) throw new Error('Search did not return a complete result page')
      if (data.unresolvedNames?.length) throw new Error(`Unknown conversation names: ${data.unresolvedNames.join(', ')}`)
    }
    const results = Array.isArray(data?.results) ? [...data.results] : []
    const autoWindowSince = data?.page?.autoWindowSince || data?.autoWindowSince || null
    const nextBefore = data?.page?.nextBefore || data?.nextBefore || autoWindowSince
    const morePossible = Boolean(data?.page?.morePossible || data?.morePossible || nextBefore)
    if (autoWindowSince || nextBefore || morePossible || data?.page) {
      Object.defineProperties(results, {
        page: { value: data?.page || null, configurable: true },
        autoWindowSince: { value: autoWindowSince, configurable: true },
        nextBefore: { value: nextBefore, configurable: true },
        morePossible: { value: morePossible, configurable: true },
      })
    }
    return results
  } catch (e) {
    console.warn('[fleet] search failed:', (e as Error).message)
    if (filters.throwOnError) throw e
    return []
  }
}

export async function fetchSharedDocs(): Promise<Array<{ doc: string; title: string; path: string; agent: string; agent_name: string; shared_at: string }>> {
  try {
    const res = await fetch(`${DASHBOARD_URL}/api/shared-docs`)
    if (!res.ok) return []
    return await res.json()
  } catch (e) {
    console.warn('[fleet] fetchSharedDocs failed:', (e as Error).message)
    return []
  }
}

/**
 * Returns a map of agentId → unread count for messages from that agent to the human.
 * Updates live when messages arrive or read receipts come in.
 */
// --- Projects hook ---

/**
 * Returns the sorted list of project names, kept live. The server broadcasts a
 * `projects-updated` fleet event whenever a project is created or its sourceDir
 * changes; this re-fetches `/api/projects` on that event so the spawn form's
 * project list updates without a manual reload.
 */
export interface FleetProjectChoice { name: string; title?: string; pickerParent?: string | null; archived?: boolean }

function useFleetProjectListing(mintUserId?: string | null, mintMachine?: string | null) {
  const [projects, setProjects] = useState<FleetProjectChoice[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const requestId = useRef(0)

  // A different reader's choices are not this one's: clear them when the
  // reader changes, and only then. A refetch for the same reader keeps the
  // list it has; blanking it on every project event disabled the Mint
  // button during every background rebuild.
  useEffect(() => { setProjects([]) }, [mintUserId, mintMachine])

  const refetch = useCallback(() => {
    const request = ++requestId.current
    if (mintUserId !== undefined && !mintUserId) { setProjects([]); setLoading(false); setError(''); return }
    setLoading(true)
    setError('')
    const query = mintUserId ? `?purpose=mint&user=${encodeURIComponent(mintUserId)}${mintMachine ? `&machine=${encodeURIComponent(mintMachine)}` : ''}` : ''
    return fetch(`/api/projects${query}`)
      .then(async r => {
        const data = await r.json()
        if (!r.ok) throw new Error(data.error || `Project list failed (${r.status})`)
        return data
      })
      .then((data: any) => {
        if (request !== requestId.current) return
        const list = Array.isArray(data) ? data : (data.projects || [])
        setProjects(list.map((p: any) => ({ name: p.name, title: p.title, pickerParent: p.pickerParent, archived: p.archived }))
          .sort((a: FleetProjectChoice, b: FleetProjectChoice) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      })
      .catch(e => { if (request === requestId.current) { setError(e.message); console.warn('[fleet] projects fetch failed:', e.message) } })
      .finally(() => { if (request === requestId.current) setLoading(false) })
  }, [mintUserId, mintMachine])

  useEffect(() => {
    refetch()
    let unsub: (() => void) | null = null
    let cancelled = false
    let unsubConnection: (() => void) | null = null
    ensureInit().then(() => {
      if (cancelled) return
      unsub = subscribe('projects', null, refetch)
      // The server says the list changed (a daemon's hello among others) only
      // to sockets that are open. A tab that was disconnected through a
      // server restart missed it and kept the failed fetch's error, so the
      // Mint button stayed off; it asks again when its socket is back.
      unsubConnection = subscribe('connection', null, (ev: any) => { if (ev?.connected) refetch() })
    })
    return () => { cancelled = true; requestId.current++; unsub?.(); unsubConnection?.() }
  }, [refetch])

  return { projects, loading, error, refresh: refetch }
}

export function useFleetProjectChoices(): FleetProjectChoice[] {
  return useFleetProjectListing().projects
}

export function useFleetMintProjects(userId: string | null | undefined, machine?: string | null) {
  return useFleetProjectListing(userId || null, machine || null)
}

/**
 * The server's live book collections, kept fresh on the same `projects-updated`
 * event the project list uses: linking or unlinking an item changes which
 * members resolve, so the picker's book structure has to move with it.
 *
 * An empty list on failure is deliberate HERE and nowhere else. The index page
 * must say so loudly when it cannot read its books, because a bookless index
 * looks complete and is not. The mint picker has somewhere honest to fall back
 * to: with no collections it groups by bound directory, exactly as it did
 * before books existed, and every project stays selectable.
 */
export function useFleetBookCollections(): BookCollection[] {
  const [collections, setCollections] = useState<BookCollection[]>([])

  const refetch = useCallback(() => {
    fetchBookCollections()
      .then(data => setCollections(data.collections))
      .catch(e => log.warn('[fleet] book collections fetch failed:', e instanceof Error ? e.message : String(e)))
  }, [])

  useEffect(() => {
    refetch()
    let unsub: (() => void) | null = null
    let cancelled = false
    ensureInit().then(() => {
      if (cancelled) return
      unsub = subscribe('projects', null, refetch)
    })
    return () => { cancelled = true; unsub?.() }
  }, [refetch])

  return collections
}

export function useFleetProjects(): string[] {
  const projects = useFleetProjectChoices()
  return useMemo(() => projects.map(project => project.name), [projects])
}

// --- Connection state hook ---

export function useFleetConnection(): boolean {
  const [connected, setConnected] = useState(true)

  useEffect(() => {
    let unsub: (() => void) | null = null
    let cancelled = false

    ensureInit().then(() => {
      if (cancelled) return
      setConnected(_isConnected())
      unsub = subscribe('connection', null, (ev: any) => {
        setConnected(ev.connected)
      })
    })

    return () => {
      cancelled = true
      unsub?.()
    }
  }, [])

  return connected
}

// --- Identity hook ---

export function useFleetIdentity(): { id: string | null, name: string | null, identityResolved: boolean, needsIdentity: boolean, login: (name: string) => Promise<any>, register: (name: string, options?: { persist?: boolean; agentId?: string; prettyName?: string | null }) => Promise<any> } {
  const [identity, setIdentity] = useState({ id: getHumanId(), name: getHumanName(), identityResolved: isIdentityResolved(), needsIdentity: _needsIdentity() })

  useEffect(() => {
    let unsub: (() => void) | null = null
    let cancelled = false

    ensureInit().then(() => {
      if (cancelled) return
      setIdentity({ id: getHumanId(), name: getHumanName(), identityResolved: isIdentityResolved(), needsIdentity: _needsIdentity() })
      unsub = subscribe('identity', null, (ev: any) => {
        setIdentity(fleetIdentityStateFromEvent(ev, {
          id: getHumanId(),
          name: getHumanName(),
          identityResolved: isIdentityResolved(),
          needsIdentity: _needsIdentity(),
        }))
      })
    })

    return () => {
      cancelled = true
      unsub?.()
    }
  }, [])

  return { ...identity, login: _login, register: _registerHuman }
}

// --- Write API (re-exported) ---

export const sendMessage = _sendMessage
export const respawnAgent = _respawnAgent
export const killSession = _killSession
export const hibernateSession = _hibernateSession
export const spawnAgent = _spawnAgent
export const injectOptimisticEvent = _injectOptimisticEvent
export const updateOptimisticEvent = _updateOptimisticEvent
export const removeOptimisticEvent = _removeOptimisticEvent
export const reconcileOptimistic = _reconcileOptimistic
export const fleetEphemeral = _fleetEphemeral
export const fleetDurable = _fleetDurable
export { receiveFilterEvents, resolveFilter }

const BADGE_FILTER_WINDOW = 1
let badgeInstalled = false

export function installUnreadAppBadge(): void {
  if (typeof window === 'undefined' || badgeInstalled) return
  badgeInstalled = true

  let pending: ReturnType<typeof setTimeout> | null = null
  let disposeSubscription: (() => void) | null = null
  let subscribedAs: string | null = null

  const readAndApply = coalesceAsyncRefresh(async () => {
    const agent = getHumanId()
    if (!agent) return
    try {
      const data = await _fleetEphemeral('unread-count', { agent })
      await applyAppBadge(Number(data?.count) || 0)
    } catch {
      // A disconnected socket leaves the last known badge in place. Reconnect
      // schedules the next read.
    }
  })

  const schedule = () => {
    if (pending) return
    pending = setTimeout(() => { pending = null; void readAndApply() }, 400)
  }

  const aimSubscription = () => {
    const me = getHumanName() || getHumanId() || ''
    if (!me || me === subscribedAs) return
    disposeSubscription?.()
    subscribedAs = me
    disposeSubscription = subscribeChat(
      [[['to', me]]],
      BADGE_FILTER_WINDOW,
      () => { schedule() },
      { humanId: getHumanId(), humanName: getHumanName(), correlationKey: 'badge:unread' },
    )
    schedule()
  }

  void ensureInit().then(() => {
    subscribe('identity', null, () => { aimSubscription(); schedule() })
    subscribe('connection', null, (ev: any) => { if (ev?.connected) schedule() })
    aimSubscription()
    schedule()
  })
}

let webNotificationsInstalled = false

export function installFleetWebNotifications(): void {
  if (typeof window === 'undefined' || webNotificationsInstalled) return
  webNotificationsInstalled = true

  // Opt-in only (Skip, 2026-11-25): never prompt for OS notification permission
  // on first click, and stay silent unless web-notifications-enabled is true.
  const seen = new Set<string>()
  void ensureInit().then(() => {
    // Seed from current items so history never notifies — only arrivals do.
    for (const item of getItems()) seen.add(item.id)
    subscribe('items', null, (data: any) => {
      const items = data.items || getItems()
      const fresh = collectNewItems(seen, items)
      if (!getPref('web-notifications-enabled')) return
      for (const item of fresh) {
        if (shouldNotifyForItem(item)) showWebNotification(item)
      }
    })
  })
}
