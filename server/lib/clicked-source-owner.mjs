// A file click must resolve ownership before any daemon stages or submits it.
// Negative membership is an answer from one checkout, not from the project.

// The ownership question is a git lookup. The adoption is not: the daemon
// stages the file, settles the checkout and waits for the server to admit the
// proposal, and a settle has measured 102-107 s on a small deck project
// (testing, 2026-11-09). A wait shorter than that told the author a
// successful adoption had failed.
export const OWNERSHIP_LOOKUP_TIMEOUT_MS = 120_000
export const ADOPTION_TIMEOUT_MS = 600_000

// The checkout of `project` that holds `path`, asked of every daemon bound to
// it: `{ key, answer }` with the daemon's `repo-path` answer, or null after a
// completed negative lookup. Ambiguous or unverifiable ownership throws.
export async function clickedSourceOwner({ project, path, bindings, isConnected, send }) {
  const keys = [...new Set(bindings.map(binding => binding.daemonKey))]
  if (!keys.length) return null
  const answers = await Promise.all(keys.map(async key => {
    try {
      if (!isConnected(key)) throw new Error('daemon disconnected')
      const answer = await send(key, { operation: 'repo-path', path, project }, { timeoutMs: OWNERSHIP_LOOKUP_TIMEOUT_MS })
      if (typeof answer?.inRepo !== 'boolean') throw new Error('membership response has no inRepo result')
      return { key, answer }
    } catch (error) { return { key, error: error.message } }
  }))
  const owners = answers.filter(item => item.answer?.inRepo)
  if (owners.length > 1) throw Object.assign(new Error(`${project}: live file ${path} has ambiguous checkout ownership: ${owners.map(item => item.key).join(', ')}; nothing adopted`), { status: 409 })
  const failures = answers.filter(item => item.error)
  if (failures.length) throw Object.assign(new Error(`${project}: cannot verify ownership of live file ${path}: ${failures.map(item => `${item.key}: ${item.error}`).join('; ')}; uploaded bytes were not substituted`), { status: 503 })
  return owners[0] || null
}

export async function adoptClickedSourceDocument({ project, path, bindings, isConnected, send }) {
  // A sender's absolute attachment path need not belong to any checkout.
  // Only a completed negative lookup permits the caller to file the upload;
  // an unavailable or ambiguous owner still refuses the operation.
  const owner = await clickedSourceOwner({ project, path, bindings, isConnected, send })
  if (!owner) return null
  try {
    if (!isConnected(owner.key)) throw new Error('daemon disconnected after ownership lookup')
    // Deliberately use the verified key, not the generic first-answer router.
    const adopted = await send(owner.key, { operation: 'adopt-document', path, project }, { timeoutMs: ADOPTION_TIMEOUT_MS })
    if (!adopted?.tracked || !adopted.path || !adopted.submission?.ok || !adopted.submission.revision) {
      throw new Error(`adoption was not submitted: ${JSON.stringify(adopted?.submission || adopted)}`)
    }
    return { ...adopted, wasTracked: owner.answer.tracked === true }
  } catch (error) {
    throw Object.assign(new Error(`${project}: verified owner ${owner.key} could not adopt live file ${path}: ${error.message}; uploaded bytes were not substituted`), { status: 502 })
  }
}
