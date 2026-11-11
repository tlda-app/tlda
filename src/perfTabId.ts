// One ephemeral page-runtime identifier, shared by the existing profile and
// metric streams. Never persisted or derived from a user/device fingerprint.
export const perfTabId = globalThis.crypto?.randomUUID?.()
  ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`

// One page-runtime session across the canvas, CPU and connection instruments.
export const perfSessionId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
