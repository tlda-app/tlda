import type { CSSProperties } from 'react'

/** The full-screen, click-through layer the deck clicker (DeckNavControls) sits in. */
export const deckNavContainerStyle: CSSProperties = {
  position: 'fixed',
  inset: 0,
  zIndex: 'var(--tlda-z-top-control, 11000)' as unknown as number,
  pointerEvents: 'none',
  userSelect: 'none',
  WebkitUserSelect: 'none',
  touchAction: 'none',
  fontFamily: '-apple-system, BlinkMacSystemFont, sans-serif',
  fontSize: 14,
}
