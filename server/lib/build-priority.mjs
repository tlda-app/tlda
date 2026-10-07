/**
 * Portable queue labels for the three build lanes. The transport realizes them
 * with the host's reversible scheduling mechanism.
 *
 *   viewed build:       0  (normal scheduling class)
 *   comms:              0  (normal)
 *   search:            10  (nice value set by fleet-search-client.mjs)
 *   utility build:      5  (Darwin QoS clamp `utility`, via `taskpolicy -c`)
 *   background build:  19  (Darwin background scheduling class)
 *
 * Measured 2026-10-07 on the iMac (M1, same heavy quarto render): normal
 * 3.0s, utility clamp 3.0–3.6s, `taskpolicy -b` 10.5–15.3s with user time
 * itself tripling — background exile to efficiency cores, not mere
 * descheduling. Utility is the middle rung: full speed with background
 * etiquette. Value 5 is chosen because no current producer emits it:
 * 0 and 19 are the viewed/background lanes and 10 is the queue default,
 * so every other nonzero value keeps its legacy background meaning and
 * no default changes by introducing the rung.
 *
 * Ordinary nice values cannot implement promotion: after an unprivileged
 * process lowers itself, macOS refuses to raise it again. On Darwin the build
 * transport therefore uses the reversible PRIO_DARWIN_BG class through
 * `taskpolicy -b/-B`, applying it to the worker and every extant process in
 * its group. Promotion and demotion keep the same process, slot, and rendered
 * units. Viewed-first queue order handles builds that have not started yet.
 */

export const VIEWED_BUILD_OS_PRIORITY = 0
export const UTILITY_BUILD_OS_PRIORITY = 5
export const BACKGROUND_BUILD_OS_PRIORITY = 19

// A build this small renders in seconds and is what an interactive
// edit→shown cycle waits on. Bulk stays background. The count is files
// changed by the built revision (one-word edits touch one); the liveRoots
// form covers callers that already hold the snapshot.
export const SMALL_BUILD_MAX_FILES = 2

export function osPriorityForViewed(isViewed) {
  return isViewed ? VIEWED_BUILD_OS_PRIORITY : BACKGROUND_BUILD_OS_PRIORITY
}

export function isSmallBuild(liveRoots) {
  return isSmallFileChange(Array.isArray(liveRoots) ? liveRoots.length : 0)
}

export function isSmallFileChange(count) {
  return Number.isInteger(count) && count > 0 && count <= SMALL_BUILD_MAX_FILES
}

// The transport's scheduling mode for a numeric osPriority. Unknown nonzero
// values keep their legacy background meaning, so introducing the utility
// rung changes nothing for existing producers (notably the queue default).
export function priorityMode(value) {
  const n = Number(value ?? 0)
  if (!(n > 0)) return 'foreground'
  if (n === UTILITY_BUILD_OS_PRIORITY) return 'utility'
  return 'background'
}

// Post-spawn priority-frame decision for the executor. While a measured
// small build holds utility, background re-assertions are held and
// everything else (including foreground promotions) applies; before the
// worker spawns the frame defers to the pending slot.
export function smallUtilityHold({ held, hasHandle, value }) {
  if (held && hasHandle && priorityMode(value) === 'background') return 'hold'
  if (hasHandle) return 'apply'
  return 'defer'
}
