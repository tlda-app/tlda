import { tagPerfFrame } from './longTaskFrameRole.ts'

export const RUNTIME_PROBE_SETTLE_MS = 1_500
export const RUNTIME_PROBE_TIMEOUT_MS = 5_000
export const RUNTIME_PROBE_CONCURRENCY = 2

type ReloadSignal = { type?: unknown; pages?: unknown; timestamp?: unknown }
type ProbeViewport = { width?: number; height?: number }
type Manifest = { view: { kind: string }; pages: Array<{ file: string } & ProbeViewport> }

export function hasRuntimeProbeBasePath(document: { basePath?: unknown }): document is { basePath: string } {
  return typeof document.basePath === 'string' && document.basePath.length > 0
}

function pageUrl(basePath: string, file: string, timestamp: number, appendUrlToken: (url: string) => string) {
  const url = new URL(file, new URL(basePath, window.location.origin))
  url.searchParams.set('_tldaReload', String(timestamp))
  return appendUrlToken(`${url.pathname}${url.search}${url.hash}`)
}

export function runtimeProbeUrls(
  basePath: string,
  manifest: Manifest,
  signal: ReloadSignal,
  appendUrlToken: (url: string) => string = url => url,
): string[] {
  if (manifest.view.kind !== 'html-pages' && manifest.view.kind !== 'slides') return []
  const selected = signal.type === 'partial' && Array.isArray(signal.pages)
    ? signal.pages.map(index => manifest.pages[index]).filter(Boolean)
    : manifest.pages
  const timestamp = typeof signal.timestamp === 'number' ? signal.timestamp : Date.now()
  return [...new Set(selected.map(page => pageUrl(basePath, page.file, timestamp, appendUrlToken)))]
}

type FrameDocument = Pick<Document, 'body' | 'createElement'>
type Timer = ReturnType<typeof setTimeout>
type RuntimeProbe = ReturnType<typeof loadRuntimeProbePage>
export type RuntimeProbeSubscription = (() => void) & { setPaused: (paused: boolean) => void }

export function loadRuntimeProbePage(url: string, document: FrameDocument = window.document, settleMs = RUNTIME_PROBE_SETTLE_MS, timeoutMs = RUNTIME_PROBE_TIMEOUT_MS, viewport?: ProbeViewport) {
  let frame: HTMLIFrameElement | null = document.createElement('iframe')
  tagPerfFrame(frame, 'runtime-probe')
  let settled = false
  let loadTimer: Timer | null = null
  let preloadTimer: Timer | null = null
  let postLoadTimer: Timer | null = null
  let resolve!: (loaded: boolean) => void
  const loaded = new Promise<boolean>(done => { resolve = done })
  const finish = (didLoad: boolean) => {
    if (settled) return
    settled = true
    if (loadTimer) clearTimeout(loadTimer)
    if (preloadTimer) clearTimeout(preloadTimer)
    if (postLoadTimer) clearTimeout(postLoadTimer)
    frame?.remove()
    frame = null
    resolve(didLoad)
  }
  const width = viewport?.width ?? 1
  const height = viewport?.height ?? 1
  frame.style.cssText = `position:fixed;left:-${width}px;top:-${height}px;width:${width}px;height:${height}px;border:0;opacity:0;pointer-events:none`
  frame.setAttribute('aria-hidden', 'true')
  frame.addEventListener('load', () => {
    // Loading late must not consume the post-load capability settle interval.
    // The pre-load bound only protects a frame that never loads.
    if (preloadTimer) clearTimeout(preloadTimer)
    loadTimer = setTimeout(() => finish(true), settleMs)
    postLoadTimer = setTimeout(() => finish(false), Math.max(settleMs, timeoutMs))
  }, { once: true })
  frame.addEventListener('error', () => finish(false), { once: true })
  preloadTimer = setTimeout(() => finish(false), timeoutMs)
  document.body.appendChild(frame)
  frame.src = url
  return { loaded, dispose: () => finish(false) }
}

export async function loadRuntimeProbePages(urls: string[], options: {
  document?: FrameDocument; concurrency?: number; settleMs?: number; timeoutMs?: number; cancelled?: () => boolean
  viewport?: ProbeViewport
  onProbe?: (probe: RuntimeProbe) => (() => void) | void
} = {}) {
  const concurrency = Math.max(1, options.concurrency ?? RUNTIME_PROBE_CONCURRENCY)
  let next = 0
  const results: boolean[] = []
  const worker = async () => {
    while (!options.cancelled?.()) {
      const index = next++
      if (index >= urls.length) return
      const probe = loadRuntimeProbePage(urls[index], options.document, options.settleMs, options.timeoutMs, options.viewport)
      const unregister = options.onProbe?.(probe)
      try {
        if (options.cancelled?.()) probe.dispose()
        results[index] = await probe.loaded
      } finally {
        unregister?.()
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, urls.length) }, worker))
  return results
}

export function subscribeRuntimeProbe(document: { basePath: string }, dependencies: {
  onReload: (listener: (signal: ReloadSignal) => void) => () => void
  isConnected: () => boolean
  fetchManifest: (basePath: string, signal: AbortSignal) => Promise<Manifest>
  appendUrlToken?: (url: string) => string
  loadPages?: typeof loadRuntimeProbePages
}): RuntimeProbeSubscription {
  let current: { controller: AbortController; dispose: () => void; signal: ReloadSignal } | null = null
  let paused = false
  let active = true
  let pending: ReloadSignal | null = null
  const run = (signal: ReloadSignal) => {
    if (!active) return
    // Held partial updates can cover different pages. On resume diagnose the
    // latest manifest in full, rather than losing an earlier dirty page.
    if (paused) { pending = { ...signal, type: 'full' }; return }
    // This is client-connected coverage only. With no connected viewer, do not
    // fetch or create an offscreen frame.
    if (!dependencies.isConnected()) return
    current?.dispose()
    const controller = new AbortController()
    const probes = new Set<() => void>()
    const dispose = () => {
      controller.abort()
      for (const disposeProbe of probes) disposeProbe()
      probes.clear()
    }
    current = { controller, dispose, signal }
    void dependencies.fetchManifest(document.basePath, controller.signal)
      .then(manifest => {
        if (controller.signal.aborted) return
        return (dependencies.loadPages || loadRuntimeProbePages)(runtimeProbeUrls(
          document.basePath,
          manifest,
          signal,
          dependencies.appendUrlToken,
        ), {
          // A slides manifest describes one whole deck. Use its authored
          // viewport: at 1px Reveal recursively switches responsive scroll mode.
          viewport: manifest.view.kind === 'slides' ? manifest.pages[0] : undefined,
          cancelled: () => controller.signal.aborted,
          onProbe: probe => {
            if (controller.signal.aborted) {
              probe.dispose()
              return
            }
            probes.add(probe.dispose)
            return () => probes.delete(probe.dispose)
          },
        })
      })
      .catch(error => {
        if (!controller.signal.aborted) console.warn('[runtime-error-probe] could not load rebuilt pages:', error)
      })
      .finally(() => { if (current?.controller === controller) current = null })
  }
  const stop = dependencies.onReload(run)
  return Object.assign(() => {
    active = false
    pending = null
    stop()
    current?.dispose()
    current = null
  }, {
    setPaused(next: boolean) {
      if (!active || paused === next) return
      paused = next
      if (paused) {
        if (current) pending = { ...current.signal, type: 'full' }
        current?.dispose()
        current = null
      } else if (pending) {
        const signal = pending
        pending = null
        run(signal)
      }
    },
  })
}
