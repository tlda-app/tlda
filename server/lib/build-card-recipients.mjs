// Who a build card is addressed to.
//
// The agent whose save produced the build, and anyone subscribed to the
// project. Never an owner address: Skip, 2026-11-10 (chat#10294406-10294410),
// "Why is anything getting sent to an owner address?" / "I do not wanna be
// informed about an agent's fucking build error." That reverses his 2026-09-12
// "I am fine being an addressee".
//
// A save the daemon could not attribute is an app-lane problem, so the card
// then goes to the app lane's PM as well, rather than to nobody.
export const UNATTRIBUTED_BUILD_CARD_AGENT = 'app-pm'

export function buildCardRecipients({ subscribers = [], editedBy = null, appLaneAgentId = null } = {}) {
  const recipients = new Set(subscribers.filter(Boolean))
  if (editedBy) recipients.add(editedBy)
  else if (appLaneAgentId) recipients.add(appLaneAgentId)
  return [...recipients]
}
