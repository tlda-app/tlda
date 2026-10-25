import { useEffect, useState } from 'react'
import type * as XtermModule from 'xterm'

// xterm is 0.28 MB of the main chunk and only a terminal needs it, so it loads
// on first use. Components render their terminal only once the module is here,
// which keeps their setup effects synchronous: output that arrives as the
// socket opens always has a terminal to land in.
let loaded: typeof XtermModule | null = null
let loading: Promise<typeof XtermModule> | null = null

export function loadXterm(): Promise<typeof XtermModule> {
  loading ??= import('xterm').then(
    mod => (loaded = mod),
    error => { loading = null; throw error },
  )
  return loading
}

export function useXterm(): { xterm: typeof XtermModule | null, error: string | null } {
  const [xterm, setXterm] = useState(loaded)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (xterm) return
    let live = true
    loadXterm().then(
      mod => { if (live) setXterm(mod) },
      e => { if (live) setError(e instanceof Error ? e.message : String(e)) },
    )
    return () => { live = false }
  }, [xterm])
  return { xterm, error }
}
