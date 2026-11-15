/**
 * FleetDeckLibraryShapeUtil — first-class HUD fleet shape for the Deck Library
 * (`.library` slides, cross-deck & historical builds/revisions, `Tiles` and
 * `Stream` layouts, speaker notes & `.discussion` provenance search, and
 * hover-copy to Clipboard + Vim unnamed register).
 */
import { BaseBoxShapeUtil, HTMLContainer, stopEventPropagation } from 'tldraw'
import { fleetDeckLibraryProps } from '../../shared/shapes/fleet-panel-schema.mjs'
import { lazyModule, useLazyModule } from '../lazyModule'
import { nudgeFleetPanelResize, nudgeFleetPanelTranslate } from './fleet-utils'
import { FleetHudRenderGate } from './useIsInViewport'

const DEFAULT_W = 480
const DEFAULT_H = 540

const deckLibraryModule = lazyModule(() => import('./FleetDeckLibraryShape'))

function FleetDeckLibrary({ shape }: { shape: any }) {
  const { mod, error, retry } = useLazyModule(deckLibraryModule)
  if (!mod) {
    return (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          alignItems: 'center',
          justifyContent: 'center',
          color: '#888',
          font: "12px 'SF Mono', Menlo, monospace",
        }}
      >
        {error ? (
          <>
            <span>Deck library failed to load: {error}</span>
            <button type="button" onPointerDown={stopEventPropagation} onClick={retry}>
              Retry
            </button>
          </>
        ) : (
          'Loading deck library…'
        )}
      </div>
    )
  }
  return <mod.FleetDeckLibraryComponent shape={shape} />
}

export class FleetDeckLibraryShapeUtil extends BaseBoxShapeUtil<any> {
  static override type = 'fleet-deck-library' as const
  static override props = fleetDeckLibraryProps

  getDefaultProps() {
    return {
      w: DEFAULT_W,
      h: DEFAULT_H,
      userId: '',
      deviceId: '',
      sourceProject: '',
      sourceRevision: '',
      layout: 'tiles',
      showNotes: true,
      query: '',
    }
  }

  override canEdit = () => false
  override canResize = () => true
  override onTranslate = (initial: any, current: any) =>
    nudgeFleetPanelTranslate(this.editor, initial, current)
  override onResize = (shape: any, info: any) => nudgeFleetPanelResize(this.editor, shape, info)
  override canSnap = () => true
  override canBind = () => false
  override hideRotateHandle = () => true

  component(shape: any) {
    return (
      <FleetHudRenderGate>
        <HTMLContainer style={{ pointerEvents: 'all' }}>
          <FleetDeckLibrary shape={shape} />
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
