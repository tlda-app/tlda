import { spawnSync } from 'node:child_process'
import { readDaemonConfig } from '../agent-launch/permission-ledger.mjs'
import { setTimeout as sleep } from 'node:timers/promises'
import { getFleetServerUrl, getReadToken } from './config.mjs'
import { reviewDigest } from '../server/lib/reviewed-fleet-action.mjs'

export function inFleetWriterContext(env = process.env) {
  if (['FLEET_ID', 'FLEET_NAME', 'FLEET_HARNESS', 'FLEET_TMUX_SESSION'].some((key) => env[key])) return true
  if (!env.TMUX) return false
  // Same session lookup as the existing CLI's assertNotAgentContext.
  const socket = readDaemonConfig().tmuxSocket
  const tmux = spawnSync('tmux', [...(socket ? ['-L', socket] : []), 'display-message', '-p', '#S'], {
    encoding: 'utf8',
  })
  return tmux.status === 0 && tmux.stdout.trim().startsWith('fleet-')
}

// Transport only. No command or executable is accepted here. Whichever
// supported writer prepared the review holds its own private staged output.
function writerConnection() {
  const writer = process.env.FLEET_ID || process.env.FLEET_NAME
  if (!writer) throw new Error('The supported writer needs its fleet identity')
  const root = getFleetServerUrl().replace(/\/$/, '') + '/api/fleet/reviewed-actions'
  const token = process.env.TLDA_TOKEN_AGENT || getReadToken()
  async function call(path, body) {
    const response = await fetch(root + path, {
      redirect: 'error',
      headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    })
    const data = await response.json()
    if (!response.ok) throw new Error(data.error || 'Reviewed operation unavailable')
    return data
  }
  return { writer, call }
}

export async function inspectWriterReview(id, kind) {
  if (!/^[1-9][0-9]*$/.test(String(id))) throw new Error('Use a fleet review event ID')
  const { writer, call } = writerConnection()
  const { review } = await call('/' + id + '?inspect=1')
  if (
    review.manifest.kind !== kind ||
    review.digest !== reviewDigest(review.manifest) ||
    !['running', 'partial', 'unknown'].includes(review.state)
  )
    throw new Error('No unresolved writer claim for this operation')
  return {
    manifest: review.manifest,
    record: (observation) =>
      call('/' + id + '/reconcile', {
        writer,
        kind,
        digest: review.digest,
        expected: review.state,
        claimId: review.claim.id,
        observation,
      }),
  }
}

export async function requestWriterReview(manifest) {
  const { writer, call } = writerConnection()
  const digest = reviewDigest(manifest)
  const event = await call('', { writer, manifest })
  if (event.digest !== digest || !Number.isSafeInteger(event.id)) throw new Error('Review receipt differs')
  const path = '/' + event.id
  console.log('Waiting for the operator on fleet review ' + event.id + ' (' + digest + ')')
  let status = event
  while (status.state === 'pending') {
    await sleep(1000)
    status = await call(path)
    if (status.digest !== digest) throw new Error('Review digest changed')
  }
  if (status.state !== 'allowed') throw new Error('Reviewed action ' + event.id + ': ' + status.state)
  const bind = { writer, kind: manifest.kind, digest }
  return {
    async claim(observedDigest, differences = []) {
      const result = await call(path + '/claim', { ...bind, observedDigest, differences })
      if (!result.changed || result.state !== 'running' || !result.claimId)
        throw new Error('Review ' + event.id + ': ' + result.state)
      return result.claimId
    },
    async recordPushHead(claimId, head, tree, parent) {
      const status = await call(path + '/push-head', { ...bind, claimId, head, tree, parent })
      if (!status.changed || status.state !== 'running') throw new Error('Commit receipt unconfirmed; push withheld')
    },
    finish: (claimId, result) => call(path + '/finish', { ...bind, claimId, result }),
  }
}
