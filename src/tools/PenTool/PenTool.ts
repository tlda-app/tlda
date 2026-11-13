import { DrawShapeTool, type Editor, type StateNode, type TLStateNodeConstructor } from 'tldraw'
import { PenDrawing } from './PenDrawing'
import { rememberDrawingTool } from '../pencilGestures'
import { ensureEditorPenWheel } from '../penToolWheel'

export class PenTool extends DrawShapeTool {
  static override id = 'draw'

  constructor(editor: Editor, parent?: StateNode) {
    super(editor, parent)
    ensureEditorPenWheel(editor)
  }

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
