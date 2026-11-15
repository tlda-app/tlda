import { agentPanelFilterQuery, hasAgentPanelFilter, type AgentPanelFilter } from './agent-panel-filter'

// Display activity/heartbeat fields do not change membership. Keep only the
// fields the active predicate reads; these signatures live with this panel.
export function agentFilterMembershipKey(row: any, filter: AgentPanelFilter): string {
  const meta = row.metadata || {}
  return JSON.stringify([
    row.dead, meta.hidden, meta.shell,
    filter.name ? [row.friendly_name, row.labels] : null,
    filter.model ? [meta.model, row.labels] : null,
    filter.project ? [meta.project, meta.doc, row.project, meta.cwd, row.cwd, row.labels] : null,
    filter.activeSince || filter.activeUntil || filter.activeWithinMs ? row.last_active : null,
  ])
}

export function agentFilterChatCounterparts(events: readonly any[], humanId: string): string[] {
  const ids = new Set<string>()
  for (const event of events) {
    if (event.type !== 'chat') continue
    const from = event.from || event.from_id
    const recipients: string[] = event.recipients || []
    if (from === humanId) {
      for (const id of recipients) if (id !== humanId) ids.add(id)
    } else if (recipients.includes(humanId) && from && from !== humanId) ids.add(from)
  }
  return [...ids]
}

type ReaderOptions = {
  filter: AgentPanelFilter; userId: string; showDead: boolean; options: boolean
  initialAgents?: readonly any[]
  fetchPage: (query: URLSearchParams, signal: AbortSignal) => Promise<any>
  publish: (rows: any[], options?: any, page?: { hasMore: boolean }) => void
  status: (loading: boolean, error: string) => void
  hold: (ids: string[]) => void
  now?: () => number
  later?: (callback: () => void, delay: number) => any
  cancel?: (timer: any) => void
}

/** One initial traversal, then server-authoritative membership reads scoped to
 * changed IDs. A heartbeat never restarts a 9,300-row traversal. */
