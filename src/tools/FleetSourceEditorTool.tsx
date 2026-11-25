import { StateNode } from 'tldraw'
import { placeFleetShapeAtCursor, FLEET_TOOL_DIMS } from '../shapes/fleet-utils'
import type { SourceJump } from '../sourceEditorJump'

const { w: W, h: H } = FLEET_TOOL_DIMS['fleet-source-editor']

let pendingTarget: SourceJump | null = null

export function setPendingSourceEditorPlacement(target: SourceJump | null) {
  pendingTarget = target
}

export class FleetSourceEditorTool extends StateNode {
  static override id = 'fleet-source-editor'

  override onPointerDown = () => {
    const target = pendingTarget
    pendingTarget = null
    void placeFleetShapeAtCursor(this.editor, 'fleet-source-editor', W, H, {
      file: target?.file || '',
      line: Math.max(1, target?.line || 1),
      title: target?.file || 'Source',
    })
    this.editor.setCurrentTool('select')
  }
}
