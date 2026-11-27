export interface PhoneViewportWindow {
  innerWidth?: number
  innerHeight?: number
  visualViewport?: { width?: number; height?: number } | null
  matchMedia?: ((query: string) => { matches: boolean }) | undefined
}

export interface PhoneScreenWindow {
  screen?: { width?: number; height?: number } | null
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

/**
 * A phone by its screen: touch or a coarse pointer, and a screen no more than
 * 600px on its short side. Unlike isPhoneViewport, this does not read the
 * visual viewport, which an on-screen keyboard shrinks: a tablet with its
 * keyboard up has a visual viewport far under 600px high and is still a
 * tablet. The short side of the screen is the same in either orientation.
 */
export function isPhoneScreen(
  win: PhoneScreenWindow | undefined = typeof window !== 'undefined' ? window : undefined,
  nav: PhoneViewportNavigator | undefined = typeof navigator !== 'undefined' ? navigator : undefined,
): boolean {
  if (!win) return false
  const touch = (nav?.maxTouchPoints ?? 0) > 0 ||
    !!win.matchMedia?.('(pointer: coarse)').matches ||
    !!win.matchMedia?.('(any-pointer: coarse)').matches
  const w = win.screen?.width, h = win.screen?.height
  return touch && typeof w === 'number' && typeof h === 'number' && w > 0 && h > 0 && Math.min(w, h) <= 600
}
