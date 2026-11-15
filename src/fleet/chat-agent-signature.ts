// Fleet updates replace changed rows; unchanged row objects can share their
// serialized fields across subscribers and updates.
const rowSignatures = new WeakMap<object, string>()

export function chatAgentRowSignature(a: any): string {
  if (!a || typeof a !== 'object') return JSON.stringify(a)
  const previous = rowSignatures.get(a)
  if (previous !== undefined) return previous
  const signature = JSON.stringify([
    a.id,
    a.friendly_name,
    // agentDisplayLabel shows the pretty name first.
    a.pretty_name,
    a.name,
    !!a.human,
    !!a.dead,
    a.is_manager,
    a.labels || [],
    // The participant resolver matches status labels (awake, hibernating, ...)
    // through labelsForAgent, which reads these.
    a.runtime_status?.kind,
    a.runtime_status?.status,
    a.metadata?.inPlanMode,
    a.metadata?.permission_mode,
    a.metadata?.planModeType,
    a.metadata?.model,
    a.metadata?.modelOptions,
    a.metadata?.effort,
    a.metadata?.launchWarnings,
    a.metadata?.kind,
    a.metadata?.harness,
    a.metadata?.interactionMode?.mode,
    a.metadata?.interactionMode?.revision,
  ])
  rowSignatures.set(a, signature)
  return signature
}

export function chatAgentSignature(agents: any[]): string {
  return '[' + agents.map(chatAgentRowSignature).join(',') + ']'
}

export function sameChatAgentSignatures(prev: readonly any[], next: readonly any[]): boolean {
  if (prev === next) return true
  if (prev.length !== next.length) return false
  for (let i = 0; i < next.length; i++) {
    if (prev[i] === next[i]) continue
    if (chatAgentRowSignature(prev[i]) !== chatAgentRowSignature(next[i])) return false
  }
  return true
}

// Shared per-row comparison store for useFleetChatAgents. Avoids joining a
// multi-megabyte JSON string across thousands of held agents on every delta
// and updates `lastChecked` in place when a row object is replaced without
// changing any chat-visible field (e.g. a heartbeat updating last_active).
export function createChatAgentsSnapshotStore<T = any>() {
  let initialized = false
  let lastChecked: T[] = []
  let snapshot: T[] = []
  return {
    getSnapshot(): T[] {
      return snapshot
    },
    update(next: readonly T[]): { changed: boolean; snapshot: T[] } {
      if (!initialized) {
        initialized = true
        snapshot = [...next]
        lastChecked = [...next]
        return { changed: snapshot.length > 0, snapshot }
      }
      if (lastChecked.length !== next.length) {
        snapshot = [...next]
        lastChecked = [...next]
        return { changed: true, snapshot }
      }
      for (let i = 0; i < next.length; i++) {
        if (lastChecked[i] === next[i]) continue
        if (chatAgentRowSignature(lastChecked[i]) !== chatAgentRowSignature(next[i])) {
          snapshot = [...next]
          lastChecked = [...next]
          return { changed: true, snapshot }
        }
        lastChecked[i] = next[i]
      }
      return { changed: false, snapshot }
    },
  }
}
