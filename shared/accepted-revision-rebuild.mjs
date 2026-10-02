export async function rebuildAcceptedRevisionAndWait(request, project, revision, onStatus = () => {}) {
  if (!project || typeof revision !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision)) {
    throw new Error('project and a full accepted source revision are required')
  }
  const path = `/api/projects/${encodeURIComponent(project)}/build/accepted-revision`
  const admission = await request('POST', path, { revision })
  if (admission.project !== project || admission.revision !== revision || !Number.isSafeInteger(admission.submissionId) || admission.submissionId < 1) {
    throw new Error(`${project}: retry admission did not identify the requested revision and submission`)
  }
  onStatus(admission)
  const query = new URLSearchParams({ revision, submissionId: String(admission.submissionId) })
  for (;;) {
    const outcome = await request('GET', `${path}?${query}`)
    if (outcome.project !== project || outcome.revision !== revision || outcome.submissionId !== admission.submissionId) {
      throw new Error(`${project}: retry status did not match submission ${admission.submissionId} for ${revision}`)
    }
    onStatus(outcome)
    if (outcome.terminal) {
      if (outcome.ok !== true) throw new Error(outcome.error || `${project}: submission ${admission.submissionId} ended ${outcome.state} without success`)
      return outcome
    }
    await new Promise(resolve => setTimeout(resolve, 2000))
  }
}
