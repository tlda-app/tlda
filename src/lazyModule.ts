import { useEffect, useState } from 'react'
import { focusNowAndAfterEvent } from './focusAfterEvent'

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

// Starts loading `lazy` once the page has loaded and the browser is idle, so a
// module needed on a user action is usually there before the action. A failed
// prefetch is dropped like any failed load; the action's own load tries again.
export function prefetchWhenIdle<T>(lazy: LazyModule<T>, win: Window = window) {
  const idle = win.requestIdleCallback?.bind(win) ?? ((run: () => void) => win.setTimeout(run, 1))
  const start = () => { idle(() => { void lazy.load().catch(() => {}) }) }
  if (win.document.readyState === 'complete') start()
  else win.addEventListener('load', start, { once: true })
}

// While a module an element needs is loading, keys and pastes aimed at that
// element are refused: none reaches the canvas as a shortcut, and none is
// applied in part once the module arrives. Returns the cleanup.
export function refuseInputWhileLoading(el: HTMLElement) {
  el.tabIndex = -1
  const win = el.ownerDocument.defaultView || window
  const cancelRefocus = focusNowAndAfterEvent(() => el.focus(), () => el.ownerDocument.activeElement === el, win)
  const refuse = (e: Event) => {
    e.preventDefault()
    e.stopPropagation()
  }
  for (const type of ['keydown', 'keypress', 'beforeinput', 'paste']) el.addEventListener(type, refuse, true)
  return () => {
    cancelRefocus()
    for (const type of ['keydown', 'keypress', 'beforeinput', 'paste']) el.removeEventListener(type, refuse, true)
    el.removeAttribute('tabindex')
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
