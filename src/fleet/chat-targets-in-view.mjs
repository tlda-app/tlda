import { resolveChatSendTargets } from '../../shared/filter-semantics.mjs'
import { labelsForAgent } from '../../shared/fleet-labels.mjs'

// The agents whose chats are on screen: the send targets of every chat shape
// the viewport overlaps, as fleet ids. It rides on the viewing update so an
// agent's presence line (server/lib/presence-context.mjs) can say that a chat
// with it is in view.
export function chatTargetsInView(editor, viewport, agents = []) {
  if (!viewport) return []
  const ids = new Set()
  for (const shape of editor.getCurrentPageShapes?.() || []) {
    if (shape.type !== 'fleet-chat') continue
    const b = editor.getShapePageBounds?.(shape)
    if (!b || b.maxX < viewport.minX || b.minX > viewport.maxX || b.maxY < viewport.minY || b.minY > viewport.maxY) continue
    for (const label of resolveChatSendTargets(shape.meta?.sendTargets, shape.props?.filter, { agents })) {
      const agent = agents.find(candidate => labelsForAgent(candidate).includes(label))
      if (agent?.id) ids.add(agent.id)
    }
  }
  return [...ids]
}
