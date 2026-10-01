/**
 * The wire between the server's remote build transport and a build executor.
 *
 * It carries the WORKER'S OWN ENVELOPES and invents no second protocol. What
 * `bin/build-worker.mjs` sends over IPC today — `t:'rpc'`, `t:'report'`,
 * `t:'heartbeat'`, `t:'done'` — is what travels here, and the server's relay in
 * `build-dispatch.mjs` reads it without knowing which transport delivered it.
 * The only frames defined here are the ones a machine boundary needs and a
 * `fork()` does not.
 *
 * Server -> executor:
 *   { t: 'job', job }            the first frame; nothing else precedes it.
 *                                  `job.stagePath` (co-located only) is the
 *                                  staging base the SERVER named, on the
 *                                  filesystem both ends share; each publish
 *                                  derives its own directory from it (below).
 *   { t: 'rpc-result', ... }     verbatim, straight to the worker
 *   { t: 'cancel' }              kill the worker's process group
 *   { t: 'setPriority', id, value } switch the worker process group between
 *                                  foreground and background scheduling class
 *
 * Executor -> server:
 *   { t: 'accepted' }            the job was understood; the worker is starting
 *   { t: 'priority-result', id, outcome } observed scheduling-class result
 *   <worker envelope>            verbatim, straight to onMessage — except the
 *                                  two path-bearing RPCs, which the executor
 *                                  annotates before forwarding:
 *     staged: true               co-located: the instance is cloned into the
 *                                  per-publish directory both ends derive
 *                                  from the job's stagePath and the RPC id
 *                                  (`colocatedPublishStagePath`); the server
 *                                  substitutes its OWN derived path, never
 *                                  one it was told.
 *     instance: { name }         network: the instance's path relative to the
 *                                  executor's rsync module; the server pulls
 *                                  it with `rsync -az` into its own staging.
 *   { t: 'exit', code, signal, output }
 *
 * A build instance is NOT on the control wire. Co-located it is cloned
 * through the shared filesystem; across boxes it moves over rsync — in both
 * cases into staging the server chose, and always before the atomic swap that
 * publishes it. The server is the party that decides where bytes land and
 * when it reads.
 *
 * What used to be here: the instance crossed as a tar over HTTP, pulled from
 * `/instance/<token>` into a fresh directory per build — ~1.5GB per build
 * with untar at 36 MB/s the slowest operation in the pipeline. Deleted for
 * `rsync -az` (Skip: "why are we tarring shit vs rsync").
 */

export const EXECUTOR_PROTOCOL_VERSION = 3

export function requireMatchingExecutorRevision(expected, actual) {
  if (!expected) throw new Error('server build revision is unavailable; refusing a remote build')
  if (!actual) throw new Error(`build executor did not report a revision; server is ${expected}`)
  if (actual !== expected) {
    throw new Error(`build executor revision ${actual} does not match server revision ${expected}`)
  }
}

// Path-bearing arguments, by RPC method and argument index. The executor names
// paths on ITS filesystem; every one of them has to be replaced with a path the
// server chose before the server acts on the message.
//
// This is a list rather than a guess at the call sites, so that adding an
// argument to one of these methods is a change somebody makes HERE, in the one
// place that records which arguments cross a machine boundary.
export const EXECUTOR_PATH_ARGUMENTS = Object.freeze({
  publishBuildInstance: [3],
  publishBuildDiagnostics: [1],
})

/**
 * The staging directory for ONE co-located publish RPC.
 *
 * A book build issues dozens of publishBuildInstance RPCs (per-unit plus
 * final) and each needs its own destination: cloning every publish into the
 * job's single stagePath collides on the second one, because `cloneTree`
 * refuses an existing destination. Both ends derive this path
 * deterministically from the server-named base and the worker RPC's id, so
 * no new frame crosses the wire and the executor still never names a path
 * the server reads.
 *
 * The id is validated, not trusted: the worker's ids are `nextRpcId++`
 * integers, and anything else here is a bug or tampering, not a publish.
 */
export function colocatedPublishStagePath(stagePath, rpcId) {
  if (!Number.isInteger(rpcId)) {
    throw new Error(`co-located publish RPC carries no integer id to stage under: ${JSON.stringify(rpcId)}`)
  }
  return `${stagePath}-${rpcId}`
}
