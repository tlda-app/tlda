/**
 * AvStickyShape — ink and voice on one clock, as one object.
 *
 * What was written on a sticky layer, wrapped. The sticky holds no child
 * shapes: its content is its recording, and at rest it shows the recording's
 * final state. Scrubbing replays the recording in a read-only player; it never
 * edits anything in this document's store. See docs/layer-to-frame.md.
 */

import { BaseBoxShapeUtil } from 'tldraw'
import { avStickyProps } from '../../shared/shapes/av-sticky-schema.mjs'
import { AvStickyShapeBody } from './AvStickyBody'

export type AvStickyShape = {
  id: string
  type: 'av-sticky'
  props: { w: number; h: number; doc: string; recordingId: string; originX: number; originY: number }
  meta: Record<string, unknown>
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export class AvStickyShapeUtil extends BaseBoxShapeUtil<any> {
  static override type = 'av-sticky' as const
  static override props = avStickyProps

  getDefaultProps() {
    return { w: 180, h: 80, doc: '', recordingId: '', originX: 0, originY: 0 }
  }

  // Played back, never edited, and resizing would have to rescale ink it does
  // not hold as shapes. Moving is the only thing done to it.
  override canEdit = () => false
  override canResize = () => false
  override canBind = () => false
  override hideRotateHandle = () => true

  component(shape: AvStickyShape) {
    return <AvStickyShapeBody shape={shape} />
  }

  getIndicatorPath(shape: AvStickyShape) {
    const path = new Path2D()
    path.rect(0, 0, shape.props.w, shape.props.h)
    return path
  }

  indicator(shape: AvStickyShape) {
    return <rect width={shape.props.w} height={shape.props.h} />
  }
}
