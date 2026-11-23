export const MINI_CHAT_TYPE = 'mini-chat'

/**
 * The mini-chat classes on a chat's root. A chat opened from a reference
 * (chat#N or a task, by click or drop) keeps its composer; a conversation
 * peeled out of a chat by dragging a message is history only.
 */
export function miniChatClassName(shape: { type: string; meta?: { composer?: unknown } }) {
  if (shape.type !== MINI_CHAT_TYPE) return ''
  return shape.meta?.composer ? ' mini-chat-shape mini-chat-composer' : ' mini-chat-shape'
}
