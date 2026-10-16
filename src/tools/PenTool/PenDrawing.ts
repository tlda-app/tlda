import { PencilDrawing } from '../PencilDrawing'
import { completePenCorrection } from './penCorrectionTarget'

export class PenDrawing extends PencilDrawing {
  static id = 'drawing'

  complete() {
    completePenCorrection(this.editor, () => super.complete())
  }
}
