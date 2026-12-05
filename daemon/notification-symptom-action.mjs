// What this machine does about what the server saw.
//
// THE MAPPING LIVES ON THE DAEMON SIDE, AND THAT IS THE POINT. The server
// reports a fact about its own socket and selects no remedy — "this is your
// machine, look into it" — so this table can change here without the server
// knowing anything about it. See docs/notifications-and-liveness.md
// §"The back-off: the server reports a symptom, the daemon decides the remedy".
//
// Notification symptoms can select one lifecycle action from §"Liveness: what
// the daemon is for":
//
//   ensure-process   no process -> make one; process there -> no-op
//
// It is idempotent, which is what lets the server keep no memory of what it has
// already reported and simply report again when it sees the symptom again.
//
// Silence authorizes a message to the existing session, not a lifecycle action.
// Automatically turning that observation into a restart destroys the live tmux
// session and the turn in it. A refusal is a healthy MCP saying no, so it needs
// no action at all.
export const NOTIFICATION_SYMPTOM_ACTION = Object.freeze({
  'no-channel': 'ensure-process',
  'channel-closed': 'ensure-process',
  'channel-silent': 'suggest-restart',
  'channel-refused': null,
})

/**
 * The action for a symptom, or null for "record it and do nothing".
 *
 * An unrecognised symptom returns null rather than a default. A newer server
 * sending a name this daemon has never heard of must not have it guessed into a
 * restart — the whole failure mode this subsystem has is doing something drastic
 * to a healthy agent on thin evidence.
 */
export function actionForSymptom(symptom) {
  // `hasOwn` rather than a plain lookup, and it is not defensive noise: a plain
  // lookup answers `NOTIFICATION_SYMPTOM_ACTION['constructor']` with a FUNCTION,
  // which `?? null` passes straight through as though it were an action. The
  // caller treats any truthy action that is not `ensure-process` as `restart`,
  // so a symptom named after a prototype key would have restarted a healthy
  // agent. Caught by the test below this file's sibling.
  if (typeof symptom !== 'string') return null
  if (!Object.hasOwn(NOTIFICATION_SYMPTOM_ACTION, symptom)) return null
  return NOTIFICATION_SYMPTOM_ACTION[symptom] ?? null
}

/**
 * A notice this old does not justify starting a process.
 *
 * `null` observed_at means the server sent no timestamp: treat that as current,
 * because refusing on a missing field would silently disable waking altogether.
 */
export function notificationIsStale(observedAt, now, maxAgeMs) {
  if (!maxAgeMs) return false
  if (!observedAt) return false
  const seen = Date.parse(observedAt)
  if (!Number.isFinite(seen)) return false
  return (now - seen) > maxAgeMs
}

/**
 * Whether a suggest-restart notice may be typed now. `lastSuggestMs` is when
 * this agent last got one (0/null = never). A notice the agent has not had
 * time to act on must not be repeated: the typed notice becomes a turn, so a
 * repeat is not a reminder but a second interruption, and under load the
 * repeats arrive in bursts that keep the box loaded.
 */
export function suggestRestartDue(lastSuggestMs, nowMs, cooldownMs) {
  if (!cooldownMs) return true
  if (!lastSuggestMs) return true
  return (nowMs - lastSuggestMs) >= cooldownMs
}

/**
 * After a notification's wake is refused at the agent cap, the next wake for
 * the same agent is skipped for `WAKE_CAP_COOLDOWN_MS`, unless a census since
 * the refusal found fewer agents awake. Each notification to a sleeping agent
 * asks for a wake, so a burst of notifications at a full cap was a burst of
 * refused wakes, each paying for a census of the box. A skipped wake loses
 * nothing: the mail is in the inbox, and the next notification after the
 * cooldown, or after a slot frees, asks again.
 */
export const WAKE_CAP_COOLDOWN_MS = 60_000

export function wakeCapCooldownActive(refusal, { nowMs, census = null, cooldownMs = WAKE_CAP_COOLDOWN_MS }) {
  if (!refusal) return false
  if (nowMs - refusal.atMs >= cooldownMs) return false
  if (census && census.atMs > refusal.atMs && Number.isFinite(refusal.awake) && census.awake < refusal.awake) return false
  return true
}

// Per-agent memory of cap-refused notification wakes, read against the cap
// gate's last census. In memory by design: a daemon restart clears it, and the
// bounded worst case is one refused wake per agent after a restart.
export function createWakeCapCooldown({ census, now = Date.now, cooldownMs = WAKE_CAP_COOLDOWN_MS }) {
  const refusals = new Map()
  return {
    // The refusal that still holds this agent's wake back, or null.
    skip(agentId) {
      const refusal = refusals.get(agentId)
      if (wakeCapCooldownActive(refusal, { nowMs: now(), census: census(), cooldownMs })) return refusal
      refusals.delete(agentId)
      return null
    },
    noteFailure(agentId, error) {
      if (error?.code === 'cap-refused') refusals.set(agentId, { atMs: now(), awake: census()?.awake ?? NaN })
    },
  }
}

export async function performNotificationSymptomAction({ symptom, ensureProcess, suggestRestart }) {
  const action = actionForSymptom(symptom)
  if (!action) return null
  if (action === 'ensure-process') {
    await ensureProcess()
    return 'wake'
  }
  if (action === 'suggest-restart') {
    await suggestRestart()
    return 'suggest-restart'
  }
  return null
}
