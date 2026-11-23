import { createHash } from 'node:crypto'
import { NOTIFICATION_MARKER } from '../../shared/terminal-system-markers.mjs'

// Provider dispatch only. This module never logs in, starts a subscription,
// installs a runtime or decides which notifications the user should receive.
const sessionId = value => typeof value === 'string' && /^(?:session|cse)_[A-Za-z0-9]+$/.test(value)
const canonicalSession = id => id.replace(/^cse_/, 'session_')
const sessionUrl = id => `https://claude.ai/code/${id.replace(/^cse_/, 'session_')}`
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const unknown = reason => ({ state: 'unknown', reason, executionVerified: false })

// Native failures may include credentials or submitted context. Keep only a
// fixed classification; never persist the provider's error text or stderr.
function cliRefusal(error, sessionId) {
  const text = typeof error === 'string' ? error : typeof error?.message === 'string' ? error.message : ''
  if (text === 'Unable to get organization UUID') return 'organization identifier could not be obtained'
  if (text === 'OAuth token lacks a scope this endpoint accepts') return 'provider reported insufficient credential scope'
  if (text === `cloud session ${sessionId} is archived and cannot accept new messages`) return 'CLI reported that the session is archived'
  if (text === `Session ${sessionId} not found` || text === `Session not found: ${sessionId}`) return 'CLI reported that the session was not found'
  if (text === 'Session expired. Please run /login to sign in again.') return 'CLI reported an expired sign-in'
  if (text === 'Cloud sessions need a claude.ai sign-in. Run `claude auth login` (or /login in a local session), then try again.') return 'CLI reported that this account context has no claude.ai sign-in'
  return 'unclassified provider refusal'
}

