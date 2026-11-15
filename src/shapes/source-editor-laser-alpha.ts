export const DEFAULT_LASER_ALPHA = 0.85
export const LASER_ALPHA_STORAGE_KEY = 'tlda:source-editor-laser-alpha'

export function readLaserAlpha(storage?: Pick<Storage, 'getItem'> | null): number {
  const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null)
  if (!store) return DEFAULT_LASER_ALPHA
  try {
    const raw = store.getItem(LASER_ALPHA_STORAGE_KEY)
    if (raw === null || raw === '') return DEFAULT_LASER_ALPHA
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) return DEFAULT_LASER_ALPHA
    return Math.max(0, Math.min(1, parsed))
  } catch {
    return DEFAULT_LASER_ALPHA
  }
}

export function writeLaserAlpha(alpha: number, storage?: Pick<Storage, 'setItem'> | null) {
  const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null)
  if (!store) return
  try {
    const clamped = Math.max(0, Math.min(1, alpha))
    store.setItem(LASER_ALPHA_STORAGE_KEY, String(Math.round(clamped * 100) / 100))
  } catch {
    // Ignore storage errors.
  }
}
