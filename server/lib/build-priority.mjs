/**
 * Portable queue labels for the two build lanes. The transport realizes them
 * with the host's reversible scheduling mechanism.
 *
 *   viewed build:       0  (normal scheduling class)
 *   comms:              0  (normal)
 *   search:            10  (nice value set by fleet-search-client.mjs)
 *   background build:  19  (Darwin background scheduling class)
 *
 * Ordinary nice values cannot implement promotion: after an unprivileged
 * process lowers itself, macOS refuses to raise it again. On Darwin the build
 * transport therefore uses the reversible PRIO_DARWIN_BG class through
 * `taskpolicy -b/-B`, applying it to the worker and every extant process in
 * its group. Promotion and demotion keep the same process, slot, and rendered
 * units. Viewed-first queue order handles builds that have not started yet.
 */

export const VIEWED_BUILD_OS_PRIORITY = 0
export const BACKGROUND_BUILD_OS_PRIORITY = 19

export function osPriorityForViewed(isViewed) {
  return isViewed ? VIEWED_BUILD_OS_PRIORITY : BACKGROUND_BUILD_OS_PRIORITY
}
