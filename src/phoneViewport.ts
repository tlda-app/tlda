export interface PhoneViewportWindow {
  innerWidth?: number
  innerHeight?: number
  visualViewport?: { width?: number; height?: number } | null
  matchMedia?: ((query: string) => { matches: boolean }) | undefined
}

export interface PhoneViewportNavigator {
  maxTouchPoints?: number
}

export function isPhoneViewport(
  win: PhoneViewportWindow | undefined = typeof window !== 'undefined' ? window : undefined,
  nav: PhoneViewportNavigator | undefined = typeof navigator !== 'undefined' ? navigator : undefined,
): boolean {
  if (!win) return false
  const hasTouchOrCoarsePointer =
    (nav?.maxTouchPoints ?? 0) > 0 ||
    !!win.matchMedia?.('(pointer: coarse)').matches ||
    !!win.matchMedia?.('(any-pointer: coarse)').matches
  if (!hasTouchOrCoarsePointer) return false
  const w = win.visualViewport?.width || win.innerWidth
  const h = win.visualViewport?.height || win.innerHeight
  if (typeof w === 'number' && typeof h === 'number' && Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
    if (Math.min(w, h) <= 600) return true
  }
  return !!win.matchMedia?.('(max-width: 600px), (max-height: 600px)').matches
}
