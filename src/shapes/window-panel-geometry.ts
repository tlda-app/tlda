import type { TLRecord, TLShape, TLStore } from 'tldraw'

type Panel = TLShape & {
  props: Record<string, unknown> & { w: number; h: number }
  meta: Record<string, unknown>
}

type Geometry = { x: number; y: number; rotation: number; w: number; h: number }
type Anchor = Pick<Panel['meta'], 'panOffset' | 'cameraY' | 'rule' | 'axis'>
export type WindowPanelStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export function windowPanelStorageKey(roomId: string, tabId: string, shapeId: string) {
  return `tlda-panel-geometry:${JSON.stringify([roomId, tabId, shapeId])}`
}

function geometry(shape: Panel): Geometry {
  return { x: shape.x, y: shape.y, rotation: shape.rotation, w: shape.props.w, h: shape.props.h }
}

function sameGeometry(a: Geometry, b: Geometry): boolean {
  return a.x === b.x && a.y === b.y && a.rotation === b.rotation && a.w === b.w && a.h === b.h
}

/** Keep a window's chosen geometry while ordinary shape edits still sync. */
export function installWindowPanelGeometry(store: TLStore, {
  storage, roomId, tabId, isPanel, isAnchor = () => false,
}: {
  storage: WindowPanelStorage
  roomId: string
  tabId: string
  isPanel: (shape: TLRecord) => boolean
  isAnchor?: (shape: TLRecord) => boolean
}) {
  const key = (id: string) => windowPanelStorageKey(roomId, tabId, id)
  const read = (id: string): (Geometry & { anchor?: Anchor }) | null => {
    const value = storage.getItem(key(id))
    return value ? JSON.parse(value) : null
  }
  const apply = (shape: Panel): Panel => {
    if (!isPanel(shape) && !isAnchor(shape)) return shape
    const local = read(shape.id)
    if (!local) return shape
    if (isAnchor(shape)) return local.anchor
      ? { ...shape, meta: { ...shape.meta, ...local.anchor } } : shape
    if (sameGeometry(local, geometry(shape))) return shape
    const { x, y, rotation, w, h } = local
    return { ...shape, x, y, rotation, props: { ...shape.props, w, h } } as Panel
  }
  const retain = (shape: TLShape) => {
    if (!isPanel(shape) && !isAnchor(shape)) return
    const chosen: Geometry & { anchor?: Anchor } = geometry(shape as Panel)
    if (isAnchor(shape)) {
      const { panOffset, cameraY, rule, axis } = shape.meta
      chosen.anchor = { panOffset, cameraY, rule, axis }
    }
    storage.setItem(key(shape.id), JSON.stringify(chosen))
  }
  const disposes = [
    store.sideEffects.registerBeforeCreateHandler('shape', (shape, source) =>
      source === 'remote' ? apply(shape as Panel) : shape),
    store.sideEffects.registerBeforeChangeHandler('shape', (_before, after, source) =>
      source === 'remote' ? apply(after as Panel) : after),
    store.sideEffects.registerAfterCreateHandler('shape', (shape, source) => {
      if (source === 'user') retain(shape as Panel)
    }),
    store.sideEffects.registerAfterChangeHandler('shape', (before, after, source) => {
      if (source !== 'user') return
      if (isAnchor(after) || (isPanel(after) && !sameGeometry(geometry(before as Panel), geometry(after as Panel)))) {
        retain(after)
      }
    }),
    store.sideEffects.registerAfterDeleteHandler('shape', (shape, source) => {
      if (source === 'user' && (isPanel(shape) || isAnchor(shape))) storage.removeItem(key(shape.id))
    }),
  ]
  // Mount after identity resolution may follow hydration. Restore locally,
  // without turning the retained window geometry into a new user edit.
  const restore = () => store.mergeRemoteChanges(() => {
    const changes = store.allRecords()
      .filter(shape => isPanel(shape) || isAnchor(shape))
      .map(shape => apply(shape as Panel))
    store.put(changes)
  })
  restore()
  return { dispose: () => disposes.forEach(dispose => dispose()), restore, retain }
}
