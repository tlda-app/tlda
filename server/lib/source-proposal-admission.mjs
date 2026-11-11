import { requireSourceOperation } from '../../shared/teaching-guard.mjs'
import { projectRevisionStatus } from './project-revision-status.mjs'

export function createSourceProposalAdmissionHandler({
  parseDaemonProposalRef, sourceLifecycleStore, listProposalRefs, admitProposal,
  updateProject, recordServerPerfEvent, performanceNow = () => performance.now(), nowMs = () => Date.now(),
  log = message => console.warn(message), slowThresholdMs = 50,
  checkExplicitOperation = requireSourceOperation,
  onAdmitted = () => {},
}) {
  return async function handleSourceProposalAdmission(ws, msg, context = {}) {
    const { project, ref, revision } = msg
    const receivedAt = context.receivedAt ?? performanceNow()
    const startedAt = performanceNow()
    const stages = []
    let activeStage = 'validation'
    let proposalCount = null
    let proposalFound = false
    let hasCurrentLifecycle = false
    const timed = async (stage, fn) => {
      activeStage = stage
      const start = performanceNow()
      try { return await fn() } finally { stages.push({ stage, durationMs: performanceNow() - start }) }
    }
    let ok = false
    let error = null
    let submissionId = null
    try {
      const operation = msg.explicitOperation && msg.explicitOperation !== 'edit' ? msg.explicitOperation : msg.retry_terminal === true ? 'rebuild' : msg.explicitOperation
      await checkExplicitOperation(operation, msg.teaching || {}, project)
      const parsed = parseDaemonProposalRef(ref, ws._daemonKey)
      if (!parsed || parsed.revision !== revision) throw new Error(`invalid proposal ref for ${ws._daemonKey || 'unknown daemon'}`)
      const lifecycle = await timed('lifecycle-store', () => sourceLifecycleStore(project))
      const git = await timed('git-repository', () => lifecycle.gitRepository())
      const proposals = await timed('proposal-enumeration', () => listProposalRefs(git.gitDir))
      proposalCount = proposals.length
      const proposal = proposals.find(item => item.ref === ref && item.revision === revision)
      proposalFound = !!proposal
      if (!proposal) throw new Error(`${project}: proposal ref is not present`)
      const lifecycles = lifecycle.listRevisionLifecycles(project)
      hasCurrentLifecycle = lifecycles.some(item => item.sourceRevision === revision)
      // The accepted head, already built, proposed again is unchanged: nothing
      // to queue. A daemon re-proposes its retained revision after each
      // restart, and once those were admitted (326f4d825) every testing deploy
      // rebuilt about 13 idle projects whose old queue rows had been pruned.
      // An explicit rerun (retry_terminal) still queues.
      const head = projectRevisionStatus(lifecycles)
      if (msg.retry_terminal !== true && head.sourceRevision === revision && head.build?.state === 'built') {
        if (msg.id) ws.send(JSON.stringify({ id: msg.id, result: { ok: true, project, revision, submissionId: null, state: 'complete', startedOnce: true, terminalReason: null, lifecyclePresent: true, unchanged: true } }))
        ok = true
        return
      }
      const row = await timed('queue-admission', () => admitProposal({ project, ...proposal, ...(msg.retry_terminal === true ? { kind: 'rebuild' } : {}) }, { retryTerminal: msg.retry_terminal === true || !hasCurrentLifecycle }))
      submissionId = row.id
      // Stamp who caused this revision, so the build card can be addressed to
      // them. `resolveEditedBy` reads exactly this pair and requires it inside a
      // ten-minute window; nothing had written it since f6d0f9089 on 08-20, so it
      // returned null for every project and no agent had received a build card
      // since 08-21. The daemon resolves the name from its own edit records --
      // see resolveProposalEditor in bin/fleet-daemon.mjs -- and this is where it
      // lands.
      //
      // Best-effort on purpose: a failed stamp costs a name on a chat message,
      // and must not fail an admission that already succeeded.
      if (msg.editedBy) {
        try {
          await timed('attribution', () => updateProject(project, { lastEditedBy: msg.editedBy, lastEditedByAt: nowMs() }))
        } catch (e) {
          // Swallowed deliberately: the admission above already SUCCEEDED and the
          // revision is durable. Rethrowing would turn a missing name on a chat
          // message into a failed push the daemon then retries.
          console.error(`[${project}] recording edit attribution failed: ${e.message}`)
        }
      }
      if (msg.id) ws.send(JSON.stringify({ id: msg.id, result: { ok: true, project, revision, submissionId: row.id, state: row.state, startedOnce: row.started_once === 1, terminalReason: row.terminal_reason || null, lifecyclePresent: hasCurrentLifecycle } }))
      ok = true
    } catch (e) {
      error = e
      if (msg.id) ws.send(JSON.stringify({ id: msg.id, error: e.message }))
    } finally {
      // The admission record is how a server-side admission is tied back to the
      // caller that sent it: the RPC id echoes the caller's in-flight request,
      // the recorded UTC time places the event in an interval, and the socket
      // identity names the daemon connection generation it arrived on.
      const detail = { project, ref, revision, requestId: msg.id, recordedAtUtc: new Date(nowMs()).toISOString(), daemonKey: ws._daemonKey, bootId: ws._bootId, connectionAttemptId: ws._connectionAttemptId, wsSessionId: ws._wsSessionId, queuedMs: startedAt - receivedAt, totalMs: performanceNow() - receivedAt, stages, proposalCount, proposalFound, hasCurrentLifecycle, ...(submissionId ? { submissionId } : {}), ok, ...(error ? { error: error.message, errorStage: activeStage } : {}) }
      recordServerPerfEvent('source-proposal-admit', detail)
      // An addressed admission always persists its line: a fast success here can
      // still be the receipt for a caller that timed out, and the perf ring is
      // too small for that join to wait on. Unaddressed fast frames stay quiet.
      if (msg.id || !ok || detail.totalMs >= slowThresholdMs) log(`[source-proposal-admit] ${JSON.stringify(detail)}`)
      // Best effort: the admission already succeeded.
      if (ok) {
        try { onAdmitted({ project, daemonKey: ws._daemonKey }) } catch (e) {
          log(`[source-proposal-admit] ${project}: telling readers the sync state changed failed: ${e.message}`)
        }
      }
    }
  }
}

export function createSourceProposalAdmissionDispatcher(dispatch, onError = () => {}, performanceNow = () => performance.now()) {
  const chains = new Map()
  return function enqueue(msg, context = {}) {
    const receivedAt = context.receivedAt ?? performanceNow()
    const project = String(msg.project || '')
    const previous = chains.get(project) || Promise.resolve()
    const current = previous.then(() => dispatch(msg, { receivedAt })).catch(onError)
    chains.set(project, current)
    void current.finally(() => { if (chains.get(project) === current) chains.delete(project) })
    return current
  }
}

export function createSourceProposalAdmissionConnectionDispatcher({ ws, handleEnvelope, handler, onHandlerError, onDispatchError, performanceNow = () => performance.now() }) {
  // Queue wait for the shared per-envelope dispatch diagnostics: the inner
  // dispatcher stamps context.receivedAt at enqueue time, so the gap to now
  // is this frame's wait behind earlier frames on the same project chain.
  const dispatch = (msg, context = {}) => handleEnvelope(ws, msg, (handlerWs, handlerMsg) => handler(handlerWs, handlerMsg, context), {
    onHandlerError,
    queueWaitMs: performanceNow() - (context.receivedAt ?? performanceNow()),
  })
  return createSourceProposalAdmissionDispatcher(dispatch, onDispatchError, performanceNow)
}
