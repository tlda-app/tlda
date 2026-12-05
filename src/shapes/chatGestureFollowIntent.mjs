// chatGestureFollowIntent — the follow-engage/depart decision for gesture-driven
// chat scroll moves, extracted pure so the decision is unit-testable. The
// component keeps the refs, the settle timer, and the mode write; this module
// owns only which transition a gesture sample means.
//
// Inputs are signed distances above the tail (negative is past the bottom,
// still the bottom) plus the gesture's own direction. Model displacement
// (newBottom vs prevBottom) can be inverted by a clamp or by tail growth
// between samples while his hand keeps pushing down; the gesture sign cannot.

/**
 * @param {{newBottom:number, prevBottom:number, tailEps:number, departEps:number,
 *   following:boolean, gestureDown:boolean, gestureUp:boolean, settleArmed:boolean,
 *   horizontalPan?:boolean}} sample
 * @returns {'engage'|'arm-departure'|'none'}
 */
export function decideGestureFollowIntent(sample) {
  const { newBottom, prevBottom, tailEps, departEps, following, gestureDown, gestureUp, settleArmed, horizontalPan = false } = sample
  // Engage on the hand's direction, not the model's displacement: a downward
  // gesture absorbed whole by the tail clamp (no-op), corrected up onto the
  // edge from an overshoot (reads upward), or masked by tail growth between
  // samples (reads as retreating) is still bottom-bound when it lands in the
  // region. Displacement-only stranding is the captured dead state: parked at
  // the edge with follow off, every further downward gesture clamps to a
  // no-op, intent never re-evaluates, and only up-then-down escapes.
  if (newBottom <= tailEps && (newBottom < prevBottom || gestureDown)) return 'engage'
  // Departure needs his hand moving up. Tail growth under a downward push
  // reads as retreating displacement; without the gesture guard it would arm
  // (and commit) a departure against a bottom-bound hand.
  // A horizontal-dominant wheel is a pan, not a scroll: its vertical drift
  // moves the list a few pixels and must not read as leaving the bottom.
  if (newBottom > departEps && newBottom > prevBottom && following && !settleArmed && gestureUp && !horizontalPan) {
    return 'arm-departure'
  }
  return 'none'
}
