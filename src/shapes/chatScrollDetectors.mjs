// Pure step functions for the two chat-scroll detectors (Skip, 10/1: the tab
// must name the bug itself). No DOM, no React, no clock — `now` is injected
// so the units drive time deterministically. FleetChatShape owns the refs,
// calls the note* hooks at the machinery sites, and emits log.metric on a
// returned event. Nothing here is read for control flow, only for telemetry.

// Down-then-up while following: an arrival carries the view down and a later
// list move pushes it back up. The down leg must be real (>= minDownPx), the
// flip must land near a commit (<= commitWindowMs) and away from his hand
// (>= gestureQuietMs since gesture input), while still following.
export function createReversalDetector(opts = {}) {
  const {
    commitWindowMs = 1500,
    gestureQuietMs = 500,
    minDownPx = 8,
    cooldownMs = 5000,
    now = () => Date.now(),
  } = opts
  const s = {
    lastTop: null,
    lastDir: 0, // 1 = view moving down-list, -1 = up-list
    downPx: 0,
    lastCommitAt: Number.NEGATIVE_INFINITY,
    lastCommitKind: '',
    lastCommitGrowthPx: 0,
    lastGestureAt: Number.NEGATIVE_INFINITY,
    lastEmitAt: Number.NEGATIVE_INFINITY,
  }
  return {
    noteCommit(kind, growthPx = 0) {
      s.lastCommitAt = now()
      s.lastCommitKind = kind
      s.lastCommitGrowthPx = growthPx
    },
    noteGesture() {
      s.lastGestureAt = now()
    },
    noteSample({ top, tail, following }) {
      const t = now()
      if (s.lastTop == null) {
        s.lastTop = top
        return null
      }
      const d = top - s.lastTop
      s.lastTop = top
      const dir = d > 0.5 ? 1 : d < -0.5 ? -1 : 0
      if (dir === 0) return null
      if (dir === 1) {
        if (s.lastDir !== 1) s.downPx = 0
        s.downPx += d
        s.lastDir = 1
        return null
      }
      // Up-leg. A flip off a real down-leg is the anomaly; anything else
      // just re-arms the tracker.
      const flipped = s.lastDir === 1
      const downPx = s.downPx
      s.lastDir = -1
      s.downPx = 0
      if (
        !flipped ||
        !following ||
        downPx < minDownPx ||
        t - s.lastCommitAt > commitWindowMs ||
        t - s.lastGestureAt < gestureQuietMs ||
        t - s.lastEmitAt < cooldownMs
      ) {
        return null
      }
      s.lastEmitAt = t
      return {
        downPx,
        firstUpPx: -d,
        commitKind: s.lastCommitKind,
        commitGrowthPx: s.lastCommitGrowthPx,
        commitAgeMs: t - s.lastCommitAt,
        tailGapPx: tail - top,
      }
    },
  }
}

// In the bottom region but follow stays off: the stranded state behind
// "scroll back up and scroll down again". Two triggers share one cooldown:
// his own gesture samples landing in-region without re-engaging (needs dwell,
// one parked sample is not a failure), and an arrival commit finding the
// reader in-region but off (arrivals piling below an unmoving viewport).
export function createEngageWatcher(opts = {}) {
  const {
    dwellMs = 1000,
    minSamples = 3,
    cooldownMs = 10000,
    now = () => Date.now(),
  } = opts
  const s = {
    samples: 0,
    firstAt: 0,
    lastNewBottom: 0,
    lastEmitAt: Number.NEGATIVE_INFINITY,
  }
  const reset = () => {
    s.samples = 0
    s.firstAt = 0
  }
  return {
    reset,
    noteGestureSample({ inRegion, following, newBottom }) {
      if (following || !inRegion) {
        reset()
        return null
      }
      const t = now()
      if (s.samples === 0) s.firstAt = t
      s.samples += 1
      s.lastNewBottom = newBottom
      if (s.samples < minSamples || t - s.firstAt < dwellMs) return null
      if (t - s.lastEmitAt < cooldownMs) return null
      s.lastEmitAt = t
      return {
        reason: 'in-region-without-engage',
        dwellMs: t - s.firstAt,
        samples: s.samples,
        newBottomPx: newBottom,
      }
    },
    noteArrivalWhileOff({ bottomDistance, eps, pendingDeparture, commitKind }) {
      if (pendingDeparture || bottomDistance > eps) return null
      const t = now()
      if (t - s.lastEmitAt < cooldownMs) return null
      s.lastEmitAt = t
      return {
        reason: 'arrivals-piling',
        bottomDistancePx: bottomDistance,
        commitKind,
      }
    },
  }
}
