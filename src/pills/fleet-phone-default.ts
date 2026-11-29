export function isPhoneFleetDefaultViewport({
  width,
  height,
  pointerCoarse,
  maxTouchPoints,
}: {
  width: number
  height: number
  pointerCoarse: boolean
  maxTouchPoints: number
}): boolean {
  if (!Number.isFinite(width) || !Number.isFinite(height)) return false
  const hasPhoneInputCapability = pointerCoarse || maxTouchPoints > 0
  if (!hasPhoneInputCapability) return false
  const shortSide = Math.min(width, height)
  const longSide = Math.max(width, height)
  return shortSide <= 600 && longSide <= 950
}

export function selectAutoFleetDefaultLayout({
  automatedSession,
  phoneViewport,
  ownedFleetShapeCount,
}: {
  automatedSession: boolean
  phoneViewport: boolean
  ownedFleetShapeCount: number
}): 'single-chat' | '3-col' | null {
  if (ownedFleetShapeCount !== 0) return null
  // A phone viewport gets what a phone person gets, automated or not. An
  // automated session at any other size gets `3-col`, which a desktop person
  // is not given by default (Skip, 2026-11-29: "the app obviously should give
  // a test session a layout").
  if (phoneViewport) return 'single-chat'
  if (automatedSession) return '3-col'
  return null
}
