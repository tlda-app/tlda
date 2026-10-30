import { BaseBoxShapeUtil, defaultBindingUtils, defaultShapeUtils, type TLAnyBindingUtilConstructor, type TLAnyShapeUtilConstructor, type TLBaseShape } from 'tldraw'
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
// tldraw's own shapes are part of the room schema, not writing or fleet UI.
// A room's marks ARE default shapes -- ink is `draw`, and the toolbar here
// registers the draw and highlight tools -- so a schema built without them
// cannot carry what this app is for. Leaving them out also broke schema
// construction outright: the default arrow BINDING stayed registered while
// the arrow SHAPE did not, and `createTLSchema` threw
// "Migration 'com.tldraw.binding.arrow/1' depends on missing migration
// 'com.tldraw.shape.arrow/4'", blanking the whole Classroom app.
const defaultTypes = new Set<string>(defaultShapeUtils.map(Util => Util.type))

/** Preserve the existing room schema without mounting unrelated writing/fleet UI. */
type StoredBox = TLBaseShape<string, { w: number; h: number }>
const stored = Object.entries(customShapeSchemas).filter(([type]) => !rendered.has(type) && !defaultTypes.has(type)).map(([type, schema]) => {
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

export const CLASSROOM_SHAPE_UTILS: TLAnyShapeUtilConstructor[] = [...defaultShapeUtils, ...visible, ...stored]
/** The bindings those default shapes declare. Registered together or not at all. */
export const CLASSROOM_BINDING_UTILS: TLAnyBindingUtilConstructor[] = [...defaultBindingUtils]
export const CLASSROOM_TOOLS = []
