import { useEffect, useState } from 'react'

// A module loaded on first use. A failed load is not kept: the next load()
// imports again, so a transient network failure can be retried in place.
export type LazyModule<T> = {
  load(): Promise<T>
  current(): T | null
}

export function lazyModule<T>(importer: () => Promise<T>): LazyModule<T> {
  let loaded: T | null = null
  let loading: Promise<T> | null = null
  return {
    load() {
      loading ??= importer().then(
        mod => (loaded = mod),
        error => { loading = null; throw error },
      )
      return loading
    },
    current: () => loaded,
  }
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

// Loads `lazy` while `wanted` is true. `retry()` clears a failure and loads
// again; a component mounted while the failure happened retries in place.
export function useLazyModule<T>(lazy: LazyModule<T>, wanted = true): { mod: T | null, error: string | null, retry: () => void } {
  const [mod, setMod] = useState(lazy.current)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (mod) return
    // An error belongs to the attempt that wanted the module. Once nothing
    // wants it, the error is cleared, so wanting it again starts clean instead
    // of reading the previous failure in its first render.
    if (!wanted) { setError(null); return }
    let live = true
    setError(null)
    lazy.load().then(
      next => { if (live) setMod(() => next) },
      e => { if (live) setError(message(e)) },
    )
    return () => { live = false }
  }, [lazy, mod, wanted, attempt])
  return { mod, error, retry: () => setAttempt(n => n + 1) }
}
