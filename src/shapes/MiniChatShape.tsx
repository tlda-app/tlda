/**
 * A mini chat: a conversation peeled out of a chat onto the canvas, in the
 * margin by the line it is about (Skip, 2026-10-11: "peel off like minimal chat
 * that has sort of like a home button, which is the location of the thing").
 *
 * It is the chat's history -- the same component and filter, no composer --
 * placed in the document, so it scrolls with the page and everyone in the room
 * sees it. It opens at the message it was peeled from, and home (the panel
 * button) scrolls its history back there.
 */
import { BaseBoxShapeUtil, createShapeId } from 'tldraw'
import { useEffect, useRef } from 'react'
import type { Editor, JsonObject } from 'tldraw'
import { fleetChatProps } from '../../shared/shapes/fleet-panel-schema.mjs'
// @ts-ignore — vanilla JS module
import { getHumanId } from '../fleet/fleet-data.mjs'
import { FleetChatComponent } from './FleetChatShape'
import { noteSourceAnchorMeta } from '../noteSourceAnchor'
import { MINI_CHAT_TYPE } from './miniChatType'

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
    return <MiniChat shape={shape} />
  }

  getIndicatorPath() {
    return undefined
  }

  indicator() {
    return null
  }
}

// The wheel scrolls its history, not the canvas. A chat panel gets this from
// the HUD's clip panel; on the canvas nothing stands between the wheel and the
// canvas camera, so the chat catches it on the way down and lets the browser
// scroll the list.
function MiniChat({ shape }: { shape: any }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const stop = (e: WheelEvent) => { if (!e.ctrlKey && !e.metaKey) e.stopPropagation() }
    el.addEventListener('wheel', stop, { capture: true })
    return () => el.removeEventListener('wheel', stop, { capture: true })
  }, [])
  return <div ref={ref} style={{ display: 'contents' }}><FleetChatComponent shape={shape} /></div>
}

/**
 * Peel a conversation onto the canvas at `pagePoint`, anchored to the line there, open at `homeMessage`.
 * `composer` keeps the chat's composer (a chat opened from a reference); without it the card is history only.
 */
export async function createMiniChat(editor: Editor, pagePoint: { x: number; y: number }, filter: [string, string][][], homeMessage?: string, options: { composer?: boolean } = {}) {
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
    meta: { ...anchorMeta, ...(homeMessage ? { homeMessage } : {}), ...(options.composer ? { composer: true } : {}), createdAt: Date.now() } as unknown as Partial<JsonObject>,
  } as unknown as Parameters<Editor['createShape']>[0])
  return id
}
