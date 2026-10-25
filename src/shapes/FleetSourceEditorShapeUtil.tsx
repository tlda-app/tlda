/**
 * FleetSourceEditorShapeUtil — HUD fleet shape for live source editing.
 *
 * The editor itself is FleetSourceEditorShape, which brings CodeMirror (about
 * 0.75 MB of the main chunk) with it, so it loads the first time a source
 * editor renders. A failed load shows its reason and a Retry that loads again
 * in place.
 */
import { BaseBoxShapeUtil, HTMLContainer, stopEventPropagation } from 'tldraw'
import { fleetSourceEditorProps } from '../../shared/shapes/fleet-panel-schema.mjs'
import { lazyModule, useLazyModule } from '../lazyModule'
import { nudgeFleetPanelResize, nudgeFleetPanelTranslate } from './fleet-utils'
import { FleetHudRenderGate } from './useIsInViewport'

const DEFAULT_W = 560
const DEFAULT_H = 520

const sourceEditorModule = lazyModule(() => import('./FleetSourceEditorShape'))

function FleetSourceEditor({ shape }: { shape: any }) {
  const { mod, error, retry } = useLazyModule(sourceEditorModule)
  if (!mod) {
    return (
      <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'center', justifyContent: 'center', color: '#888', font: "12px 'SF Mono', Menlo, monospace" }}>
        {error ? (
          <>
            <span>Source editor failed to load: {error}</span>
            <button type="button" onPointerDown={stopEventPropagation} onClick={retry}>Retry</button>
          </>
        ) : 'Loading source editor…'}
      </div>
    )
  }
  return <mod.FleetSourceEditorComponent shape={shape} />
}

export class FleetSourceEditorShapeUtil extends BaseBoxShapeUtil<any> {
  static override type = 'fleet-source-editor' as const
  static override props = fleetSourceEditorProps

  getDefaultProps() {
    return { w: DEFAULT_W, h: DEFAULT_H, file: '', line: 1, title: 'Source', userId: '', deviceId: '' }
  }

  override canEdit = () => false
  override canResize = () => true
  override onTranslate = (initial: any, current: any) => nudgeFleetPanelTranslate(this.editor, initial, current)
  override onResize = (shape: any, info: any) => nudgeFleetPanelResize(this.editor, shape, info)
  override canSnap = () => true
  override canBind = () => false
  override hideRotateHandle = () => true

  component(shape: any) {
    return (
      <FleetHudRenderGate>
        <HTMLContainer style={{ pointerEvents: 'all' }}>
          <FleetSourceEditor shape={shape} />
        </HTMLContainer>
      </FleetHudRenderGate>
    )
  }

  getIndicatorPath() {
    return undefined
  }

  indicator() {
    return null
  }
}