function noticeName(name, id) {
  const clean = value => [...String(value || '').replace(/[\u0000-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim()].slice(0, 20).join('')
  return clean(name) || clean(id) || 'unknown'
}
export function cloudNotice({ recipientId, recipientName, senderId, senderName, eventId }) {
  return `${NOTIFICATION_MARKER} ${noticeName(recipientName, recipientId)} ← ${noticeName(senderName, senderId)} · #${eventId}. Check inbox().`
}

// One notice per wake: the session fetches its whole inbox, so a batch needs
// one turn, keyed to its newest still-unread event. Null when none is unread.
export async function newestUnreadEvent(fleetStore, recipientId, source = {}) {
  const unread = []
  for (const id of [...new Set(source.sourceEventIds || [source.sourceEventId])].filter(Number.isSafeInteger)) {
    if (await fleetStore.isUnreadPending(id, recipientId)) unread.push(id)
  }
  return unread.length ? Math.max(...unread) : null
}

export function createClaudeCloudDispatcher({ bindings, fleetStore, queueCli, fireRoutine }) {
  const routes = new Map()
  const sessions = new Set(), routines = new Set(), tokenRefs = new Set()
  for (const binding of bindings) {
    if (!/^fleet:[\w-]+$/.test(binding.recipientId) || routes.has(binding.recipientId)) throw new Error('Distinct canonical collaborator identities are required')
    if (binding.mode === 'cli') {
      if (!sessionId(binding.sessionId) || !binding.accountContext || typeof queueCli !== 'function') throw new Error('CLI route requires a configured session and isolated account context')
      if (sessions.has(canonicalSession(binding.sessionId))) throw new Error('Each cloud session belongs to one binding')
      sessions.add(canonicalSession(binding.sessionId))
    } else if (binding.mode === 'routine') {
      if (!/^trig_[A-Za-z0-9]+$/.test(binding.routineId) || !binding.tokenRef || typeof fireRoutine !== 'function') throw new Error('Routine route requires its configured trigger and secret reference')
      if (routines.has(binding.routineId) || tokenRefs.has(binding.tokenRef)) throw new Error('Collaborators require distinct routines and secret references')
      routines.add(binding.routineId); tokenRefs.add(binding.tokenRef)
    } else throw new Error('Choose cli continuation or a fresh routine run explicitly')
    const key = hash([binding.recipientId, binding.mode, binding.sessionId || binding.routineId, binding.accountContext || binding.tokenRef])
    routes.set(binding.recipientId, { ...binding, key })
  }

  async function notify(recipientId, eventId) {
    const route = routes.get(recipientId)
    if (!route || !Number.isSafeInteger(eventId) || eventId < 1) throw new Error('Configured recipient and canonical event are required')
    const event = await fleetStore.getEventById(eventId)
    const recipient = await fleetStore.getAgent(recipientId)
    const sender = event?.from ? await fleetStore.getAgent(event.from) : null
    // The store claims before any external I/O. A process loss at any later
    // point leaves an uncertain dispatch that a duplicate must never re-fire.
    const claim = await fleetStore.claimHostedDispatch({ recipientId, eventId, routeKey: route.key, mode: route.mode })
    if (!claim.claimed) return { ...claim.dispatch, duplicate: true, executionVerified: false }
    // It arrives as a turn under the owner's account, beside the owner's own
    // messages; the 📬 line is how it reads as the app speaking (see
    // shared/terminal-system-markers.mjs). Names and event identity only:
    // message content is fetched, and the dispatch UUID stays in metadata.
    const notice = cloudNotice({ recipientId, recipientName: recipient?.friendly_name, senderId: event?.from, senderName: sender?.friendly_name, eventId })
    let result
    try {
      if (route.mode === 'cli') {
        // The executor owns the account context, credentials and process
        // environment. No shell interpolation and no message in argv.
        const response = await queueCli({ accountContext: route.accountContext,
          argv: ['-p', '--cloud', route.sessionId, '--output-format', 'json'], stdin: notice })
        let body
        try { body = JSON.parse(response.stdout) } catch { /* uncertain acceptance */ }
        if (body?.ok === true && sessionId(body.session_id) && canonicalSession(body.session_id) === canonicalSession(route.sessionId) && response.exitCode === 0) {
          result = { state: 'queued', sessionId: route.sessionId, sessionUrl: sessionUrl(route.sessionId), executionVerified: false }
        } else if (body?.ok === false && body.session_id === route.sessionId) {
          const refusal = cliRefusal(body.error, route.sessionId)
          const exitCode = Number.isInteger(response.exitCode) ? response.exitCode : null
          result = { state: 'refused', sessionId: route.sessionId, exitCode,
            reason: `Claude CLI refused ${route.sessionId} (exit ${exitCode ?? 'unavailable'}): ${refusal}`,
            executionVerified: false }
        } else result = unknown('CLI did not prove whether the message was queued; no automatic retry')
      } else {
        const response = await fireRoutine({ tokenRef: route.tokenRef,
          url: `https://api.anthropic.com/v1/claude_code/routines/${route.routineId}/fire`,
          headers: { 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: notice }) })
        let body
        try { body = JSON.parse(response.body) } catch { /* uncertain acceptance */ }
        if (response.status === 200 && body?.type === 'routine_fire' && sessionId(body.claude_code_session_id)) {
          result = { state: 'started', sessionId: body.claude_code_session_id, sessionUrl: sessionUrl(body.claude_code_session_id), executionVerified: false }
        } else if ([400, 401, 403, 404, 429].includes(response.status)) {
          result = { state: 'refused', status: response.status, reason: 'Routine endpoint refused this fire',
            ...(response.status === 429 ? { retryAfter: response.retryAfter ?? null } : {}), executionVerified: false }
        } else result = unknown('Routine acceptance is uncertain; re-firing may create another session')
      }
    } catch {
      // Provider errors can contain credentials or submitted context. Persist
      // only the fact we know: the request may have reached the provider.
      result = unknown('Provider dispatch interrupted; acceptance is uncertain and no automatic retry was made')
    }
    return await fleetStore.finishHostedDispatch({ recipientId, eventId, dispatchId: claim.dispatch.id, result })
  }
  return { notify }
}
