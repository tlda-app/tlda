// The presentation strip's horizontal spacing: slides `width` authored px
// wide, one column every width * (1 + gap). The canvas lays decks out with it
// (src/loaders/deckLayout.ts) and the capture finds a mark's slide with it
// (mcp-server/lib/deck-annotation-overlay.mjs), so both read it from here.

export const DEFAULT_DECK_GAP = 0.5

export function deckColumnStride(width, gap = DEFAULT_DECK_GAP) {
  return width * (1 + gap)
}
