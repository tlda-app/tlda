import { useEffect, useRef, useState } from 'react'
import { ensureFleetAgentsHeld, getAgents, getFleetHttpBase, subscribe } from '../fleet/fleet-data.mjs'
import { subscribeChatArrivals } from '../fleet/chat-subscription.mjs'
import { hasAgentPanelFilter, type AgentPanelFilter } from './agent-panel-filter'
import { agentFilterChatCounterparts, createAgentPanelFilterReader } from './agent-panel-filter-reader'

export type AgentPanelFilterOptions = { names: string[]; models: string[]; projects: string[] }
const EMPTY_OPTIONS: AgentPanelFilterOptions = { names: [], models: [], projects: [] }

/** Search all server pages once; subsequent membership reads name changed IDs. */
export function useAgentPanelFilter(filter: AgentPanelFilter, userId: string, showDead: boolean, open: boolean, playback: boolean) {
  const active = hasAgentPanelFilter(filter)
  const [rows, setRows] = useState<any[]>([])
  const [options, setOptions] = useState<AgentPanelFilterOptions>(EMPTY_OPTIONS)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [hasMore, setHasMore] = useState(false)
  const [optionsLoading, setOptionsLoading] = useState(false)
  const [optionsError, setOptionsError] = useState('')
  const readerRef = useRef<ReturnType<typeof createAgentPanelFilterReader> | null>(null)
  const key = JSON.stringify(filter)
  useEffect(() => {
    if (playback || !active) { setRows([]); setHasMore(false); setError(''); setLoading(false); return }
    setHasMore(false)
    const selected: AgentPanelFilter = JSON.parse(key)
    const reader = createAgentPanelFilterReader({
      filter: selected, userId, showDead, options: false, initialAgents: getAgents(),
      fetchPage: async (query, signal) => {
        const response = await fetch(`${getFleetHttpBase()}/api/fleet-table?${query}`, { signal })
        const page = await response.json()
        if (!response.ok) throw new Error(page.error || `Agent filter failed (HTTP ${response.status})`)
        return page
      },
      publish: (found, choices, page) => { setRows(found); setHasMore(!!page?.hasMore); if (choices) setOptions(choices) },
      status: (busy, failure) => { setLoading(busy); setError(failure) },
      hold: ensureFleetAgentsHeld,
    })
    readerRef.current = reader
    const unsubscribe = subscribe('agents', null, (event: any) => reader.changed(event))
    const connection = subscribe('connection', null, (event: any) => { if (event.connected) reader.refresh() })
    const projects = selected.project ? subscribe('projects', null, () => reader.refresh()) : () => {}
    // A new recipient need not emit an agent delta. The existing chat stream
    // supplies this human's actual incoming and outgoing counterpart IDs.
    const chats = selected.talkedToMe && userId ? subscribeChatArrivals(
      [[['from', userId]], [['to', userId]]],
      (events: readonly any[], meta: any) => {
        if (meta?.reason === 'history') return
        reader.counterparts(agentFilterChatCounterparts(events, userId))
      },
      { humanId: userId },
    ) : () => {}
    reader.start()
    return () => { reader.dispose(); readerRef.current = null; unsubscribe(); connection(); projects(); chats() }
  }, [key, active, userId, showDead, playback])
  // Opening the selector needs values, not a new traversal of current matches.
  // Closing it does no network work. Suggestions cover the whole candidate set.
  useEffect(() => {
    if (!open || playback) { setOptionsLoading(false); return }
    const controller = new AbortController()
    readerRef.current?.retry()
    setOptionsLoading(true)
    setOptionsError('')
    const query = new URLSearchParams({ options: '1', limit: '1' })
    if (showDead) query.set('filter', 'dead | !dead')
    fetch(`${getFleetHttpBase()}/api/fleet-table?${query}`, { signal: controller.signal })
      .then(async response => {
        const page = await response.json()
        if (!response.ok) throw new Error(page.error || `Agent choices failed (HTTP ${response.status})`)
        if (!controller.signal.aborted && page.filterOptions) setOptions(page.filterOptions)
      })
      .catch(cause => { if (!controller.signal.aborted) setOptionsError(cause.message || String(cause)) })
      .finally(() => { if (!controller.signal.aborted) setOptionsLoading(false) })
    return () => controller.abort()
  }, [open, showDead, playback])
  return { active, rows, options, hasMore, loadMore: () => readerRef.current?.loadMore(), loading: loading || optionsLoading, error: error || optionsError }
}
