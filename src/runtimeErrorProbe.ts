import { useEffect, useLayoutEffect, useRef } from 'react'
import { appendToken } from './authToken'
import { fetchDocumentManifest } from './loaders/documentFormatLoader'
import { onReloadSignal, isSignalConnected } from './useYjsSync'
import { hasRuntimeProbeBasePath, subscribeRuntimeProbe } from './runtimeErrorProbeCore'
import type { RuntimeProbeSubscription } from './runtimeErrorProbeCore'

// This is deliberately client-connected coverage, not publish validation. A
// rebuild with no viewer in its document room has no signal recipient and is
// therefore not eagerly loaded here.
type ProbeDocument = { name: string; basePath?: string }

export function startRuntimeErrorProbe(document: ProbeDocument): RuntimeProbeSubscription {
  if (!hasRuntimeProbeBasePath(document)) return Object.assign(() => {}, { setPaused: () => {} })
  return subscribeRuntimeProbe(document, {
    onReload: onReloadSignal,
    isConnected: isSignalConnected,
    fetchManifest: fetchDocumentManifest,
    appendUrlToken: appendToken,
  })
}

export function useRuntimeErrorProbe(document: ProbeDocument, paused = false) {
  const { name, basePath } = document
  const subscription = useRef<RuntimeProbeSubscription | null>(null)
  const pausedRef = useRef(paused)
  // Dispose the old project's work before pause state for a new project can
  // resume it. Creation stays passive, after useSignalInit establishes identity.
  useLayoutEffect(() => () => {
    subscription.current?.()
    subscription.current = null
  }, [name, basePath])
  useLayoutEffect(() => {
    pausedRef.current = paused
    subscription.current?.setPaused(paused)
  }, [paused])
  useEffect(() => {
    const probe = startRuntimeErrorProbe({ name, basePath })
    subscription.current = probe
    probe.setPaused(pausedRef.current)
    return () => {
      if (subscription.current === probe) {
        probe()
        subscription.current = null
      }
    }
  }, [name, basePath])
}
