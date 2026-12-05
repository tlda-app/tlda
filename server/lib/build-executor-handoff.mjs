import { existsSync, statSync } from 'node:fs'
import { relative, sep } from 'node:path'

import { EXECUTOR_PATH_ARGUMENTS, colocatedPublishStagePath } from './build-executor-protocol.mjs'
import { cloneTree } from './tree-clone.mjs'
import { buildFormatOf } from '../../shared/document-roots.mjs'

/**
 * The instance's address on the executor's rsync module.
 *
 * The worker's instance lands under the module (the executor points its temp
 * there), so the address is the module-relative path in rsync's own
 * separators. Anything else — an absolute path, a `..` escape, an instance
 * the worker put somewhere the daemon does not serve — is refused rather
 * than sent: the server would rsync the wrong tree, or no tree, and publish
 * the confusion.
 */
export function rsyncInstanceName(rsyncParent, instanceProject) {
  if (!rsyncParent) throw new Error('the executor serves no rsync module, so this instance has no address')
  const name = relative(rsyncParent, instanceProject).split(sep).join('/')
  if (!name || name === '.' || name.startsWith('../') || name.includes('/../') || name.startsWith('/')) {
    throw new Error(`build instance is outside the rsync module: ${instanceProject}`)
  }
  return name
}

/**
 * The executor's side of a path-bearing worker RPC.
 *
 * The worker names paths on the executor's filesystem; the server cannot read
 * them — or, co-located, must not be told them. This is the one place that
 * decides how a build instance crosses to the server, so adding a transfer is
 * a change HERE rather than a second handoff that can drift from the first.
 *
 * Two cases:
 *
 * - `job.stagePath` (co-located): the server named a staging base in the
 *   job, on the filesystem both ends share. The executor clones the instance
 *   into the per-publish directory derived from it and the RPC id, and
 *   forwards the message with `staged: true`. The server substitutes its OWN
 *   derived path — the executor never names a path the server reads, so the
 *   machine-boundary trust rule survives co-location unchanged.
 * - otherwise (network): the executor answers the instance's rsync address
 *   and the server pulls it with `rsync -az` into its own staging.
 * - no instance at all: a failed build before materialization. Forwarded
 *   unchanged; the server nulls the path arguments itself.
 *
 * A failed clone answers the RPC as the failure it is, directly on the
 * worker's own channel. The worker is blocked awaiting this RPC; leaving it
 * to its own deadline would report a timeout for what was a disk error,
 * answering over the server socket would be dropped by the relay for the
 * same silence, and forwarding the message as staged would publish a
 * half-filled tree.
 */
/**
 * The rsync daemon module config, as text. Pure so the suite can assert on
 * the lines that matter rather than on a daemon only production runs as root
 * (the executor boots a server on import, so the assertion lives here).
 *
 * `uid`/`gid` are load-bearing, not hygiene: the daemon runs as root, and
 * without them transfers run as nobody, which cannot enter the workers'
 * 0700 instance directories — every remote publish fails with
 * `change_dir … failed: Permission denied`. Measured on pic-dev 2026-09-29
 * with a scratch daemon and its own secret: 0700 refused (exit 23, the
 * production signature), 0755 served, and 0700 served once these two lines
 * were added. The module stays read-only and secret-gated; root only reads
 * instance trees back out.
 */
export function rsyncDaemonModuleConfig({ module, path, secretsFile }) {
  const uid = process.geteuid()
  // An unprivileged daemon already has the executor's identity and groups.
  const identity = uid === 0 ? [`  uid = ${uid}`, `  gid = ${process.getegid()}`] : []
  return [
    `[${module}]`,
    `  path = ${path}`,
    '  read only = yes',
    '  list = no',
    '  auth users = build',
    `  secrets file = ${secretsFile}`,
    '  hosts allow = *',
    ...identity,
    '',
  ].join('\n')
}

export function createHandoff({ job, send, cloneImpl = cloneTree, rsyncParent, onCache }) {
  const publications = new Map()

  function forwardPublication(message, channel, instanceProject, envelope) {
    // A reading refresh publishes the whole ordinary paper output as well.
    const items = message.a?.[5]
    const completePaper = buildFormatOf(job.project) === 'svg' && items?.includes('source') && items.includes('output')
    if (message.m === 'publishBuildInstance' && (!Array.isArray(items) || completePaper)) {
      publications.set(message.id, { instanceProject, channel })
    }
    send(envelope)
  }

  function fromServer(message, channel) {
    const publication = message.t === 'rpc-result' ? publications.get(message.id) : null
    const replyChannel = publication?.channel || channel
    if (publication) {
      publications.delete(message.id)
      if (message.ok === true && message.result?.published === true) {
        // The server has verified publication. Cache before releasing the
        // worker, which removes its instance when it receives this reply.
        // Superseded, refused and failed publications leave the old cache alone.
        try {
          const pending = onCache?.(publication.instanceProject)
          if (pending && typeof pending.then === 'function') {
            return pending
              .catch((error) => {
                console.error(`[build-executor] ${job.name}: could not cache the published tree: ${error.message}`)
              })
              .then(() => {
                replyChannel?.send?.(message)
              })
          }
        } catch (error) {
          // Publication already succeeded. A failed cache cannot undo it;
          // cacheFromInstance invalidates its marker before replacing bytes.
          console.error(`[build-executor] ${job.name}: could not cache the published tree: ${error.message}`)
        }
      }
    }
    replyChannel?.send?.(message)
  }

  // Async because the clone is: the executor's loop relays heartbeats and
  // RPCs while a staging runs, and a synchronous tree copy there is the same
  // stall the server's sync guard refuses. Messages without an instance pass
  // through before the first await, so the common path neither waits nor
  // reorders.
  async function fromWorker(message, channel) {
    const indices = EXECUTOR_PATH_ARGUMENTS[message.m]
    if (message.t === 'rpc' && indices) {
      const instanceProject = (message.a || [])[indices[0]]
      if (instanceProject && existsSync(instanceProject) && statSync(instanceProject).isDirectory()) {
        if (job.stagePath) {
          try {
            const started = Date.now()
            const publishStagePath = colocatedPublishStagePath(job.stagePath, message.id)
            const { method } = await cloneImpl(instanceProject, publishStagePath)
            console.log(`[build-executor] ${job.name}: staged the instance in ${Date.now() - started}ms (${method})`)
          } catch (error) {
            // Answered on the worker's OWN channel, not the server socket:
            // the server relays worker envelopes, it never answers them, so
            // an rpc-result sent there is dropped and the worker sits out
            // its 240s deadline for what was a disk error.
            console.error(`[build-executor] ${job.name}: could not stage the build instance: ${error.message}`)
            channel.send({ t: 'rpc-result', id: message.id, ok: false, error: `executor could not stage the build instance: ${error.message}` })
            return { workerChannel: channel }
          }
          forwardPublication(message, channel, instanceProject, { ...message, staged: true })
          return { workerChannel: channel }
        }
        let name
        try {
          name = rsyncInstanceName(rsyncParent, instanceProject)
        } catch (error) {
          // Same direction as the clone failure above: the worker's channel,
          // never the server socket, and loud on this end too.
          console.error(`[build-executor] ${job.name}: could not address the build instance: ${error.message}`)
          channel.send({ t: 'rpc-result', id: message.id, ok: false, error: error.message })
          return { workerChannel: channel }
        }
        forwardPublication(message, channel, instanceProject, { ...message, instance: { name } })
        return { workerChannel: channel }
      }
    }
    send(message)
    return { workerChannel: channel }
  }
  return { fromWorker, fromServer }
}
