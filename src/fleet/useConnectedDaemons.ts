import { useCallback, useEffect, useState } from 'react'
import { DATABASE_HTTP } from '../activeConfig'

// The connected daemon keys a mint may name (`air:testing`), as the server
// reports them on /api/health: the same list `delegate(help)` prints as
// Machines. Re-read on `refresh`, since daemons come and go.
export function useConnectedDaemons(): { machines: string[]; refresh: () => void } {
  const [machines, setMachines] = useState<string[]>([])
  const refresh = useCallback(() => {
    fetch(`${DATABASE_HTTP}/api/health`)
      .then(r => r.json())
      .then(data => setMachines(Array.isArray(data?.machines) ? data.machines.map(String) : []))
      .catch(() => setMachines([]))
  }, [])
  useEffect(() => { refresh() }, [refresh])
  return { machines, refresh }
}
