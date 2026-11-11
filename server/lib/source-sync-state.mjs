// "Your save was not published", computed when a reader asks, from what each
// binding's daemon reads in its checkout and what this server holds. Nothing
// records it: a stored mark outlived its cause (nsw-precision-nov05,
// 2026-11-11, 6½ hours) because only the process that raised it could clear it.
//
// A save has not reached its project when, for some binding:
//   (a) the checkout is not on its work branch, so nothing it holds is sent;
//   (b) it holds something no proposal carries, and no settle is running;
//   (c) its last proposal neither reached this server's journal nor is in its
//       accepted head: the push was refused, or never arrived.
// A daemon that is not connected, or cannot answer, makes the answer unknown,
// which is not a refusal: `ok` stays true and the reason is said quietly.
// The server's own failure to restore a publication is reported while its
// kept transaction is on disk.
export async function projectSyncHealth(project, { bindings = [], connected, askDaemon, reached, keptPublications = () => [] }) {
  const kept = await keptPublications()
  if (kept.length) {
    return {
      ok: false,
      sync: 'publication-kept',
      error: `${project}: publication transaction ${kept.join(', ')} could not be restored; it is kept on disk and may hold the previous output`,
    }
  }
  const unknown = []
  for (const binding of bindings) {
    if (!connected(binding.daemonKey)) {
      unknown.push(`the daemon for this checkout (${binding.daemonKey}) is not connected`)
      continue
    }
    let state
    try {
      state = await askDaemon(binding.daemonKey, project)
    } catch (error) {
      unknown.push(`${binding.daemonKey} could not say: ${error?.message || error}`)
      continue
    }
    if (state?.state === 'saving') continue
    if (state?.state !== 'read') {
      unknown.push(state?.reason || `${binding.daemonKey} gave no reading`)
      continue
    }
    if (!state.onWorkBranch) return { ok: false, sync: 'not-on-work-branch', error: state.reason }
    if (state.unproposed) {
      return { ok: false, sync: 'unproposed', error: `${project}: your save was not published: this checkout holds changes no save has sent` }
    }
    if (state.lastProposal && !(await reached(state.lastProposal))) {
      return {
        ok: false,
        sync: 'not-accepted',
        error: `${project}: your save was not published: this server did not accept the checkout's last save (${String(state.lastProposal).slice(0, 12)})`,
      }
    }
  }
  return unknown.length ? { ok: true, sync: 'unknown', reason: unknown.join('; ') } : { ok: true, sync: 'published' }
}
