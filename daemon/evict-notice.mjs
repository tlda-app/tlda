// What a `daemon-evict` frame means for the daemon reading it. Over the broker
// every daemon on an address reads every frame, so each one decides whether a
// notice is about itself.
//   'refused'  the server refused this daemon's hello: exit
//   'replaced' a newer boot took the address: exit
//   null       about another daemon: ignore
export function evictNoticeFor(msg, { bootId, installPath }) {
  // A refusal names the boot it refuses and, from a current server, the
  // install: another install that copied this daemon's boot is not this
  // daemon. A refusal naming no install is taken at its boot alone.
  if (msg.refused_boot_id != null && String(msg.refused_boot_id) === String(bootId)
    && (msg.refused_install_path == null || msg.refused_install_path === installPath)) return 'refused'
  // The newer daemon ignores the notice naming itself.
  if (msg.replaced_by_boot_id && String(msg.replaced_by_boot_id) !== String(bootId)) return 'replaced'
  return null
}

// The exit status for a daemon leaving on a notice. A refusal means this
// daemon did not start, so it exits 75 (EX_TEMPFAIL): launchd restarts it as
// before, and whoever started it by hand sees that it failed. Before, it
// exited 0 and a hand-started daemon stayed down with nothing saying so
// (2026-11-11 21:46-21:50Z). Being replaced by a newer boot is a clean exit.
export const REFUSED_EXIT_CODE = 75
export function exitCodeForEvictNotice(notice) {
  return notice === 'refused' ? REFUSED_EXIT_CODE : 0
}
