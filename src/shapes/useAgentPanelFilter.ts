import { useEffect, useState } from 'react'
import { ensureFleetAgentsHeld, getFleetHttpBase, subscribe } from '../fleet/fleet-data.mjs'
import { agentPanelFilterQuery, hasAgentPanelFilter, type AgentPanelFilter } from './agent-panel-filter'

export type AgentPanelFilterOptions = { names: string[]; models: string[]; projects: string[] }
const EMPTY_OPTIONS: AgentPanelFilterOptions = { names: [], models: [], projects: [] }

/** Read every matching page: the locally held roster is not the search universe. */
export function useAgentPanelFilter(filter: AgentPanelFilter, userId: string, showDead: boolean, open: boolean, playback: boolean) {
  const active = hasAgentPanelFilter(filter)
  const [rows, setRows] = useState<any[]>([])
  const [options, setOptions] = useState<AgentPanelFilterOptions>(EMPTY_OPTIONS)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const key = JSON.stringify(filter)
  useEffect(() => {
    if (playback || (!active && !open)) { setRows([]); setError(''); setLoading(false); return }
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let controller: AbortController | undefined
    let running = false
    let dirty = false
    const load = async () => {
      if (running) { dirty = true; return }
      running = true
      dirty = false
      controller = new AbortController()
      const signal = controller.signal
      setLoading(true)
      setError('')
      try {
        const query = agentPanelFilterQuery(JSON.parse(key), userId, showDead)
        if (open) query.set('options', '1')
        const found: any[] = []
        let cursor: string | null = null
        do {
          if (cursor) query.set('cursor', cursor)
          const response = await fetch(`${getFleetHttpBase()}/api/fleet-table?${query}`, { signal })
          const page = await response.json()
          if (!response.ok) throw new Error(page.error || `Agent filter failed (HTTP ${response.status})`)
          if (!Array.isArray(page.agents)) throw new Error('Agent filter returned no roster.')
          if (page.filterOptions && !disposed && !signal.aborted) setOptions(page.filterOptions)
          found.push(...page.agents)
          cursor = active ? page.nextCursor || null : null
          query.delete('options')
        } while (cursor)
        if (disposed || signal.aborted) return
        setRows(found)
        if (active) ensureFleetAgentsHeld(found.filter(row => !row.pending && row.status !== 'dead').map(row => row.id))
      } catch (cause: any) {
        if (disposed || signal.aborted) return
        setRows([])
        setError(cause.message || String(cause))
      } finally {
        running = false
        if (!disposed && !signal.aborted) {
          setLoading(false)
          if (dirty) timer = setTimeout(() => { timer = undefined; void load() }, 1000)
        }
      }
    }
    void load()
    // Existing live roster events invalidate server membership too (including
    // activity and model changes). Hydration settles once matched IDs are held.
    const unsubscribe = subscribe('agents', null, () => {
      if (running) { dirty = true; return }
      if (!timer) timer = setTimeout(() => { timer = undefined; void load() }, 1000)
    })
    return () => { disposed = true; controller?.abort(); clearTimeout(timer); unsubscribe() }
  }, [key, active, userId, showDead, open, playback])
  return { active, rows, options, loading, error }
}
