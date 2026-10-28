export type VoiceBackendOption = { value: string; label: string; available: boolean }

/** Retry discovery only; this never opens a microphone or changes the backend. */
export function createVoiceBackendProbe({
  onBackends,
  onError,
  fetchImpl = fetch,
  retryMs = 2000,
  timeoutMs = 10000,
}: {
  onBackends: (backends: VoiceBackendOption[]) => void
  onError: () => void
  fetchImpl?: typeof fetch
  retryMs?: number
  timeoutMs?: number
}) {
  let disposed = false
  let busy = false
  let retry: ReturnType<typeof setTimeout> | undefined
  let timeout: ReturnType<typeof setTimeout> | undefined
  let controller: AbortController | undefined

  async function refresh() {
    if (disposed || busy) return
    clearTimeout(retry)
    retry = undefined
    busy = true
    controller = new AbortController()
    timeout = setTimeout(() => controller?.abort(), timeoutMs)
    try {
      const response = await fetchImpl('/api/voice/backends', { signal: controller.signal })
      if (!response.ok) throw new Error(`Voice backend discovery returned HTTP ${response.status}`)
      const data = await response.json()
      if (!Array.isArray(data?.backends)) throw new Error('Voice backend discovery returned no backend list')
      if (!disposed) onBackends(data.backends)
    } catch {
      if (!disposed) {
        onError()
        retry = setTimeout(() => { void refresh() }, retryMs)
      }
    } finally {
      clearTimeout(timeout)
      timeout = undefined
      controller = undefined
      busy = false
    }
  }

  return {
    refresh,
    dispose() {
      disposed = true
      clearTimeout(retry)
      clearTimeout(timeout)
      controller?.abort()
    },
  }
}
