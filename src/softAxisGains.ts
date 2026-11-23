/**
 * Soft directional lock (Skip, "Soften pan mode axis lock", 2026-06-30).
 *
 * Feed each movement delta; the returned gains damp the off-axis component
 * once recent travel is clearly along one axis, and leave diagonal motion
 * free. Each caller owns its own estimate.
 */
const AXIS_EMA_ALPHA = 0.25
const AXIS_FREE_BAND = 0.15
const AXIS_LOCK_SHARPNESS = 1.4

const AXIS_EMA_EPSILON = 0.001

function smoothstep(t: number) {
  const x = Math.max(0, Math.min(1, t))
  return x * x * (3 - 2 * x)
}

export function createSoftAxisGains() {
  let axisEmaX = 0
  let axisEmaY = 0
  return {
    reset() {
      axisEmaX = 0
      axisEmaY = 0
    },
    gains(dx: number, dy: number) {
      const adx = Math.abs(dx)
      const ady = Math.abs(dy)

      axisEmaX = axisEmaX * (1 - AXIS_EMA_ALPHA) + adx * AXIS_EMA_ALPHA
      axisEmaY = axisEmaY * (1 - AXIS_EMA_ALPHA) + ady * AXIS_EMA_ALPHA

      const total = axisEmaX + axisEmaY
      if (total <= AXIS_EMA_EPSILON) return { gx: 1, gy: 1 }

      const r = axisEmaX / total
      const low = 0.5 - AXIS_FREE_BAND
      const high = 0.5 + AXIS_FREE_BAND

      if (r >= low && r <= high) return { gx: 1, gy: 1 }

      if (r > high) {
        const t = ((r - high) / (1 - high)) * AXIS_LOCK_SHARPNESS
        return { gx: 1, gy: 1 - smoothstep(t) }
      }

      const t = ((low - r) / low) * AXIS_LOCK_SHARPNESS
      return { gx: 1 - smoothstep(t), gy: 1 }
    },
  }
}