export function createAgentPanelFilterReader({ filter, userId, showDead, options, initialAgents = [], fetchPage, publish, status, hold,
  now = Date.now, later = setTimeout, cancel = clearTimeout }: ReaderOptions) {
  const active = hasAgentPanelFilter(filter)
  const historySearch = !!(filter.talkedToMe || filter.activeSince || filter.activeUntil || filter.activeWithinMs)
  const signatures = new Map(initialAgents.map(row => [row.id, agentFilterMembershipKey(row, filter)]))
  const rows = new Map<string, any>()
  const pending = new Set<string>()
  let controller = new AbortController()
  let generation = 0
  let disposed = false
  let running = false
  let full = false
  let timer: any = null
  let expiry: any = null
  let readOptions = options
  let failed = false
  let continuation: string | null = null
  let moreWanted = false
  let scopedWanted = false
  let historyPaused = false
  let scopedWork: { ids: string[]; cursor: string | null; found: Map<string, any> } | null = null

  const emit = (choices?: any) => {
    if (disposed) return
    if (expiry) cancel(expiry)
    expiry = null
    let nextExpiry = Infinity
    if (filter.activeWithinMs) {
      for (const [id, row] of rows) {
        const expires = Date.parse(row.activityMatchedAt || row.last_active) + filter.activeWithinMs + 1
        if (!Number.isFinite(expires) || expires <= now()) rows.delete(id)
        else nextExpiry = Math.min(nextExpiry, expires)
      }
      if (Number.isFinite(nextExpiry)) expiry = later(() => emit(), Math.min(2147483647, Math.max(1, nextExpiry - now())))
    }
    publish([...rows.values()], choices, { hasMore: historySearch && !!(continuation || scopedWork || (historyPaused && pending.size)) })
  }
  const schedule = () => {
    if (disposed || running || timer || failed || (historyPaused && !full && !moreWanted && !scopedWanted)) return
    timer = later(() => { timer = null; void run() }, 200)
  }
  const run = async () => {
    if (disposed || running || (!full && !pending.size && !moreWanted && !scopedWanted)) return
    running = true
    const version = generation
    const signal = controller.signal
    const replace = full
    full = false
    const resumeScoped = !replace && scopedWanted && scopedWork
    const takePending = !replace && !resumeScoped && pending.size && (!historyPaused || scopedWanted)
    const ids = replace ? [] : resumeScoped ? resumeScoped.ids : takePending ? [...pending].slice(0, 100) : []
    const progressive = historySearch && !ids.length
    if (progressive || replace) moreWanted = false
    if (ids.length) scopedWanted = false
    const scope = historySearch && ids.length ? resumeScoped || { ids, cursor: null, found: new Map<string, any>() } : null
    if (scope) scopedWork = scope
    // Resuming an older cursor must retain mutations received while paused.
    if (!resumeScoped) for (const id of ids) pending.delete(id)
    if (replace) pending.clear()
    status(true, '')
    try {
      const query = agentPanelFilterQuery(filter, userId, showDead, now())
      if (historySearch) query.set('limit', '10')
      if (ids.length) {
        const scope = `(${ids.join(' | ')})`
        query.set('filter', query.has('filter') ? `(${query.get('filter')}) & ${scope}` : scope)
      }
      if (readOptions) query.set('options', '1')
      let choices: any
      const found: any[] = []
      let cursor: string | null = scope ? scope.cursor : progressive && !replace ? continuation : null
      let pages = 0
      do {
        if (cursor) query.set('cursor', cursor)
        const page = await fetchPage(query, signal)
        if (disposed || version !== generation) return
        if (!Array.isArray(page.agents)) throw new Error('Agent filter returned no roster.')
        choices ||= page.filterOptions
        found.push(...page.agents)
        cursor = active ? page.nextCursor || null : null
        pages++
        if (progressive) {
          if (replace && pages === 1) rows.clear()
          for (const row of page.agents) rows.set(row.id, row)
          continuation = cursor
          emit(choices)
          hold(page.agents.filter((row: any) => !row.pending && row.status !== 'dead').map((row: any) => row.id))
        }
        if (scope) {
          scope.cursor = cursor
          for (const row of page.agents) {
            if (pending.has(row.id)) continue
            scope.found.set(row.id, row); rows.set(row.id, row)
          }
        }
        query.delete('options')
      } while (cursor && (!historySearch || (pages < 5 && (!progressive || found.length < 50))))
      if (scope) {
        if (!cursor) {
          for (const id of ids) if (!pending.has(id)) rows.delete(id)
          for (const row of scope.found.values()) if (!pending.has(row.id)) rows.set(row.id, row)
          scopedWork = null
        }
        // A costly candidate or remaining ID batches require another explicit
        // action. Do not delete unassessed rows or spin through its history.
        historyPaused = !!cursor || pending.size > 0
      } else if (!progressive) {
        if (replace) rows.clear()
        else for (const id of ids) rows.delete(id)
        for (const row of found) rows.set(row.id, row)
      }
      readOptions = false
      emit(choices)
      if (active && !progressive) hold(found.filter(row => !row.pending && row.status !== 'dead').map(row => row.id))
    } catch (error: any) {
      if (!disposed && version === generation) {
        // Retain precisely the failed work. Reopening the selector or another
        // meaningful change retries it; do not loop on a failing server.
        if (scope) { scopedWanted = true; historyPaused = true }
        else if (progressive && continuation) moreWanted = true
        else if (replace) full = true
        else for (const id of ids) pending.add(id)
        failed = true
        if (scope) emit()
        status(false, error.message || String(error))
      }
      return
    } finally {
      if (version === generation) {
        running = false
        if (!disposed && (full || pending.size || moreWanted || scopedWanted)) schedule()
      }
    }
    if (!disposed && version === generation) status(false, '')
  }
  return {
    start() { full = true; void run() },
    refresh() {
      generation++; controller.abort(); controller = new AbortController(); running = false
      continuation = null; scopedWork = null; historyPaused = false; scopedWanted = false; moreWanted = false; full = true; readOptions = options; failed = false; schedule()
    },
    loadMore() {
      if (running) return
      if (scopedWork || (historyPaused && pending.size)) scopedWanted = true
      else if (continuation) moreWanted = true
      else return
      failed = false; schedule()
    },
    retry() {
      failed = false
      if (scopedWork || (historyPaused && pending.size)) scopedWanted = true
      if (full || pending.size || moreWanted || scopedWanted) schedule()
    },
    changed(event: any) {
      if (event.reset) { this.refresh(); return }
      if (!event.changed && !event.removed) {
        // Hydration supplies full rows for initial off-page matches, but is
        // not evidence of a server-side membership change.
        for (const row of event.agents || []) if (!signatures.has(row.id)) signatures.set(row.id, agentFilterMembershipKey(row, filter))
        return
      }
      let meaningfulChange = false
      for (const row of event.changed || []) {
        const key = agentFilterMembershipKey(row, filter)
        if (signatures.get(row.id) === key) continue
        signatures.set(row.id, key)
        meaningfulChange = true
        if (active) pending.add(row.id)
        scopedWork?.found.delete(row.id)
      }
      for (const id of event.removed || []) {
        meaningfulChange = true
        signatures.delete(id)
        if (active) pending.add(id)
        scopedWork?.found.delete(id)
        rows.delete(id)
      }
      if (event.removed?.length) emit()
      if (meaningfulChange && pending.size) { failed = false; schedule() }
    },
    counterparts(ids: readonly string[]) { if (active && ids.length) { for (const id of ids) pending.add(id); failed = false; schedule() } },
    dispose() { disposed = true; controller.abort(); if (timer) cancel(timer); if (expiry) cancel(expiry) },
  }
}
