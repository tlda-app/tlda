/**
 * HtmlSnapshotShape — a piece of a rendered document, copied out whole.
 *
 * Its markup carries every stylesheet and image it uses (see
 * src/sticky/htmlSnapshot.ts), so it renders the same wherever it is and for
 * whoever reads it. A marking sticky's layer opens holding two of these, the
 * solution and the student's answer, and the ink is written over them.
 */

import { BaseBoxShapeUtil } from 'tldraw'
import { htmlSnapshotProps } from '../../shared/shapes/html-snapshot-schema.mjs'
import { HtmlSnapshotBody } from './HtmlSnapshotBody'

export type HtmlSnapshotShape = {
  id: string
  type: 'html-snapshot'
  props: { w: number; h: number; cssW: number; cssH: number; html: string; label: string }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export class HtmlSnapshotShapeUtil extends BaseBoxShapeUtil<any> {
  static override type = 'html-snapshot' as const
  static override props = htmlSnapshotProps

  getDefaultProps() {
    return { w: 400, h: 300, cssW: 400, cssH: 300, html: '', label: '' }
  }

  // A copy of what was there: read and written over, not edited or resized.
  override canEdit = () => false
  override canResize = () => false
  override canBind = () => false
  override hideRotateHandle = () => true

  component(shape: HtmlSnapshotShape) {
    return <HtmlSnapshotBody shape={shape} />
  }

  getIndicatorPath(shape: HtmlSnapshotShape) {
    const path = new Path2D()
    path.rect(0, 0, shape.props.w, shape.props.h)
    return path
  }

  indicator(shape: HtmlSnapshotShape) {
    return <rect width={shape.props.w} height={shape.props.h} />
  }
}
