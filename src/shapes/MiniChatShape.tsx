/**
 * A mini chat: a conversation peeled out of a chat onto the canvas, beside the
 * line it is about (Skip, 2026-10-11: "peel off like minimal chat that has
 * sort of like a home button, which is the location of the thing").
 *
 * It is the chat itself -- the same component, filter and composer -- placed
 * in the document instead of on the screen, so it scrolls with the page and
 * stays by its line. Its home is that line: the panel button takes the canvas
 * there, the way the doc view's location button does.
 *
 * It belongs to the person who peeled it, on every device they use; nobody
 * else in the room sees it (`isMyMiniChat`).
 */
import { BaseBoxShapeUtil, createShapeId } from 'tldraw'
import type { Editor, JsonObject } from 'tldraw'
import { fleetChatProps } from '../../shared/shapes/fleet-panel-schema.mjs'
// @ts-ignore — vanilla JS module
import { getHumanId } from '../fleet/fleet-data.mjs'
import { FleetChatComponent } from './FleetChatShape'
import { noteSourceAnchorMeta } from '../noteSourceAnchor'
import { MINI_CHAT_TYPE } from './miniChatHome'

const MINI_CHAT_W = 360
const MINI_CHAT_H = 320

export class MiniChatShapeUtil extends BaseBoxShapeUtil<any> {
  static override type = MINI_CHAT_TYPE
  static override props = fleetChatProps

  getDefaultProps() {
    return { w: MINI_CHAT_W, h: MINI_CHAT_H, filter: [], trafficMode: 'normal', userId: '', deviceId: '' }
  }

  override canEdit = () => false
  override canResize = () => true
  override hideRotateHandle = () => true

  component(shape: any) {
    return <FleetChatComponent shape={shape} />
  }

  getIndicatorPath() {
    return undefined
  }

  indicator() {
    return null
  }
}

export function isMyMiniChat(shape: any): boolean {
  return !!shape?.props?.userId && shape.props.userId === getHumanId()
}

/** Peel a conversation onto the canvas at `pagePoint`, anchored to the line there. */
export async function createMiniChat(editor: Editor, pagePoint: { x: number; y: number }, filter: [string, string][][]) {
  const anchorMeta = await noteSourceAnchorMeta(editor, pagePoint.x, pagePoint.y)
  const id = createShapeId()
  editor.createShape({
    id,
    type: MINI_CHAT_TYPE,
    x: pagePoint.x,
    y: pagePoint.y,
    // Explicit: a new shape otherwise takes the editor's opacity for the next
    // shape, and the page showed through the chat at 0.7.
    opacity: 1,
    props: { w: MINI_CHAT_W, h: MINI_CHAT_H, filter, trafficMode: 'normal', userId: getHumanId(), deviceId: '' },
    meta: { ...anchorMeta, createdAt: Date.now() } as unknown as Partial<JsonObject>,
  } as unknown as Parameters<Editor['createShape']>[0])
  return id
}
