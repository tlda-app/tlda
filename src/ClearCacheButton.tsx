import { useState } from 'react'

type Props = {
  projectName: string
  apiBase: string
}

type Status =
  | { kind: 'idle' }
  | { kind: 'working' }
  | { kind: 'done'; message: string }
  | { kind: 'failed'; message: string }

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

// Clear-cache action for a build that died on a stale compiler cache. Offered
// only when the failure is classified as cache-caused (see the cacheFailure
// flag on build/errors); clearing forces the next build cold. Never rebuilds:
// the next push or build picks up the cold tree.
export default function ClearCacheButton({ projectName, apiBase }: Props) {
  const [status, setStatus] = useState<Status>({ kind: 'idle' })
  const busy = status.kind === 'working' || status.kind === 'done'

  const clear = async () => {
    setStatus({ kind: 'working' })
    try {
      const resp = await fetch(`${apiBase}/api/projects/${encodeURIComponent(projectName)}/cache/clear`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      })
      if (!resp.ok) {
        setStatus({ kind: 'failed', message: `Clear failed (${resp.status}). Nothing was deleted.` })
        return
      }
      const data = await resp.json()
      const count = Array.isArray(data.removed) ? data.removed.length : 0
      if (count === 0) {
        setStatus({ kind: 'done', message: 'No compiler caches held — nothing to clear.' })
        return
      }
      setStatus({
        kind: 'done',
        message: `Cleared ${count} cached item${count === 1 ? '' : 's'} (${formatBytes(data.totalBytes || 0)}). The next build starts cold.`,
      })
    } catch (e) {
      setStatus({ kind: 'failed', message: `Clear failed (${e instanceof Error ? e.message : String(e)}). Nothing was deleted.` })
    }
  }

  return (
    <div className="clear-cache-action">
      <button type="button" onClick={clear} disabled={busy}>
        {status.kind === 'working' ? 'Clearing…' : 'Clear build cache'}
      </button>
      {status.kind === 'done' && <p className="clear-cache-result">{status.message}</p>}
      {status.kind === 'failed' && <p className="clear-cache-error">{status.message}</p>}
    </div>
  )
}
