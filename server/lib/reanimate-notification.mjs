import { NOTIFICATION_MARKER } from '../../shared/terminal-system-markers.mjs'

// The notification that starts a reanimated agent.
//
// A reanimated agent's process resumes its session and then waits for input:
// a resumed harness does not call login() on its own. Its return notice is
// handed over by login(), and mail sent while it was dead published no
// notification (a dead agent is not notified), so nothing prompted it. On
// testing on 2026-11-10 one sat idle five minutes after reanimation with 39
// unread messages, 34 of them Skip's, until an unrelated task check-in arrived.
// This notification is that prompt, over the same broker path as any other.
export function reanimateNotificationText(unread) {
  const waiting = Number.isInteger(unread) && unread > 0
    ? ` ${unread} ${unread === 1 ? 'message' : 'messages'} waited for you while you were away.`
    : ''
  return `${NOTIFICATION_MARKER} You were reanimated. Call login(), then inbox().${waiting}`
}
