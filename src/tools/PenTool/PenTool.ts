import { DrawShapeTool } from 'tldraw'
import type { TLStateNodeConstructor } from 'tldraw'
import { PenDrawing } from './PenDrawing'
import { rememberDrawingTool } from '../pencilGestures'

export class PenTool extends DrawShapeTool {
  static override id = 'draw'

  override onExit() {
    rememberDrawingTool(this.editor)
    super.onExit()
  }

  static override children(): TLStateNodeConstructor[] {
    return super.children().map(child =>
      (child as unknown as { id: string }).id === 'drawing'
        ? (PenDrawing as unknown as TLStateNodeConstructor)
        : child
    )
  }
}
