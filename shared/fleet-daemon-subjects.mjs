// Names on the broker for the daemon <-> server link, shared by both ends so
// they cannot drift. See server/lib/daemon-broker-link.mjs and
// daemon/broker-transport.mjs.
import { subjectToken } from './fleet-notify-subjects.mjs'

export const DAEMON_STREAMS = Object.freeze({ up: 'UP', status: 'STATUS', failed: 'UP_FAILED' })

// Durable daemon -> server records by class, each its own server consumer so
// chat is never queued behind a bulk activity backlog, and replies to the
// server's own requests are never queued behind either.
export const DAEMON_UP_CLASSES = Object.freeze(['control', 'chat', 'other'])

export function daemonToken(daemonKey) {
  return subjectToken(daemonKey)
}

// The inverse of subjectToken: %xx back to the character.
export function daemonKeyFromToken(token) {
  return String(token).replace(/%([0-9a-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
}

export function upSubject(daemonKey, cls) {
  if (!DAEMON_UP_CLASSES.includes(cls)) throw new Error(`unknown daemon record class ${JSON.stringify(cls)}`)
  return `up.${daemonToken(daemonKey)}.${cls}`
}

export function statusSubject(daemonKey, agentId, type) {
  return `status.${daemonToken(daemonKey)}.${subjectToken(agentId || '-')}.${subjectToken(type)}`
}

export function liveSubject(daemonKey) {
  return `daemon-up.${daemonToken(daemonKey)}`
}

export function downSubject(daemonKey) {
  return `daemon-down.${daemonToken(daemonKey)}`
}
