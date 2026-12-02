/**
 * When a press may open the on-screen keyboard. On a tablet, focusing a text
 * field opens the keyboard, so only a press on a text field itself may focus
 * one (Skip's S11, 2026-12-02: the keyboard "pops up on some but not all canvas
 * taps, not only when clicking into a text field").
 */

/** A finger or pen, not a mouse: such a press must not move focus into a text field by itself. */
export function isFingerOrPen(pointerType: string | undefined | null): boolean {
  return !!pointerType && pointerType !== 'mouse'
}

/** A press in the composer's input area takes the field only on the text row itself. */
export function pressIsOnTextRow(clientY: number, row: { top: number; bottom: number }): boolean {
  return clientY >= row.top && clientY <= row.bottom
}

/** Quoted bullets that ask this chat to start dictating: those chosen with a mouse, from an agent this chat writes to. */
export function bulletsAskForDictation(bullets: readonly { owner?: string; touch?: boolean }[], targets: readonly string[]): boolean {
  return bullets.some(b => !!b.owner && targets.includes(b.owner) && !b.touch)
}
