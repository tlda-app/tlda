import { BaseBoxShapeUtil, type TLAnyShapeUtilConstructor, type TLBaseShape } from 'tldraw'
import { customShapeSchemas } from '../../shared/document-shape-schemas.mjs'
import { ClassroomPageShapeUtil } from './ClassroomPageShape'
import { AvStickyShapeUtil } from '../shapes/AvStickyShape'
import { HtmlSnapshotShapeUtil } from '../shapes/HtmlSnapshotShape'
import { ZoomableImageShapeUtil } from '../shapes/ZoomableImageShape'
import { SvgFigureShapeUtil } from '../shapes/SvgFigureShape'
import { ClassroomMathNoteShapeUtil } from './ClassroomMathNoteShape'
import { ClassroomSvgPageShapeUtil } from './ClassroomSvgPageShape'

const visible = [ClassroomPageShapeUtil, ClassroomSvgPageShapeUtil, AvStickyShapeUtil, HtmlSnapshotShapeUtil, ZoomableImageShapeUtil, SvgFigureShapeUtil, ClassroomMathNoteShapeUtil]
const rendered = new Set<string>(visible.map(Util => Util.type))

/** Preserve the existing room schema without mounting unrelated writing/fleet UI. */
type StoredBox = TLBaseShape<string, { w: number; h: number }>
const stored = Object.entries(customShapeSchemas).filter(([type]) => !rendered.has(type)).map(([type, schema]) => {
  // Retained custom types are validated by the shared schema, not the default TLShape union.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return class StoredShape extends BaseBoxShapeUtil<any> {
    static override type = type
    static override props = schema.props
    static override migrations = schema.migrations
    getDefaultProps() { return {} as StoredBox['props'] }
    override canEdit = () => false
    override canResize = () => false
    component() { return null }
    getIndicatorPath() { return new Path2D() }
    indicator() { return null }
  } as TLAnyShapeUtilConstructor
})

export const CLASSROOM_SHAPE_UTILS: TLAnyShapeUtilConstructor[] = [...visible, ...stored]
export const CLASSROOM_TOOLS = []
