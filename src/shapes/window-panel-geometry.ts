import type { Store, UnknownRecord } from '@tldraw/store'

type Panel = UnknownRecord & {
  x: number
  y: number
  rotation: number
  props: Record<string, unknown> & { w: number; h: number }
}

type Geometry = { x: number; y: number; rotation: number; w: number; h: number }

function geometry(shape: Panel): Geometry {
  return { x: shape.x, y: shape.y, rotation: shape.rotation, w: shape.props.w, h: shape.props.h }
}

function sameGeometry(a: Geometry, b: Geometry): boolean {
  return a.x === b.x && a.y === b.y && a.rotation === b.rotation && a.w === b.w && a.h === b.h
}

/** Keep a window's chosen geometry while ordinary shape edits still sync. */
export function installWindowPanelGeometry(store: Store<any>, {
  storage, roomId, tabId, isPanel,
}: {
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
  roomId: string
  tabId: string
  isPanel: (shape: any) => boolean
}): () => void {
  const key = (id: string) => `tlda-panel-geometry:${JSON.stringify([roomId, tabId, id])}`
  const read = (id: string): Geometry | null => {
    const value = storage.getItem(key(id))
    return value ? JSON.parse(value) : null
  }
  const apply = (shape: Panel): Panel => {
    if (!isPanel(shape)) return shape
    const local = read(shape.id)
    if (!local || sameGeometry(local, geometry(shape))) return shape
    const { w, h, ...position } = local
    return { ...shape, ...position, props: { ...shape.props, w, h } }
  }
  const disposes = [
    store.sideEffects.registerBeforeCreateHandler('shape', (shape, source) =>
      source === 'remote' ? apply(shape as Panel) : shape),
    store.sideEffects.registerBeforeChangeHandler('shape', (_before, after, source) =>
      source === 'remote' ? apply(after as Panel) : after),
    store.sideEffects.registerAfterChangeHandler('shape', (before, after, source) => {
      if (source !== 'user' || !isPanel(after)) return
      const chosen = geometry(after as Panel)
      if (!sameGeometry(geometry(before as Panel), chosen)) {
        storage.setItem(key(after.id), JSON.stringify(chosen))
      }
    }),
    store.sideEffects.registerAfterDeleteHandler('shape', (shape, source) => {
      if (source === 'user' && isPanel(shape)) storage.removeItem(key(shape.id))
    }),
  ]
  // Mount after identity resolution may follow hydration. Restore locally,
  // without turning the retained window geometry into a new user edit.
  store.mergeRemoteChanges(() => {
    const changes = store.allRecords().filter(isPanel).map(apply)
    store.put(changes)
  })
  return () => disposes.forEach(dispose => dispose())
}
